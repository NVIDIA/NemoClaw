// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Behavioral tests for Phase 4 isolated remediation publishing (#15270).

use nemoclaw_build::release_remediation::{
    contract::{
        ActionDecision, CandidateFix, FixKind, FixUnit, IgnoreRuleRef, OpenWorkEntry,
        OpenWorkSnapshot, Ownership, PrefetchBundle, PublishOutcome, PublishResult, SCHEMA_VERSION,
        TriagePlan, TriagedFinding, VerifiedFix, dedup_marker, extract_dedup_markers,
    },
    publish::{
        CANONICAL_NEMOCLAW_REPO, CreateDraftPrRequest, CreateIssueRequest, DEFAULT_BASE_BRANCH,
        DEFAULT_FABRIC_REPO, GitHubPublisher, PublishConfig, PublishError, PublishRequest,
        PublishedItem, PushPatchBranchRequest, UpdateIssueRequest, UpdatePrRequest, publish,
        sha256_hex,
    },
};
use std::{cell::RefCell, collections::BTreeMap, fs, process::Command};

#[derive(Debug, Clone)]
struct FakePr {
    repo: String,
    number: u64,
    url: String,
    base_branch: String,
    head_branch: String,
    title: String,
    body: String,
    draft: bool,
    comments: Vec<String>,
}

#[derive(Debug, Clone)]
struct FakeIssue {
    repo: String,
    number: u64,
    url: String,
    title: String,
    body: String,
    labels: Vec<String>,
    token_override: Option<String>,
}

#[derive(Debug, Clone)]
struct FakeBranchPush {
    repo: String,
    base_commit: String,
    head_branch: String,
    commit_title: String,
    patch: Vec<u8>,
}

#[derive(Default)]
struct FakeState {
    next_pr_number: u64,
    next_issue_number: u64,
    pushes: Vec<FakeBranchPush>,
    prs: BTreeMap<(String, u64), FakePr>,
    issues: BTreeMap<(String, u64), FakeIssue>,
    mutations: usize,
}

struct FakeGitHubPublisher {
    state: RefCell<FakeState>,
}

impl FakeGitHubPublisher {
    fn new() -> Self {
        Self {
            state: RefCell::new(FakeState {
                next_pr_number: 1,
                next_issue_number: 1,
                ..Default::default()
            }),
        }
    }

    fn seed_pr(&self, pr: FakePr) {
        let mut state = self.state.borrow_mut();
        if pr.number >= state.next_pr_number {
            state.next_pr_number = pr.number + 1;
        }
        state.prs.insert((pr.repo.clone(), pr.number), pr);
    }

    fn seed_issue(&self, issue: FakeIssue) {
        let mut state = self.state.borrow_mut();
        if issue.number >= state.next_issue_number {
            state.next_issue_number = issue.number + 1;
        }
        state
            .issues
            .insert((issue.repo.clone(), issue.number), issue);
    }

    fn snapshot(&self) -> OpenWorkSnapshot {
        let state = self.state.borrow();
        let nemoclaw_prs = state
            .prs
            .values()
            .filter(|pr| pr.repo == CANONICAL_NEMOCLAW_REPO)
            .map(|pr| OpenWorkEntry {
                number: pr.number,
                title: pr.title.clone(),
                body: pr.body.clone(),
                url: pr.url.clone(),
                draft: Some(pr.draft),
                head_branch: Some(pr.head_branch.clone()),
            })
            .collect();
        let nemoclaw_issues = state
            .issues
            .values()
            .filter(|issue| issue.repo == CANONICAL_NEMOCLAW_REPO)
            .map(|issue| OpenWorkEntry {
                number: issue.number,
                title: issue.title.clone(),
                body: issue.body.clone(),
                url: issue.url.clone(),
                draft: None,
                head_branch: None,
            })
            .collect();
        let fabric_issues = state
            .issues
            .values()
            .filter(|issue| issue.repo == DEFAULT_FABRIC_REPO)
            .map(|issue| OpenWorkEntry {
                number: issue.number,
                title: issue.title.clone(),
                body: issue.body.clone(),
                url: issue.url.clone(),
                draft: None,
                head_branch: None,
            })
            .collect();
        OpenWorkSnapshot {
            nemoclaw_prs,
            nemoclaw_issues,
            fabric_issues,
        }
    }
}

impl GitHubPublisher for FakeGitHubPublisher {
    fn push_patch_branch(&self, request: &PushPatchBranchRequest<'_>) -> Result<(), PublishError> {
        let mut state = self.state.borrow_mut();
        state.mutations += 1;
        state.pushes.push(FakeBranchPush {
            repo: request.repo.to_owned(),
            base_commit: request.base_commit.to_owned(),
            head_branch: request.head_branch.to_owned(),
            commit_title: request.commit_title.to_owned(),
            patch: request.patch.to_vec(),
        });
        Ok(())
    }

    fn create_draft_pr(
        &self,
        request: &CreateDraftPrRequest<'_>,
    ) -> Result<PublishedItem, PublishError> {
        let mut state = self.state.borrow_mut();
        state.mutations += 1;
        let number = state.next_pr_number;
        state.next_pr_number += 1;
        let url = format!("https://github.com/{}/pull/{number}", request.repo);
        state.prs.insert(
            (request.repo.to_owned(), number),
            FakePr {
                repo: request.repo.to_owned(),
                number,
                url: url.clone(),
                base_branch: request.base_branch.to_owned(),
                head_branch: request.head_branch.to_owned(),
                title: request.title.to_owned(),
                body: request.body.to_owned(),
                draft: true,
                comments: Vec::new(),
            },
        );
        Ok(PublishedItem { number, url })
    }

    fn update_pr(&self, request: &UpdatePrRequest<'_>) -> Result<PublishedItem, PublishError> {
        let mut state = self.state.borrow_mut();
        state.mutations += 1;
        let pr = state
            .prs
            .get_mut(&(request.repo.to_owned(), request.number))
            .ok_or_else(|| PublishError::Backend(format!("missing PR #{}", request.number)))?;
        pr.title = request.title.to_owned();
        pr.body = request.body.to_owned();
        Ok(PublishedItem {
            number: pr.number,
            url: pr.url.clone(),
        })
    }

    fn list_pr_comments(&self, repo: &str, number: u64) -> Result<Vec<String>, PublishError> {
        let state = self.state.borrow();
        let pr = state
            .prs
            .get(&(repo.to_owned(), number))
            .ok_or_else(|| PublishError::Backend(format!("missing PR #{number}")))?;
        Ok(pr.comments.clone())
    }

    fn post_pr_comment(&self, repo: &str, number: u64, body: &str) -> Result<(), PublishError> {
        let mut state = self.state.borrow_mut();
        state.mutations += 1;
        let pr = state
            .prs
            .get_mut(&(repo.to_owned(), number))
            .ok_or_else(|| PublishError::Backend(format!("missing PR #{number}")))?;
        pr.comments.push(body.to_owned());
        Ok(())
    }

    fn create_issue(
        &self,
        request: &CreateIssueRequest<'_>,
    ) -> Result<PublishedItem, PublishError> {
        let mut state = self.state.borrow_mut();
        state.mutations += 1;
        let number = state.next_issue_number;
        state.next_issue_number += 1;
        let url = format!("https://github.com/{}/issues/{number}", request.repo);
        state.issues.insert(
            (request.repo.to_owned(), number),
            FakeIssue {
                repo: request.repo.to_owned(),
                number,
                url: url.clone(),
                title: request.title.to_owned(),
                body: request.body.to_owned(),
                labels: request.labels.to_vec(),
                token_override: request.token_override.map(str::to_owned),
            },
        );
        Ok(PublishedItem { number, url })
    }

    fn update_issue(
        &self,
        request: &UpdateIssueRequest<'_>,
    ) -> Result<PublishedItem, PublishError> {
        let mut state = self.state.borrow_mut();
        state.mutations += 1;
        let issue = state
            .issues
            .get_mut(&(request.repo.to_owned(), request.number))
            .ok_or_else(|| PublishError::Backend(format!("missing issue #{}", request.number)))?;
        issue.title = request.title.to_owned();
        issue.body = request.body.to_owned();
        if !request.labels.is_empty() {
            issue.labels = request.labels.to_vec();
        }
        issue.token_override = request.token_override.map(str::to_owned);
        Ok(PublishedItem {
            number: issue.number,
            url: issue.url.clone(),
        })
    }
}

fn hex(ch: char, len: usize) -> String {
    std::iter::repeat_n(ch, len).collect()
}

fn valid_session_report() -> String {
    include_str!("../../../.github/SESSION_REPORT_TEMPLATE.md").to_owned()
}

fn sample_dockerfile_patch() -> Vec<u8> {
    r#"diff --git a/image/vllm/Dockerfile b/image/vllm/Dockerfile
index 1111111..2222222 100644
--- a/image/vllm/Dockerfile
+++ b/image/vllm/Dockerfile
@@ -1,3 +1,3 @@
 FROM ubuntu:24.04
-RUN apt-get install -y dbus=1.14.10-4ubuntu4.1
+RUN apt-get install -y dbus=1.14.10-4ubuntu4.2
 CMD ["vllm"]
"#
    .as_bytes()
    .to_vec()
}

fn sample_pr_unit() -> FixUnit {
    FixUnit {
        unit_id: "runtime-apt/vllm".into(),
        dedup_marker: dedup_marker("runtime-apt/vllm").unwrap(),
        images: vec!["vllm".into()],
        kind: FixKind::AptPin,
        action: ActionDecision::ProposePr,
        findings: vec![TriagedFinding {
            image: "vllm".into(),
            platforms: vec!["linux/amd64".into(), "linux/arm64".into()],
            advisory: "CVE-2026-143951".into(),
            severity: "High".into(),
            package: "dbus".into(),
            version: "1.14.10-4ubuntu4.1".into(),
            package_type: "deb".into(),
            fixed_versions: vec!["1.14.10-4ubuntu4.2".into()],
            waived: false,
        }],
        obsolete_ignore_rules: vec![IgnoreRuleRef {
            vulnerability: "CVE-2026-143951".into(),
            package: "dbus".into(),
            version: "1.14.10-4ubuntu4.1".into(),
        }],
        tracked: None,
    }
}

fn sample_fabric_unit(action: ActionDecision) -> FixUnit {
    FixUnit {
        unit_id: "upstream-fabric/openclaw".into(),
        dedup_marker: dedup_marker("upstream-fabric/openclaw").unwrap(),
        images: vec!["openclaw".into()],
        kind: FixKind::FabricRevision,
        action,
        findings: vec![TriagedFinding {
            image: "openclaw".into(),
            platforms: vec!["linux/amd64".into(), "linux/arm64".into()],
            advisory: "GHSA-9999-aaaa-bbbb".into(),
            severity: "Critical".into(),
            package: "fabric-openclaw-adapter".into(),
            version: "0.4.0".into(),
            package_type: "python".into(),
            fixed_versions: vec!["0.4.1".into()],
            waived: false,
        }],
        obsolete_ignore_rules: Vec::new(),
        tracked: None,
    }
}

fn sample_triage_plan(fix_units: Vec<FixUnit>) -> TriagePlan {
    TriagePlan {
        schema_version: SCHEMA_VERSION,
        stable_tag: "v0.1.0".into(),
        rc_tag: Some("v0.1.1-rc.5".into()),
        grype_db_built: "2026-12-11T06:24:32Z".into(),
        supported_images: vec!["vllm".into(), "openclaw".into()],
        fixed_in_rc: Vec::new(),
        fix_units,
        obsolete_ignore_rules: Vec::new(),
    }
}

fn sample_verified_fix(patch: &[u8]) -> VerifiedFix {
    VerifiedFix {
        schema_version: SCHEMA_VERSION,
        unit_id: "runtime-apt/vllm".into(),
        dedup_marker: dedup_marker("runtime-apt/vllm").unwrap(),
        base_commit: hex('c', 40),
        title: "chore(images): update vLLM Ubuntu dbus security pin".into(),
        summary: "Pin dbus to 1.14.10-4ubuntu4.2 in the vLLM image to resolve CVE-2026-143951."
            .into(),
        patch_sha256: sha256_hex(patch),
        affected_images: vec!["vllm".into()],
        verified_platforms: vec!["linux/amd64".into(), "linux/arm64".into()],
        resolved_advisories: vec!["CVE-2026-143951".into()],
        pruned_ignore_rules: vec![IgnoreRuleRef {
            vulnerability: "CVE-2026-143951".into(),
            package: "dbus".into(),
            version: "1.14.10-4ubuntu4.1".into(),
        }],
        session_report_markdown: valid_session_report(),
    }
}

#[test]
fn creates_draft_pr_with_template_body_dedup_marker_and_opening_session_report_comment() {
    let patch = sample_dockerfile_patch();
    let fix = sample_verified_fix(&patch);
    let request = PublishRequest {
        triage_plan: sample_triage_plan(vec![sample_pr_unit()]),
        prefetch_bundle: None,
        verified_fix: Some(fix.clone()),
        patch: Some(patch.clone()),
        open_work: OpenWorkSnapshot::default(),
        config: PublishConfig::default(),
    };

    let backend = FakeGitHubPublisher::new();
    let results = publish(&request, &backend).expect("draft PR creation must succeed");

    assert_eq!(results.len(), 1);
    assert_eq!(results[0].schema_version, SCHEMA_VERSION);
    assert_eq!(results[0].unit_id, "runtime-apt/vllm");
    assert_eq!(results[0].outcome, PublishOutcome::CreatedPr);
    assert_eq!(results[0].target_repo, CANONICAL_NEMOCLAW_REPO);
    assert_eq!(results[0].number, Some(1));
    assert_eq!(
        results[0].url.as_deref(),
        Some("https://github.com/NVIDIA/NemoClaw/pull/1")
    );

    let state = backend.state.borrow();
    assert_eq!(state.pushes.len(), 1);
    assert_eq!(state.pushes[0].repo, CANONICAL_NEMOCLAW_REPO);
    assert_eq!(state.pushes[0].base_commit, fix.base_commit);
    assert_eq!(state.pushes[0].commit_title, fix.title);
    assert_eq!(state.pushes[0].patch, patch);

    let pr = state
        .prs
        .get(&(CANONICAL_NEMOCLAW_REPO.to_owned(), 1))
        .expect("draft PR must be recorded");
    assert!(pr.draft, "published PR must be opened as a draft");
    assert_eq!(pr.base_branch, DEFAULT_BASE_BRANCH);
    assert_eq!(pr.title, fix.title);
    assert!(pr.body.contains("## Problem"));
    assert!(pr.body.contains("## Change"));
    assert_eq!(
        extract_dedup_markers(&pr.body),
        vec!["runtime-apt/vllm".to_owned()]
    );
    assert!(
        !pr.body.contains("<!-- agent-session-report:"),
        "PR description must keep the session report out"
    );
    assert_eq!(pr.comments.len(), 1);
    assert_eq!(pr.comments[0], fix.session_report_markdown);
}

#[test]
fn updates_existing_draft_pr_and_skips_non_draft_pr_without_clobbering_review() {
    let patch = sample_dockerfile_patch();
    let fix = sample_verified_fix(&patch);
    let marker = dedup_marker("runtime-apt/vllm").unwrap();

    // Case 1: existing open draft PR with opening report -> updates branch/body without duplicate comment.
    let draft_backend = FakeGitHubPublisher::new();
    draft_backend.seed_pr(FakePr {
        repo: CANONICAL_NEMOCLAW_REPO.to_owned(),
        number: 42,
        url: "https://github.com/NVIDIA/NemoClaw/pull/42".into(),
        base_branch: DEFAULT_BASE_BRANCH.into(),
        head_branch: "remediation/v1/existing-vllm".into(),
        title: "chore(images): old title".into(),
        body: format!("Old body\n{marker}"),
        draft: true,
        comments: vec![valid_session_report()],
    });

    let draft_request = PublishRequest {
        triage_plan: sample_triage_plan(vec![sample_pr_unit()]),
        prefetch_bundle: None,
        verified_fix: Some(fix.clone()),
        patch: Some(patch.clone()),
        open_work: draft_backend.snapshot(),
        config: PublishConfig::default(),
    };
    let draft_results = publish(&draft_request, &draft_backend).expect("draft update must succeed");
    assert_eq!(draft_results.len(), 1);
    assert_eq!(draft_results[0].outcome, PublishOutcome::UpdatedPr);
    assert_eq!(draft_results[0].number, Some(42));

    {
        let state = draft_backend.state.borrow();
        assert_eq!(state.prs.len(), 1, "must not open a duplicate PR");
        assert_eq!(state.pushes.len(), 1);
        assert_eq!(state.pushes[0].head_branch, "remediation/v1/existing-vllm");
        let pr = &state.prs[&(CANONICAL_NEMOCLAW_REPO.to_owned(), 42)];
        assert_eq!(pr.title, fix.title);
        assert_eq!(
            pr.comments.len(),
            1,
            "must reuse existing opening session report instead of duplicating it"
        );
    }

    // Case 2: existing open draft PR missing its opening report -> posts it once on update.
    let missing_comment_backend = FakeGitHubPublisher::new();
    missing_comment_backend.seed_pr(FakePr {
        repo: CANONICAL_NEMOCLAW_REPO.to_owned(),
        number: 43,
        url: "https://github.com/NVIDIA/NemoClaw/pull/43".into(),
        base_branch: DEFAULT_BASE_BRANCH.into(),
        head_branch: "remediation/v1/runtime-apt/vllm".into(),
        title: "chore(images): old title".into(),
        body: format!("Old body\n{marker}"),
        draft: true,
        comments: Vec::new(),
    });
    let updated_missing = publish(
        &PublishRequest {
            triage_plan: sample_triage_plan(vec![sample_pr_unit()]),
            prefetch_bundle: None,
            verified_fix: Some(fix.clone()),
            patch: Some(patch.clone()),
            open_work: missing_comment_backend.snapshot(),
            config: PublishConfig::default(),
        },
        &missing_comment_backend,
    )
    .expect("draft update with missing comment must succeed");
    assert_eq!(updated_missing[0].outcome, PublishOutcome::UpdatedPr);
    assert_eq!(
        missing_comment_backend.state.borrow().prs[&(CANONICAL_NEMOCLAW_REPO.to_owned(), 43)]
            .comments
            .len(),
        1,
        "missing opening report must be posted once"
    );

    // Case 3: existing open non-draft PR -> skip without touching GitHub.
    let review_backend = FakeGitHubPublisher::new();
    review_backend.seed_pr(FakePr {
        repo: CANONICAL_NEMOCLAW_REPO.to_owned(),
        number: 77,
        url: "https://github.com/NVIDIA/NemoClaw/pull/77".into(),
        base_branch: DEFAULT_BASE_BRANCH.into(),
        head_branch: "remediation/v1/in-review".into(),
        title: "chore(images): under human review".into(),
        body: format!("Human-edited PR body\n{marker}"),
        draft: false,
        comments: vec![valid_session_report()],
    });

    let review_request = PublishRequest {
        triage_plan: sample_triage_plan(vec![sample_pr_unit()]),
        prefetch_bundle: None,
        verified_fix: Some(fix),
        patch: Some(patch),
        open_work: review_backend.snapshot(),
        config: PublishConfig::default(),
    };
    let review_results = publish(&review_request, &review_backend).expect("skip must succeed");
    assert_eq!(review_results.len(), 1);
    assert_eq!(review_results[0].outcome, PublishOutcome::SkippedDuplicate);
    assert_eq!(review_results[0].number, Some(77));
    assert_eq!(
        review_backend.state.borrow().mutations,
        0,
        "non-draft PR under human review must never be mutated"
    );
}

#[test]
fn second_run_produces_zero_duplicate_prs_or_issues() {
    let patch = sample_dockerfile_patch();
    let fix = sample_verified_fix(&patch);
    let plan = sample_triage_plan(vec![
        sample_pr_unit(),
        sample_fabric_unit(ActionDecision::OpenUpstreamIssue),
    ]);
    let config = PublishConfig {
        fabric_issue_token: Some("ghs_fake_fabric_issue_token".into()),
        ..Default::default()
    };

    let backend = FakeGitHubPublisher::new();

    // First run against empty OpenWorkSnapshot: creates 1 draft PR + 1 Fabric issue.
    let first = publish(
        &PublishRequest {
            triage_plan: plan.clone(),
            prefetch_bundle: None,
            verified_fix: Some(fix.clone()),
            patch: Some(patch.clone()),
            open_work: backend.snapshot(),
            config: config.clone(),
        },
        &backend,
    )
    .expect("first publish run must succeed");
    assert_eq!(first.len(), 2);
    assert_eq!(first[0].outcome, PublishOutcome::CreatedPr);
    assert_eq!(first[1].outcome, PublishOutcome::CreatedIssue);

    // Second run with OpenWorkSnapshot populated from the first run: updates in place, 0 duplicates.
    let second = publish(
        &PublishRequest {
            triage_plan: plan,
            prefetch_bundle: None,
            verified_fix: Some(fix),
            patch: Some(patch),
            open_work: backend.snapshot(),
            config,
        },
        &backend,
    )
    .expect("second publish run must succeed");
    assert_eq!(second.len(), 2);
    assert_eq!(second[0].outcome, PublishOutcome::UpdatedPr);
    assert_eq!(second[0].number, first[0].number);
    assert_eq!(second[1].outcome, PublishOutcome::UpdatedIssue);
    assert_eq!(second[1].number, first[1].number);

    let state = backend.state.borrow();
    assert_eq!(state.prs.len(), 1, "zero duplicate PRs on second run");
    assert_eq!(state.issues.len(), 1, "zero duplicate issues on second run");
    assert_eq!(
        state.prs[&(CANONICAL_NEMOCLAW_REPO.to_owned(), 1)]
            .comments
            .len(),
        1,
        "zero duplicate opening session-report comments on second run"
    );
}

#[test]
fn rejects_patch_checksum_mismatch_before_mutating_github() {
    let patch = sample_dockerfile_patch();
    let fix = sample_verified_fix(&patch);
    let mut tampered = patch;
    tampered.extend_from_slice(b"# tampered\n");

    let backend = FakeGitHubPublisher::new();
    let err = publish(
        &PublishRequest {
            triage_plan: sample_triage_plan(vec![sample_pr_unit()]),
            prefetch_bundle: None,
            verified_fix: Some(fix),
            patch: Some(tampered),
            open_work: OpenWorkSnapshot::default(),
            config: PublishConfig::default(),
        },
        &backend,
    )
    .expect_err("patch checksum mismatch must fail");

    assert!(
        matches!(err, PublishError::PatchChecksumMismatch { .. }),
        "unexpected error: {err:?}"
    );
    assert_eq!(backend.state.borrow().mutations, 0);
}

#[test]
fn rejects_disallowed_patch_paths_binary_symlinks_and_accepts_every_allowlisted_surface() {
    let disallowed_patches = [
        (
            "rust source",
            "diff --git a/crates/nemoclaw-build/src/main.rs b/crates/nemoclaw-build/src/main.rs\n--- a/crates/nemoclaw-build/src/main.rs\n+++ b/crates/nemoclaw-build/src/main.rs\n@@ -1,1 +1,1 @@\n-fn main() {}\n+fn main() { let _ = 1; }\n",
        ),
        (
            "github workflow",
            "diff --git a/.github/workflows/release.yml b/.github/workflows/release.yml\n--- a/.github/workflows/release.yml\n+++ b/.github/workflows/release.yml\n@@ -1,1 +1,1 @@\n-name: release\n+name: pwned\n",
        ),
        (
            "python image script",
            "diff --git a/image/fabric/catalog.py b/image/fabric/catalog.py\n--- a/image/fabric/catalog.py\n+++ b/image/fabric/catalog.py\n@@ -1,1 +1,1 @@\n-pass\n+import os\n",
        ),
        (
            "nested notice outside image/*/NOTICE.md",
            "diff --git a/image/vllm/extra/NOTICE.md b/image/vllm/extra/NOTICE.md\n--- a/image/vllm/extra/NOTICE.md\n+++ b/image/vllm/extra/NOTICE.md\n@@ -1,1 +1,1 @@\n-a\n+b\n",
        ),
        (
            "path traversal",
            "diff --git a/docs/../Cargo.toml b/docs/../Cargo.toml\n--- a/docs/../Cargo.toml\n+++ b/docs/../Cargo.toml\n@@ -1,1 +1,1 @@\n-a\n+b\n",
        ),
    ];

    for (label, diff) in disallowed_patches {
        let patch = diff.as_bytes().to_vec();
        let fix = sample_verified_fix(&patch);
        let backend = FakeGitHubPublisher::new();
        let err = publish(
            &PublishRequest {
                triage_plan: sample_triage_plan(vec![sample_pr_unit()]),
                prefetch_bundle: None,
                verified_fix: Some(fix),
                patch: Some(patch),
                open_work: OpenWorkSnapshot::default(),
                config: PublishConfig::default(),
            },
            &backend,
        )
        .expect_err(&format!("{label} patch must be rejected"));
        assert!(
            matches!(err, PublishError::DisallowedPatchPath { .. }),
            "expected DisallowedPatchPath for {label}, got {err:?}"
        );
        assert_eq!(backend.state.borrow().mutations, 0);
    }

    // Binary patches must be rejected.
    let binary_patch =
        b"diff --git a/docs/blob.bin b/docs/blob.bin\nGIT binary patch\nliteral 0\nHcmV?d00001\n\n"
            .to_vec();
    let binary_fix = sample_verified_fix(&binary_patch);
    let backend = FakeGitHubPublisher::new();
    let err = publish(
        &PublishRequest {
            triage_plan: sample_triage_plan(vec![sample_pr_unit()]),
            prefetch_bundle: None,
            verified_fix: Some(binary_fix),
            patch: Some(binary_patch),
            open_work: OpenWorkSnapshot::default(),
            config: PublishConfig::default(),
        },
        &backend,
    )
    .expect_err("binary patch must be rejected");
    assert!(matches!(err, PublishError::BinaryPatchNotAllowed));
    assert_eq!(backend.state.borrow().mutations, 0);

    // Symlink patches must be rejected.
    let symlink_patch = b"diff --git a/docs/link.md b/docs/link.md\nnew file mode 120000\n--- /dev/null\n+++ b/docs/link.md\n@@ -0,0 +1 @@\n+/etc/passwd\n".to_vec();
    let symlink_fix = sample_verified_fix(&symlink_patch);
    let err = publish(
        &PublishRequest {
            triage_plan: sample_triage_plan(vec![sample_pr_unit()]),
            prefetch_bundle: None,
            verified_fix: Some(symlink_fix),
            patch: Some(symlink_patch),
            open_work: OpenWorkSnapshot::default(),
            config: PublishConfig::default(),
        },
        &backend,
    )
    .expect_err("symlink patch must be rejected");
    assert!(matches!(err, PublishError::SymlinkPatchNotAllowed { .. }));
    assert_eq!(backend.state.borrow().mutations, 0);

    // All six allowlisted surfaces together must pass.
    let allowed_diff = concat!(
        "diff --git a/image/vllm/Dockerfile b/image/vllm/Dockerfile\n",
        "--- a/image/vllm/Dockerfile\n",
        "+++ b/image/vllm/Dockerfile\n",
        "@@ -1,1 +1,1 @@\n-a\n+b\n",
        "diff --git a/versions.json b/versions.json\n",
        "--- a/versions.json\n",
        "+++ b/versions.json\n",
        "@@ -1,1 +1,1 @@\n-a\n+b\n",
        "diff --git a/image/vllm/NOTICE.md b/image/vllm/NOTICE.md\n",
        "--- a/image/vllm/NOTICE.md\n",
        "+++ b/image/vllm/NOTICE.md\n",
        "@@ -1,1 +1,1 @@\n-a\n+b\n",
        "diff --git a/.github/security/grype-ignore.yaml b/.github/security/grype-ignore.yaml\n",
        "--- a/.github/security/grype-ignore.yaml\n",
        "+++ b/.github/security/grype-ignore.yaml\n",
        "@@ -1,1 +1,1 @@\n-a\n+b\n",
        "diff --git a/docs/security/pins.md b/docs/security/pins.md\n",
        "--- a/docs/security/pins.md\n",
        "+++ b/docs/security/pins.md\n",
        "@@ -1,1 +1,1 @@\n-a\n+b\n",
        "diff --git a/internal-docs/contributing/releases.md b/internal-docs/contributing/releases.md\n",
        "--- a/internal-docs/contributing/releases.md\n",
        "+++ b/internal-docs/contributing/releases.md\n",
        "@@ -1,1 +1,1 @@\n-a\n+b\n",
    )
    .as_bytes()
    .to_vec();
    let fix = sample_verified_fix(&allowed_diff);
    let backend = FakeGitHubPublisher::new();
    let results = publish(
        &PublishRequest {
            triage_plan: sample_triage_plan(vec![sample_pr_unit()]),
            prefetch_bundle: None,
            verified_fix: Some(fix),
            patch: Some(allowed_diff),
            open_work: OpenWorkSnapshot::default(),
            config: PublishConfig::default(),
        },
        &backend,
    )
    .expect("patch touching only allowlisted paths must succeed");
    assert_eq!(results[0].outcome, PublishOutcome::CreatedPr);
}

#[test]
fn refuses_fork_target_repository_and_malformed_session_report() {
    let patch = sample_dockerfile_patch();
    let fix = sample_verified_fix(&patch);
    let backend = FakeGitHubPublisher::new();
    let err = publish(
        &PublishRequest {
            triage_plan: sample_triage_plan(vec![sample_pr_unit()]),
            prefetch_bundle: None,
            verified_fix: Some(fix.clone()),
            patch: Some(patch.clone()),
            open_work: OpenWorkSnapshot::default(),
            config: PublishConfig {
                repo: "someone-else/NemoClaw".into(),
                ..Default::default()
            },
        },
        &backend,
    )
    .expect_err("fork target repository must be refused");
    assert!(
        matches!(err, PublishError::ForkRepositoryRefused { .. }),
        "unexpected error: {err:?}"
    );
    assert_eq!(backend.state.borrow().mutations, 0);

    // Uncollapsed session report (<details open>) must be rejected before mutating GitHub.
    let mut bad_fix = fix;
    bad_fix.session_report_markdown = bad_fix
        .session_report_markdown
        .replace("<details>", "<details open>");
    let err = publish(
        &PublishRequest {
            triage_plan: sample_triage_plan(vec![sample_pr_unit()]),
            prefetch_bundle: None,
            verified_fix: Some(bad_fix),
            patch: Some(patch),
            open_work: OpenWorkSnapshot::default(),
            config: PublishConfig::default(),
        },
        &backend,
    )
    .expect_err("uncollapsed session report must fail validation");
    assert!(
        matches!(err, PublishError::InvalidSessionReport { .. }),
        "unexpected error: {err:?}"
    );
    assert_eq!(backend.state.borrow().mutations, 0);
}

#[test]
fn routes_upstream_fabric_issue_by_token_presence_and_falls_back_to_v1_labeled_nemoclaw_issue() {
    let unit = sample_fabric_unit(ActionDecision::ProposePr);
    let plan = sample_triage_plan(vec![unit.clone()]);
    let bundle = PrefetchBundle {
        schema_version: SCHEMA_VERSION,
        triage_sha256: hex('a', 64),
        candidates: vec![CandidateFix {
            unit_id: unit.unit_id.clone(),
            ownership: Ownership::UpstreamFabricIssue,
            apt_pins: Vec::new(),
            image_digests: Vec::new(),
            fabric_revision: None,
            retained_sources: Vec::new(),
            block_reason: Some("adapter dependency pinned inside NeMo-Fabric".into()),
        }],
    };

    // With NEMO_FABRIC_ISSUE_TOKEN present -> opens/updates in NVIDIA/NeMo-Fabric.
    let with_token_backend = FakeGitHubPublisher::new();
    let results = publish(
        &PublishRequest {
            triage_plan: plan.clone(),
            prefetch_bundle: Some(bundle.clone()),
            verified_fix: None,
            patch: None,
            open_work: OpenWorkSnapshot::default(),
            config: PublishConfig {
                fabric_issue_token: Some("ghp_fabric_issue_scope".into()),
                ..Default::default()
            },
        },
        &with_token_backend,
    )
    .expect("Fabric issue creation with token must succeed");
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].outcome, PublishOutcome::CreatedIssue);
    assert_eq!(results[0].target_repo, DEFAULT_FABRIC_REPO);
    {
        let state = with_token_backend.state.borrow();
        let issue = &state.issues[&(DEFAULT_FABRIC_REPO.to_owned(), 1)];
        assert_eq!(
            issue.token_override.as_deref(),
            Some("ghp_fabric_issue_scope")
        );
        assert_eq!(
            extract_dedup_markers(&issue.body),
            vec!["upstream-fabric/openclaw".to_owned()]
        );
    }

    // Without NEMO_FABRIC_ISSUE_TOKEN when upstream Fabric issue already exists -> SkippedDuplicate.
    let already_upstream = publish(
        &PublishRequest {
            triage_plan: plan.clone(),
            prefetch_bundle: Some(bundle.clone()),
            verified_fix: None,
            patch: None,
            open_work: with_token_backend.snapshot(),
            config: PublishConfig {
                fabric_issue_token: None,
                ..Default::default()
            },
        },
        &with_token_backend,
    )
    .expect("existing upstream Fabric issue must skip duplicate fallback");
    assert_eq!(already_upstream.len(), 1);
    assert_eq!(
        already_upstream[0].outcome,
        PublishOutcome::SkippedDuplicate
    );
    assert_eq!(already_upstream[0].target_repo, DEFAULT_FABRIC_REPO);
    assert_eq!(already_upstream[0].number, Some(1));

    // Without NEMO_FABRIC_ISSUE_TOKEN and no upstream issue -> opens v1-labeled fallback issue in NVIDIA/NemoClaw.
    let fallback_backend = FakeGitHubPublisher::new();
    let fallback_results = publish(
        &PublishRequest {
            triage_plan: plan.clone(),
            prefetch_bundle: Some(bundle.clone()),
            verified_fix: None,
            patch: None,
            open_work: OpenWorkSnapshot::default(),
            config: PublishConfig {
                fabric_issue_token: None,
                ..Default::default()
            },
        },
        &fallback_backend,
    )
    .expect("fallback NemoClaw issue creation must succeed");
    assert_eq!(fallback_results.len(), 1);
    assert_eq!(fallback_results[0].outcome, PublishOutcome::CreatedIssue);
    assert_eq!(fallback_results[0].target_repo, CANONICAL_NEMOCLAW_REPO);
    {
        let state = fallback_backend.state.borrow();
        let issue = &state.issues[&(CANONICAL_NEMOCLAW_REPO.to_owned(), 1)];
        assert!(issue.labels.iter().any(|label| label == "v1"));
        assert!(issue.body.contains("NEMO_FABRIC_ISSUE_TOKEN"));
        assert_eq!(
            extract_dedup_markers(&issue.body),
            vec!["upstream-fabric/openclaw".to_owned()]
        );
        assert!(issue.token_override.is_none());
    }

    // Second fallback run updates the same NemoClaw issue instead of creating a duplicate.
    let fallback_second = publish(
        &PublishRequest {
            triage_plan: plan,
            prefetch_bundle: Some(bundle),
            verified_fix: None,
            patch: None,
            open_work: fallback_backend.snapshot(),
            config: PublishConfig {
                fabric_issue_token: Some("   ".into()),
                ..Default::default()
            },
        },
        &fallback_backend,
    )
    .expect("second fallback run must update existing issue");
    assert_eq!(fallback_second[0].outcome, PublishOutcome::UpdatedIssue);
    assert_eq!(fallback_second[0].number, Some(1));
    assert_eq!(fallback_backend.state.borrow().issues.len(), 1);
}

#[test]
fn dry_run_and_cli_subcommand_emit_publish_results_without_mutating_github() {
    let patch = sample_dockerfile_patch();
    let fix = sample_verified_fix(&patch);
    let plan = sample_triage_plan(vec![
        sample_pr_unit(),
        sample_fabric_unit(ActionDecision::OpenUpstreamIssue),
    ]);

    let backend = FakeGitHubPublisher::new();
    let dry_results = publish(
        &PublishRequest {
            triage_plan: plan.clone(),
            prefetch_bundle: None,
            verified_fix: Some(fix.clone()),
            patch: Some(patch.clone()),
            open_work: OpenWorkSnapshot::default(),
            config: PublishConfig {
                dry_run: true,
                ..Default::default()
            },
        },
        &backend,
    )
    .expect("dry-run must succeed");
    assert_eq!(dry_results.len(), 2);
    assert!(
        dry_results
            .iter()
            .all(|result| result.outcome == PublishOutcome::DryRun)
    );
    assert_eq!(backend.state.borrow().mutations, 0);

    // Exercise the real compiled binary in --dry-run mode with --output.
    let dir = tempfile::tempdir().unwrap();
    let triage_path = dir.path().join("triage-plan.json");
    let fix_path = dir.path().join("verified-fix.json");
    let patch_path = dir.path().join("fix.patch");
    let open_work_path = dir.path().join("open-work.json");
    let output_path = dir.path().join("publish-results.json");

    fs::write(&triage_path, serde_json::to_vec_pretty(&plan).unwrap()).unwrap();
    fs::write(&fix_path, serde_json::to_vec_pretty(&fix).unwrap()).unwrap();
    fs::write(&patch_path, &patch).unwrap();
    fs::write(
        &open_work_path,
        serde_json::to_vec_pretty(&OpenWorkSnapshot::default()).unwrap(),
    )
    .unwrap();

    let output = Command::new(env!("CARGO_BIN_EXE_nemoclaw-build"))
        .arg("release-publish")
        .arg("--triage-plan")
        .arg(&triage_path)
        .arg("--verified-fix")
        .arg(&fix_path)
        .arg("--patch")
        .arg(&patch_path)
        .arg("--open-work")
        .arg(&open_work_path)
        .arg("--dry-run")
        .arg("--output")
        .arg(&output_path)
        .env_remove("NEMO_FABRIC_ISSUE_TOKEN")
        .output()
        .expect("execute nemoclaw-build release-publish");

    assert!(
        output.status.success(),
        "CLI dry-run failed: stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout_results: Vec<PublishResult> =
        serde_json::from_slice(&output.stdout).expect("stdout must be Vec<PublishResult> JSON");
    let file_results: Vec<PublishResult> = serde_json::from_slice(&fs::read(&output_path).unwrap())
        .expect("output file must be Vec<PublishResult> JSON");
    assert_eq!(stdout_results, file_results);
    assert_eq!(stdout_results.len(), 2);
    assert_eq!(stdout_results[0].outcome, PublishOutcome::DryRun);
    assert_eq!(stdout_results[0].target_repo, CANONICAL_NEMOCLAW_REPO);
    assert_eq!(stdout_results[1].outcome, PublishOutcome::DryRun);
    assert_eq!(stdout_results[1].target_repo, CANONICAL_NEMOCLAW_REPO);

    // CLI rejects fork target repository even in --dry-run mode.
    let fork_output = Command::new(env!("CARGO_BIN_EXE_nemoclaw-build"))
        .arg("release-publish")
        .arg("--triage-plan")
        .arg(&triage_path)
        .arg("--verified-fix")
        .arg(&fix_path)
        .arg("--patch")
        .arg(&patch_path)
        .arg("--open-work")
        .arg(&open_work_path)
        .args(["--repo", "contributor/NemoClaw", "--dry-run"])
        .output()
        .expect("execute fork rejection test");
    assert!(!fork_output.status.success(), "CLI must reject fork --repo");
}

#[test]
fn updates_seeded_upstream_fabric_issue_and_rejects_invalid_pr_metadata_or_renames() {
    // UpdateUpstreamIssue updates an existing seeded Fabric issue in place.
    let marker = dedup_marker("upstream-fabric/openclaw").unwrap();
    let backend = FakeGitHubPublisher::new();
    backend.seed_issue(FakeIssue {
        repo: DEFAULT_FABRIC_REPO.to_owned(),
        number: 99,
        url: format!("https://github.com/{DEFAULT_FABRIC_REPO}/issues/99"),
        title: "old title".into(),
        body: format!("Old details\n{marker}"),
        labels: Vec::new(),
        token_override: None,
    });
    let results = publish(
        &PublishRequest {
            triage_plan: sample_triage_plan(vec![sample_fabric_unit(
                ActionDecision::UpdateUpstreamIssue,
            )]),
            prefetch_bundle: None,
            verified_fix: None,
            patch: None,
            open_work: backend.snapshot(),
            config: PublishConfig {
                fabric_issue_token: Some("ghs_fabric_update_token".into()),
                ..Default::default()
            },
        },
        &backend,
    )
    .expect("UpdateUpstreamIssue must update the existing Fabric issue");
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].outcome, PublishOutcome::UpdatedIssue);
    assert_eq!(results[0].target_repo, DEFAULT_FABRIC_REPO);
    assert_eq!(results[0].number, Some(99));
    assert_eq!(backend.state.borrow().issues.len(), 1);

    // Rename smuggling into a disallowed path must be rejected.
    let rename_patch = b"diff --git a/docs/ok.md b/.github/workflows/evil.yml\nrename from docs/ok.md\nrename to .github/workflows/evil.yml\n".to_vec();
    let rename_fix = sample_verified_fix(&rename_patch);
    let clean_backend = FakeGitHubPublisher::new();
    let err = publish(
        &PublishRequest {
            triage_plan: sample_triage_plan(vec![sample_pr_unit()]),
            prefetch_bundle: None,
            verified_fix: Some(rename_fix),
            patch: Some(rename_patch),
            open_work: OpenWorkSnapshot::default(),
            config: PublishConfig::default(),
        },
        &clean_backend,
    )
    .expect_err("rename into disallowed path must fail");
    assert!(matches!(err, PublishError::DisallowedPatchPath { .. }));
    assert_eq!(clean_backend.state.borrow().mutations, 0);

    // Non-Conventional Commit title must be rejected.
    let patch = sample_dockerfile_patch();
    let mut bad_title_fix = sample_verified_fix(&patch);
    bad_title_fix.title = "Update vllm dbus pin".into();
    let err = publish(
        &PublishRequest {
            triage_plan: sample_triage_plan(vec![sample_pr_unit()]),
            prefetch_bundle: None,
            verified_fix: Some(bad_title_fix),
            patch: Some(patch.clone()),
            open_work: OpenWorkSnapshot::default(),
            config: PublishConfig::default(),
        },
        &clean_backend,
    )
    .expect_err("non-Conventional Commit title must fail");
    assert!(matches!(err, PublishError::InvalidPrTitle { .. }));

    // Embedding a session report inside PR summary must be rejected.
    let mut embedded_report_fix = sample_verified_fix(&patch);
    embedded_report_fix.summary =
        "Fix\n<!-- agent-session-report:v1 -->\n<!-- /agent-session-report -->".into();
    let err = publish(
        &PublishRequest {
            triage_plan: sample_triage_plan(vec![sample_pr_unit()]),
            prefetch_bundle: None,
            verified_fix: Some(embedded_report_fix),
            patch: Some(patch),
            open_work: OpenWorkSnapshot::default(),
            config: PublishConfig::default(),
        },
        &clean_backend,
    )
    .expect_err("session report embedded in PR body must fail");
    assert!(matches!(err, PublishError::SessionReportInPrBody));
    assert_eq!(clean_backend.state.borrow().mutations, 0);
}

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Isolated publishing stage (Phase 4) for automated v1 image vulnerability remediation (#15270).
//!
//! Validates verified fix artifacts and patches without executing candidate code, deduplicates
//! against open PRs and issues via deterministic HTML comment markers, and routes upstream
//! Fabric work to `NVIDIA/NeMo-Fabric` or a `v1`-labeled fallback issue in `NVIDIA/NemoClaw`.

use crate::release_remediation::contract::{
    ActionDecision, CandidateFix, ContractError, FixUnit, OpenWorkEntry, OpenWorkSnapshot,
    Ownership, PrefetchBundle, PublishOutcome, PublishResult, SCHEMA_VERSION, TriagePlan,
    VerifiedFix, extract_dedup_markers,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Write as _,
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

/// Canonical target repository for NemoClaw remediation PRs and fallback issues.
pub const CANONICAL_NEMOCLAW_REPO: &str = "NVIDIA/NemoClaw";

/// Default upstream repository for NeMo-Fabric handoff issues.
pub const DEFAULT_FABRIC_REPO: &str = "NVIDIA/NeMo-Fabric";

/// Default base branch for automated v1 remediation PRs.
pub const DEFAULT_BASE_BRANCH: &str = "v1";

/// Environment variable providing an issue-scoped token for `NVIDIA/NeMo-Fabric`.
pub const FABRIC_ISSUE_TOKEN_ENV: &str = "NEMO_FABRIC_ISSUE_TOKEN";

const SESSION_REPORT_START: &str = "<!-- agent-session-report:v1 -->";
const SESSION_REPORT_END: &str = "<!-- /agent-session-report -->";
const SESSION_REPORT_OPENING_SUMMARY: &str = "<summary>Authoring session — opening</summary>";
const SESSION_REPORT_OPENING_TITLE: &str = "Authoring session — opening";

#[derive(Debug, thiserror::Error)]
pub enum PublishError {
    #[error(transparent)]
    Contract(#[from] ContractError),
    #[error("refusing to publish to {repo:?}; target repository must be {CANONICAL_NEMOCLAW_REPO}")]
    ForkRepositoryRefused { repo: String },
    #[error("invalid target repository slug {repo:?}")]
    InvalidRepository { repo: String },
    #[error("{0}")]
    MissingPairedFlag(&'static str),
    #[error("verified fix unit {unit_id:?} was not found in the triage plan")]
    UnknownFixUnit { unit_id: String },
    #[error("patch SHA-256 mismatch: expected {expected}, actual {actual}")]
    PatchChecksumMismatch { expected: String, actual: String },
    #[error("patch touches no files")]
    EmptyPatch,
    #[error("binary patches are not allowed in automated remediation")]
    BinaryPatchNotAllowed,
    #[error("symlink changes are not allowed in automated remediation: {path}")]
    SymlinkPatchNotAllowed { path: String },
    #[error("malformed unified diff patch: {reason}")]
    MalformedPatch { reason: String },
    #[error("patch touches disallowed path {path:?}")]
    DisallowedPatchPath { path: String },
    #[error("invalid opening session report: {reason}")]
    InvalidSessionReport { reason: &'static str },
    #[error("invalid pull request title {title:?}: {reason}")]
    InvalidPrTitle { title: String, reason: &'static str },
    #[error("PR summary must not embed an agent session report")]
    SessionReportInPrBody,
    #[error("GitHub publish backend failed: {0}")]
    Backend(String),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

/// Configuration for isolated remediation publishing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublishConfig {
    pub repo: String,
    pub fabric_repo: String,
    pub base_branch: String,
    pub fabric_issue_token: Option<String>,
    pub dry_run: bool,
}

impl Default for PublishConfig {
    fn default() -> Self {
        Self {
            repo: CANONICAL_NEMOCLAW_REPO.to_owned(),
            fabric_repo: DEFAULT_FABRIC_REPO.to_owned(),
            base_branch: DEFAULT_BASE_BRANCH.to_owned(),
            fabric_issue_token: None,
            dry_run: false,
        }
    }
}

impl PublishConfig {
    /// Returns the trimmed Fabric issue token when non-empty.
    pub fn fabric_issue_token(&self) -> Option<&str> {
        self.fabric_issue_token
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
    }
}

/// All validated inputs for one isolated publish run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublishRequest {
    pub triage_plan: TriagePlan,
    pub prefetch_bundle: Option<PrefetchBundle>,
    pub verified_fix: Option<VerifiedFix>,
    pub patch: Option<Vec<u8>>,
    pub open_work: OpenWorkSnapshot,
    pub config: PublishConfig,
}

/// Pure planned GitHub action emitted before touching any external system.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlannedAction {
    CreateDraftPr {
        unit_id: String,
        repo: String,
        base_branch: String,
        head_branch: String,
        base_commit: String,
        title: String,
        body: String,
        patch: Vec<u8>,
        session_report_markdown: String,
    },
    UpdateDraftPr {
        unit_id: String,
        repo: String,
        number: u64,
        url: String,
        head_branch: String,
        base_commit: String,
        title: String,
        body: String,
        patch: Vec<u8>,
        session_report_markdown: String,
    },
    CreateIssue {
        unit_id: String,
        repo: String,
        title: String,
        body: String,
        labels: Vec<String>,
    },
    UpdateIssue {
        unit_id: String,
        repo: String,
        number: u64,
        url: String,
        title: String,
        body: String,
        labels: Vec<String>,
    },
    SkipDuplicate {
        unit_id: String,
        repo: String,
        number: u64,
        url: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublishedItem {
    pub number: u64,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushPatchBranchRequest<'a> {
    pub repo: &'a str,
    pub base_commit: &'a str,
    pub head_branch: &'a str,
    pub commit_title: &'a str,
    pub patch: &'a [u8],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateDraftPrRequest<'a> {
    pub repo: &'a str,
    pub base_branch: &'a str,
    pub head_branch: &'a str,
    pub title: &'a str,
    pub body: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdatePrRequest<'a> {
    pub repo: &'a str,
    pub number: u64,
    pub title: &'a str,
    pub body: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateIssueRequest<'a> {
    pub repo: &'a str,
    pub title: &'a str,
    pub body: &'a str,
    pub labels: &'a [String],
    pub token_override: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateIssueRequest<'a> {
    pub repo: &'a str,
    pub number: u64,
    pub title: &'a str,
    pub body: &'a str,
    pub labels: &'a [String],
    pub token_override: Option<&'a str>,
}

/// Injectable GitHub API and Git branch publishing backend.
pub trait GitHubPublisher {
    fn push_patch_branch(&self, request: &PushPatchBranchRequest<'_>) -> Result<(), PublishError>;

    fn create_draft_pr(
        &self,
        request: &CreateDraftPrRequest<'_>,
    ) -> Result<PublishedItem, PublishError>;

    fn update_pr(&self, request: &UpdatePrRequest<'_>) -> Result<PublishedItem, PublishError>;

    fn list_pr_comments(&self, repo: &str, number: u64) -> Result<Vec<String>, PublishError>;

    fn post_pr_comment(&self, repo: &str, number: u64, body: &str) -> Result<(), PublishError>;

    fn create_issue(&self, request: &CreateIssueRequest<'_>)
    -> Result<PublishedItem, PublishError>;

    fn update_issue(&self, request: &UpdateIssueRequest<'_>)
    -> Result<PublishedItem, PublishError>;
}

/// Production GitHub publisher backed by `git` (with hooks disabled) and the `gh` CLI.
#[derive(Debug, Clone)]
pub struct GhCliPublisher {
    repo_root: PathBuf,
}

impl GhCliPublisher {
    pub fn new(repo_root: impl Into<PathBuf>) -> Self {
        Self {
            repo_root: repo_root.into(),
        }
    }

    pub fn repo_root(&self) -> &Path {
        &self.repo_root
    }

    fn git_isolated(dir: &Path) -> Command {
        let mut command = Command::new("git");
        command
            .current_dir(dir)
            // Never run repository hooks or fsmonitor helpers from candidate data.
            .args([
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.autocrlf=false",
                "-c",
                "commit.gpgsign=false",
            ])
            .stdin(Stdio::null());
        command
    }

    fn run_command(command: &mut Command, context: &str) -> Result<String, PublishError> {
        let output = command.output()?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(PublishError::Backend(format!(
                "{context} failed with status {}: {}",
                output.status,
                stderr.trim()
            )));
        }
        String::from_utf8(output.stdout)
            .map_err(|_| PublishError::Backend(format!("{context} produced non-UTF-8 output")))
    }

    fn gh_api_json(
        endpoint: &str,
        method: &str,
        payload: Option<&Value>,
        extra_args: &[&str],
        token_override: Option<&str>,
    ) -> Result<Value, PublishError> {
        let mut command = Command::new("gh");
        command.arg("api").args(extra_args).arg(endpoint);
        if !method.is_empty() {
            command.args(["--method", method]);
        }
        let body_file = if let Some(payload) = payload {
            let file = tempfile::NamedTempFile::new()?;
            fs::write(file.path(), serde_json::to_vec(payload)?)?;
            command.arg("--input").arg(file.path());
            Some(file)
        } else {
            None
        };
        if let Some(token) = token_override {
            command.env("GH_TOKEN", token);
        }
        command.stdin(Stdio::null());
        let text = Self::run_command(&mut command, &format!("gh api {endpoint}"))?;
        drop(body_file);
        serde_json::from_str(&text).map_err(|err| {
            PublishError::Backend(format!("gh api {endpoint} returned bad JSON: {err}"))
        })
    }

    fn parse_published_item(value: &Value, context: &str) -> Result<PublishedItem, PublishError> {
        let number = value
            .get("number")
            .and_then(Value::as_u64)
            .ok_or_else(|| PublishError::Backend(format!("{context} missing number")))?;
        let url = value
            .get("html_url")
            .and_then(Value::as_str)
            .ok_or_else(|| PublishError::Backend(format!("{context} missing html_url")))?
            .to_owned();
        Ok(PublishedItem { number, url })
    }

    fn verified_origin_url(&self, expected_repo: &str) -> Result<String, PublishError> {
        let mut command = Self::git_isolated(&self.repo_root);
        command.args(["remote", "get-url", "origin"]);
        let remote = Self::run_command(&mut command, "git remote get-url origin")?
            .trim()
            .to_owned();
        if !remote_matches_repo(&remote, expected_repo) {
            return Err(PublishError::ForkRepositoryRefused { repo: remote });
        }
        Ok(remote)
    }
}

fn remote_matches_repo(remote_url: &str, expected_repo: &str) -> bool {
    let trimmed = remote_url.trim().trim_end_matches(".git");
    if trimmed == format!("https://github.com/{expected_repo}")
        || trimmed == format!("git@github.com:{expected_repo}")
        || trimmed == format!("ssh://git@github.com/{expected_repo}")
    {
        return true;
    }
    if let Some(after_scheme) = trimmed.strip_prefix("https://")
        && let Some((userinfo, path)) = after_scheme.split_once("@github.com/")
    {
        return !userinfo.is_empty() && !userinfo.contains('/') && path == expected_repo;
    }
    false
}

fn commit_identity(repo_root: &Path) -> (String, String) {
    let git_config = |key: &str| {
        Command::new("git")
            .current_dir(repo_root)
            .args(["config", "--get", key])
            .stdin(Stdio::null())
            .output()
            .ok()
            .filter(|out| out.status.success())
            .and_then(|out| String::from_utf8(out.stdout).ok())
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
    };
    let name = std::env::var("GIT_AUTHOR_NAME")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .or_else(|| git_config("user.name"))
        .unwrap_or_else(|| "github-actions[bot]".to_owned());
    let email = std::env::var("GIT_AUTHOR_EMAIL")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .or_else(|| git_config("user.email"))
        .unwrap_or_else(|| "41898282+github-actions[bot]@users.noreply.github.com".to_owned());
    (name, email)
}

impl GitHubPublisher for GhCliPublisher {
    fn push_patch_branch(&self, request: &PushPatchBranchRequest<'_>) -> Result<(), PublishError> {
        validate_nemoclaw_repo(request.repo)?;
        let origin_url = self.verified_origin_url(request.repo)?;

        // Prepare an isolated scratch repository so candidate patch data never
        // touches the caller's working tree or executes repository hooks.
        let scratch = tempfile::tempdir()?;
        let work = scratch.path().join("repo");
        fs::create_dir_all(&work)?;
        let patch_file = scratch.path().join("fix.patch");
        fs::write(&patch_file, request.patch)?;

        Self::run_command(
            Self::git_isolated(&work).args(["init", "-q"]),
            "git init scratch repo",
        )?;
        Self::run_command(
            Self::git_isolated(&work).args(["remote", "add", "origin", &origin_url]),
            "git remote add origin",
        )?;

        // Fetch base_commit from the local checkout when available, otherwise from origin.
        let local_fetch = Self::git_isolated(&work)
            .args([
                "fetch",
                "--no-tags",
                "--depth=1",
                &self.repo_root.to_string_lossy(),
                request.base_commit,
            ])
            .output()?;
        if !local_fetch.status.success() {
            Self::run_command(
                Self::git_isolated(&work).args([
                    "fetch",
                    "--no-tags",
                    "--depth=1",
                    "origin",
                    request.base_commit,
                ]),
                "git fetch base commit",
            )?;
        }

        Self::run_command(
            Self::git_isolated(&work).args(["checkout", "--detach", "FETCH_HEAD"]),
            "git checkout base commit",
        )?;
        Self::run_command(
            Self::git_isolated(&work)
                .args(["apply", "--index"])
                .arg(&patch_file),
            "git apply verified patch",
        )?;
        let new_tree = Self::run_command(
            Self::git_isolated(&work).args(["write-tree"]),
            "git write-tree",
        )?
        .trim()
        .to_owned();

        let refspec_head = format!("refs/heads/{}", request.head_branch);
        let remote_listing = Self::run_command(
            Self::git_isolated(&work).args(["ls-remote", "--heads", "origin", &refspec_head]),
            "git ls-remote head branch",
        )?;

        let parent_commit = if let Some(remote_sha) = remote_listing
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().next())
            .filter(|sha| !sha.is_empty())
        {
            Self::run_command(
                Self::git_isolated(&work).args([
                    "fetch",
                    "--no-tags",
                    "--depth=1",
                    "origin",
                    remote_sha,
                ]),
                "git fetch existing draft PR branch",
            )?;
            let existing_tree = Self::run_command(
                Self::git_isolated(&work).args(["rev-parse", &format!("{remote_sha}^{{tree}}")]),
                "git rev-parse existing tree",
            )?
            .trim()
            .to_owned();
            if existing_tree == new_tree {
                return Ok(());
            }
            remote_sha.to_owned()
        } else {
            request.base_commit.to_owned()
        };

        let (author_name, author_email) = commit_identity(&self.repo_root);
        let commit_message = format!(
            "{}\n\nSigned-off-by: {author_name} <{author_email}>",
            request.commit_title
        );
        let commit_sha = Self::run_command(
            Self::git_isolated(&work)
                .env("GIT_AUTHOR_NAME", &author_name)
                .env("GIT_AUTHOR_EMAIL", &author_email)
                .env("GIT_COMMITTER_NAME", &author_name)
                .env("GIT_COMMITTER_EMAIL", &author_email)
                .args([
                    "commit-tree",
                    &new_tree,
                    "-p",
                    &parent_commit,
                    "-m",
                    &commit_message,
                ]),
            "git commit-tree",
        )?
        .trim()
        .to_owned();

        Self::run_command(
            Self::git_isolated(&work).args([
                "push",
                "origin",
                &format!("{commit_sha}:{refspec_head}"),
            ]),
            "git push remediation branch",
        )?;
        Ok(())
    }

    fn create_draft_pr(
        &self,
        request: &CreateDraftPrRequest<'_>,
    ) -> Result<PublishedItem, PublishError> {
        validate_nemoclaw_repo(request.repo)?;
        let payload = json!({
            "title": request.title,
            "body": request.body,
            "head": request.head_branch,
            "base": request.base_branch,
            "draft": true,
        });
        let value = Self::gh_api_json(
            &format!("repos/{}/pulls", request.repo),
            "POST",
            Some(&payload),
            &[],
            None,
        )?;
        Self::parse_published_item(&value, "create draft PR")
    }

    fn update_pr(&self, request: &UpdatePrRequest<'_>) -> Result<PublishedItem, PublishError> {
        validate_nemoclaw_repo(request.repo)?;
        let payload = json!({
            "title": request.title,
            "body": request.body,
        });
        let value = Self::gh_api_json(
            &format!("repos/{}/pulls/{}", request.repo, request.number),
            "PATCH",
            Some(&payload),
            &[],
            None,
        )?;
        Self::parse_published_item(&value, "update draft PR")
    }

    fn list_pr_comments(&self, repo: &str, number: u64) -> Result<Vec<String>, PublishError> {
        let pages = Self::gh_api_json(
            &format!("repos/{repo}/issues/{number}/comments"),
            "",
            None,
            &["--paginate", "--slurp"],
            None,
        )?;
        let mut bodies = Vec::new();
        if let Some(page_list) = pages.as_array() {
            for page in page_list {
                if let Some(comments) = page.as_array() {
                    for comment in comments {
                        if let Some(body) = comment.get("body").and_then(Value::as_str) {
                            bodies.push(body.to_owned());
                        }
                    }
                }
            }
        }
        Ok(bodies)
    }

    fn post_pr_comment(&self, repo: &str, number: u64, body: &str) -> Result<(), PublishError> {
        validate_nemoclaw_repo(repo)?;
        let payload = json!({ "body": body });
        Self::gh_api_json(
            &format!("repos/{repo}/issues/{number}/comments"),
            "POST",
            Some(&payload),
            &[],
            None,
        )?;
        Ok(())
    }

    fn create_issue(
        &self,
        request: &CreateIssueRequest<'_>,
    ) -> Result<PublishedItem, PublishError> {
        let mut payload = json!({
            "title": request.title,
            "body": request.body,
        });
        if !request.labels.is_empty() {
            payload["labels"] = json!(request.labels);
        }
        let value = Self::gh_api_json(
            &format!("repos/{}/issues", request.repo),
            "POST",
            Some(&payload),
            &[],
            request.token_override,
        )?;
        Self::parse_published_item(&value, "create issue")
    }

    fn update_issue(
        &self,
        request: &UpdateIssueRequest<'_>,
    ) -> Result<PublishedItem, PublishError> {
        let payload = json!({
            "title": request.title,
            "body": request.body,
        });
        let value = Self::gh_api_json(
            &format!("repos/{}/issues/{}", request.repo, request.number),
            "PATCH",
            Some(&payload),
            &[],
            request.token_override,
        )?;
        if !request.labels.is_empty() {
            let labels_payload = json!({ "labels": request.labels });
            Self::gh_api_json(
                &format!("repos/{}/issues/{}/labels", request.repo, request.number),
                "POST",
                Some(&labels_payload),
                &[],
                request.token_override,
            )?;
        }
        Self::parse_published_item(&value, "update issue")
    }
}

/// Compute lowercase hexadecimal SHA-256 of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

/// Enforce that NemoClaw publication never targets a fork.
pub fn validate_nemoclaw_repo(repo: &str) -> Result<(), PublishError> {
    if repo == CANONICAL_NEMOCLAW_REPO {
        Ok(())
    } else {
        Err(PublishError::ForkRepositoryRefused {
            repo: repo.to_owned(),
        })
    }
}

fn validate_repo_slug(repo: &str) -> Result<(), PublishError> {
    let Some((owner, name)) = repo.split_once('/') else {
        return Err(PublishError::InvalidRepository {
            repo: repo.to_owned(),
        });
    };
    let valid_part = |part: &str| {
        !part.is_empty()
            && !part.contains("..")
            && part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    };
    if valid_part(owner) && valid_part(name) && !name.contains('/') {
        Ok(())
    } else {
        Err(PublishError::InvalidRepository {
            repo: repo.to_owned(),
        })
    }
}

/// Check whether `path` is in the allowlist of remediation-editable paths:
/// Dockerfiles (outside `.github/`), `versions.json`, `image/*/NOTICE.md`,
/// `.github/security/grype-ignore.yaml`, `docs/`, and `internal-docs/`.
pub fn is_allowed_patch_path(path: &str) -> bool {
    if path.is_empty()
        || path.starts_with('/')
        || path.ends_with('/')
        || path.contains('\\')
        || path.contains('\0')
        || path.contains('\r')
        || path.contains('\n')
    {
        return false;
    }
    let segments: Vec<&str> = path.split('/').collect();
    if segments
        .iter()
        .any(|segment| segment.is_empty() || *segment == "." || *segment == "..")
    {
        return false;
    }

    if path == "versions.json" || path == ".github/security/grype-ignore.yaml" {
        return true;
    }
    if segments.len() == 3 && segments[0] == "image" && segments[2] == "NOTICE.md" {
        return true;
    }
    if segments.len() >= 2 && matches!(segments[0], "docs" | "internal-docs") {
        return true;
    }
    if segments[0] != ".github"
        && let Some(file_name) = segments.last()
        && (*file_name == "Dockerfile"
            || file_name
                .strip_prefix("Dockerfile.")
                .is_some_and(|suffix| !suffix.is_empty() && !suffix.contains(char::is_whitespace)))
    {
        return true;
    }
    false
}

fn unquote_git_path(raw: &str) -> Result<String, PublishError> {
    let trimmed = raw.trim();
    if !(trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2) {
        return Ok(trimmed.to_owned());
    }
    let inner = &trimmed[1..trimmed.len() - 1];
    let mut out = String::with_capacity(inner.len());
    let mut chars = inner.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('\\') => out.push('\\'),
            Some('"') => out.push('"'),
            Some('t') => out.push('\t'),
            Some('n') => out.push('\n'),
            Some('r') => out.push('\r'),
            _ => {
                return Err(PublishError::MalformedPatch {
                    reason: format!("unsupported quoted escape in patch path {raw:?}"),
                });
            }
        }
    }
    Ok(out)
}

fn parse_diff_git_paths(rest: &str) -> Result<(String, String), PublishError> {
    let rest = rest.trim();
    let (left_raw, right_raw) = if rest.starts_with('"') {
        // Parse two C-quoted or mixed paths.
        let mut end = 1usize;
        let bytes = rest.as_bytes();
        let mut escaped = false;
        while end < bytes.len() {
            if escaped {
                escaped = false;
            } else if bytes[end] == b'\\' {
                escaped = true;
            } else if bytes[end] == b'"' {
                end += 1;
                break;
            }
            end += 1;
        }
        let left = &rest[..end];
        let right = rest[end..].trim_start();
        (left, right)
    } else if let Some(idx) = rest.find(" b/") {
        (&rest[..idx], &rest[idx + 1..])
    } else {
        let mut parts = rest.split_whitespace();
        let left = parts.next().ok_or_else(|| PublishError::MalformedPatch {
            reason: "missing old path in diff --git header".into(),
        })?;
        let right = parts.next().ok_or_else(|| PublishError::MalformedPatch {
            reason: "missing new path in diff --git header".into(),
        })?;
        (left, right)
    };

    let left = unquote_git_path(left_raw)?;
    let right = unquote_git_path(right_raw)?;
    let left = left.strip_prefix("a/").unwrap_or(&left).to_owned();
    let right = right.strip_prefix("b/").unwrap_or(&right).to_owned();
    if left.is_empty() || right.is_empty() {
        return Err(PublishError::MalformedPatch {
            reason: "empty path in diff --git header".into(),
        });
    }
    Ok((left, right))
}

fn parse_unified_header_path(rest: &str, prefix: &str) -> Result<Option<String>, PublishError> {
    let before_tab = rest.split('\t').next().unwrap_or(rest).trim();
    if before_tab == "/dev/null" {
        return Ok(None);
    }
    let unquoted = unquote_git_path(before_tab)?;
    let normalized = unquoted.strip_prefix(prefix).unwrap_or(&unquoted);
    if normalized.is_empty() {
        return Err(PublishError::MalformedPatch {
            reason: "empty path in unified diff header".into(),
        });
    }
    Ok(Some(normalized.to_owned()))
}

fn parse_hunk_counts(line: &str) -> Result<(usize, usize), PublishError> {
    let rest = line
        .strip_prefix("@@ ")
        .and_then(|s| s.split(" @@").next())
        .ok_or_else(|| PublishError::MalformedPatch {
            reason: format!("invalid hunk header {line:?}"),
        })?;
    let mut parts = rest.split_whitespace();
    let old_part = parts
        .next()
        .and_then(|s| s.strip_prefix('-'))
        .ok_or_else(|| PublishError::MalformedPatch {
            reason: format!("missing old range in hunk header {line:?}"),
        })?;
    let new_part = parts
        .next()
        .and_then(|s| s.strip_prefix('+'))
        .ok_or_else(|| PublishError::MalformedPatch {
            reason: format!("missing new range in hunk header {line:?}"),
        })?;

    let parse_count = |range: &str| -> Result<usize, PublishError> {
        match range.split_once(',') {
            Some((start, count)) => {
                start
                    .parse::<usize>()
                    .map_err(|_| PublishError::MalformedPatch {
                        reason: format!("invalid hunk start {start:?}"),
                    })?;
                count
                    .parse::<usize>()
                    .map_err(|_| PublishError::MalformedPatch {
                        reason: format!("invalid hunk count {count:?}"),
                    })
            }
            None => {
                range
                    .parse::<usize>()
                    .map_err(|_| PublishError::MalformedPatch {
                        reason: format!("invalid hunk start {range:?}"),
                    })?;
                Ok(1)
            }
        }
    };

    Ok((parse_count(old_part)?, parse_count(new_part)?))
}

/// Parse a unified diff patch and verify every touched path is allowlisted.
pub fn parse_and_validate_patch(patch_bytes: &[u8]) -> Result<Vec<String>, PublishError> {
    let text = std::str::from_utf8(patch_bytes).map_err(|_| PublishError::MalformedPatch {
        reason: "patch is not valid UTF-8".into(),
    })?;

    let mut touched = BTreeSet::new();
    let mut old_rem = 0usize;
    let mut new_rem = 0usize;
    let mut current_file: Option<String> = None;

    for raw_line in text.lines() {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if old_rem > 0 || new_rem > 0 {
            if line.starts_with(' ') {
                if old_rem == 0 || new_rem == 0 {
                    return Err(PublishError::MalformedPatch {
                        reason: "context line exceeds hunk line count".into(),
                    });
                }
                old_rem -= 1;
                new_rem -= 1;
            } else if line.starts_with('-') {
                if old_rem == 0 {
                    return Err(PublishError::MalformedPatch {
                        reason: "deletion line exceeds hunk old count".into(),
                    });
                }
                old_rem -= 1;
            } else if line.starts_with('+') {
                if new_rem == 0 {
                    return Err(PublishError::MalformedPatch {
                        reason: "addition line exceeds hunk new count".into(),
                    });
                }
                new_rem -= 1;
            } else if line == r"\ No newline at end of file" {
                continue;
            } else {
                return Err(PublishError::MalformedPatch {
                    reason: format!("unexpected line inside diff hunk: {line:?}"),
                });
            }
            continue;
        }

        if line == "GIT binary patch"
            || (line.starts_with("Binary files ") && line.ends_with(" differ"))
        {
            return Err(PublishError::BinaryPatchNotAllowed);
        }
        if matches!(
            line,
            "new file mode 120000"
                | "old mode 120000"
                | "new mode 120000"
                | "deleted file mode 120000"
        ) {
            return Err(PublishError::SymlinkPatchNotAllowed {
                path: current_file.unwrap_or_else(|| "<unknown>".into()),
            });
        }

        if let Some(rest) = line.strip_prefix("diff --git ") {
            let (old_path, new_path) = parse_diff_git_paths(rest)?;
            current_file = Some(new_path.clone());
            touched.insert(old_path);
            touched.insert(new_path);
        } else if let Some(rest) = line.strip_prefix("--- ") {
            if let Some(path) = parse_unified_header_path(rest, "a/")? {
                touched.insert(path);
            }
        } else if let Some(rest) = line.strip_prefix("+++ ") {
            if let Some(path) = parse_unified_header_path(rest, "b/")? {
                current_file = Some(path.clone());
                touched.insert(path);
            }
        } else if let Some(rest) = line
            .strip_prefix("rename from ")
            .or_else(|| line.strip_prefix("rename to "))
            .or_else(|| line.strip_prefix("copy from "))
            .or_else(|| line.strip_prefix("copy to "))
        {
            let path = unquote_git_path(rest)?;
            touched.insert(path);
        } else if line.starts_with("@@ ") {
            let (old_count, new_count) = parse_hunk_counts(line)?;
            old_rem = old_count;
            new_rem = new_count;
        }
    }

    if old_rem != 0 || new_rem != 0 {
        return Err(PublishError::MalformedPatch {
            reason: "truncated diff hunk".into(),
        });
    }
    if touched.is_empty() {
        return Err(PublishError::EmptyPatch);
    }

    for path in &touched {
        if !is_allowed_patch_path(path) {
            return Err(PublishError::DisallowedPatchPath { path: path.clone() });
        }
    }
    Ok(touched.into_iter().collect())
}

/// Validate a collapsed `Authoring session — opening` comment against `tools/ci/pr-session-report.rs`.
pub fn validate_session_report_markdown(body: &str) -> Result<(), PublishError> {
    let invalid = |reason: &'static str| PublishError::InvalidSessionReport { reason };
    let body = body.replace("\r\n", "\n");
    let body = body.trim();
    if !body.starts_with("<details>\n")
        || !body.ends_with("\n</details>")
        || body.matches("<details").count() != 1
        || body.matches("</details>").count() != 1
    {
        return Err(invalid(
            "wrap the comment in <details> without an open attribute",
        ));
    }
    if body.matches(SESSION_REPORT_START).count() != 1
        || body.matches(SESSION_REPORT_END).count() != 1
    {
        return Err(invalid(
            "include exactly one v1 report; see .github/SESSION_REPORT_TEMPLATE.md",
        ));
    }
    let before_report = body.split_once(SESSION_REPORT_START).unwrap().0;
    let summary_title = before_report
        .split_once("<summary>")
        .and_then(|(_, rest)| rest.split_once("</summary>"))
        .map(|(title, _)| title.trim());
    if body.matches("<summary>").count() != 1
        || body.matches("</summary>").count() != 1
        || summary_title != Some(SESSION_REPORT_OPENING_TITLE)
    {
        return Err(invalid(
            "include one Authoring session — opening summary before the report table",
        ));
    }
    let report = body
        .split_once(SESSION_REPORT_START)
        .unwrap()
        .1
        .split_once(SESSION_REPORT_END)
        .ok_or_else(|| invalid("report end must follow its start"))?
        .0;
    let mut lines = report
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty());
    if lines.next() != Some("| Field | Status | Value | Evidence or limit |")
        || lines.next() != Some("| --- | --- | --- | --- |")
    {
        return Err(invalid(
            "use the report table header from .github/SESSION_REPORT_TEMPLATE.md",
        ));
    }
    let fields = [
        "Harness",
        "Skills",
        "Instruction files",
        "Tool calls",
        "Tokens",
        "Session window",
        "Compactions",
        "Models",
        "Reasoning levels",
    ];
    let mut seen = BTreeSet::new();
    for line in lines {
        let cells: Vec<_> = line.split('|').map(str::trim).collect();
        if cells.len() != 6 || !cells[0].is_empty() || !cells[5].is_empty() {
            return Err(invalid(
                "each report row must have four cells; use semicolons inside cells",
            ));
        }
        let (field, status, value, evidence) = (cells[1], cells[2], cells[3], cells[4]);
        if !fields.contains(&field) || !seen.insert(field) {
            return Err(invalid("report fields must be known and unique"));
        }
        if !matches!(status, "recorded" | "partial" | "unavailable") {
            return Err(invalid("status must be recorded, partial, or unavailable"));
        }
        if value.is_empty() || evidence.is_empty() || evidence == "-" {
            return Err(invalid(
                "every field needs a value and evidence or an availability limit",
            ));
        }
        if (status == "unavailable") != (value == "-") {
            return Err(invalid("use '-' only for unavailable values"));
        }
        if field == "Tokens" && status != "unavailable" {
            let mut counts = value.split(';');
            let valid = ["input:", "cached input:", "output:"].iter().all(|label| {
                counts
                    .next()
                    .and_then(|cell| cell.trim().strip_prefix(label))
                    .is_some_and(|count| {
                        let count = count.trim();
                        !count.is_empty() && count.bytes().all(|digit| digit.is_ascii_digit())
                    })
            });
            if !valid || counts.next().is_some() {
                return Err(invalid(
                    "Tokens must use input: N; cached input: N; output: N with nonnegative integer counts",
                ));
            }
        }
    }
    if seen.len() != fields.len() {
        return Err(invalid("include all report fields, even when unavailable"));
    }
    Ok(())
}

fn validate_pr_title(title: &str) -> Result<(), PublishError> {
    let invalid = |reason: &'static str| PublishError::InvalidPrTitle {
        title: title.to_owned(),
        reason,
    };
    if title.contains('\n') || title.contains('\r') {
        return Err(invalid("must be a single line"));
    }
    let Some((prefix, description)) = title.split_once(": ") else {
        return Err(invalid(
            "must follow Conventional Commits (<type>[(<scope>)]: <description>)",
        ));
    };
    if description.trim().is_empty() {
        return Err(invalid("description after ': ' must be non-empty"));
    }
    let prefix = prefix.strip_suffix('!').unwrap_or(prefix);
    let commit_type = if let Some((kind, rest)) = prefix.split_once('(') {
        let Some(scope) = rest.strip_suffix(')') else {
            return Err(invalid("unclosed scope parenthesis"));
        };
        if scope.is_empty()
            || !scope
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'/'))
        {
            return Err(invalid("scope contains invalid characters"));
        }
        kind
    } else {
        prefix
    };
    if commit_type.is_empty() || !commit_type.bytes().all(|b| b.is_ascii_lowercase()) {
        return Err(invalid("Conventional Commit type must be lowercase ASCII"));
    }
    Ok(())
}

fn default_pr_branch(unit_id: &str) -> String {
    format!("remediation/v1/{unit_id}")
}

fn render_pr_body(
    unit: &FixUnit,
    verified_fix: &VerifiedFix,
    touched_paths: &[String],
) -> Result<String, PublishError> {
    if verified_fix.summary.contains("<!-- agent-session-report:")
        || verified_fix.summary.contains(SESSION_REPORT_END)
        || verified_fix
            .summary
            .contains(SESSION_REPORT_OPENING_SUMMARY)
    {
        return Err(PublishError::SessionReportInPrBody);
    }

    let images = verified_fix.affected_images.join(", ");
    let platforms = verified_fix.verified_platforms.join(", ");
    let mut body = String::new();
    body.push_str(
        "<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->\n",
    );
    body.push_str("<!-- SPDX-License-Identifier: Apache-2.0 -->\n\n");
    let _ = writeln!(
        &mut body,
        "Update security pins for `{}` ({images}) from automated v1 image vulnerability remediation.",
        unit.unit_id
    );
    body.push('\n');

    if verified_fix.summary.contains("## Problem") {
        body.push_str(verified_fix.summary.trim());
        body.push_str("\n\n");
    } else {
        body.push_str("## Problem\n\n");
        body.push_str(verified_fix.summary.trim());
        body.push_str("\n\nPart of #15270.\n\n");
    }

    if !verified_fix.summary.contains("## Change") {
        body.push_str("## Change\n\n");
        let _ = writeln!(&mut body, "- Fix unit: `{}`", verified_fix.unit_id);
        let _ = writeln!(&mut body, "- Affected images: {images}");
        let _ = writeln!(&mut body, "- Verified platforms: {platforms}");
        if !verified_fix.resolved_advisories.is_empty() {
            let _ = writeln!(
                &mut body,
                "- Resolved advisories: {}",
                verified_fix.resolved_advisories.join(", ")
            );
        }
        if !verified_fix.pruned_ignore_rules.is_empty() {
            let pruned: Vec<String> = verified_fix
                .pruned_ignore_rules
                .iter()
                .map(|rule| format!("{} ({} {})", rule.vulnerability, rule.package, rule.version))
                .collect();
            let _ = writeln!(
                &mut body,
                "- Pruned obsolete `.github/security/grype-ignore.yaml` rules: {}",
                pruned.join("; ")
            );
        }
        let _ = writeln!(
            &mut body,
            "- Touched files: {}",
            touched_paths
                .iter()
                .map(|p| format!("`{p}`"))
                .collect::<Vec<_>>()
                .join(", ")
        );
        body.push('\n');
    }

    body.push_str(&verified_fix.dedup_marker);
    body.push('\n');
    Ok(body)
}

fn render_issue_title(unit: &FixUnit) -> String {
    let images = unit.images.join(", ");
    format!("security({images}): remediate {}", unit.unit_id)
}

fn render_issue_body(
    triage_plan: &TriagePlan,
    unit: &FixUnit,
    candidate: Option<&CandidateFix>,
    fabric_repo: &str,
    fallback_to_nemoclaw: bool,
) -> String {
    let mut body = String::new();
    let _ = writeln!(
        &mut body,
        "Automated v1 image vulnerability triage identified upstream NeMo-Fabric remediation work for `{}` affecting `{}`.",
        unit.unit_id,
        unit.images.join(", ")
    );
    body.push('\n');

    if fallback_to_nemoclaw {
        let _ = writeln!(
            &mut body,
            "> Tracked in `{CANONICAL_NEMOCLAW_REPO}` (`v1`) because `{FABRIC_ISSUE_TOKEN_ENV}` is unconfigured and the publisher cannot open an issue directly in `{fabric_repo}`.\n"
        );
    }

    body.push_str("## Baseline\n\n");
    let _ = writeln!(&mut body, "- Stable tag: `{}`", triage_plan.stable_tag);
    if let Some(rc_tag) = &triage_plan.rc_tag {
        let _ = writeln!(&mut body, "- RC tag: `{rc_tag}`");
    }
    let _ = writeln!(
        &mut body,
        "- Grype DB built: `{}`",
        triage_plan.grype_db_built
    );
    if let Some(reason) = candidate.and_then(|c| c.block_reason.as_deref()) {
        let _ = writeln!(&mut body, "- Upstream routing reason: {reason}");
    }
    body.push('\n');

    body.push_str("## Findings\n\n");
    body.push_str(
        "| Image | Advisory | Severity | Package | Version | Fixed versions | Waived |\n",
    );
    body.push_str("| --- | --- | --- | --- | --- | --- | --- |\n");
    for finding in &unit.findings {
        let fixed = if finding.fixed_versions.is_empty() {
            "-".to_owned()
        } else {
            finding.fixed_versions.join(", ")
        };
        let _ = writeln!(
            &mut body,
            "| {} | {} | {} | {} | {} | {} | {} |",
            finding.image,
            finding.advisory,
            finding.severity,
            finding.package,
            finding.version,
            fixed,
            finding.waived
        );
    }
    body.push('\n');
    if fallback_to_nemoclaw {
        body.push_str("Part of #15270.\n\n");
    } else {
        let _ = writeln!(&mut body, "Part of {CANONICAL_NEMOCLAW_REPO}#15270.\n");
    }
    body.push_str(&unit.dedup_marker);
    body.push('\n');
    body
}

fn index_open_work(entries: &[OpenWorkEntry]) -> BTreeMap<String, Vec<&OpenWorkEntry>> {
    let mut index: BTreeMap<String, Vec<&OpenWorkEntry>> = BTreeMap::new();
    for entry in entries {
        for unit_id in extract_dedup_markers(&entry.body) {
            index.entry(unit_id).or_default().push(entry);
        }
    }
    for matches in index.values_mut() {
        matches.sort_by_key(|entry| entry.number);
    }
    index
}

fn is_upstream_fabric_unit(unit: &FixUnit, candidate: Option<&CandidateFix>) -> bool {
    candidate.is_some_and(|c| c.ownership == Ownership::UpstreamFabricIssue)
        || matches!(
            unit.action,
            ActionDecision::OpenUpstreamIssue | ActionDecision::UpdateUpstreamIssue
        )
}

/// Plan deduplicated GitHub actions without performing any side effects.
pub fn plan_publish(request: &PublishRequest) -> Result<Vec<PlannedAction>, PublishError> {
    validate_nemoclaw_repo(&request.config.repo)?;
    validate_repo_slug(&request.config.fabric_repo)?;
    request.triage_plan.validate()?;
    if let Some(bundle) = &request.prefetch_bundle {
        bundle.validate()?;
    }

    let validated_fix = match (&request.verified_fix, &request.patch) {
        (Some(fix), Some(patch)) => {
            fix.validate()?;
            validate_pr_title(&fix.title)?;
            validate_session_report_markdown(&fix.session_report_markdown)?;
            let actual_sha = sha256_hex(patch);
            if actual_sha != fix.patch_sha256 {
                return Err(PublishError::PatchChecksumMismatch {
                    expected: fix.patch_sha256.clone(),
                    actual: actual_sha,
                });
            }
            let touched_paths = parse_and_validate_patch(patch)?;
            if !request
                .triage_plan
                .fix_units
                .iter()
                .any(|unit| unit.unit_id == fix.unit_id)
            {
                return Err(PublishError::UnknownFixUnit {
                    unit_id: fix.unit_id.clone(),
                });
            }
            Some((fix, patch, touched_paths))
        }
        (Some(_), None) => {
            return Err(PublishError::MissingPairedFlag(
                "--verified-fix requires --patch",
            ));
        }
        (None, Some(_)) => {
            return Err(PublishError::MissingPairedFlag(
                "--patch requires --verified-fix",
            ));
        }
        (None, None) => None,
    };

    let open_prs = index_open_work(&request.open_work.nemoclaw_prs);
    let open_nemoclaw_issues = index_open_work(&request.open_work.nemoclaw_issues);
    let open_fabric_issues = index_open_work(&request.open_work.fabric_issues);
    let candidates: BTreeMap<&str, &CandidateFix> = request
        .prefetch_bundle
        .as_ref()
        .map(|bundle| {
            bundle
                .candidates
                .iter()
                .map(|c| (c.unit_id.as_str(), c))
                .collect()
        })
        .unwrap_or_default();

    let mut actions = Vec::new();
    for unit in &request.triage_plan.fix_units {
        let candidate = candidates.get(unit.unit_id.as_str()).copied();

        if let Some((fix, patch, touched_paths)) = validated_fix.as_ref()
            && fix.unit_id == unit.unit_id
        {
            if let Some(matches) = open_prs.get(&unit.unit_id) {
                // Never clobber an open non-draft PR that may be under human review.
                if let Some(non_draft) = matches.iter().find(|entry| entry.draft != Some(true)) {
                    actions.push(PlannedAction::SkipDuplicate {
                        unit_id: unit.unit_id.clone(),
                        repo: request.config.repo.clone(),
                        number: non_draft.number,
                        url: non_draft.url.clone(),
                    });
                    continue;
                }
                if let Some(draft_pr) = matches.first() {
                    let body = render_pr_body(unit, fix, touched_paths)?;
                    let head_branch = draft_pr
                        .head_branch
                        .clone()
                        .unwrap_or_else(|| default_pr_branch(&unit.unit_id));
                    actions.push(PlannedAction::UpdateDraftPr {
                        unit_id: unit.unit_id.clone(),
                        repo: request.config.repo.clone(),
                        number: draft_pr.number,
                        url: draft_pr.url.clone(),
                        head_branch,
                        base_commit: fix.base_commit.clone(),
                        title: fix.title.clone(),
                        body,
                        patch: (*patch).clone(),
                        session_report_markdown: fix.session_report_markdown.clone(),
                    });
                    continue;
                }
            }

            let body = render_pr_body(unit, fix, touched_paths)?;
            actions.push(PlannedAction::CreateDraftPr {
                unit_id: unit.unit_id.clone(),
                repo: request.config.repo.clone(),
                base_branch: request.config.base_branch.clone(),
                head_branch: default_pr_branch(&unit.unit_id),
                base_commit: fix.base_commit.clone(),
                title: fix.title.clone(),
                body,
                patch: (*patch).clone(),
                session_report_markdown: fix.session_report_markdown.clone(),
            });
            continue;
        }

        if is_upstream_fabric_unit(unit, candidate) {
            let title = render_issue_title(unit);
            if request.config.fabric_issue_token().is_some() {
                let body = render_issue_body(
                    &request.triage_plan,
                    unit,
                    candidate,
                    &request.config.fabric_repo,
                    false,
                );
                if let Some(existing) = open_fabric_issues
                    .get(&unit.unit_id)
                    .and_then(|list| list.first())
                {
                    actions.push(PlannedAction::UpdateIssue {
                        unit_id: unit.unit_id.clone(),
                        repo: request.config.fabric_repo.clone(),
                        number: existing.number,
                        url: existing.url.clone(),
                        title,
                        body,
                        labels: Vec::new(),
                    });
                } else {
                    actions.push(PlannedAction::CreateIssue {
                        unit_id: unit.unit_id.clone(),
                        repo: request.config.fabric_repo.clone(),
                        title,
                        body,
                        labels: Vec::new(),
                    });
                }
            } else if let Some(existing_fabric) = open_fabric_issues
                .get(&unit.unit_id)
                .and_then(|list| list.first())
            {
                // Upstream issue already exists; do not open a redundant NemoClaw fallback issue.
                actions.push(PlannedAction::SkipDuplicate {
                    unit_id: unit.unit_id.clone(),
                    repo: request.config.fabric_repo.clone(),
                    number: existing_fabric.number,
                    url: existing_fabric.url.clone(),
                });
            } else {
                let body = render_issue_body(
                    &request.triage_plan,
                    unit,
                    candidate,
                    &request.config.fabric_repo,
                    true,
                );
                let labels = vec!["v1".to_owned()];
                if let Some(existing_fallback) = open_nemoclaw_issues
                    .get(&unit.unit_id)
                    .and_then(|list| list.first())
                {
                    actions.push(PlannedAction::UpdateIssue {
                        unit_id: unit.unit_id.clone(),
                        repo: request.config.repo.clone(),
                        number: existing_fallback.number,
                        url: existing_fallback.url.clone(),
                        title,
                        body,
                        labels,
                    });
                } else {
                    actions.push(PlannedAction::CreateIssue {
                        unit_id: unit.unit_id.clone(),
                        repo: request.config.repo.clone(),
                        title,
                        body,
                        labels,
                    });
                }
            }
            continue;
        }

        if unit.action == ActionDecision::SkipAlreadyTracked {
            if let Some(existing) = open_prs.get(&unit.unit_id).and_then(|list| list.first()) {
                actions.push(PlannedAction::SkipDuplicate {
                    unit_id: unit.unit_id.clone(),
                    repo: request.config.repo.clone(),
                    number: existing.number,
                    url: existing.url.clone(),
                });
            } else if let Some(existing) = open_fabric_issues
                .get(&unit.unit_id)
                .and_then(|list| list.first())
            {
                actions.push(PlannedAction::SkipDuplicate {
                    unit_id: unit.unit_id.clone(),
                    repo: request.config.fabric_repo.clone(),
                    number: existing.number,
                    url: existing.url.clone(),
                });
            } else if let Some(existing) = open_nemoclaw_issues
                .get(&unit.unit_id)
                .and_then(|list| list.first())
            {
                actions.push(PlannedAction::SkipDuplicate {
                    unit_id: unit.unit_id.clone(),
                    repo: request.config.repo.clone(),
                    number: existing.number,
                    url: existing.url.clone(),
                });
            } else if let Some(tracked) = &unit.tracked {
                actions.push(PlannedAction::SkipDuplicate {
                    unit_id: unit.unit_id.clone(),
                    repo: tracked.repository.clone(),
                    number: tracked.number,
                    url: tracked.url.clone(),
                });
            }
        }
    }

    Ok(actions)
}

/// Validate, plan, and execute (or dry-run) isolated remediation publishing.
pub fn publish(
    request: &PublishRequest,
    publisher: &dyn GitHubPublisher,
) -> Result<Vec<PublishResult>, PublishError> {
    let actions = plan_publish(request)?;
    let mut results = Vec::with_capacity(actions.len());

    if request.config.dry_run {
        for action in actions {
            let result = match action {
                PlannedAction::CreateDraftPr { unit_id, repo, .. }
                | PlannedAction::CreateIssue { unit_id, repo, .. } => PublishResult {
                    schema_version: SCHEMA_VERSION,
                    unit_id,
                    outcome: PublishOutcome::DryRun,
                    target_repo: repo,
                    number: None,
                    url: None,
                },
                PlannedAction::UpdateDraftPr {
                    unit_id,
                    repo,
                    number,
                    url,
                    ..
                }
                | PlannedAction::UpdateIssue {
                    unit_id,
                    repo,
                    number,
                    url,
                    ..
                } => PublishResult {
                    schema_version: SCHEMA_VERSION,
                    unit_id,
                    outcome: PublishOutcome::DryRun,
                    target_repo: repo,
                    number: Some(number),
                    url: Some(url),
                },
                PlannedAction::SkipDuplicate {
                    unit_id,
                    repo,
                    number,
                    url,
                } => PublishResult {
                    schema_version: SCHEMA_VERSION,
                    unit_id,
                    outcome: PublishOutcome::SkippedDuplicate,
                    target_repo: repo,
                    number: Some(number),
                    url: Some(url),
                },
            };
            results.push(result);
        }
        return Ok(results);
    }

    let fabric_token = request.config.fabric_issue_token();
    for action in actions {
        match action {
            PlannedAction::CreateDraftPr {
                unit_id,
                repo,
                base_branch,
                head_branch,
                base_commit,
                title,
                body,
                patch,
                session_report_markdown,
            } => {
                publisher.push_patch_branch(&PushPatchBranchRequest {
                    repo: &repo,
                    base_commit: &base_commit,
                    head_branch: &head_branch,
                    commit_title: &title,
                    patch: &patch,
                })?;
                let pr = publisher.create_draft_pr(&CreateDraftPrRequest {
                    repo: &repo,
                    base_branch: &base_branch,
                    head_branch: &head_branch,
                    title: &title,
                    body: &body,
                })?;
                publisher.post_pr_comment(&repo, pr.number, &session_report_markdown)?;
                results.push(PublishResult {
                    schema_version: SCHEMA_VERSION,
                    unit_id,
                    outcome: PublishOutcome::CreatedPr,
                    target_repo: repo,
                    number: Some(pr.number),
                    url: Some(pr.url),
                });
            }
            PlannedAction::UpdateDraftPr {
                unit_id,
                repo,
                number,
                head_branch,
                base_commit,
                title,
                body,
                patch,
                session_report_markdown,
                ..
            } => {
                publisher.push_patch_branch(&PushPatchBranchRequest {
                    repo: &repo,
                    base_commit: &base_commit,
                    head_branch: &head_branch,
                    commit_title: &title,
                    patch: &patch,
                })?;
                let pr = publisher.update_pr(&UpdatePrRequest {
                    repo: &repo,
                    number,
                    title: &title,
                    body: &body,
                })?;
                let comments = publisher.list_pr_comments(&repo, number)?;
                let has_opening_report = comments
                    .iter()
                    .any(|comment| comment.contains(SESSION_REPORT_OPENING_SUMMARY));
                if !has_opening_report {
                    publisher.post_pr_comment(&repo, number, &session_report_markdown)?;
                }
                results.push(PublishResult {
                    schema_version: SCHEMA_VERSION,
                    unit_id,
                    outcome: PublishOutcome::UpdatedPr,
                    target_repo: repo,
                    number: Some(pr.number),
                    url: Some(pr.url),
                });
            }
            PlannedAction::CreateIssue {
                unit_id,
                repo,
                title,
                body,
                labels,
            } => {
                let token_override = if repo == request.config.fabric_repo {
                    fabric_token
                } else {
                    None
                };
                let issue = publisher.create_issue(&CreateIssueRequest {
                    repo: &repo,
                    title: &title,
                    body: &body,
                    labels: &labels,
                    token_override,
                })?;
                results.push(PublishResult {
                    schema_version: SCHEMA_VERSION,
                    unit_id,
                    outcome: PublishOutcome::CreatedIssue,
                    target_repo: repo,
                    number: Some(issue.number),
                    url: Some(issue.url),
                });
            }
            PlannedAction::UpdateIssue {
                unit_id,
                repo,
                number,
                title,
                body,
                labels,
                ..
            } => {
                let token_override = if repo == request.config.fabric_repo {
                    fabric_token
                } else {
                    None
                };
                let issue = publisher.update_issue(&UpdateIssueRequest {
                    repo: &repo,
                    number,
                    title: &title,
                    body: &body,
                    labels: &labels,
                    token_override,
                })?;
                results.push(PublishResult {
                    schema_version: SCHEMA_VERSION,
                    unit_id,
                    outcome: PublishOutcome::UpdatedIssue,
                    target_repo: repo,
                    number: Some(issue.number),
                    url: Some(issue.url),
                });
            }
            PlannedAction::SkipDuplicate {
                unit_id,
                repo,
                number,
                url,
            } => {
                results.push(PublishResult {
                    schema_version: SCHEMA_VERSION,
                    unit_id,
                    outcome: PublishOutcome::SkippedDuplicate,
                    target_repo: repo,
                    number: Some(number),
                    url: Some(url),
                });
            }
        }
    }

    Ok(results)
}

/// CLI entrypoint inputs for `nemoclaw-build release-publish`.
#[derive(Debug, Clone)]
pub struct CliInputs {
    pub triage_plan: PathBuf,
    pub prefetch_bundle: Option<PathBuf>,
    pub verified_fix: Option<PathBuf>,
    pub patch: Option<PathBuf>,
    pub open_work: PathBuf,
    pub repo: String,
    pub fabric_repo: String,
    pub dry_run: bool,
    pub output: Option<PathBuf>,
}

/// Load artifact files from disk and run isolated publishing with `publisher`.
pub fn run_cli(
    inputs: &CliInputs,
    fabric_issue_token: Option<String>,
    publisher: &dyn GitHubPublisher,
) -> Result<Vec<PublishResult>, PublishError> {
    let triage_plan: TriagePlan = serde_json::from_slice(&fs::read(&inputs.triage_plan)?)?;
    let prefetch_bundle: Option<PrefetchBundle> = inputs
        .prefetch_bundle
        .as_ref()
        .map(|path| -> Result<PrefetchBundle, PublishError> {
            Ok(serde_json::from_slice(&fs::read(path)?)?)
        })
        .transpose()?;
    let verified_fix: Option<VerifiedFix> = inputs
        .verified_fix
        .as_ref()
        .map(|path| -> Result<VerifiedFix, PublishError> {
            Ok(serde_json::from_slice(&fs::read(path)?)?)
        })
        .transpose()?;
    let patch: Option<Vec<u8>> = inputs.patch.as_ref().map(fs::read).transpose()?;
    let open_work: OpenWorkSnapshot = serde_json::from_slice(&fs::read(&inputs.open_work)?)?;

    let request = PublishRequest {
        triage_plan,
        prefetch_bundle,
        verified_fix,
        patch,
        open_work,
        config: PublishConfig {
            repo: inputs.repo.clone(),
            fabric_repo: inputs.fabric_repo.clone(),
            base_branch: DEFAULT_BASE_BRANCH.to_owned(),
            fabric_issue_token,
            dry_run: inputs.dry_run,
        },
    };
    publish(&request, publisher)
}

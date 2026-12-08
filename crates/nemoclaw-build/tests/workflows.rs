// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Rules the GitHub workflows must follow that only show up when a run is
//! skipped or refused to start.

use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

use serde_json::Value;

fn repository() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// Each workflow and composite action, by its path in the repository.
fn definitions(root: &Path) -> Vec<(String, Value)> {
    let mut found = Vec::new();
    for directory in [".github/workflows", ".github/actions"] {
        let mut pending = vec![root.join(directory)];
        while let Some(path) = pending.pop() {
            for entry in fs::read_dir(&path).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    pending.push(path);
                } else if path
                    .extension()
                    .is_some_and(|extension| extension == "yml" || extension == "yaml")
                {
                    let name = path
                        .strip_prefix(root)
                        .unwrap()
                        .display()
                        .to_string()
                        .replace(std::path::MAIN_SEPARATOR, "/");
                    let definition = serde_saphyr::from_str(&fs::read_to_string(&path).unwrap())
                        .unwrap_or_else(|error| panic!("{name}: {error}"));
                    found.push((name, definition));
                }
            }
        }
    }
    found.sort_by(|(left, _), (right, _)| left.cmp(right));
    found
}

fn needs(job: &Value) -> Vec<String> {
    match &job["needs"] {
        Value::String(name) => vec![name.clone()],
        Value::Array(names) => names
            .iter()
            .filter_map(|name| name.as_str().map(str::to_owned))
            .collect(),
        _ => Vec::new(),
    }
}

/// GitHub skips a job whose needed job was skipped unless the job's `if:`
/// uses a status function, and a skipped job counts as passing (#13699). So a
/// job that needs a job with an `if:` must say what happens when that job is
/// skipped: its own `if:` checks `needs.<job>.result` or uses a status
/// function.
#[test]
fn jobs_say_what_happens_when_a_job_they_need_is_skipped() {
    let status = ["always()", "cancelled()", "success()", "failure()"];
    let mut problems = Vec::new();
    for (path, workflow) in definitions(&repository()) {
        if !path.starts_with(".github/workflows/") {
            continue;
        }
        let Some(jobs) = workflow["jobs"].as_object() else {
            continue;
        };
        for (name, job) in jobs {
            let condition = job["if"].as_str().unwrap_or_default();
            if status.iter().any(|function| condition.contains(function)) {
                continue;
            }
            for needed in needs(job) {
                let skippable = jobs
                    .get(&needed)
                    .is_some_and(|needed| !needed["if"].is_null());
                if skippable && !condition.contains(&format!("needs.{needed}.result")) {
                    problems.push(format!(
                        "{path}: job {name} needs {needed}, which can be skipped; check needs.{needed}.result or use a status function in its if:"
                    ));
                }
            }
        }
    }
    assert!(problems.is_empty(), "{}", problems.join("\n"));
}

/// The organization allows GitHub's and NVIDIA's actions and verified
/// creators' at any version, and other actions only at the commits it lists;
/// any other action stops its whole workflow from starting (#13612).
/// `.github/allowed-actions.yml` records what applies to the actions in use.
#[test]
fn third_party_actions_use_commits_the_organization_allows() {
    let allowed: Value = serde_saphyr::from_str(
        &fs::read_to_string(repository().join(".github/allowed-actions.yml")).unwrap(),
    )
    .unwrap();
    let list = |key: &str| -> BTreeSet<String> {
        allowed[key]
            .as_array()
            .unwrap_or_else(|| panic!("allowed-actions.yml lists no {key}"))
            .iter()
            .map(|entry| entry.as_str().unwrap().to_owned())
            .collect()
    };
    let creators = list("verified-creators");
    let commits = list("commits");
    let problems = action_policy_problems(&definitions(&repository()), &creators, &commits);
    assert!(problems.is_empty(), "{}", problems.join("\n"));
}

fn action_policy_problems(
    definitions: &[(String, Value)],
    creators: &BTreeSet<String>,
    commits: &BTreeSet<String>,
) -> Vec<String> {
    let mut used = BTreeSet::new();
    let mut problems = Vec::new();
    for (path, definition) in definitions {
        for action in action_references(definition) {
            let owner = action.split('/').next().unwrap_or_default();
            if action.starts_with("./") || ["actions", "github", "NVIDIA"].contains(&owner) {
                continue;
            }
            used.insert(action.to_owned());
            if !creators.contains(owner) && !commits.contains(action) {
                problems.push(format!(
                    "{path}: {action} is not an action the organization allows; ask an organization admin to allow this commit, then list it in .github/allowed-actions.yml"
                ));
            }
        }
    }
    for commit in commits.difference(&used) {
        problems.push(format!(
            ".github/allowed-actions.yml lists {commit}, which no workflow uses"
        ));
    }
    problems
}

/// Only execution references count; `uses:` in scripts or inputs is data.
fn action_references(definition: &Value) -> Vec<&str> {
    let mut references = Vec::new();
    let mut steps = Vec::new();
    if let Some(jobs) = definition["jobs"].as_object() {
        for job in jobs.values() {
            if let Some(action) = job["uses"].as_str() {
                references.push(action);
            }
            if let Some(job_steps) = job["steps"].as_array() {
                steps.extend(job_steps);
            }
        }
    }
    if definition["runs"]["using"].as_str() == Some("composite")
        && let Some(action_steps) = definition["runs"]["steps"].as_array()
    {
        steps.extend(action_steps);
    }
    references.extend(steps.iter().filter_map(|step| step["uses"].as_str()));
    references
}

#[test]
fn quoted_allowed_action_references_are_accepted() {
    let definitions = vec![(
        ".github/workflows/quoted.yml".to_owned(),
        serde_saphyr::from_str(
            r#"
jobs:
  call:
    uses: './.github/workflows/local.yml'
  build:
    steps:
      - uses: "actions/checkout@v4"
      - uses: 'github/codeql-action/init@v3'
      - uses: "NVIDIA/example@main"
      - uses: 'verified/action@v1'
      - uses: "third-party/action@approved"
"#,
        )
        .unwrap(),
    )];
    let problems = action_policy_problems(
        &definitions,
        &BTreeSet::from(["verified".to_owned()]),
        &BTreeSet::from(["third-party/action@approved".to_owned()]),
    );
    assert!(problems.is_empty(), "{}", problems.join("\n"));
}

#[test]
fn inline_action_references_are_rejected_in_each_execution_location() {
    for (path, text, action) in [
        (
            ".github/workflows/job.yml",
            "jobs: {call: {uses: 'unapproved/repo/.github/workflows/test.yml@main'}}",
            "unapproved/repo/.github/workflows/test.yml@main",
        ),
        (
            ".github/workflows/step.yml",
            "jobs: {build: {steps: [{uses: 'unapproved/action@main'}]}}",
            "unapproved/action@main",
        ),
        (
            ".github/actions/example/action.yml",
            "runs: {using: composite, steps: [{uses: 'unapproved/composite@main'}]}",
            "unapproved/composite@main",
        ),
    ] {
        let problems = action_policy_problems(
            &[(path.to_owned(), serde_saphyr::from_str(text).unwrap())],
            &BTreeSet::new(),
            &BTreeSet::new(),
        );
        assert_eq!(problems.len(), 1, "{path}: {problems:?}");
        assert!(problems[0].contains(path), "{problems:?}");
        assert!(problems[0].contains(action), "{problems:?}");
    }
}

#[test]
fn yaml_and_yml_definitions_are_both_checked() {
    let root = tempfile::tempdir().unwrap();
    fs::create_dir_all(root.path().join(".github/workflows")).unwrap();
    fs::create_dir_all(root.path().join(".github/actions/example")).unwrap();
    let paths = [
        ".github/actions/example/action.yaml",
        ".github/actions/example/action.yml",
        ".github/workflows/test.yaml",
        ".github/workflows/test.yml",
    ];
    for path in paths {
        let text = if path.starts_with(".github/workflows/") {
            "jobs:\n  build:\n    steps:\n      - uses: unapproved/action@main\n"
        } else {
            "runs:\n  using: composite\n  steps:\n    - uses: unapproved/action@main\n"
        };
        fs::write(root.path().join(path), text).unwrap();
    }
    fs::write(root.path().join(".github/workflows/README.md"), "not YAML").unwrap();
    let definitions = definitions(root.path());
    assert_eq!(
        definitions
            .iter()
            .map(|(path, _)| path.as_str())
            .collect::<Vec<_>>(),
        paths,
    );
    let problems = action_policy_problems(&definitions, &BTreeSet::new(), &BTreeSet::new());
    assert_eq!(problems.len(), paths.len(), "{problems:?}");
    for path in paths {
        assert!(
            problems.iter().any(|problem| problem.contains(path)),
            "{problems:?}"
        );
    }
}

#[test]
fn unlisted_revisions_are_rejected_and_unused_commits_are_reported() {
    let definitions = vec![(
        ".github/workflows/revisions.yml".to_owned(),
        serde_saphyr::from_str(
            "jobs: {build: {steps: [{uses: 'third-party/action@other'}, {uses: 'actions-extra/action@v1'}]}}",
        )
        .unwrap(),
    )];
    let problems = action_policy_problems(
        &definitions,
        &BTreeSet::new(),
        &BTreeSet::from(["third-party/action@approved".to_owned()]),
    );
    assert_eq!(problems.len(), 3, "{problems:?}");
    for action in ["third-party/action@other", "actions-extra/action@v1"] {
        assert!(
            problems.iter().any(|problem| problem.contains(action)
                && problem.contains("is not an action the organization allows")),
            "{problems:?}"
        );
    }
    assert!(
        problems
            .iter()
            .any(|problem| problem.contains("third-party/action@approved")
                && problem.contains("which no workflow uses")),
        "{problems:?}"
    );
}

#[test]
fn uses_in_scripts_and_inputs_do_not_count_as_action_references() {
    let definitions = vec![(
        ".github/actions/example/action.yml".to_owned(),
        serde_saphyr::from_str(
            r#"
runs:
  using: composite
  steps:
    - uses: 'actions/checkout@v4'
      with:
        uses: unapproved/input@main
    - shell: bash
      run: |
        uses: third-party/action@approved
"#,
        )
        .unwrap(),
    )];
    let problems = action_policy_problems(
        &definitions,
        &BTreeSet::new(),
        &BTreeSet::from(["third-party/action@approved".to_owned()]),
    );
    assert_eq!(
        problems,
        [".github/allowed-actions.yml lists third-party/action@approved, which no workflow uses"]
    );
}

/// Execute the admission step against a GitHub fixture. In particular, GitHub
/// records the bot's first copy as branch_creation, not push.
#[cfg(unix)]
#[test]
fn manual_copied_pr_admission_requires_a_bot_update_of_the_current_revision() {
    use std::{os::unix::fs::PermissionsExt, process::Command};

    let workflow: Value = serde_saphyr::from_str(
        &fs::read_to_string(repository().join(".github/workflows/hcl-e2e.yml")).unwrap(),
    )
    .unwrap();
    let script = workflow["jobs"]["cases"]["steps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|step| step["name"] == "Check copied-PR admission")
        .unwrap()["run"]
        .as_str()
        .unwrap();
    let fixture = tempfile::tempdir().unwrap();
    let gh = fixture.path().join("gh");
    fs::write(
        &gh,
        r#"#!/bin/bash
case "$2" in
  */pulls/*) printf '%s\n' "$PR" ;;
  */activity\?*)
    if [[ "$2" == *activity_type=push* ]]; then
      jq '[.[] | select(.activity_type == "push")]' <<< "$ACTIVITY"
    else
      printf '%s\n' "$ACTIVITY"
    fi ;;
  *) exit 2 ;;
esac
"#,
    )
    .unwrap();
    fs::set_permissions(&gh, fs::Permissions::from_mode(0o700)).unwrap();
    let path = std::env::join_paths(
        [fixture.path().to_path_buf()]
            .into_iter()
            .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
    )
    .unwrap();
    let sha = "a".repeat(40);
    let pr = serde_json::json!({
        "state": "open", "draft": false, "base": {"ref": "v1"}, "head": {"sha": sha}
    });
    for (kind, actor, revision, admitted) in [
        ("branch_creation", "copy-pr-bot[bot]", sha.as_str(), true),
        ("push", "copy-pr-bot[bot]", sha.as_str(), true),
        ("force_push", "copy-pr-bot[bot]", sha.as_str(), true),
        ("branch_deletion", "copy-pr-bot[bot]", sha.as_str(), false),
        ("pr_merge", "copy-pr-bot[bot]", sha.as_str(), false),
        ("branch_creation", "another-writer", sha.as_str(), false),
        ("push", "copy-pr-bot[bot]", "older-head", false),
    ] {
        let activity = serde_json::json!([
            {"activity_type": kind, "actor": {"login": actor}, "after": revision}
        ]);
        let output = Command::new("bash")
            .args([
                "--noprofile",
                "--norc",
                "-e",
                "-o",
                "pipefail",
                "-c",
                script,
            ])
            .env("PATH", &path)
            .env("GITHUB_REPOSITORY", "fixture/repo")
            .env("GITHUB_REF_NAME", "pull-request/42")
            .env("GITHUB_REF", "refs/heads/pull-request/42")
            .env("GITHUB_SHA", &sha)
            .env("GITHUB_EVENT_NAME", "workflow_dispatch")
            .env("GITHUB_ACTOR", "operator")
            .env("PR", pr.to_string())
            .env("ACTIVITY", activity.to_string())
            .output()
            .unwrap();
        assert_eq!(
            output.status.success(),
            admitted,
            "{kind} by {actor} at {revision}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

#[cfg(unix)]
mod recommendations {
    use super::*;
    use std::{os::unix::fs::PermissionsExt, process::Command};

    const MARKER: &str = "<!-- nemoclaw-v1-e2e-recommendations -->";

    struct Fixture {
        directory: tempfile::TempDir,
        script: String,
        sha: String,
    }

    impl Fixture {
        fn new() -> Self {
            let workflow: Value = serde_saphyr::from_str(
                &fs::read_to_string(repository().join(".github/workflows/rust.yml")).unwrap(),
            )
            .unwrap();
            let script = workflow["jobs"]["recommendations"]["steps"]
                .as_array()
                .unwrap()
                .iter()
                .find(|step| step["name"] == "Post public E2E recommendations")
                .unwrap()["run"]
                .as_str()
                .unwrap()
                .to_owned();
            let directory = tempfile::tempdir().unwrap();
            let gh = directory.path().join("gh");
            fs::write(
                &gh,
                r#"#!/bin/bash
set -euo pipefail
method=GET input= endpoint= paginate=false slurp=false
while (( $# )); do
  case "$1" in
    api) shift ;;
    --paginate) paginate=true; shift ;;
    --slurp) slurp=true; shift ;;
    --method) method=$2; shift 2 ;;
    --input) input=$2; shift 2 ;;
    repos/*) endpoint=$1; shift ;;
    *) exit 2 ;;
  esac
done
if [[ $method != GET ]]; then
  jq -cn --arg method "$method" --arg endpoint "$endpoint" --slurpfile payload "$input" \
    '{method: $method, endpoint: $endpoint, body: $payload[0].body}' >> mutations
  echo '{}'
elif [[ $endpoint == repos/NVIDIA/NemoClaw/pulls/42 ]]; then
  if [[ -e seen ]]; then cat next-pr; else touch seen; cat pr; fi
elif [[ $endpoint == 'repos/NVIDIA/NemoClaw/issues/42/comments?per_page=100' ]]; then
  filter='.[0]'
  [[ $paginate != true ]] || filter='.[]'
  [[ $slurp != true ]] || filter="[$filter]"
  jq "$filter" comments
else
  echo 'Unexpected fixture request' >&2; exit 2
fi
"#,
            )
            .unwrap();
            fs::set_permissions(gh, fs::Permissions::from_mode(0o700)).unwrap();
            Self {
                directory,
                script,
                sha: "a".repeat(40),
            }
        }

        fn pr(&self) -> Value {
            serde_json::json!({"state":"open", "draft":false, "base":{"ref":"v1"}, "head":{"sha":self.sha}})
        }

        fn selection(&self) -> Value {
            serde_json::json!({
                "commit":self.sha,
                "runners":{"gpu":["gpu-one"], "dgx-station":["station-two"], "dgx-spark":[], "hosted":["ignored-case"]},
                "cases":{
                    "gpu-one":{"run":true,"reason":"image/vllm/Dockerfile changed, an input of a runtime image this case runs"},
                    "station-two":{"run":true,"reason":"could not analyze changes since base (https://PRIVATE-SENTINEL.invalid); running every case"},
                    "ignored-case":{"run":true,"reason":"PRIVATE-SENTINEL"}
                },
                "execution_url":"https://PRIVATE-SENTINEL.invalid/run", "status":"PRIVATE-SENTINEL",
                "runner":"PRIVATE-SENTINEL", "artifact":"PRIVATE-SENTINEL", "timing":"PRIVATE-SENTINEL"
            })
        }

        fn publish(
            &self,
            selection: Value,
            pr: Value,
            comments: Value,
            next_pr: Option<Value>,
        ) -> Result<Vec<Value>, (std::process::Output, Vec<Value>)> {
            let root = self.directory.path();
            for (name, value) in [
                ("pr", pr.clone()),
                ("next-pr", next_pr.unwrap_or(pr)),
                ("comments", comments),
            ] {
                fs::write(root.join(name), value.to_string()).unwrap();
            }
            for name in ["seen", "mutations"] {
                let _ = fs::remove_file(root.join(name));
            }
            let path = std::env::join_paths(
                [root.to_path_buf()]
                    .into_iter()
                    .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
            )
            .unwrap();
            let output = Command::new("bash")
                .args(["--noprofile", "--norc", "-e", "-o", "pipefail", "-c"])
                .arg(&self.script)
                .env_clear()
                .env("PATH", path)
                .env("RUNNER_TEMP", root)
                .env("GITHUB_REPOSITORY", "NVIDIA/NemoClaw")
                .env("GITHUB_REF_NAME", "pull-request/42")
                .env("GITHUB_SHA", &self.sha)
                .env("GH_TOKEN", "fixture")
                .env("RECOMMENDATIONS", selection.to_string())
                .current_dir(root)
                .output()
                .unwrap();
            let writes = fs::read_to_string(root.join("mutations"))
                .unwrap_or_default()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            if output.status.success() {
                Ok(writes)
            } else {
                Err((output, writes))
            }
        }
    }

    #[test]
    fn current_pr_receives_only_public_case_recommendations() {
        let fixture = Fixture::new();
        let mut selection = fixture.selection();
        selection["runners"]["dgx-spark"] = serde_json::json!(["spark-openclaw"]);
        selection["cases"]["spark-openclaw"] = serde_json::json!({
            "run": true, "reason": "examples/platforms/docker/vllm/dgx-spark/openclaw-dgx-spark.yaml changed"
        });
        let writes = fixture
            .publish(selection, fixture.pr(), serde_json::json!([[]]), None)
            .unwrap();
        assert_eq!(
            writes.len(),
            1,
            "An eligible current PR should receive one recommendation comment"
        );
        let body = writes[0]["body"].as_str().unwrap();
        assert!(body.contains(&fixture.sha), "Identify the analyzed commit");
        assert!(
            body.contains("gpu-one")
                && body.contains("station-two")
                && body.contains("`spark-openclaw`"),
            "Name the selected hardware cases"
        );
        assert!(
            !body.contains("PRIVATE-SENTINEL"),
            "Exclude raw diagnostics and execution metadata"
        );
        assert!(
            !body.contains("ignored-case"),
            "Exclude cases outside the hardware selection"
        );
        assert!(
            body.starts_with(MARKER),
            "Identify the bot-owned recommendation comment"
        );
    }

    #[test]
    fn groups_automatically_selected_cases_under_one_public_reason() {
        let fixture = Fixture::new();
        let mut selection = fixture.selection();
        for id in ["gpu-one", "station-two"] {
            selection["cases"][id]["reason"] =
                serde_json::json!("every case runs: PRIVATE-SENTINEL");
        }
        let writes = fixture
            .publish(selection, fixture.pr(), serde_json::json!([[]]), None)
            .unwrap();
        let body = writes[0]["body"].as_str().unwrap();
        assert!(body.contains("## Selected hardware E2Es"));
        assert!(body.contains("run automatically"));
        assert_eq!(
            body.matches("Shared code or test infrastructure changed.")
                .count(),
            1
        );
        assert!(body.contains("gpu-one") && body.contains("station-two"));
        assert!(!body.contains("PRIVATE-SENTINEL"));
    }

    /// The catalog metadata `changes cases` reports for a page row's case.
    fn scenario(title: &str, example: &str) -> Value {
        serde_json::json!({"title": title, "example": example})
    }

    #[test]
    fn selected_catalog_cases_say_what_they_cover_and_link_their_example() {
        let fixture = Fixture::new();
        let mut selection = fixture.selection();
        let example = "examples/platforms/docker/vllm/dgx-station/hermes-dgx-station.yaml";
        selection["scenarios"] = serde_json::json!({
            "station-two": scenario("Hermes with Nemotron 3.5 Super VL on DGX Station", example),
            "ignored-case": scenario("Unselected catalog row", "examples/ignored.yaml"),
        });
        let writes = fixture
            .publish(selection, fixture.pr(), serde_json::json!([[]]), None)
            .unwrap();
        let body = writes[0]["body"].as_str().unwrap();
        assert!(
            body.contains(&format!(
                "- `station-two`: Hermes with Nemotron 3.5 Super VL on DGX Station ([example](https://github.com/NVIDIA/NemoClaw/blob/{}/{example}))",
                fixture.sha
            )),
            "Say what a catalog case covers and link its example at the analyzed commit: {body}"
        );
        assert!(
            body.lines().any(|line| line == "- `gpu-one`"),
            "Keep a case without catalog metadata as its ID: {body}"
        );
        assert!(
            !body.contains("Unselected catalog row"),
            "Describe only selected cases: {body}"
        );
    }

    #[test]
    fn unsafe_catalog_metadata_falls_back_to_the_case_id() {
        let fixture = Fixture::new();
        let mut selections = Vec::new();
        for metadata in [
            scenario(
                "Hermes](https://PRIVATE-SENTINEL.invalid)",
                "examples/a.yaml",
            ),
            scenario("Hermes @PRIVATE-SENTINEL", "examples/a.yaml"),
            scenario(&"x".repeat(200), "examples/a.yaml"),
            scenario(
                "Hermes on DGX Station",
                "https://PRIVATE-SENTINEL.invalid/a.yaml",
            ),
            scenario("Hermes on DGX Station", "examples/../PRIVATE-SENTINEL.yaml"),
            serde_json::json!("PRIVATE-SENTINEL"),
        ] {
            let mut selection = fixture.selection();
            selection["scenarios"] = serde_json::json!({"station-two": metadata});
            selections.push(selection);
        }
        let mut whole = fixture.selection();
        whole["scenarios"] = serde_json::json!("PRIVATE-SENTINEL");
        selections.push(whole);
        for selection in selections {
            let writes = fixture
                .publish(selection, fixture.pr(), serde_json::json!([[]]), None)
                .unwrap();
            let body = writes[0]["body"].as_str().unwrap();
            assert!(
                body.lines().any(|line| line == "- `station-two`"),
                "Fall back to the case ID: {body}"
            );
            assert!(
                !body.contains("PRIVATE-SENTINEL") && !body.contains("xxxxxxxxxx"),
                "{body}"
            );
        }
    }

    fn own_comment() -> Value {
        serde_json::json!({"id":99,"user":{"login":"github-actions[bot]","type":"Bot"},"body":format!("{MARKER}\nold recommendations")})
    }

    #[test]
    fn updates_its_comment_on_a_later_page_without_touching_human_comments() {
        let fixture = Fixture::new();
        let human =
            serde_json::json!({"id":12,"user":{"login":"reviewer","type":"User"},"body":MARKER});
        let comments = serde_json::json!([[human], [own_comment()]]);
        let writes = fixture
            .publish(fixture.selection(), fixture.pr(), comments, None)
            .unwrap();
        assert_eq!(writes.len(), 1, "Refresh one bot-owned comment");
        assert_eq!(writes[0]["method"], "PATCH");
        assert_eq!(
            writes[0]["endpoint"], "repos/NVIDIA/NemoClaw/issues/comments/99",
            "Leave the human comment untouched"
        );
    }

    #[test]
    fn no_match_refreshes_the_previous_recommendations() {
        let fixture = Fixture::new();
        let mut selection = fixture.selection();
        selection["runners"]["gpu"] = serde_json::json!([]);
        selection["runners"]["dgx-station"] = serde_json::json!([]);
        let writes = fixture
            .publish(
                selection,
                fixture.pr(),
                serde_json::json!([[own_comment()]]),
                None,
            )
            .unwrap();
        assert_eq!(writes.len(), 1);
        let body = writes[0]["body"].as_str().unwrap();
        assert!(body.contains(&fixture.sha));
        assert!(body.contains("No hardware E2Es selected"));
        assert!(!body.contains("gpu-one"), "Clear the previous selection");
    }

    #[test]
    fn ineligible_and_superseded_heads_do_not_publish() {
        let fixture = Fixture::new();
        for (field, value) in [
            ("draft", serde_json::json!(true)),
            ("state", serde_json::json!("closed")),
            ("base", serde_json::json!({"ref":"main"})),
            ("head", serde_json::json!({"sha":"b".repeat(40)})),
        ] {
            let mut ineligible = fixture.pr();
            ineligible[field] = value;
            for (pr, next) in [(ineligible.clone(), None), (fixture.pr(), Some(ineligible))] {
                let writes = fixture
                    .publish(fixture.selection(), pr, serde_json::json!([[]]), next)
                    .unwrap();
                assert!(
                    writes.is_empty(),
                    "Do not publish for an ineligible {field}, including after pagination"
                );
            }
        }
    }

    #[test]
    fn invalid_plan_data_does_not_reach_a_public_comment() {
        let fixture = Fixture::new();
        let mut wrong_commit = fixture.selection();
        wrong_commit["commit"] = serde_json::json!("b".repeat(40));
        let mut unsafe_id = fixture.selection();
        unsafe_id["runners"]["gpu"] = serde_json::json!(["bad](https://PRIVATE-SENTINEL.invalid)"]);
        let mut unselected = fixture.selection();
        unselected["cases"]["gpu-one"]["run"] = serde_json::json!(false);
        let mut invalid_spark = fixture.selection();
        invalid_spark["runners"]["dgx-spark"] = serde_json::json!(false);
        for selection in [wrong_commit, unsafe_id, unselected, invalid_spark] {
            let (output, writes) = fixture
                .publish(selection, fixture.pr(), serde_json::json!([[]]), None)
                .unwrap_err();
            assert!(writes.is_empty());
            assert!(!String::from_utf8_lossy(&output.stderr).contains("PRIVATE-SENTINEL"));
        }
    }
}

/// Execute the plan's suite selection against a GitHub fixture: only
/// copy-pr-bot's push of an open, non-draft v1 PR's current head runs the
/// hardware cases, only NVIDIA/NemoClaw runs Live / Brev, and a manual run of
/// the HCL cases starts only from v1 or a copied pull request branch.
#[cfg(unix)]
#[test]
fn the_plan_runs_hardware_brev_and_hcl_suites_only_for_admitted_events() {
    use std::{os::unix::fs::PermissionsExt, process::Command};

    let workflow: Value = serde_saphyr::from_str(
        &fs::read_to_string(repository().join(".github/workflows/validation-plan.yml")).unwrap(),
    )
    .unwrap();
    let script = workflow["jobs"]["plan"]["steps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|step| step["name"] == "Select the run's suite")
        .expect("the plan selects the run's suite")["run"]
        .as_str()
        .unwrap();
    let fixture = tempfile::tempdir().unwrap();
    let gh = fixture.path().join("gh");
    fs::write(
        &gh,
        "#!/bin/bash\n[[ \"$2\" == repos/NVIDIA/NemoClaw/pulls/42 ]] || exit 2\nprintf '%s\\n' \"$PR\"\n",
    )
    .unwrap();
    fs::set_permissions(&gh, fs::Permissions::from_mode(0o700)).unwrap();
    let path = std::env::join_paths(
        [fixture.path().to_path_buf()]
            .into_iter()
            .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
    )
    .unwrap();
    let sha = "a".repeat(40);
    let base = "b".repeat(40);
    let pr = |state: &str, draft: bool, base_ref: &str, head: &str| {
        serde_json::json!({
            "state": state, "draft": draft,
            "base": {"ref": base_ref, "sha": base}, "head": {"sha": head}
        })
        .to_string()
    };
    let current = pr("open", false, "v1", &sha);
    let draft = pr("open", true, "v1", &sha);
    let closed = pr("closed", false, "v1", &sha);
    let other_base = pr("open", false, "main", &sha);
    let moved = pr("open", false, "v1", "newer-head");
    let upstream = "NVIDIA/NemoClaw";
    let bot = "copy-pr-bot[bot]";
    // (event, requested suite, repository, ref, actor, pull request, suite or None for a refusal)
    let cases = [
        (
            "pull_request",
            "",
            upstream,
            "refs/pull/42/merge",
            "author",
            "",
            Some("ci"),
        ),
        (
            "push",
            "",
            upstream,
            "refs/heads/v1",
            "maintainer",
            "",
            Some("ci"),
        ),
        (
            "push",
            "",
            upstream,
            "refs/tags/v0.1.0",
            "maintainer",
            "",
            Some("ci"),
        ),
        (
            "workflow_dispatch",
            "ci",
            upstream,
            "refs/heads/v1",
            "operator",
            "",
            Some("ci"),
        ),
        (
            "push",
            "",
            upstream,
            "refs/heads/pull-request/42",
            bot,
            current.as_str(),
            Some("hardware"),
        ),
        (
            "push",
            "",
            upstream,
            "refs/heads/pull-request/42",
            "another-writer",
            current.as_str(),
            Some("none"),
        ),
        (
            "push",
            "",
            "fork/NemoClaw",
            "refs/heads/pull-request/42",
            bot,
            current.as_str(),
            Some("none"),
        ),
        (
            "push",
            "",
            upstream,
            "refs/heads/pull-request/42",
            bot,
            draft.as_str(),
            Some("none"),
        ),
        (
            "push",
            "",
            upstream,
            "refs/heads/pull-request/42",
            bot,
            closed.as_str(),
            Some("none"),
        ),
        (
            "push",
            "",
            upstream,
            "refs/heads/pull-request/42",
            bot,
            other_base.as_str(),
            Some("none"),
        ),
        (
            "push",
            "",
            upstream,
            "refs/heads/pull-request/42",
            bot,
            moved.as_str(),
            Some("none"),
        ),
        (
            "push",
            "",
            upstream,
            "refs/heads/run-brev-v1-e2e/candidate",
            "maintainer",
            "",
            Some("brev"),
        ),
        (
            "push",
            "",
            "fork/NemoClaw",
            "refs/heads/run-brev-v1-e2e/candidate",
            "author",
            "",
            Some("none"),
        ),
        (
            "workflow_dispatch",
            "brev",
            upstream,
            "refs/heads/v1",
            "operator",
            "",
            Some("brev"),
        ),
        (
            "workflow_dispatch",
            "brev",
            upstream,
            "refs/heads/feature",
            "operator",
            "",
            Some("none"),
        ),
        (
            "workflow_dispatch",
            "hcl",
            upstream,
            "refs/heads/v1",
            "operator",
            "",
            Some("hcl"),
        ),
        (
            "workflow_dispatch",
            "hcl",
            upstream,
            "refs/heads/pull-request/42",
            "operator",
            "",
            Some("hcl"),
        ),
        (
            "workflow_dispatch",
            "hcl",
            upstream,
            "refs/heads/feature",
            "operator",
            "",
            None,
        ),
    ];
    for (event, requested, repository, reference, actor, pull_request, expected) in cases {
        let output_file = fixture.path().join("output");
        fs::write(&output_file, "").unwrap();
        let output = Command::new("bash")
            .args([
                "--noprofile",
                "--norc",
                "-e",
                "-o",
                "pipefail",
                "-c",
                script,
            ])
            .env("PATH", &path)
            .env("EVENT", event)
            .env("REQUESTED", requested)
            .env("GITHUB_REPOSITORY", repository)
            .env("GITHUB_REF", reference)
            .env(
                "GITHUB_REF_NAME",
                reference.trim_start_matches("refs/heads/"),
            )
            .env("GITHUB_SHA", &sha)
            .env("GITHUB_ACTOR", actor)
            .env("GITHUB_OUTPUT", &output_file)
            .env("GITHUB_STEP_SUMMARY", fixture.path().join("summary"))
            .env("PR", pull_request)
            .output()
            .unwrap();
        let outputs = fs::read_to_string(&output_file).unwrap();
        let case = format!("{event} {requested} of {reference} in {repository} by {actor}");
        let Some(expected) = expected else {
            assert!(!output.status.success(), "{case} is refused");
            continue;
        };
        assert!(
            output.status.success(),
            "{case}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            outputs
                .lines()
                .any(|line| line == format!("suite={expected}")),
            "{case} selects {expected}: {outputs}"
        );
        if expected == "hardware" {
            assert!(
                outputs.lines().any(|line| line == format!("base={base}")),
                "{case} compares with the pull request's base: {outputs}"
            );
        }
    }
}

#[cfg(unix)]
fn workflow_script(file: &str, job: &str, step: &str) -> String {
    let workflow: Value = serde_saphyr::from_str(
        &fs::read_to_string(repository().join(".github/workflows").join(file)).unwrap(),
    )
    .unwrap();
    workflow["jobs"][job]["steps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|candidate| candidate["name"] == step)
        .unwrap()["run"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[cfg(unix)]
#[test]
fn hardware_destroy_waits_for_confirmed_process_shutdown() {
    use std::{os::unix::fs::PermissionsExt, process::Command};
    let script = workflow_script("hcl-e2e.yml", "e2e", "Destroy");
    for stopped in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let run = root.path().join("run");
        fs::create_dir_all(run.join("deployment")).unwrap();
        fs::create_dir_all(run.join("reports")).unwrap();
        fs::create_dir_all(root.path().join("bundle/bin")).unwrap();
        fs::create_dir_all(root.path().join(".build")).unwrap();
        fs::write(
            run.join("reports/processes.json"),
            serde_json::json!({"started":true,"stopped":stopped}).to_string(),
        )
        .unwrap();
        for (path, content) in [
            (
                root.path().join("bundle/bin/nemoclaw"),
                "#!/bin/sh\ntouch \"$NEMOCLAW_HCL_RUN/mutated\"\nprintf '{\"outcome\":\"destroyed\"}\\n'\n",
            ),
            (root.path().join(".build/e2e"), "#!/bin/sh\nexit 0\n"),
        ] {
            fs::write(&path, content).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let output = Command::new("bash")
            .args(["-e", "-o", "pipefail", "-c", &script])
            .env("NEMOCLAW_HCL_RUN", &run)
            .env("NEMOCLAW_TEST_BUNDLE", root.path().join("bundle"))
            .env("GITHUB_WORKSPACE", root.path())
            .output()
            .unwrap();
        assert_eq!(
            output.status.success(),
            stopped,
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(
            run.join("mutated").exists(),
            stopped,
            "an uncertain process must retain its deployment"
        );
    }
}

#[cfg(unix)]
#[test]
fn missing_hardware_state_does_not_prove_deployment_never_started() {
    use std::process::Command;
    let script = workflow_script("hcl-e2e.yml", "e2e", "Destroy");
    for (persistent, started, allowed) in [
        (true, true, false),
        (true, false, true),
        (false, true, true),
    ] {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join("reports")).unwrap();
        fs::write(
            root.path().join("reports/processes.json"),
            serde_json::json!({"started":started,"stopped":true}).to_string(),
        )
        .unwrap();
        let output = Command::new("bash")
            .args(["-e", "-o", "pipefail", "-c", &script])
            .env("NEMOCLAW_HCL_RUN", root.path())
            .env("NEMOCLAW_HCL_PERSISTENT", persistent.to_string())
            .output()
            .unwrap();
        assert_eq!(
            output.status.success(),
            allowed,
            "persistent={persistent} started={started}: missing state cannot authorize hardware cache recovery"
        );
        let cleanup = root.path().join("reports/cleanup.json");
        if persistent && started {
            let receipt: Value = serde_json::from_slice(
                &fs::read(cleanup).expect("unavailable state must be reported"),
            )
            .unwrap();
            assert_eq!(receipt["succeeded"], false);
            assert_eq!(receipt["state"], "unavailable");
        } else {
            assert!(
                !cleanup.exists(),
                "a verified no-op must not report failed state cleanup"
            );
        }
    }
}

#[cfg(unix)]
#[test]
fn retained_resource_purge_reports_success_only_after_its_command_finishes() {
    use std::{os::unix::fs::PermissionsExt, process::Command};
    let script = workflow_script(
        "hcl-e2e.yml",
        "e2e",
        "Remove this hardware run's retained Docker resources",
    );
    for status in [1, 0] {
        let root = tempfile::tempdir().unwrap();
        let run = root.path().join("run");
        fs::create_dir_all(run.join("deployment")).unwrap();
        fs::create_dir_all(run.join("reports")).unwrap();
        fs::create_dir(root.path().join(".build")).unwrap();
        let executable = root.path().join(".build/e2e");
        fs::write(&executable, format!("#!/bin/sh\nexit {status}\n")).unwrap();
        fs::set_permissions(executable, fs::Permissions::from_mode(0o700)).unwrap();
        let output = Command::new("bash")
            .args(["-e", "-o", "pipefail", "-c", &script])
            .env("NEMOCLAW_HCL_RUN", &run)
            .env("GITHUB_WORKSPACE", root.path())
            .output()
            .unwrap();
        assert_eq!(output.status.success(), status == 0);
        let receipt: Value = serde_json::from_slice(
            &fs::read(run.join("reports/retained-cleanup.json"))
                .expect("purge must report its own outcome"),
        )
        .unwrap();
        assert_eq!(
            receipt["succeeded"],
            status == 0,
            "destroy and cache receipts cannot establish final purge completion"
        );
    }
}

#[cfg(unix)]
#[test]
fn cache_recovery_requires_a_completed_destroy_even_after_the_scenario_stopped() {
    use std::{os::unix::fs::PermissionsExt, process::Command};
    let script = workflow_script(
        "hcl-e2e.yml",
        "e2e",
        "Release this run's cached model mount",
    );
    let root = tempfile::tempdir().unwrap();
    let run = root.path().join("run");
    fs::create_dir_all(run.join("reports")).unwrap();
    fs::create_dir_all(root.path().join(".build")).unwrap();
    fs::write(run.join("case.yaml"), "").unwrap();
    fs::write(
        run.join("reports/processes.json"),
        r#"{"started":true,"stopped":true}"#,
    )
    .unwrap();
    let executable = root.path().join(".build/e2e");
    fs::write(
        &executable,
        "#!/bin/sh\ntouch \"$NEMOCLAW_HCL_RUN/recovered\"\n",
    )
    .unwrap();
    fs::set_permissions(executable, fs::Permissions::from_mode(0o700)).unwrap();
    for outcome in ["failure", "cancelled", "skipped", "", "success"] {
        let output = Command::new("bash")
            .args(["-e", "-o", "pipefail", "-c", &script])
            .env("NEMOCLAW_HCL_RUN", &run)
            .env("NEMOCLAW_HCL_DOCUMENT", run.join("case.yaml"))
            .env("NEMOCLAW_HCL_DESTROY_OUTCOME", outcome)
            .env("GITHUB_WORKSPACE", root.path())
            .output()
            .unwrap();
        assert_eq!(
            output.status.success(),
            outcome == "success",
            "{outcome}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(
            run.join("recovered").exists(),
            outcome == "success",
            "cache recovery must not race an uncertain destroy"
        );
    }
}

#[cfg(unix)]
#[test]
fn the_hardware_plan_keeps_every_selected_arm64_target() {
    use std::{os::unix::fs::PermissionsExt, process::Command};

    let script = workflow_script("validation-plan.yml", "plan", "Select live HCL cases");
    let fixture = tempfile::tempdir().unwrap();
    let cargo = fixture.path().join("cargo");
    fs::write(&cargo, "#!/bin/sh\nprintf '%s\\n' \"$SELECTION\"\n").unwrap();
    fs::set_permissions(&cargo, fs::Permissions::from_mode(0o700)).unwrap();
    let path = std::env::join_paths(
        [fixture.path().to_path_buf()]
            .into_iter()
            .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
    )
    .unwrap();
    for (suite, target, station, spark, expected) in [
        ("hardware", "dgx-station", false, true, vec!["dgx-spark"]),
        ("hardware", "dgx-station", true, false, vec!["dgx-station"]),
        (
            "hardware",
            "dgx-station",
            true,
            true,
            vec!["dgx-station", "dgx-spark"],
        ),
        ("hardware", "dgx-station", false, false, vec![]),
        ("hcl", "dgx-spark", true, true, vec!["dgx-spark"]),
        ("hcl", "dgx-station", true, true, vec!["dgx-station"]),
        ("hcl", "rtx-pro-6000", true, true, vec![]),
    ] {
        let selection = serde_json::json!({
            "cases": {}, "nvidia_key": [], "runners": {
                "gpu": [],
                "dgx-station": if station { vec!["station-openclaw"] } else { vec![] },
                "dgx-spark": if spark { vec!["spark-openclaw"] } else { vec![] }
            }
        });
        let output_file = fixture.path().join("output");
        fs::write(&output_file, "").unwrap();
        let output = Command::new("bash")
            .args(["-e", "-o", "pipefail", "-c", &script])
            .env("PATH", &path)
            .env("SELECTION", selection.to_string())
            .env("SUITE", suite)
            .env("TARGET", target)
            .env("FULL", "false")
            .env("BASE", "base")
            .env("HARDWARE_BASE", "base")
            .env("RUNNER_TEMP", fixture.path())
            .env("GITHUB_OUTPUT", &output_file)
            .env("GITHUB_STEP_SUMMARY", fixture.path().join("summary"))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let outputs: std::collections::BTreeMap<_, _> = fs::read_to_string(output_file)
            .unwrap()
            .lines()
            .map(|line| {
                let (key, value) = line.split_once('=').unwrap();
                (key.to_owned(), value.to_owned())
            })
            .collect();
        assert_eq!(
            outputs["arm64"],
            (!expected.is_empty()).to_string(),
            "{selection}"
        );
        let cases: Value = serde_json::from_str(&outputs["hcl_cases"]).unwrap();
        assert_eq!(
            cases["arm64_targets"],
            serde_json::json!(expected),
            "{suite} {target}"
        );
    }
}

#[cfg(unix)]
#[test]
fn station_and_spark_accept_the_same_admitted_events() {
    use std::process::Command;
    let script = workflow_script("hcl-e2e.yml", "cases", "Select target");
    let fixture = tempfile::tempdir().unwrap();
    for target in ["dgx-station", "dgx-spark"] {
        for (event, actor, reference, admitted) in [
            ("push", "copy-pr-bot[bot]", "pull-request/42", true),
            ("workflow_dispatch", "operator", "v1", true),
            ("push", "another-writer", "pull-request/42", false),
            ("push", "copy-pr-bot[bot]", "v1", false),
            ("pull_request", "author", "42/merge", false),
        ] {
            let output_file = fixture.path().join("output");
            fs::write(&output_file, "").unwrap();
            let output = Command::new("bash")
                .args(["-e", "-o", "pipefail", "-c", &script])
                .env("TARGET", target)
                .env("GITHUB_EVENT_NAME", event)
                .env("GITHUB_ACTOR", actor)
                .env("GITHUB_REF_NAME", reference)
                .env("GITHUB_OUTPUT", &output_file)
                .output()
                .unwrap();
            assert_eq!(
                output.status.success(),
                admitted,
                "{target} {event} {actor} {reference}"
            );
            if admitted {
                let label = if target == "dgx-spark" {
                    "colossus-gb10"
                } else {
                    "colossus-gb300"
                };
                assert!(
                    fs::read_to_string(&output_file)
                        .unwrap()
                        .lines()
                        .any(|line| line == format!("runner={label}"))
                );
            }
        }
    }
}

#[cfg(unix)]
#[test]
fn station_cases_bind_their_own_harness_example_and_images() {
    use std::process::Command;
    let workflow: Value = serde_saphyr::from_str(
        &fs::read_to_string(repository().join(".github/workflows/hcl-e2e.yml")).unwrap(),
    )
    .unwrap();
    let script = workflow["jobs"]["e2e"]["steps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|step| step["name"] == "Select the case's agent images")
        .unwrap()["run"]
        .as_str()
        .unwrap();
    for harness in ["openclaw", "hermes"] {
        let fixture = tempfile::tempdir().unwrap();
        let output_file = fixture.path().join("outputs");
        let output = Command::new("bash")
            .args(["-e", "-o", "pipefail", "-c", script])
            .current_dir(repository())
            .env("NEMOCLAW_HCL_CASE", format!("station-{harness}"))
            // As the cases job lists them, from the case registry.
            .env(
                "DOCUMENTS",
                serde_json::json!({
                    format!("station-{harness}"): nemoclaw_build::hcl_cases::files(
                        &repository(),
                        &format!("station-{harness}"),
                    )
                    .unwrap()[0]
                })
                .to_string(),
            )
            .env("GITHUB_OUTPUT", &output_file)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let values: std::collections::BTreeMap<String, String> = fs::read_to_string(output_file)
            .unwrap()
            .lines()
            .map(|line| {
                let (k, v) = line.split_once('=').unwrap();
                (k.into(), v.into())
            })
            .collect();
        assert_eq!(
            values["document"],
            format!("examples/platforms/docker/vllm/dgx-station/{harness}-dgx-station.yaml")
        );
        assert_eq!(values["primary"], harness);
        assert_eq!(
            values["suffix"],
            if harness == "hermes" { "" } else { "-openclaw" }
        );
    }
}

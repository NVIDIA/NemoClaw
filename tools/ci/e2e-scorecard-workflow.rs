// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Run the scorecard's publishing step with fake GitHub and Slack commands.

use std::{
    env,
    io::Write,
    process::{Command, Stdio},
};

const WORKFLOW: &str = include_str!("../../.github/workflows/e2e-scorecard.yml");
const PARTIAL_RESULTS: &str = r#"[{"jobs":[
    {"id":11,"name":"linux_amd64 / E2E / E2E Docker tests","conclusion":"success"},
    {"id":12,"name":"windows_amd64 / E2E installer","conclusion":"cancelled"}
]}]"#;

fn scorecard(conclusion: &str, jobs: &str) -> Vec<u8> {
    let (_, publisher) = WORKFLOW
        .split_once("      - name: Post E2E results\n")
        .expect("find the publishing step");
    let (_, run) = publisher
        .split_once("        run: |\n")
        .expect("find the publishing step's Bash script");
    let publisher = run
        .lines()
        .take_while(|line| line.is_empty() || line.starts_with("          "))
        .map(|line| line.strip_prefix("          ").unwrap_or(line))
        .collect::<Vec<_>>()
        .join("\n");
    // Capture the submitted payload on stdout and return the HTTP status separately.
    let script = format!(
        r#"exec 3>&1
gh() {{ printf '%s' "$SCORECARD_TEST_JOBS"; }}
curl() {{ cat >&3; printf '200'; }}
{publisher}
"#
    );
    let output = Command::new("bash")
        .args(["-eo", "pipefail", "-c", &script])
        .env_clear()
        .env("PATH", env::var_os("PATH").expect("find Bash and jq"))
        .env("GITHUB_SERVER_URL", "https://github.com")
        .env("GITHUB_REPOSITORY", "NVIDIA/NemoClaw")
        .env("RUN_BRANCH", "v1")
        .env("RUN_ID", "48204461498")
        .env("RUN_ATTEMPT", "1")
        .env("RUN_NUMBER", "4206")
        .env("HEAD_SHA", "fdfd86832aba5b8bedceb380af06c9d2afecf788")
        .env("RUN_CONCLUSION", conclusion)
        .env("RUN_MODE", "Push")
        .env("SELECTED_SUITE", "")
        .env("RUN_ACTOR", "")
        .env("SLACK_WEBHOOK_URL", "https://example.invalid/webhook")
        .env("SCORECARD_TEST_JOBS", jobs)
        .output()
        .expect("run the publishing step");
    assert!(
        output.status.success(),
        "publishing step failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    output.stdout
}

fn assert_card(payload: &[u8], heading: &str, color: &str, job_ids: &str) {
    let mut jq = Command::new("jq")
        .args(["-e", "--arg", "heading", heading])
        .args(["--arg", "color", color, "--argjson", "job_ids", job_ids])
        .arg(
            r#".attachments[0] as $card |
              [$card.blocks[] | select(.type == "section") | .text.text] as $sections |
              ($sections | join("\n")) as $details |
              ($card.blocks[0] | .type == "section" and .text.text == "*\($heading)*") and
              ($card.fallback | contains($heading)) and
              $card.color == $color and
              all($job_ids[]; . as $job | $details | test("/job/\($job)[/#|>]"))"#,
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .expect("check the Slack payload");
    jq.stdin.take().unwrap().write_all(payload).unwrap();
    assert!(
        jq.wait().unwrap().success(),
        "expected {heading:?}, {color:?}, and links for job IDs {job_ids}: {}",
        String::from_utf8_lossy(payload)
    );
}

#[test]
fn cancelled_e2e_job_does_not_mark_a_completed_run_cancelled() {
    let card = scorecard("success", PARTIAL_RESULTS);
    assert_card(&card, "E2E incomplete on v1", "warning", "[12]");
}

#[test]
fn cancelled_workflow_is_distinguished_from_an_incomplete_e2e_result() {
    let card = scorecard("cancelled", PARTIAL_RESULTS);
    assert_card(&card, "Run cancelled on v1", "warning", "[12]");
}

#[test]
fn ci_failure_outside_e2e_is_reported_as_a_ci_failure() {
    let card = scorecard(
        "failure",
        r#"[{"jobs":[
            {"id":11,"name":"linux_amd64 / E2E / E2E Docker tests","conclusion":"success"},
            {"id":13,"name":"darwin_arm64 / Unit tests 2 of 2","conclusion":"failure"}
        ]}]"#,
    );
    assert_card(&card, "CI failed on v1", "danger", "[13]");
}

#[test]
fn failed_e2e_takes_precedence_when_another_e2e_job_is_cancelled() {
    let card = scorecard(
        "failure",
        r#"[{"jobs":[
            {"id":11,"name":"linux_amd64 / E2E / E2E Docker tests","conclusion":"failure"},
            {"id":12,"name":"windows_amd64 / E2E installer","conclusion":"cancelled"}
        ]}]"#,
    );
    assert_card(&card, "E2E failed on v1", "danger", "[11,12]");
}

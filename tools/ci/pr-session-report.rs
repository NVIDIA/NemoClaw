// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use std::{env, fs, process::ExitCode};

const START: &str = "<!-- agent-session-report:v1 -->";
const START_V1_1: &str = "<!-- agent-session-report:v1.1 -->";
const START_V1_2: &str = "<!-- agent-session-report:v1.2 -->";
const START_V1_3: &str = "<!-- agent-session-report:v1.3 -->";
const END: &str = "<!-- /agent-session-report -->";
const OPENING: &str = "<summary>Authoring session — opening</summary>";

/// Check report structure and token-count syntax without auditing source evidence.
/// A v1.1 report splits Tokens and Session window into `session: ... \| task: ...`.
/// A v1.2 report adds a Session key row and holds no UUID-shaped text.
/// A v1.3 report takes the Harness name from a fixed list and model ids without spaces.
fn validate(body: &str) -> Result<(), &'static str> {
    let body = body.replace("\r\n", "\n");
    let body = body.trim();
    if !body.starts_with("<details>\n")
        || !body.ends_with("\n</details>")
        || body.matches("<details").count() != 1
        || body.matches("</details>").count() != 1
    {
        return Err("wrap the comment in <details> without an open attribute");
    }
    let (version, start) = [START, START_V1_1, START_V1_2, START_V1_3]
        .into_iter()
        .enumerate()
        .find(|(_, s)| body.matches(s).count() == 1)
        .unwrap_or((1, START_V1_1));
    let (v1_1, v1_2, v1_3) = (version >= 1, version >= 2, version >= 3);
    if body.matches(start).count() != 1
        || body.matches(END).count() != 1
        || (v1_1 && body.matches("<!-- agent-session-report:").count() != 1)
    {
        return Err(
            "include exactly one v1, v1.1, v1.2 or v1.3 report; see .github/SESSION_REPORT_TEMPLATE.md",
        );
    }
    let before_report = body.split_once(start).unwrap().0;
    if body.matches("<summary>").count() != 1
        || body.matches("</summary>").count() != 1
        || !before_report
            .split_once("<summary>")
            .and_then(|(_, rest)| rest.split_once("</summary>"))
            .is_some_and(|(title, _)| !title.trim().is_empty())
    {
        return Err("include one nonempty summary before the report table");
    }
    if v1_2 && has_uuid(body) {
        return Err(
            "remove the UUID-shaped text: from v1.2 the Session key is the only session identifier the public report may hold",
        );
    }
    let report = body
        .split_once(start)
        .unwrap()
        .1
        .split_once(END)
        .ok_or("report end must follow its start")?
        .0;
    let mut lines = report
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty());
    if lines.next() != Some("| Field | Status | Value | Evidence or limit |")
        || lines.next() != Some("| --- | --- | --- | --- |")
    {
        return Err("use the report table header from .github/SESSION_REPORT_TEMPLATE.md");
    }
    let fields = [
        "Harness",
        "Session key",
        "Skills",
        "Instruction files",
        "Tool calls",
        "Tokens",
        "Session window",
        "Compactions",
        "Models",
        "Reasoning levels",
    ];
    let mut seen = std::collections::BTreeSet::new();
    for line in lines {
        let (mut cells, mut from) = (Vec::new(), 0);
        for (at, _) in line.match_indices('|') {
            // From v1.1, `\|` is a pipe inside a cell.
            if !(v1_1 && line[..at].ends_with('\\')) {
                cells.push(line[from..at].trim());
                from = at + 1;
            }
        }
        cells.push(line[from..].trim());
        if cells.len() != 6 || !cells[0].is_empty() || !cells[5].is_empty() {
            return Err(if v1_1 {
                "each report row must have four cells; write a pipe inside a cell as \\|"
            } else {
                "each report row must have four cells; use semicolons inside cells"
            });
        }
        let (field, status, value, evidence) = (cells[1], cells[2], cells[3], cells[4]);
        if !fields.contains(&field) || (field == "Session key" && !v1_2) || !seen.insert(field) {
            return Err("report fields must be known and unique");
        }
        if !matches!(status, "recorded" | "partial" | "unavailable") {
            return Err("status must be recorded, partial, or unavailable");
        }
        if value.is_empty() || evidence.is_empty() || evidence == "-" {
            return Err("every field needs a value and evidence or an availability limit");
        }
        if (status == "unavailable") != (value == "-") {
            return Err("use '-' only for unavailable values");
        }
        if field == "Session key"
            && (status == "partial"
                || status == "recorded"
                    && !(value.len() == 12
                        && value
                            .bytes()
                            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))))
        {
            return Err(
                "Session key must be 12 lowercase hex characters, or unavailable; never partial",
            );
        }
        if v1_3 && field == "Harness" && status != "unavailable" && !harness(value, status) {
            return Err(
                "Harness must be <name> <version> with a name from Codex CLI, Codex Desktop, Claude Code, Pi, Cursor, OpenCode, Devin or Other; the name alone needs partial",
            );
        }
        if v1_3
            && field == "Models"
            && status != "unavailable"
            && !value
                .split("; ")
                .all(|id| !id.is_empty() && !id.contains(char::is_whitespace))
        {
            return Err("Models must be provider model ids separated by '; ', with no spaces");
        }
        if field == "Tokens" && status != "unavailable" && !v1_1 {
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
                return Err(
                    "Tokens must use input: N; cached input: N; output: N with nonnegative integer counts",
                );
            }
        }
        if v1_1 && matches!(field, "Tokens" | "Session window") && status != "unavailable" {
            let (session, task) = value
                .split_once(" \\| ")
                .and_then(|(s, t)| Some((s.strip_prefix("session: ")?, t.strip_prefix("task: ")?)))
                .filter(|(_, t)| !t.contains(" \\| ") && (*t != "unknown" || status == "partial"))
                .ok_or("Tokens and Session window must be session: ... \\| task: ...; task: unknown needs partial")?;
            let task = (task != "unknown").then_some(task);
            if field == "Tokens" {
                let session = counts(session).ok_or("Tokens session counts are malformed")?;
                if let Some(task) = task {
                    let task = counts(task).ok_or("Tokens task counts are malformed")?;
                    if task
                        .iter()
                        .zip(session)
                        .any(|(task, session)| *task > session)
                    {
                        return Err("Tokens task counts must not exceed session counts");
                    }
                }
            } else if !std::iter::once(session).chain(task).all(|part| {
                part.split_once(" to ")
                    .and_then(|(start, rest)| Some((start, rest.rsplit_once(", ")?)))
                    .is_some_and(|(a, (b, c))| [a, b, c].iter().all(|t| !t.trim().is_empty()))
            }) {
                return Err("each Session window part must be <start> to <end>, <elapsed>");
            }
        }
    }
    if seen.len() != fields.len() - usize::from(!v1_2) {
        return Err("include all report fields, even when unavailable");
    }
    Ok(())
}

/// Accept a listed harness name and its versions in order; the name alone only when partial.
fn harness(value: &str, status: &str) -> bool {
    let names = [
        "Codex CLI",
        "Codex Desktop",
        "Claude Code",
        "Pi",
        "Cursor",
        "OpenCode",
        "Devin",
        "Other",
    ];
    names.iter().any(|name| match value.strip_prefix(name) {
        Some("") => status == "partial",
        Some(rest) => rest.strip_prefix(' ').is_some_and(|versions| {
            versions.split("; ").all(|version| {
                version.starts_with(|c: char| c.is_ascii_digit())
                    && version
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b".+-".contains(&b))
            })
        }),
        None => false,
    })
}

/// Find 8-4-4-4-12 hex text, the shape of a raw session id.
fn has_uuid(text: &str) -> bool {
    text.as_bytes().windows(36).any(|w| {
        w.iter().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => *b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
    })
}

/// Parse a v1.1 `input: N; cached input: N; output: N` value.
fn counts(value: &str) -> Option<[u128; 3]> {
    let mut parts = value.split(';');
    let [a, b, c] = ["input:", "cached input:", "output:"].map(|label| {
        let n = parts.next()?.trim().strip_prefix(label)?.trim();
        n.bytes()
            .all(|d| d.is_ascii_digit())
            .then(|| n.parse().ok())?
    });
    parts.next().is_none().then_some([a?, b?, c?])
}

fn check(args: &[String]) -> Result<(), &'static str> {
    if args.first().map(String::as_str) == Some("--pr") {
        let description = fs::read_to_string(args.get(1).ok_or("expected a PR description file")?)
            .map_err(|_| "cannot read PR description file")?;
        if description.contains("<!-- agent-session-report:")
            || description.contains(END)
            || description.contains(OPENING)
        {
            return Err("keep session reports in separate comments, outside the PR description");
        }
        let comments = args[2..]
            .iter()
            .map(|path| fs::read_to_string(path).map_err(|_| "cannot read PR-author comment file"))
            .collect::<Result<Vec<_>, _>>()?;
        let mut openings = comments.iter().filter(|body| body.contains(OPENING));
        let opening = openings
            .next()
            .ok_or("PR author must post an opening report comment")?;
        if openings.next().is_some() {
            return Err("PR author must have exactly one opening report comment");
        }
        return validate(opening);
    }
    args.first()
        .ok_or("expected a report comment file")
        .and_then(|path| {
            let body = fs::read_to_string(path).map_err(|_| "cannot read report comment file")?;
            validate(&body)
        })
}

fn main() -> ExitCode {
    match check(&env::args().skip(1).collect::<Vec<_>>()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("Session report: {message}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn posted_report_acceptance_cases() {
        let directory = env::temp_dir().join(format!("report-cases-{}", std::process::id()));
        fs::create_dir(&directory).unwrap();
        for (name, body) in [
            ("description", "Description".to_string()),
            ("opening", report()),
            (
                "later",
                report().replace(OPENING, "<summary>Later report</summary>"),
            ),
            ("expanded", report().replace("<details>", "<details open>")),
            ("malformed", report().replace("| Models |", "| Skills |")),
        ] {
            fs::write(directory.join(name), body).unwrap();
        }
        let cases = [
            (true, "description opening"),
            (true, "description opening later description"),
            (false, "description"),
            (false, "description later"),
            (false, "description opening opening"),
            (false, "opening"),
            (false, "opening opening"),
            (false, "description expanded"),
            (false, "description malformed"),
            (false, "description missing-file"),
        ];
        let results: Vec<_> = cases
            .iter()
            .map(|(_, files)| {
                let args = std::iter::once("--pr".to_string())
                    .chain(
                        files
                            .split_whitespace()
                            .map(|name| directory.join(name).to_str().unwrap().to_string()),
                    )
                    .collect::<Vec<_>>();
                check(&args).is_ok()
            })
            .collect();
        fs::remove_dir_all(directory).unwrap();
        for ((expected, files), actual) in cases.iter().zip(results) {
            assert_eq!(actual, *expected, "{files}");
        }
    }

    #[test]
    fn session_key_row_starts_at_v1_2_and_is_the_only_session_id() {
        let key =
            "| Session key | recorded | 1afc20ca1707 | SHA-256 prefix of the Codex session id |";
        let uuid_path = "~/.codex/0b7e5c2a-4f1d-4c8e-9a36-2D51F0E8B7C4.jsonl";
        let v1_2 = report()
            .replace(START, START_V1_2)
            .replace("| Skills |", &format!("{key}\n| Skills |"))
            .replace(
                "recorded | input: 120; cached input: 80; output: 25",
                "unavailable | -",
            )
            .replace(
                "recorded | 2026-10-27T12:00Z to 2026-10-27T12:10Z; 10 min",
                "unavailable | -",
            );
        let v1_1 = v1_2.replace(START_V1_2, START_V1_1);
        assert!(validate(&v1_2).is_ok());
        assert!(validate(&v1_1.replace(key, "")).is_ok());
        assert!(validate(&v1_1).is_err());
        for (from, to) in [
            (key, ""),
            ("1afc20ca1707", "1AFC20CA1707"),
            ("1afc20ca1707", "1afc20ca170"),
            ("recorded | 1afc20ca1707", "partial | 1afc20ca1707"),
            ("Codex session id", uuid_path),
        ] {
            assert!(validate(&v1_2.replace(from, to)).is_err(), "{to}");
        }
        // Earlier versions are not tightened.
        assert!(validate(&report().replace("Earlier context", uuid_path)).is_ok());
    }

    #[test]
    fn harness_names_and_model_ids_are_checked_from_v1_3() {
        let v1_3 = include_str!("../../.github/SESSION_REPORT_TEMPLATE.md");
        let harness = "| Harness | unavailable | - | Authoring harness evidence unavailable. |";
        let models = "| Models | unavailable | - | Authoring model history unavailable. |";
        for (row, ok) in [
            ("| Harness | recorded | Codex CLI 0.163.0 |", true),
            ("| Harness | recorded | Claude Code 2.4.1-beta+3 |", true),
            ("| Harness | partial | Cursor |", true),
            (
                "| Harness | recorded | Claude Code 2.1.300; 2.1.305 |",
                true,
            ),
            (
                "| Harness | recorded | Claude Code 2.1.300, 2.1.305 |",
                false,
            ),
            (
                "| Models | recorded | claude-opus-5-5; nvidia/llama-3.3-nemotron-super-49b-v1 |",
                true,
            ),
            ("| Harness | recorded | Claude 2.4.1 |", false),
            ("| Harness | recorded | pi 0.9.2 |", false),
            ("| Harness | recorded | Pi; 0.9.2 |", false),
            ("| Harness | recorded | Codex 0.163.0 |", false),
            ("| Harness | recorded | Claude Code |", false),
            ("| Harness | partial | Cursor latest |", false),
            ("| Models | recorded | Claude Opus 5.5 |", false),
        ] {
            let target = if row.starts_with("| Harness") {
                harness
            } else {
                models
            };
            let body = v1_3.replace(target, &format!("{row} Session record |"));
            assert_eq!(validate(&body).is_ok(), ok, "{row}");
            // Earlier versions are not tightened.
            assert!(
                validate(&body.replace(START_V1_3, START_V1_2)).is_ok(),
                "{row}"
            );
        }
    }

    #[test]
    fn missing_report_is_rejected_even_when_prose_mentions_skills() {
        assert!(validate("## Changes\nRead skills and ran tests.").is_err());
    }

    /// A complete opening report shared by the validation cases.
    fn report() -> String {
        format!(
            "<details>\n<summary>Authoring session — opening</summary>\n\n{START}\n| Field | Status | Value | Evidence or limit |\n| --- | --- | --- | --- |\n\
| Harness | recorded | Codex | Authoring session header |\n\
| Skills | partial | test-driven-development (complete read) | Earlier context unavailable |\n\
| Instruction files | partial | AGENTS.md (complete read); WRITING.md (injected) | Full contents retained; earlier injection coverage unavailable |\n\
| Tool calls | recorded | read: 2; shell: 1 | Recorded invocations, including failed attempts |\n\
| Tokens | recorded | input: 120; cached input: 80; output: 25 | Last cumulative usage at cutoff |\n\
| Session window | recorded | 2026-10-27T12:00Z to 2026-10-27T12:10Z; 10 min | First event through report cutoff |\n\
| Compactions | recorded | 0 | Complete session record through cutoff |\n\
| Models | unavailable | - | Model metadata absent |\n\
| Reasoning levels | unavailable | - | Level metadata absent |\n{END}\n\n</details>"
        )
    }

    #[test]
    fn incomplete_or_ambiguous_reports_are_rejected() {
        let valid = report();
        for invalid in [
            format!("{START}\n{END}"),
            format!("{END}\n{START}"),
            format!("{valid}\n{valid}"),
            valid.replace("| Models | unavailable | - | Model metadata absent |\n", ""),
            valid.replace("| Models |", "| Skills |"),
            valid.replace("| recorded |", "| compliant |"),
            valid.replace("| 0 |", "| |"),
            valid.replace("| Model metadata absent |", "| |"),
            valid.replace("| unavailable | - |", "| unavailable | 0 |"),
            valid.replace(
                "| partial | test-driven-development (complete read) |",
                "| partial | - |",
            ),
            valid.replace("| Models |", "| Extra |"),
        ] {
            assert!(validate(&invalid).is_err(), "accepted malformed report");
        }
    }

    #[test]
    fn recorded_partial_and_unavailable_fields_are_valid() {
        assert!(validate(&report()).is_ok());
    }

    #[test]
    fn windows_line_endings_are_accepted() {
        assert!(validate(&report().replace('\n', "\r\n")).is_ok());
    }

    #[test]
    fn collapsed_report_has_one_summary_before_its_table() {
        for invalid in [
            report().replace(OPENING, ""),
            report().replace(OPENING, &format!("{OPENING}\n{OPENING}")),
            report()
                .replace(OPENING, "")
                .replace(END, &format!("{END}\n{OPENING}")),
        ] {
            assert!(validate(&invalid).is_err());
        }
    }

    #[test]
    fn report_comments_must_be_collapsed() {
        let collapsed = report();
        assert!(validate(&collapsed).is_ok());
        for invalid in [
            collapsed.replace("<details>", ""),
            collapsed.replace("<details>", "<details open>"),
            collapsed.replace("<details>", "<details open=\"false\">"),
            collapsed.replace("</details>", ""),
        ] {
            assert!(
                validate(&invalid).is_err(),
                "accepted an uncollapsed report"
            );
        }
    }

    #[test]
    fn skills_do_not_replace_the_instruction_files_field() {
        let body = report()
            .lines()
            .filter(|line| !line.starts_with("| Instruction files |"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(validate(&body).is_err());
    }

    #[test]
    /// Require Tokens even when every other report field is present.
    fn tokens_are_required_even_when_other_fields_are_complete() {
        let body = report()
            .lines()
            .filter(|line| !line.starts_with("| Tokens |"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(validate(&body).is_err());
    }

    #[test]
    /// Keep lower bounds and unavailable counters valid alongside complete reports.
    fn tokens_accept_recorded_partial_and_unavailable_evidence() {
        let row = "| Tokens | recorded | input: 120; cached input: 80; output: 25 | Last cumulative usage at cutoff |";
        for replacement in [
            row,
            "| Tokens | partial | input: 120; cached input: 80; output: 25 | Earlier usage is missing; counts are lower bounds |",
            "| Tokens | unavailable | - | Inspected authoring record has no usage counters |",
        ] {
            assert!(validate(&report().replace(row, replacement)).is_ok());
        }
    }

    #[test]
    /// Reject scalar or malformed Tokens values without rejecting recorded zeros.
    fn recorded_and_partial_tokens_require_three_nonnegative_counts() {
        let row = "| Tokens | recorded | input: 120; cached input: 80; output: 25 | Last cumulative usage at cutoff |";
        for status in ["recorded", "partial"] {
            for value in [
                "0",
                "input: 120; output: 25",
                "input: 120; cached input: 80; output: -1",
                "input: 120; cached input: 80; output: 1.5",
                "input: 120; cached input: 80; output: unknown",
                "input: 120; input: 80; output: 25",
                "input: 120; cached input: 80; output: 25; total: 145",
                "input: ; cached input: 80; output: 25",
            ] {
                let replacement =
                    format!("| Tokens | {status} | {value} | Last cumulative usage at cutoff |");
                assert!(
                    validate(&report().replace(row, &replacement)).is_err(),
                    "accepted malformed {status} Tokens value: {value}"
                );
            }
            let zeros = format!(
                "| Tokens | {status} | input: 0; cached input: 0; output: 0 | Recorded zero usage |"
            );
            assert!(validate(&report().replace(row, &zeros)).is_ok());
        }
    }

    #[test]
    fn template_with_all_fields_unavailable_is_valid() {
        assert!(validate(include_str!("../../.github/SESSION_REPORT_TEMPLATE.md")).is_ok());
    }

    #[test]
    fn prose_and_shell_syntax_in_values_are_inert_data() {
        let body = report().replace(
            "test-driven-development (complete read)",
            "$(exit 42); `false`; <script>",
        );
        assert!(validate(&body).is_ok());
    }
}

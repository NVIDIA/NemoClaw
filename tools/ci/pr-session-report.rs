// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use std::{env, fs, process::ExitCode};

const START: &str = "<!-- agent-session-report:v1 -->";
const START_V1_1: &str = "<!-- agent-session-report:v1.1 -->";
const END: &str = "<!-- /agent-session-report -->";
const OPENING: &str = "<summary>Authoring session — opening</summary>";

/// Check report structure and token-count syntax without auditing source evidence.
/// A v1 report keeps the v1 rules; a v1.1 report splits Tokens and Session window
/// into session and task parts joined by an escaped pipe.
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
    let start = [START, START_V1_1]
        .into_iter()
        .find(|start| body.contains(start))
        .filter(|start| {
            body.matches("<!-- agent-session-report:").count() == 1
                && body.matches(start).count() == 1
        });
    let Some(start) = start.filter(|_| body.matches(END).count() == 1) else {
        return Err(
            "include exactly one v1 or v1.1 report; see .github/SESSION_REPORT_TEMPLATE.md",
        );
    };
    let v1_1 = start == START_V1_1;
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
        let cells = if v1_1 {
            split_unescaped(line)
        } else {
            line.split('|').map(str::trim).collect()
        };
        if cells.len() != 6 || !cells[0].is_empty() || !cells[5].is_empty() {
            return Err(if v1_1 {
                "each report row must have four cells; write a pipe inside a cell as \\|"
            } else {
                "each report row must have four cells; use semicolons inside cells"
            });
        }
        let (field, status, value, evidence) = (cells[1], cells[2], cells[3], cells[4]);
        if !fields.contains(&field) || !seen.insert(field) {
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
        if status == "unavailable" {
            continue;
        }
        if field == "Tokens" && !v1_1 && token_counts(value).is_none() {
            return Err(
                "Tokens must use input: N; cached input: N; output: N with nonnegative integer counts",
            );
        }
        if field == "Tokens" && v1_1 {
            let (session, task) = session_and_task(value, status)
                .ok_or("Tokens must use session: <counts> \\| task: <counts> or task: unknown with partial")?;
            let session = token_counts(session).ok_or(
                "Tokens session part must use input: N; cached input: N; output: N with nonnegative integer counts",
            )?;
            if let Some(task) = task {
                let task = token_counts(task).ok_or(
                    "Tokens task part must use input: N; cached input: N; output: N with nonnegative integer counts",
                )?;
                if task
                    .iter()
                    .zip(session)
                    .any(|(task, session)| (task.len(), *task) > (session.len(), session))
                {
                    return Err("Tokens task counts must not exceed session counts");
                }
            }
        }
        if field == "Session window" && v1_1 {
            let (session, task) = session_and_task(value, status).ok_or(
                "Session window must use session: <window> \\| task: <window> or task: unknown with partial",
            )?;
            if !std::iter::once(session).chain(task).all(is_window) {
                return Err("each Session window part must be <start> to <end>, <elapsed>");
            }
        }
    }
    if seen.len() != fields.len() {
        return Err("include all report fields, even when unavailable");
    }
    Ok(())
}

/// Split a v1.1 row at pipes without a backslash before them.
fn split_unescaped(line: &str) -> Vec<&str> {
    let mut cells = Vec::new();
    let mut from = 0;
    for (index, _) in line.match_indices('|') {
        if !line[..index].ends_with('\\') {
            cells.push(line[from..index].trim());
            from = index + 1;
        }
    }
    cells.push(line[from..].trim());
    cells
}

/// Parse `input: N; cached input: N; output: N` into its digit strings, without leading zeros.
fn token_counts(value: &str) -> Option<[&str; 3]> {
    let mut parts = value.split(';');
    let mut counts = ["", "", ""];
    for (count, label) in counts
        .iter_mut()
        .zip(["input:", "cached input:", "output:"])
    {
        let digits = parts.next()?.trim().strip_prefix(label)?.trim();
        if digits.is_empty() || !digits.bytes().all(|digit| digit.is_ascii_digit()) {
            return None;
        }
        let trimmed = digits.trim_start_matches('0');
        *count = if trimmed.is_empty() { "0" } else { trimmed };
    }
    parts.next().is_none().then_some(counts)
}

/// Split `session: A \| task: B` into A and B; B is None for `task: unknown`, which needs `partial`.
fn session_and_task<'a>(value: &'a str, status: &str) -> Option<(&'a str, Option<&'a str>)> {
    let (session, task) = value.split_once(" \\| ")?;
    let session = session.strip_prefix("session: ")?;
    let task = task.strip_prefix("task: ")?;
    if task.contains(" \\| ") {
        return None;
    }
    match task {
        "unknown" => (status == "partial").then_some((session, None)),
        _ => Some((session, Some(task))),
    }
}

/// Check the shape `<start> to <end>, <elapsed>`; timestamp and elapsed formats are not checked in v1.1.
fn is_window(part: &str) -> bool {
    part.split_once(" to ")
        .and_then(|(start, rest)| Some((start, rest.rsplit_once(", ")?)))
        .is_some_and(|(start, (end, elapsed))| {
            [start, end, elapsed]
                .iter()
                .all(|text| !text.trim().is_empty())
        })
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

    // Report v1.1 (#15417): Tokens and Session window give the session and the task.
    // Rule ids (V-1, S-2, TK-1, SW-1, ...) refer to the report v1.1 format rules.

    const START_V1_1: &str = "<!-- agent-session-report:v1.1 -->";
    const TOKENS_V1_1: &str = "| Tokens | recorded | session: input: 4812300; cached input: 4690112; output: 61204 \\| task: input: 402118; cached input: 391500; output: 5870 | Usage counters at task start and at cutoff |";
    const WINDOW_V1_1: &str = "| Session window | recorded | session: 2026-12-10T14:02:11Z to 2026-12-10T18:04:00Z, 4h 1m \\| task: 2026-12-10T17:52:30Z to 2026-12-10T18:04:00Z, 0h 11m | First event, task's first event, and cutoff |";

    /// Replace the row for `field` in `body` with `row`.
    fn with_row(body: &str, field: &str, row: &str) -> String {
        let prefix = format!("| {field} |");
        assert!(body.contains(&prefix), "no {field} row to replace");
        body.lines()
            .map(|line| if line.starts_with(&prefix) { row } else { line })
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// The shared v1 report under the v1.1 marker, with v1.1 Tokens and Session window rows.
    fn report_v1_1() -> String {
        let body = report().replace(START, START_V1_1);
        with_row(
            &with_row(&body, "Tokens", TOKENS_V1_1),
            "Session window",
            WINDOW_V1_1,
        )
    }

    /// Check every case and report all wrong verdicts at once, so one run shows each failure.
    fn expect(cases: &[(bool, String, &str)]) {
        let wrong: Vec<_> = cases
            .iter()
            .filter_map(|(accept, body, why)| match (validate(body), accept) {
                (Ok(()), false) => Some(format!("accepted, but should reject: {why}")),
                (Err(error), true) => Some(format!("rejected ({error}), but should accept: {why}")),
                _ => None,
            })
            .collect();
        assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
    }

    #[test]
    /// V-1: the start marker names a known version; the end marker is shared.
    fn report_versions_are_told_apart_by_the_start_marker() {
        let v1_1 = report_v1_1();
        let mut cases = vec![
            (true, v1_1.clone(), "a v1.1 report"),
            (true, report(), "a v1 report"),
            (
                false,
                v1_1.replace(START_V1_1, &format!("{START}\n{START_V1_1}")),
                "both a v1 and a v1.1 start marker",
            ),
            (
                false,
                v1_1.replace(START_V1_1, &format!("{START_V1_1}\n{START_V1_1}")),
                "two v1.1 start markers",
            ),
        ];
        for marker in ["v2", "v1.2", "v1.5", "v1.10", "V1.1", "v1.1.0", "v1."] {
            cases.push((
                false,
                v1_1.replace(
                    START_V1_1,
                    &format!("<!-- agent-session-report:{marker} -->"),
                ),
                "a start marker for a version that does not exist yet",
            ));
        }
        expect(&cases);
    }

    #[test]
    /// V-2: v1 reports keep the v1 rules, so the v1.1 forms are not accepted under the v1 marker.
    fn v1_reports_do_not_accept_the_v1_1_forms() {
        expect(&[
            (true, report(), "the v1 report"),
            (
                false,
                with_row(&report(), "Tokens", TOKENS_V1_1),
                "a v1.1 Tokens value under the v1 marker",
            ),
            (
                false,
                with_row(&report(), "Session window", WINDOW_V1_1),
                "a v1.1 Session window value under the v1 marker",
            ),
            (
                false,
                report().replace(
                    "| Last cumulative usage at cutoff |",
                    "| Last usage \\| cutoff |",
                ),
                "an escaped pipe under the v1 marker, which v1 splits as a cell",
            ),
        ]);
    }

    #[test]
    /// V-3: a v1.1 report is not held to rules that later versions add.
    fn v1_1_reports_are_not_held_to_later_rules() {
        let v1_1 = report_v1_1();
        expect(&[
            (
                true,
                v1_1.clone(),
                "harness without a version, per-tool tool calls, unavailable models and levels",
            ),
            (
                true,
                with_row(
                    &v1_1,
                    "Session window",
                    "| Session window | recorded | session: 2026-10-27T12:00Z to 2026-10-27T12:10Z, 10 min \\| task: 2026-10-27T12:05Z to 2026-10-27T12:10Z, 5 min | First event through report cutoff |",
                ),
                "minute timestamps and free-form elapsed time (their format rules start at v1.4)",
            ),
            (
                false,
                v1_1.replace(
                    "| Harness | recorded | Codex | Authoring session header |",
                    "| Harness | recorded | Codex | Authoring session header |\n| Session key | recorded | 1afc20ca1707 | SHA-256 prefix of the session id |",
                ),
                "a Session key row, which is not a v1.1 field",
            ),
        ]);
    }

    #[test]
    /// V-4: v1.1 keeps every v1 structure rule.
    fn v1_1_reports_keep_the_v1_structure_rules() {
        let v1_1 = report_v1_1();
        expect(&[
            (true, v1_1.clone(), "the v1.1 report"),
            (
                true,
                v1_1.replace('\n', "\r\n"),
                "the v1.1 report with Windows line endings",
            ),
            (
                false,
                v1_1.replace("<details>", "<details open>"),
                "an expanded report",
            ),
            (false, v1_1.replace(OPENING, ""), "a report with no summary"),
            (
                false,
                v1_1.replace("| Field | Status |", "| Name | Status |"),
                "a changed header",
            ),
            (
                false,
                v1_1.replace(
                    "| Compactions | recorded | 0 | Complete session record through cutoff |\n",
                    "",
                ),
                "a missing field",
            ),
            (
                false,
                v1_1.replace("| Models |", "| Skills |"),
                "a repeated field",
            ),
            (
                false,
                v1_1.replace("| Models |", "| Extra |"),
                "an unknown field",
            ),
            (
                false,
                v1_1.replace("| Compactions | recorded |", "| Compactions | compliant |"),
                "an unknown status",
            ),
            (
                false,
                v1_1.replace("| unavailable | - |", "| unavailable | 0 |"),
                "a value other than '-' with unavailable",
            ),
            (
                false,
                v1_1.replace("| Model metadata absent |", "| |"),
                "empty evidence",
            ),
        ]);
    }

    #[test]
    /// V-4: one v1.1 opening report per PR, outside the PR description.
    fn v1_1_opening_report_is_checked_on_the_pr() {
        let directory = env::temp_dir().join(format!("report-v1-1-cases-{}", std::process::id()));
        fs::create_dir(&directory).unwrap();
        for (name, body) in [
            ("description", "Description".to_string()),
            ("opening", report_v1_1()),
            (
                "in-description",
                format!("Description\n\n{}", report_v1_1()),
            ),
        ] {
            fs::write(directory.join(name), body).unwrap();
        }
        let run = |files: &str| {
            let args = std::iter::once("--pr".to_string())
                .chain(
                    files
                        .split_whitespace()
                        .map(|name| directory.join(name).to_str().unwrap().to_string()),
                )
                .collect::<Vec<_>>();
            check(&args)
        };
        let results = [
            (
                "description opening",
                run("description opening").is_ok(),
                true,
            ),
            (
                "description opening opening",
                run("description opening opening").is_ok(),
                false,
            ),
            (
                "in-description opening",
                run("in-description opening").is_ok(),
                false,
            ),
        ];
        fs::remove_dir_all(directory).unwrap();
        for (files, actual, expected) in results {
            assert_eq!(actual, expected, "{files}");
        }
    }

    #[test]
    /// S-2: from v1.1 a pipe inside a cell is written `\|`, and only bare pipes split cells.
    fn v1_1_splits_rows_only_at_unescaped_pipes() {
        let v1_1 = report_v1_1();
        let bare = TOKENS_V1_1.replace("\\|", "|");
        expect(&[
            (
                true,
                v1_1.replace(
                    "| Model metadata absent |",
                    "| Model metadata absent \\| checked twice |",
                ),
                "an escaped pipe in an evidence cell",
            ),
            (
                false,
                with_row(&v1_1, "Tokens", &bare),
                "a bare pipe between the Tokens session and task parts",
            ),
            (
                false,
                with_row(&v1_1, "Session window", &WINDOW_V1_1.replace("\\|", "|")),
                "a bare pipe between the Session window session and task parts",
            ),
        ]);
        let error = validate(&with_row(&v1_1, "Tokens", &bare)).unwrap_err();
        assert!(
            error.contains("\\|"),
            "the error for a bare pipe should say to write \\|, got: {error}"
        );
    }

    #[test]
    /// TK-1, TK-3: Tokens gives three counts for the session and for the task, or `task: unknown` when partial.
    fn v1_1_tokens_values() {
        let v1_1 = report_v1_1();
        let row = |status: &str, value: &str| {
            with_row(
                &v1_1,
                "Tokens",
                &format!(
                    "| Tokens | {status} | {value} | Usage counters at task start and at cutoff |"
                ),
            )
        };
        let session = "session: input: 4812300; cached input: 4690112; output: 61204";
        let task = "task: input: 402118; cached input: 391500; output: 5870";
        let mut cases = vec![
            (
                true,
                row("recorded", &format!("{session} \\| {task}")),
                "recorded session and task counts",
            ),
            (
                true,
                row("partial", &format!("{session} \\| {task}")),
                "partial session and task counts",
            ),
            (
                true,
                row(
                    "recorded",
                    "session: input: 0; cached input: 0; output: 0 \\| task: input: 0; cached input: 0; output: 0",
                ),
                "recorded zeros",
            ),
            (
                true,
                row("partial", &format!("{session} \\| task: unknown")),
                "an unknown task with partial",
            ),
            (true, row("unavailable", "-"), "unavailable Tokens"),
            (
                false,
                row("recorded", &format!("{session} \\| task: unknown")),
                "an unknown task with recorded",
            ),
            (
                false,
                row("partial", &format!("session: unknown \\| {task}")),
                "an unknown session",
            ),
            (
                false,
                row(
                    "recorded",
                    "input: 4812300; cached input: 4690112; output: 61204",
                ),
                "the v1 form under v1.1",
            ),
            (false, row("recorded", session), "a session part only"),
            (false, row("recorded", task), "a task part only"),
            (
                false,
                row("recorded", &format!("{task} \\| {session}")),
                "task before session",
            ),
            (
                false,
                row("recorded", &format!("{session} \\| {task} \\| {task}")),
                "a third part",
            ),
            (
                false,
                row("recorded", &format!("{session} \\| {session}")),
                "two session parts",
            ),
            (
                false,
                row("recorded", &format!("{session}; {task}")),
                "parts joined by a semicolon",
            ),
        ];
        for (label, bad) in [
            (
                "a comma in a count",
                "input: 4,812,300; cached input: 4690112; output: 61204",
            ),
            ("cached input missing", "input: 4812300; output: 61204"),
            (
                "labels without colons",
                "input 4812300; cached input 4690112; output 61204",
            ),
            (
                "a negative count",
                "input: 4812300; cached input: 4690112; output: -1",
            ),
            (
                "a decimal count",
                "input: 4812300; cached input: 4690112; output: 1.5",
            ),
            (
                "an empty count",
                "input: ; cached input: 4690112; output: 61204",
            ),
            (
                "a word for a count",
                "input: 4812300; cached input: 4690112; output: unknown",
            ),
            (
                "an extra counter",
                "input: 4812300; cached input: 4690112; output: 61204; total: 9",
            ),
            (
                "counters out of order",
                "cached input: 4690112; input: 4812300; output: 61204",
            ),
            (
                "a unit after a count",
                "input: 4812300 tokens; cached input: 4690112; output: 61204",
            ),
        ] {
            cases.push((
                false,
                row("recorded", &format!("session: {bad} \\| {task}")),
                label,
            ));
            cases.push((
                false,
                row(
                    "recorded",
                    &format!("{session} \\| task: {}", bad.replace("4812300", "402118")),
                ),
                label,
            ));
        }
        expect(&cases);
    }

    #[test]
    /// TK-2: each task count is at most the session count of the same kind.
    fn v1_1_task_tokens_do_not_exceed_session_tokens() {
        let v1_1 = report_v1_1();
        let row = |task: &str| {
            with_row(
                &v1_1,
                "Tokens",
                &format!(
                    "| Tokens | recorded | session: input: 100; cached input: 80; output: 20 \\| task: {task} | Usage counters at task start and at cutoff |"
                ),
            )
        };
        expect(&[
            (
                true,
                row("input: 100; cached input: 80; output: 20"),
                "task equal to session",
            ),
            (
                true,
                row("input: 99; cached input: 0; output: 1"),
                "task below session",
            ),
            (
                false,
                row("input: 101; cached input: 80; output: 20"),
                "task input above session input",
            ),
            (
                false,
                row("input: 100; cached input: 81; output: 20"),
                "task cached input above session cached input",
            ),
            (
                false,
                row("input: 100; cached input: 80; output: 70000"),
                "task output above session output",
            ),
        ]);
    }

    #[test]
    /// SW-1, SW-5: Session window gives `<start> to <end>, <elapsed>` for the session and the task.
    fn v1_1_session_window_values() {
        let v1_1 = report_v1_1();
        let row = |status: &str, value: &str| {
            with_row(
                &v1_1,
                "Session window",
                &format!(
                    "| Session window | {status} | {value} | First event, task's first event, and cutoff |"
                ),
            )
        };
        let session = "session: 2026-12-10T14:02:11Z to 2026-12-10T18:04:00Z, 4h 1m";
        let task = "task: 2026-12-10T17:52:30Z to 2026-12-10T18:04:00Z, 0h 11m";
        expect(&[
            (
                true,
                row("recorded", &format!("{session} \\| {task}")),
                "recorded session and task windows",
            ),
            (
                true,
                row("partial", &format!("{session} \\| {task}")),
                "partial session and task windows",
            ),
            (
                true,
                row("partial", &format!("{session} \\| task: unknown")),
                "an unknown task with partial",
            ),
            (true, row("unavailable", "-"), "unavailable Session window"),
            (
                false,
                row("recorded", &format!("{session} \\| task: unknown")),
                "an unknown task with recorded",
            ),
            (
                false,
                row("partial", &format!("session: unknown \\| {task}")),
                "an unknown session",
            ),
            (
                false,
                row(
                    "recorded",
                    "2026-12-10T14:02:11Z to 2026-12-10T18:04:00Z, 4h 1m",
                ),
                "the v1 form under v1.1",
            ),
            (false, row("recorded", session), "a session part only"),
            (
                false,
                row("recorded", &format!("{task} \\| {session}")),
                "task before session",
            ),
            (
                false,
                row("recorded", &format!("{session} \\| {task} \\| {task}")),
                "a third part",
            ),
            (
                false,
                row("recorded", &format!("{session}; {task}")),
                "parts joined by a semicolon",
            ),
            (
                false,
                row(
                    "recorded",
                    &format!("session: 2026-12-10T14:02:11Z to 2026-12-10T18:04:00Z \\| {task}"),
                ),
                "a session part with no elapsed time",
            ),
            (
                false,
                row(
                    "recorded",
                    &format!("session: 2026-12-10T14:02:11Z, 4h 1m \\| {task}"),
                ),
                "a session part with no end",
            ),
            (
                false,
                row(
                    "recorded",
                    &format!("{session} \\| task:  to 2026-12-10T18:04:00Z, 0h 11m"),
                ),
                "a task part with an empty start",
            ),
            (
                false,
                row(
                    "recorded",
                    &format!("{session} \\| task: 2026-12-10T17:52:30Z to 2026-12-10T18:04:00Z, "),
                ),
                "a task part with an empty elapsed time",
            ),
        ]);
    }
}

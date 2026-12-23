// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Pure-Rust lexical syntax highlighter for Rust source files.
//! Emits HTML lines with semantic CSS classes (`hl-kw`, `hl-ty`, `hl-str`,
//! `hl-cmt`, `hl-doc`, `hl-num`, `hl-mac`, `hl-lt`, `hl-attr`) and line numbers.

use std::fmt::Write as _;

const KEYWORDS: &[&str] = &[
    "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum", "extern",
    "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub",
    "ref", "return", "self", "Self", "static", "struct", "super", "trait", "true", "type",
    "unsafe", "use", "where", "while", "yield",
];

fn escape_html_char(c: char, out: &mut String) {
    match c {
        '&' => out.push_str("&amp;"),
        '<' => out.push_str("&lt;"),
        '>' => out.push_str("&gt;"),
        '"' => out.push_str("&quot;"),
        _ => out.push(c),
    }
}

fn push_escaped(s: &str, out: &mut String) {
    for c in s.chars() {
        escape_html_char(c, out);
    }
}

fn push_span(cls: &str, text: &str, out: &mut String) {
    out.push_str("<span class=\"");
    out.push_str(cls);
    out.push_str("\">");
    push_escaped(text, out);
    out.push_str("</span>");
}

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

fn is_ident_continue(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// Highlights Rust source code into numbered `<div class="code-line">` rows.
/// Lines inside `highlight_start..=highlight_end` (1-based) receive `.hl-target`.
pub fn highlight_rust_html(
    source: &str,
    highlight_start: Option<usize>,
    highlight_end: Option<usize>,
) -> String {
    let bytes = source.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut line_no = 1usize;
    let mut block_comment_depth = 0usize;

    let hl_start = highlight_start.unwrap_or(0);
    let hl_end = highlight_end.unwrap_or(hl_start);

    let mut out = String::with_capacity(source.len() * 2);
    let mut line_buf = String::with_capacity(256);

    let flush_line = |line_no: usize, line_buf: &mut String, out: &mut String| {
        let is_target = hl_start > 0 && line_no >= hl_start && line_no <= hl_end;
        let _ = write!(
            out,
            "<div class=\"code-line{}\" id=\"L{line_no}\"><span class=\"code-ln\">{line_no}</span><span class=\"code-src\">",
            if is_target { " hl-target" } else { "" }
        );
        if line_buf.is_empty() {
            out.push(' ');
        } else {
            out.push_str(line_buf);
        }
        out.push_str("</span></div>\n");
        line_buf.clear();
    };

    while i < len {
        // Handle newline cleanly
        if bytes[i] == b'\n' {
            flush_line(line_no, &mut line_buf, &mut out);
            line_no += 1;
            i += 1;
            continue;
        }
        if bytes[i] == b'\r' {
            i += 1;
            continue;
        }

        // Inside a multi-line block comment
        if block_comment_depth > 0 {
            let start = i;
            while i < len && bytes[i] != b'\n' && bytes[i] != b'\r' {
                if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    block_comment_depth += 1;
                    i += 2;
                } else if i + 1 < len && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    block_comment_depth -= 1;
                    i += 2;
                    if block_comment_depth == 0 {
                        break;
                    }
                } else {
                    i += 1;
                }
            }
            push_span("hl-cmt", &source[start..i], &mut line_buf);
            continue;
        }

        // Line comments (//, ///, //!)
        if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'/' {
            let start = i;
            let is_doc = i + 2 < len && (bytes[i + 2] == b'/' || bytes[i + 2] == b'!');
            while i < len && bytes[i] != b'\n' && bytes[i] != b'\r' {
                i += 1;
            }
            push_span(
                if is_doc { "hl-doc" } else { "hl-cmt" },
                &source[start..i],
                &mut line_buf,
            );
            continue;
        }

        // Block comment start /*
        if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            let start = i;
            block_comment_depth = 1;
            i += 2;
            while i < len && bytes[i] != b'\n' && bytes[i] != b'\r' && block_comment_depth > 0 {
                if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    block_comment_depth += 1;
                    i += 2;
                } else if i + 1 < len && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    block_comment_depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            push_span("hl-cmt", &source[start..i], &mut line_buf);
            continue;
        }

        // Raw string literals r#"..."# or br#"..."#
        if (bytes[i] == b'r' || (bytes[i] == b'b' && i + 1 < len && bytes[i + 1] == b'r'))
            && let Some(end) = match_raw_string(bytes, i)
        {
            let slice = &source[i..end];
            for (part_idx, part) in slice.split('\n').enumerate() {
                if part_idx > 0 {
                    flush_line(line_no, &mut line_buf, &mut out);
                    line_no += 1;
                }
                let clean = part.trim_end_matches('\r');
                if !clean.is_empty() {
                    push_span("hl-str", clean, &mut line_buf);
                }
            }
            i = end;
            continue;
        }

        // Normal string literals "..." or b"..."
        if bytes[i] == b'"' || (bytes[i] == b'b' && i + 1 < len && bytes[i + 1] == b'"') {
            let start = i;
            i += if bytes[i] == b'b' { 2 } else { 1 };
            while i < len {
                if bytes[i] == b'\\' && i + 1 < len {
                    i += 2;
                } else if bytes[i] == b'"' {
                    i += 1;
                    break;
                } else {
                    i += 1;
                }
            }
            let slice = &source[start..i];
            for (part_idx, part) in slice.split('\n').enumerate() {
                if part_idx > 0 {
                    flush_line(line_no, &mut line_buf, &mut out);
                    line_no += 1;
                }
                let clean = part.trim_end_matches('\r');
                if !clean.is_empty() {
                    push_span("hl-str", clean, &mut line_buf);
                }
            }
            continue;
        }

        // Attributes #[...] or #![...]
        if bytes[i] == b'#'
            && ((i + 1 < len && bytes[i + 1] == b'[')
                || (i + 2 < len && bytes[i + 1] == b'!' && bytes[i + 2] == b'['))
        {
            let start = i;
            let mut depth = 0usize;
            while i < len && bytes[i] != b'\n' && bytes[i] != b'\r' {
                if bytes[i] == b'[' {
                    depth += 1;
                } else if bytes[i] == b']' {
                    depth = depth.saturating_sub(1);
                    i += 1;
                    if depth == 0 {
                        break;
                    }
                    continue;
                }
                i += 1;
            }
            push_span("hl-attr", &source[start..i], &mut line_buf);
            continue;
        }

        // Char literals 'x' / '\n' vs lifetimes 'a / 'static
        if bytes[i] == b'\'' {
            if let Some(end) = match_char_literal(bytes, i) {
                push_span("hl-str", &source[i..end], &mut line_buf);
                i = end;
                continue;
            }
            if i + 1 < len && is_ident_start(bytes[i + 1]) {
                let start = i;
                i += 2;
                while i < len && is_ident_continue(bytes[i]) {
                    i += 1;
                }
                push_span("hl-lt", &source[start..i], &mut line_buf);
                continue;
            }
        }

        // Numeric literals
        if bytes[i].is_ascii_digit() {
            let start = i;
            i += 1;
            while i < len
                && (bytes[i].is_ascii_alphanumeric()
                    || bytes[i] == b'_'
                    || (bytes[i] == b'.' && i + 1 < len && bytes[i + 1].is_ascii_digit()))
            {
                i += 1;
            }
            push_span("hl-num", &source[start..i], &mut line_buf);
            continue;
        }

        // Identifiers, keywords, macros, PascalCase types
        if is_ident_start(bytes[i]) {
            let start = i;
            i += 1;
            while i < len && is_ident_continue(bytes[i]) {
                i += 1;
            }
            let ident = &source[start..i];
            if i < len && bytes[i] == b'!' && !(i + 1 < len && bytes[i + 1] == b'=') {
                i += 1;
                push_span("hl-mac", &source[start..i], &mut line_buf);
            } else if KEYWORDS.contains(&ident) {
                push_span("hl-kw", ident, &mut line_buf);
            } else if ident
                .chars()
                .next()
                .map(|c| c.is_ascii_uppercase())
                .unwrap_or(false)
                && ident.chars().any(|c| c.is_ascii_lowercase())
            {
                push_span("hl-ty", ident, &mut line_buf);
            } else {
                push_escaped(ident, &mut line_buf);
            }
            continue;
        }

        // Ordinary UTF-8 character
        let ch = source[i..].chars().next().unwrap();
        escape_html_char(ch, &mut line_buf);
        i += ch.len_utf8();
    }

    if !line_buf.is_empty() || source.is_empty() {
        flush_line(line_no, &mut line_buf, &mut out);
    }

    out
}

fn match_raw_string(bytes: &[u8], start: usize) -> Option<usize> {
    let mut i = start;
    if bytes[i] == b'b' {
        i += 1;
    }
    if i >= bytes.len() || bytes[i] != b'r' {
        return None;
    }
    i += 1;
    let mut hashes = 0usize;
    while i < bytes.len() && bytes[i] == b'#' {
        hashes += 1;
        i += 1;
    }
    if i >= bytes.len() || bytes[i] != b'"' {
        return None;
    }
    i += 1;
    while i < bytes.len() {
        if bytes[i] == b'"' {
            let mut matched = 0usize;
            while matched < hashes
                && i + 1 + matched < bytes.len()
                && bytes[i + 1 + matched] == b'#'
            {
                matched += 1;
            }
            if matched == hashes {
                return Some(i + 1 + hashes);
            }
        }
        i += 1;
    }
    Some(bytes.len())
}

fn match_char_literal(bytes: &[u8], start: usize) -> Option<usize> {
    let len = bytes.len();
    if start + 2 >= len || bytes[start] != b'\'' {
        return None;
    }
    if bytes[start + 1] == b'\\' {
        // Escaped char like '\n', '\x7f', '\u{1234}'
        let mut i = start + 2;
        while i < len && i <= start + 12 && bytes[i] != b'\n' {
            if bytes[i] == b'\'' {
                return Some(i + 1);
            }
            i += 1;
        }
        None
    } else if bytes[start + 1] != b'\'' && bytes[start + 1] != b'\n' {
        // Advance one UTF-8 char
        let s = std::str::from_utf8(&bytes[start + 1..]).ok()?;
        let ch = s.chars().next()?;
        let next = start + 1 + ch.len_utf8();
        if next < len && bytes[next] == b'\'' {
            Some(next + 1)
        } else {
            None
        }
    } else {
        None
    }
}

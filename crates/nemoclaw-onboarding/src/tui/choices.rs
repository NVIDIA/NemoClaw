// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Menu choice rows, multi-select checkboxes, and friendly image-label helpers.

use super::{
    labels::terminal_text,
    prism::{LIME, mix, rgb},
    view::{DIM, MUTED},
};
use ratatui::{
    style::{Color, Modifier, Style},
    text::{Line, Span},
};

pub(super) struct ChoiceItem {
    pub label: String,
    pub badge: Option<(String, Color)>,
    pub group: Option<ImageGroup>,
}

impl ChoiceItem {
    pub(super) fn plain(label: String) -> Self {
        Self {
            label,
            badge: None,
            group: None,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ImageGroup {
    Official,
    Local,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum CheckState {
    Checked,
    Unchecked,
    Disabled,
}

/// Strip any `@sha256:...` digest and registry/organization URL prefixes so an
/// image reads as a short, friendly name (for example `openclaw:local`).
pub(super) fn friendly_image_name(raw: &str) -> String {
    let without_digest = raw.split_once("@sha256:").map_or(raw, |(name, _)| name);
    without_digest
        .rsplit_once('/')
        .map_or(without_digest, |(_, leaf)| leaf)
        .to_owned()
}

/// Whether a Docker tag looks like a human-readable version or name rather
/// than an untagged placeholder or raw hex commit hash.
pub(super) fn is_real_tag(tag: &str) -> bool {
    !tag.is_empty()
        && tag != "<none>"
        && !(tag.len() >= 7 && tag.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

/// The algorithm and first 12 hex digits of `reference`'s digest, as Docker
/// abbreviates image IDs, or `None` when it names no digest.
pub(super) fn short_digest(reference: &str) -> Option<String> {
    let (_, hex) = reference.rsplit_once("@sha256:")?;
    Some(format!("sha256:{}", hex.get(..12)?))
}

pub(super) fn choice_line_with_badge(
    value: &str,
    badge: Option<(&str, Color)>,
    active: bool,
    width: usize,
    hotkey: Option<usize>,
    settle: f32,
) -> Line<'static> {
    // The marker grows into place as the selection arrives on a row; the
    // filled and hollow circles tell the rows apart without colour.
    let marker = match (active, settle) {
        (false, _) => "○",
        (true, settle) if settle < 0.34 => "∙",
        (true, settle) if settle < 0.67 => "•",
        (true, _) => "●",
    };
    // Subtle liquid color bloom as selection lands on a row (electric lime -> crisp white).
    let bloom = if active {
        let t = (1.0 - settle).clamp(0.0, 1.0);
        t * t
    } else {
        0.0
    };
    let hotkey_color = if active {
        rgb(mix((82, 121, 84), LIME, bloom * 0.9))
    } else {
        DIM
    };
    let marker_color = if active {
        rgb(mix((163, 230, 53), (235, 255, 175), bloom * 0.85))
    } else {
        MUTED
    };
    let active_fg = rgb(mix((238, 245, 238), LIME, bloom * 0.9));
    let mut spans = vec![
        Span::styled(
            hotkey.map_or_else(|| " ".to_owned(), |digit| digit.to_string()),
            Style::new().fg(hotkey_color),
        ),
        Span::raw(" "),
        Span::styled(marker, Style::new().fg(marker_color)),
        Span::raw("  "),
    ];
    let prefix_w = 5;
    let label = terminal_text(value);
    let label_style = if active {
        Style::new().fg(active_fg).add_modifier(Modifier::BOLD)
    } else {
        Style::new().fg(MUTED)
    };
    let Some((badge_text, badge_color)) = badge else {
        spans.push(Span::styled(label, label_style));
        return Line::from(spans);
    };
    let badge_clean = terminal_text(badge_text);
    let badge_w = Span::raw(badge_clean.as_str()).width();
    let max_label_w = width.saturating_sub(prefix_w + badge_w + 2);
    let shown = truncate_cells(&label, max_label_w);
    let shown_w = Span::raw(shown.as_str()).width();
    let gap = width.saturating_sub(prefix_w + shown_w + badge_w).max(2);
    spans.extend([
        Span::styled(shown, label_style),
        Span::raw(" ".repeat(gap)),
        Span::styled(badge_clean, Style::new().fg(badge_color)),
    ]);
    Line::from(spans)
}

pub(super) fn checkbox_line(
    label: &str,
    description: &str,
    state: CheckState,
    active: bool,
    label_col: usize,
    hotkey: Option<usize>,
    settle: f32,
) -> Line<'static> {
    let bloom = if active {
        let t = (1.0 - settle).clamp(0.0, 1.0);
        t * t
    } else {
        0.0
    };
    let hotkey_color = if active {
        rgb(mix((82, 121, 84), LIME, bloom * 0.9))
    } else {
        DIM
    };
    let chevron = if active { "›" } else { " " };
    let chevron_color = rgb(mix((163, 230, 53), LIME, bloom));
    let (box_glyph, box_color) = match state {
        CheckState::Checked => (
            "■",
            if active {
                rgb(mix(LIME, (240, 255, 195), bloom * 0.85))
            } else {
                rgb(LIME)
            },
        ),
        CheckState::Unchecked => (
            "□",
            if active {
                rgb(mix((163, 230, 53), LIME, bloom * 0.85))
            } else {
                MUTED
            },
        ),
        CheckState::Disabled => ("⊘", DIM),
    };
    let clean_label = terminal_text(label);
    let pad = label_col.saturating_sub(Span::raw(clean_label.as_str()).width()) + 3;
    let label_style = if active {
        Style::new()
            .fg(rgb(mix((238, 245, 238), LIME, bloom * 0.9)))
            .add_modifier(Modifier::BOLD)
    } else if state == CheckState::Checked {
        Style::new()
            .fg(rgb((212, 255, 130)))
            .add_modifier(Modifier::BOLD)
    } else {
        Style::new().fg(MUTED)
    };
    let desc_style = if active || state == CheckState::Checked {
        Style::new().fg(MUTED)
    } else {
        Style::new().fg(DIM)
    };
    let mut spans = vec![
        Span::styled(
            hotkey.map_or_else(|| " ".to_owned(), |digit| digit.to_string()),
            Style::new().fg(hotkey_color),
        ),
        Span::raw(" "),
        Span::styled(
            chevron,
            Style::new().fg(chevron_color).add_modifier(Modifier::BOLD),
        ),
        Span::raw(" "),
        Span::styled(box_glyph, Style::new().fg(box_color)),
        Span::raw("  "),
        Span::styled(clean_label, label_style),
    ];
    if !description.is_empty() {
        spans.push(Span::raw(" ".repeat(pad)));
        spans.push(Span::styled(terminal_text(description), desc_style));
    }
    Line::from(spans)
}

/// Truncate text to at most `max_cells` terminal columns, ending with an ellipsis
/// when shortened.
pub(super) fn truncate_cells(text: &str, max_cells: usize) -> String {
    if Span::raw(text).width() <= max_cells {
        return text.to_owned();
    }
    if max_cells == 0 {
        return String::new();
    }
    let limit = max_cells.saturating_sub(1);
    let mut out = String::new();
    let mut used = 0;
    for ch in text.chars() {
        let mut buf = [0u8; 4];
        let w = Span::raw(&*ch.encode_utf8(&mut buf)).width();
        if used + w > limit {
            break;
        }
        out.push(ch);
        used += w;
    }
    out.push('…');
    out
}

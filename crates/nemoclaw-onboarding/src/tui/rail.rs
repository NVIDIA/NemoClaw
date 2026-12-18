// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! The progressive vertical rail, active focus bar, Braille-to-text decode
//! transitions, inline discovery shimmer, and celebratory save wave.

use super::{
    app::RailStep,
    choices::truncate_cells,
    labels::terminal_text,
    motion::Scene,
    prism::{LIME, mix, ramp, rgb},
    view::{DIM, MUTED, NVIDIA_GREEN, WHITE},
};
use ratatui::{
    Frame,
    buffer::Buffer,
    layout::Rect,
    style::{Color, Modifier, Style},
    text::{Line, Span},
};

/// Earlier answers on the rail, quieter than the latest.
pub(super) const MUTED_VALUE: Color = Color::Rgb(196, 214, 196);

/// Widest label column across a set of rail or summary rows, capped so a
/// single long label cannot crush the value column.
pub(super) fn rail_label_width<'a>(labels: impl IntoIterator<Item = &'a str>) -> usize {
    labels
        .into_iter()
        .map(|label| Span::raw(label).width())
        .max()
        .unwrap_or(0)
        .min(24)
}

/// The shared `◇ <label>  ` prefix used by both the progressive rail and the
/// review summary so columns stay locked in place across the transition.
pub(super) fn rail_row_prefix(
    label: &str,
    label_width: usize,
    marker_color: Color,
) -> Vec<Span<'static>> {
    let clean = truncate_cells(&terminal_text(label), label_width);
    let pad = label_width.saturating_sub(Span::raw(clean.as_str()).width());
    vec![
        Span::styled("◇ ", Style::new().fg(marker_color)),
        Span::styled(
            format!("{clean}{}  ", " ".repeat(pad)),
            Style::new().fg(MUTED),
        ),
    ]
}

/// The latest `rows` completed steps as an aligned rail; when they don't
/// all fit, the first row counts the earlier ones.
pub(super) fn rail_lines(
    steps: &[&RailStep],
    rows: usize,
    width: u16,
    scene: &Scene,
) -> Vec<Line<'static>> {
    let label_width = rail_label_width(steps.iter().map(|step| step.label.as_str()));
    let hidden = steps.len().saturating_sub(rows);
    let mut lines = Vec::new();
    let shown = if hidden > 0 {
        lines.push(Line::from(Span::styled(
            format!("◇ {} earlier steps", hidden + 1),
            Style::new().fg(DIM),
        )));
        &steps[(hidden + 1).min(steps.len())..]
    } else {
        steps
    };
    let last = shown.len().saturating_sub(1);
    let used = 2 + label_width + 2;
    for (index, step) in shown.iter().enumerate() {
        let latest = index == last;
        let marker_color = if latest {
            rgb(mix((118, 185, 0), LIME, 0.35 + scene.pose.flash * 0.65))
        } else {
            NVIDIA_GREEN
        };
        let value = truncate_cells(
            &terminal_text(&step.value),
            usize::from(width).saturating_sub(used),
        );
        let mut spans = rail_row_prefix(&step.label, label_width, marker_color);
        spans.push(Span::styled(
            value,
            Style::new().fg(if latest { WHITE } else { MUTED_VALUE }),
        ));
        lines.push(Line::from(spans));
    }
    // Vertical connector stem joining the last completed ◇ directly into the
    // active question's ● node.
    if !lines.is_empty() {
        let stem_color = rgb(mix((82, 121, 84), LIME, scene.pose.flash * 0.85));
        lines.push(Line::from(Span::styled("│", Style::new().fg(stem_color))));
    }
    lines
}

/// Apply staggered Braille-to-text decoding to a rendered `Line`, preserving
/// leading chrome spans (`keep_leading`) and rail/disclosure markers.
pub(super) fn decode_line(
    line: &Line<'static>,
    scene: &Scene,
    row_decode: f32,
    seed_offset: usize,
    keep_leading: usize,
) -> Line<'static> {
    let row_scene = Scene {
        decode: row_decode,
        seed: scene.seed.wrapping_add(seed_offset as u32 * 0x045d_9f3b),
        ..scene.clone()
    };
    let decoded_spans: Vec<Span<'static>> = line
        .spans
        .iter()
        .enumerate()
        .flat_map(|(si, span)| {
            let text = span.content.as_ref();
            if si < keep_leading
                || text.trim().is_empty()
                || matches!(text, "│" | "● " | "▸ " | "▾ ")
            {
                vec![span.clone()]
            } else {
                decode_spans(text, &row_scene, span.style)
            }
        })
        .collect();
    Line::from(decoded_spans)
}

/// `text` resolving from Braille noise into `style` as `scene.decode` runs
/// from 0 to 1, sweeping left to right with a little scatter.
pub(super) fn decode_spans(text: &str, scene: &Scene, style: Style) -> Vec<Span<'static>> {
    if scene.decode >= 1.0 {
        return vec![Span::styled(text.to_owned(), style)];
    }
    let characters: Vec<char> = text.chars().collect();
    let length = characters.len().max(1) as f32;
    let frame = (scene.pose.time * 40.0) as u32;
    characters
        .iter()
        .enumerate()
        .map(|(index, &character)| {
            let scatter = hash(index as u32 ^ scene.seed) as f32 / u32::MAX as f32;
            let threshold = index as f32 / length * 0.65 + scatter * 0.35;
            let narrow = Span::raw(character.to_string()).width() == 1;
            if character == ' ' || !narrow || scene.decode >= threshold {
                Span::styled(character.to_string(), style)
            } else {
                let noise = hash(index as u32 ^ scene.seed ^ frame.wrapping_mul(2_654_435_761));
                let symbol = char::from_u32(0x2800 + (noise & 0xff).max(1)).unwrap_or('⠿');
                Span::styled(
                    symbol.to_string(),
                    Style::new().fg(rgb(ramp(0.35 + scene.decode * 0.6))),
                )
            }
        })
        .collect()
}

fn hash(mut value: u32) -> u32 {
    value ^= value >> 16;
    value = value.wrapping_mul(0x7feb_352d);
    value ^= value >> 15;
    value = value.wrapping_mul(0x846c_a68b);
    value ^ (value >> 16)
}

/// The rule under a text answer, lit at the cursor end and fading out.
pub(super) fn rule_line(width: u16, scene: &Scene) -> Line<'static> {
    let width = usize::from(width);
    let time = scene.shimmer.unwrap_or(0.0);
    Line::from(
        (0..width)
            .map(|column| {
                let fade = 1.0 - column as f32 / width.max(1) as f32;
                let pulse = if scene.shimmer.is_some() {
                    let position = (time * 0.6).rem_euclid(1.0) * width as f32;
                    let distance = (column as f32 - position) / 6.0;
                    (-distance * distance).exp()
                } else {
                    0.0
                };
                let color = mix(ramp(0.35 + fade * 0.4), LIME, pulse * 0.7);
                Span::styled("─", Style::new().fg(rgb(color)))
            })
            .collect::<Vec<_>>(),
    )
}

/// The luminous bar beside the active question: lime ● at the title, fading
/// smoothly down a 16-row ┃ bar with a slow pulse of light running along it.
pub(super) fn focus_bar(buffer: &mut Buffer, area: Rect, scene: &Scene) {
    const FAR: (u8, u8, u8) = (13, 38, 18);
    const SPECULAR: (u8, u8, u8) = (240, 255, 200);
    if area.height == 0 {
        return;
    }
    let node_color = mix(LIME, SPECULAR, 0.25 + scene.pose.flash * 0.75);
    if let Some(cell) = buffer.cell_mut((area.x, area.y)) {
        cell.set_char('●').set_style(
            Style::new()
                .fg(rgb(node_color))
                .add_modifier(Modifier::BOLD),
        );
    }
    let bar = area.height.saturating_sub(1);
    for row in 1..=bar {
        let fade = f32::from(row) / f32::from(bar.max(1));
        let pulse = scene.shimmer.map_or(0.0, |time| {
            let position = (time * 0.5).rem_euclid(1.0) * (f32::from(bar) + 6.0) - 3.0;
            let distance = (f32::from(row) - position) / 1.8;
            (-distance * distance).exp()
        });
        let base = mix(LIME, FAR, fade * 0.9);
        let color = mix(
            base,
            SPECULAR,
            (pulse * 0.35 + scene.pose.flash * 0.3) * (1.0 - fade * 0.6),
        );
        if let Some(cell) = buffer.cell_mut((area.x, area.y + row)) {
            cell.set_char('┃').set_style(Style::new().fg(rgb(color)));
        }
    }
}

/// The celebratory wave: a band of lime light running down `area`.
pub(super) fn wave(frame: &mut Frame<'_>, area: Rect, progress: f32) {
    let front = progress * (f32::from(area.height) + 8.0) - 4.0;
    let buffer = frame.buffer_mut();
    for y in area.y..area.y + area.height {
        let distance = (f32::from(y - area.y) - front) / 2.4;
        let light = (-distance * distance).exp();
        if light < 0.04 {
            continue;
        }
        for x in area.x..area.x + area.width {
            let Some(cell) = buffer.cell_mut((x, y)) else {
                continue;
            };
            if cell.symbol().trim().is_empty() {
                continue;
            }
            let base = match cell.fg {
                Color::Rgb(r, g, b) => (r, g, b),
                _ => (238, 245, 238),
            };
            cell.set_fg(rgb(mix(base, LIME, light * 0.9)));
        }
    }
}

/// Inline animated loading shimmer shown right where choices will appear while
/// discovery fetches local images or remote model catalogs.
pub(super) fn render_loading(buffer: &mut Buffer, area: Rect, scene: &Scene) {
    for y in area.top()..area.bottom() {
        for x in area.left()..area.right() {
            if let Some(cell) = buffer.cell_mut((x, y)) {
                cell.reset();
            }
        }
    }
    for (row, line) in loading_lines(scene, usize::from(area.width))
        .into_iter()
        .enumerate()
    {
        let y = area.y + row as u16;
        if y >= area.bottom() {
            break;
        }
        buffer.set_line(area.x, y, &line, area.width);
    }
}

pub(super) fn loading_lines(scene: &Scene, _width: usize) -> Vec<Line<'static>> {
    const SPINNER: [char; 8] = ['⣾', '⣽', '⣻', '⢿', '⡿', '⣟', '⣯', '⣷'];
    const DOTS: [char; 6] = ['⠁', '⠂', '⠄', '⡀', '⢀', '⠐'];
    let time = scene.pose.time;
    let frame = (time * 12.0) as usize;
    let Some(status) = scene.status else {
        return vec![Line::from("")];
    };
    let mut spans = vec![
        Span::styled(
            format!("  {}  ", SPINNER[frame % SPINNER.len()]),
            Style::new().fg(rgb(LIME)).add_modifier(Modifier::BOLD),
        ),
        Span::styled(status, Style::new().fg(MUTED)),
        Span::raw("  "),
    ];
    for i in 0..5 {
        let phase = (time * 8.0 - i as f32 * 0.7).sin() * 0.5 + 0.5;
        let glyph = DOTS[(frame + i) % DOTS.len()];
        spans.push(Span::styled(
            glyph.to_string(),
            Style::new().fg(rgb(ramp(0.25 + phase * 0.65))),
        ));
    }
    vec![Line::from(spans)]
}

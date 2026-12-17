// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! The header: the 3D-tilted shaded NVIDIA eye beside the sculpted NEMOCLAW
//! wordmark, a whisper-quiet hairline with a gliding light glint, and the live
//! status line while the target is read. Only lit cells are drawn, so the
//! terminal's own background shows.

use super::{
    logo::BrandImage,
    motion::Scene,
    prism::{self, LIME, mix, rgb},
};
use ratatui::{
    buffer::Buffer,
    layout::Rect,
    style::{Modifier, Style},
    text::{Line, Span},
};

/// Rows of the full header and of the compact one.
pub(super) const FULL_HEIGHT: u16 = 8;
pub(super) const COMPACT_HEIGHT: u16 = 3;

const WORDMARK: [&str; 6] = [
    "███╗   ██╗███████╗███╗   ███╗ ██████╗  ██████╗██╗      █████╗ ██╗    ██╗",
    "████╗  ██║██╔════╝████╗ ████║██╔═══██╗██╔════╝██║     ██╔══██╗██║    ██║",
    "██╔██╗ ██║█████╗  ██╔████╔██║██║   ██║██║     ██║     ███████║██║ █╗ ██║",
    "██║╚██╗██║██╔══╝  ██║╚██╔╝██║██║   ██║██║     ██║     ██╔══██║██║███╗██║",
    "██║ ╚████║███████╗██║ ╚═╝ ██║╚██████╔╝╚██████╗███████╗██║  ██║╚███╔███╔╝",
    "╚═╝  ╚═══╝╚══════╝╚═╝     ╚═╝ ╚═════╝  ╚═════╝╚══════╝╚═╝  ╚═╝ ╚══╝╚══╝ ",
];
const WORDMARK_WIDTH: u16 = 72;
/// The face of each wordmark row, top lit brightest.
const FACE: [(u8, u8, u8); 6] = [
    (186, 248, 80),
    (160, 230, 56),
    (134, 210, 34),
    (110, 188, 22),
    (86, 160, 26),
    (64, 132, 30),
];
/// The extruded sides the box-drawing shadow strokes form.
const SIDE: (u8, u8, u8) = (38, 92, 34);
const SHINE: (u8, u8, u8) = (240, 255, 200);
const HAIRLINE_DIM: (u8, u8, u8) = (34, 66, 36);
const SPINNER: [char; 8] = ['⣾', '⣽', '⣻', '⢿', '⡿', '⣟', '⣯', '⣷'];
const EMBLEM_WIDTH: u16 = 28;
const COMPACT_EMBLEM_WIDTH: u16 = 8;

/// How bright the traveling shimmer is at `column` of `row`, from 0 to 1.
fn shimmer(scene: &Scene, column: u16, row: u16, _width: u16) -> f32 {
    let Some(time) = scene.shimmer else {
        return 0.0;
    };
    let world_col = f32::from(EMBLEM_WIDTH + 2 + column);
    let world_row = f32::from(1 + row);
    let span = f32::from(EMBLEM_WIDTH + 2 + WORDMARK_WIDTH) + 60.0;
    let position = (time * 28.0).rem_euclid(span) - 24.0;
    let distance = (world_col + world_row * 1.6 - position) / 5.5;
    (-distance * distance).exp()
}

/// The colour of a wordmark cell: lit faces, darker extruded sides.
fn wordmark_color(scene: &Scene, symbol: char, column: u16, row: u16, width: u16) -> Style {
    let light = shimmer(scene, column, row, width);
    let flash = scene.pose.flash;
    let face = symbol == '█';
    let base = if face {
        FACE[usize::from(row).min(FACE.len() - 1)]
    } else {
        SIDE
    };
    let lit = mix(base, SHINE, light * if face { 0.8 } else { 0.35 });
    let color = mix(lit, LIME, flash * 0.55);
    let style = Style::new().fg(rgb(color));
    if face {
        style.add_modifier(Modifier::BOLD)
    } else {
        style
    }
}

/// Draw the header into `area`, full or compact.
pub(super) fn render(
    buffer: &mut Buffer,
    area: Rect,
    scene: &Scene,
    brand: Option<BrandImage>,
    compact: bool,
) {
    if compact {
        render_compact(buffer, area, scene, brand);
    } else {
        render_full(buffer, area, scene, brand);
    }
}

fn render_full(buffer: &mut Buffer, area: Rect, scene: &Scene, brand: Option<BrandImage>) {
    let brand_width = if brand.is_some() { 8 } else { 0 };
    let emblem = area.width >= WORDMARK_WIDTH + brand_width + EMBLEM_WIDTH + 3;
    let mut x = area.x;
    if emblem {
        let canvas = prism::emblem(EMBLEM_WIDTH, area.height.min(FULL_HEIGHT), scene.pose);
        canvas.draw(
            buffer,
            Rect::new(area.x, area.y, EMBLEM_WIDTH, area.height.min(FULL_HEIGHT)),
            scene.pose.flash,
        );
        x += EMBLEM_WIDTH + 2;
    }
    let rest = area.x + area.width;
    for (index, row) in WORDMARK.iter().enumerate() {
        let y = area.y + 1 + index as u16;
        if y >= area.y + area.height {
            break;
        }
        let mut column = x;
        if let Some(brand) = brand {
            if (2..=3).contains(&index) {
                buffer.set_span(column, y, &brand.placeholder(index - 2), 6);
            }
            column += brand_width;
        }
        for (offset, symbol) in row.chars().enumerate() {
            let cell_x = column + offset as u16;
            if cell_x >= rest {
                break;
            }
            if symbol == ' ' {
                continue;
            }
            if let Some(cell) = buffer.cell_mut((cell_x, y)) {
                cell.set_char(symbol).set_style(wordmark_color(
                    scene,
                    symbol,
                    offset as u16,
                    index as u16,
                    WORDMARK_WIDTH,
                ));
            }
        }
    }
    if area.height >= FULL_HEIGHT {
        let line_width = rest.saturating_sub(x).min(WORDMARK_WIDTH + brand_width);
        let line_area = Rect::new(x, area.y + 7, line_width, 1);
        status_or_texture(buffer, line_area, scene);
    }
}

fn render_compact(buffer: &mut Buffer, area: Rect, scene: &Scene, brand: Option<BrandImage>) {
    let mut x = area.x;
    if area.width >= 40 {
        let rows = area.height.min(COMPACT_HEIGHT);
        prism::emblem(COMPACT_EMBLEM_WIDTH, rows, scene.pose).draw(
            buffer,
            Rect::new(x, area.y, COMPACT_EMBLEM_WIDTH, rows),
            scene.pose.flash,
        );
        x += COMPACT_EMBLEM_WIDTH + 2;
    }
    if let Some(brand) = brand {
        buffer.set_span(x, area.y, &brand.placeholder(0), 6);
        if area.height > 1 {
            buffer.set_span(x, area.y + 1, &brand.placeholder(1), 6);
        }
        x += 8;
    }
    let rest = area.x + area.width;
    for (offset, symbol) in "NEMOCLAW".chars().enumerate() {
        let cell_x = x + offset as u16;
        if cell_x >= rest {
            break;
        }
        let light = shimmer(scene, offset as u16 * 9, 0, WORDMARK_WIDTH);
        let color = mix(
            mix(FACE[0], SHINE, light * 0.8),
            LIME,
            scene.pose.flash * 0.55,
        );
        if let Some(cell) = buffer.cell_mut((cell_x, area.y)) {
            cell.set_char(symbol)
                .set_style(Style::new().fg(rgb(color)).add_modifier(Modifier::BOLD));
        }
    }
    if area.height > 1 {
        let line_width = rest.saturating_sub(x).min(36);
        let line_area = Rect::new(x, area.y + 1, line_width, 1);
        status_or_texture(buffer, line_area, scene);
    }
}

/// The live status while the target is read; otherwise the sleek hairline.
fn status_or_texture(buffer: &mut Buffer, area: Rect, scene: &Scene) {
    let line = match scene.status {
        Some(status) => status_line(scene, status),
        None => texture_line(scene, usize::from(area.width)),
    };
    buffer.set_line(area.x, area.y, &line, area.width);
}

/// A pulsing spinner, the label, and a sleek gliding hairline pulse.
fn status_line(scene: &Scene, status: &'static str) -> Line<'static> {
    let time = scene.pose.time;
    let frame = (time * 12.0) as usize;
    let mut spans = vec![
        Span::styled(
            format!("{} ", SPINNER[frame % SPINNER.len()]),
            Style::new().fg(rgb(LIME)).add_modifier(Modifier::BOLD),
        ),
        Span::styled(
            status,
            Style::new()
                .fg(rgb((238, 245, 238)))
                .add_modifier(Modifier::BOLD),
        ),
        Span::raw("  "),
    ];
    let pulse = (time * 14.0).rem_euclid(24.0) - 4.0;
    for index in 0..16 {
        let d = (index as f32 - pulse) / 2.6;
        let glow = (-d * d).exp();
        let ch = if glow > 0.55 { "━" } else { "─" };
        let color = mix(HAIRLINE_DIM, LIME, glow);
        spans.push(Span::styled(ch, Style::new().fg(rgb(color))));
    }
    Line::from(spans)
}

/// A whisper-quiet hairline tucked under the wordmark that fades softly at
/// its right tip, with a luminous comet gliding across it in sync with the
/// wordmark shimmer.
pub(super) fn texture_line(scene: &Scene, width: usize) -> Line<'static> {
    let flash = scene.pose.flash;
    let fade_len = 12_usize.min(width / 3).max(1);
    const FADE_END: (u8, u8, u8) = (12, 24, 14);
    Line::from(
        (0..width)
            .map(|column| {
                let tail = width.saturating_sub(1 + column);
                let fade = if tail < fade_len {
                    let t = tail as f32 / fade_len as f32;
                    t * t
                } else {
                    1.0
                };
                let light = shimmer(scene, column as u16, 6, WORDMARK_WIDTH);
                let glow = ((light + flash * 0.5) * fade).clamp(0.0, 1.0);
                let symbol = if tail < 2 {
                    "·"
                } else if tail < 5 {
                    "╌"
                } else if glow > 0.65 {
                    "━"
                } else if glow > 0.25 {
                    "╌"
                } else {
                    "─"
                };
                let base = mix(FADE_END, HAIRLINE_DIM, fade);
                let color = if glow > 0.12 {
                    mix(base, LIME, glow)
                } else {
                    base
                };
                Span::styled(symbol, Style::new().fg(rgb(color)))
            })
            .collect::<Vec<_>>(),
    )
}

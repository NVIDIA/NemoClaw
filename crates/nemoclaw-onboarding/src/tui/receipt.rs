// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! The receipt left in the scrollback once the terminal is restored: mirrors
//! the final review screen (settled hero, ◇ stack, ● Saved checkpoint, and
//! Next: API key note) without the YAML block.

use super::{
    app::JourneyWizard,
    hero,
    labels::terminal_text,
    motion::Scene,
    prism::Pose,
    summary::{self, Facts},
};
use ratatui::{
    buffer::Buffer,
    layout::Rect,
    style::{Color, Modifier},
};
use std::io::{self, Write};

/// What was saved, for the scrollback.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Receipt {
    name: Option<String>,
    output: Option<String>,
    rows: Vec<(String, String)>,
    next_steps: Vec<(String, Option<String>)>,
}

impl Receipt {
    /// The review's summary of the configuration `wizard` saves.
    pub(super) fn of(wizard: &JourneyWizard) -> Self {
        let Ok(resolution) = wizard.resolution() else {
            return Self::default();
        };
        let Some(document) = resolution.materialized_document() else {
            return Self::default();
        };
        let facts = Facts {
            capabilities: &wizard.capabilities,
            observations: wizard.observations(),
            target: resolution
                .target_assessment()
                .map(|assessment| assessment.status),
            network_tier: wizard.state().network_tier(),
        };
        Self {
            name: Some(document.metadata.name.clone()),
            output: wizard
                .output
                .as_ref()
                .map(|path| path.display().to_string()),
            rows: summary::rows(document, &facts)
                .into_iter()
                .map(|row| (row.label, row.value))
                .collect(),
            next_steps: summary::next_steps(document, &facts)
                .into_iter()
                .map(|step| (step.headline, step.detail))
                .collect(),
        }
    }

    /// Write the receipt, coloured when `color`. Every external value is
    /// escaped, so the scrollback can't be rewritten by a label.
    pub(crate) fn write(&self, output: &mut impl Write, color: bool) -> io::Result<()> {
        let width = crossterm::terminal::size().map_or(106, |(width, _)| width);
        self.write_for_width(output, color, width)
    }

    fn write_for_width(
        &self,
        output: &mut impl Write,
        color: bool,
        terminal_width: u16,
    ) -> io::Result<()> {
        let paint = |code: &str, text: &str| {
            if color {
                format!("\x1b[{code}m{text}\x1b[0m")
            } else {
                text.to_owned()
            }
        };

        // Render the settled NVIDIA Eye + NEMOCLAW wordmark + hairline from
        // the exact same hero renderer as the TUI so the scrollback mirrors
        // the final review screen. Use the compact header on narrower
        // terminals so the wordmark never wraps in scrollback.
        let compact = terminal_width < 104;
        let hero_width = terminal_width.saturating_sub(2).min(104);
        let hero_height = if compact {
            hero::COMPACT_HEIGHT
        } else {
            hero::FULL_HEIGHT
        };
        let hero_area = Rect::new(0, 0, hero_width, hero_height);
        let mut buffer = Buffer::empty(hero_area);
        let settled = Scene {
            pose: Pose {
                time: 0.0,
                angle: 0.65,
                flash: 0.0,
                scanning: false,
            },
            shimmer: None,
            decode: 1.0,
            choices_reveal: 1.0,
            seed: 0,
            selection: 1.0,
            wave: None,
            status: None,
            color,
        };
        hero::render(&mut buffer, hero_area, &settled, None, compact);
        writeln!(output)?;
        write_buffer_lines(output, &buffer, color)?;
        writeln!(output)?;

        let width = self
            .rows
            .iter()
            .map(|(label, _)| label.chars().count())
            .max()
            .unwrap_or(0);
        for (label, value) in &self.rows {
            let label = terminal_text(label);
            writeln!(
                output,
                "  {} {}  {}",
                paint("38;2;118;185;0", "◇"),
                paint("38;2;126;145;128", &format!("{label:<width$}")),
                paint("38;2;196;214;196", &terminal_text(value)),
            )?;
        }

        let name = self
            .name
            .as_deref()
            .map_or_else(|| "your agent".to_owned(), terminal_text);
        let saved_heading = match &self.output {
            Some(path) => format!(
                "{} {}",
                paint("1;38;2;238;245;238", &format!("Saved {name} to")),
                paint("38;2;126;145;128", &terminal_text(path)),
            ),
            None => paint("1;38;2;238;245;238", &format!("Saved {name}")),
        };
        writeln!(output, "  {}", paint("38;2;82;121;84", "│"))?;
        writeln!(
            output,
            "  {} {}",
            paint("1;38;2;212;255;94", "●"),
            saved_heading,
        )?;

        if !self.next_steps.is_empty() {
            writeln!(output)?;
            for (headline, detail) in &self.next_steps {
                writeln!(
                    output,
                    "  {}",
                    paint("38;2;238;245;238", &terminal_text(headline))
                )?;
                if let Some(detail) = detail {
                    writeln!(
                        output,
                        "  {}",
                        paint("38;2;126;145;128", &terminal_text(detail))
                    )?;
                }
            }
        }
        writeln!(output)?;
        Ok(())
    }
}

fn write_buffer_lines(output: &mut impl Write, buffer: &Buffer, color: bool) -> io::Result<()> {
    let area = buffer.area;
    for y in area.y..area.y + area.height {
        let mut last_non_space = None;
        for x in area.x..area.x + area.width {
            if let Some(cell) = buffer.cell((x, y))
                && cell.symbol() != " "
            {
                last_non_space = Some(x);
            }
        }
        let Some(end_x) = last_non_space else {
            writeln!(output)?;
            continue;
        };
        let mut line = String::from("  ");
        let mut last_style: Option<(Color, bool)> = None;
        for x in area.x..=end_x {
            let Some(cell) = buffer.cell((x, y)) else {
                continue;
            };
            let sym = cell.symbol();
            if color {
                let style = (cell.fg, cell.modifier.contains(Modifier::BOLD));
                if last_style != Some(style) {
                    if last_style.is_some() {
                        line.push_str("\x1b[0m");
                    }
                    match style {
                        (Color::Rgb(r, g, b), true) => {
                            line.push_str(&format!("\x1b[1;38;2;{r};{g};{b}m"));
                        }
                        (Color::Rgb(r, g, b), false) => {
                            line.push_str(&format!("\x1b[38;2;{r};{g};{b}m"));
                        }
                        (_, true) => line.push_str("\x1b[1m"),
                        _ => {}
                    }
                    last_style = Some(style);
                }
            }
            line.push_str(sym);
        }
        if color && last_style.is_some() {
            line.push_str("\x1b[0m");
        }
        writeln!(output, "{line}")?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::Receipt;

    #[test]
    fn the_receipt_escapes_values_and_has_no_colour_when_asked() {
        let receipt = Receipt {
            name: Some("demo\u{1b}[2J".into()),
            output: Some("deployment.yaml".into()),
            rows: vec![("Agent".into(), "Open\u{1b}]0;x\u{7}Claw".into())],
            next_steps: vec![(
                "Next: when you run apply, we'll ask for NVIDIA_API_KEY.".into(),
                None,
            )],
        };
        let mut plain = Vec::new();
        receipt.write(&mut plain, false).unwrap();
        let plain = String::from_utf8(plain).unwrap();
        assert!(!plain.contains('\u{1b}'), "{plain}");
        assert!(plain.contains("Agent"), "{plain}");
        assert!(
            plain.contains("Saved demo") && plain.contains("to deployment.yaml"),
            "{plain}"
        );
        let mut colored = Vec::new();
        receipt.write(&mut colored, true).unwrap();
        let colored = String::from_utf8(colored).unwrap();
        assert!(!colored.contains("\u{1b}[2J"), "{colored}");
        assert!(!colored.contains("\u{1b}]0;"), "{colored}");
    }

    #[test]
    fn receipt_uses_compact_hero_below_104_columns_and_respects_terminal_width() {
        let receipt = Receipt {
            name: Some("openclaw".into()),
            output: Some("deployment.yaml".into()),
            rows: vec![("Agent".into(), "OpenClaw".into())],
            next_steps: Vec::new(),
        };
        for width in [72u16, 80, 103] {
            let mut out = Vec::new();
            receipt.write_for_width(&mut out, false, width).unwrap();
            let text = String::from_utf8(out).unwrap();
            assert!(
                text.contains("NEMOCLAW") && !text.contains("███╗"),
                "width {width} should use compact hero:\n{text}"
            );
            for line in text.lines().take_while(|line| !line.contains('◇')) {
                assert!(
                    line.chars().count() <= usize::from(width),
                    "hero line exceeded width {width}: ({}) {line:?}",
                    line.chars().count()
                );
            }
        }
        for width in [104u16, 120] {
            let mut out = Vec::new();
            receipt.write_for_width(&mut out, false, width).unwrap();
            let text = String::from_utf8(out).unwrap();
            assert!(
                text.contains("███╗"),
                "width {width} should use full hero:\n{text}"
            );
            for line in text.lines().take_while(|line| !line.contains('◇')) {
                assert!(
                    line.chars().count() <= usize::from(width),
                    "hero line exceeded width {width}: ({}) {line:?}",
                    line.chars().count()
                );
            }
        }
    }
}

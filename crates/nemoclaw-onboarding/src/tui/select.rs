// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Inline rail selector rendered in the normal scrollback (no alternate
//! screen), reusing the onboarding rail palette, glyphs, and key bindings.

use super::{color_enabled, labels::terminal_text};
use crossterm::{
    cursor,
    event::{Event, KeyCode, KeyEventKind, KeyModifiers},
    terminal::{Clear, ClearType},
};
use nemoclaw_sdk::CancellationToken;
use std::{
    io::{self, Write},
    time::Duration,
};

/// One item in an inline rail selector.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SelectOption {
    pub label: String,
    pub detail: String,
}

/// Outcome of an inline rail selector.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SelectOutcome {
    /// The user chose option at this zero-based index.
    Selected(usize),
    /// The user pressed `Esc`.
    Escaped,
    /// The user pressed `Ctrl+C` or `cancel` fired.
    Cancelled,
}

struct RawModeGuard;

impl RawModeGuard {
    fn enter() -> io::Result<Self> {
        crossterm::terminal::enable_raw_mode()?;
        let _ = crossterm::execute!(io::stderr(), cursor::Hide);
        Ok(Self)
    }
}

impl Drop for RawModeGuard {
    fn drop(&mut self) {
        let _ = crossterm::execute!(io::stderr(), cursor::Show);
        let _ = crossterm::terminal::disable_raw_mode();
    }
}

/// Renders an inline single-choice menu on `stderr` using the onboarding rail
/// style, clears it on exit, and returns the user's choice.
pub fn select_inline(
    prompt: &str,
    options: &[SelectOption],
    cancel: &CancellationToken,
) -> io::Result<SelectOutcome> {
    if cancel.is_cancelled() {
        return Ok(SelectOutcome::Cancelled);
    }
    if options.is_empty() {
        return Ok(SelectOutcome::Escaped);
    }
    let _guard = RawModeGuard::enter()?;
    let color = color_enabled();
    let paint = |code: &str, text: &str| {
        if color {
            format!("\x1b[{code}m{text}\x1b[0m")
        } else {
            text.to_owned()
        }
    };
    let prompt = terminal_text(prompt);
    let sanitized: Vec<(String, String)> = options
        .iter()
        .map(|option| (terminal_text(&option.label), terminal_text(&option.detail)))
        .collect();
    let label_width = sanitized
        .iter()
        .map(|(label, _)| label.chars().count())
        .max()
        .unwrap_or(0);
    let menu_lines = (sanitized.len() + 5) as u16;
    let mut selected: usize = 0;
    let mut rendered = false;

    let draw = |selected: usize, rendered: bool| -> io::Result<()> {
        let mut stderr = io::stderr();
        if rendered {
            crossterm::execute!(stderr, cursor::MoveUp(menu_lines), cursor::MoveToColumn(0))?;
        }
        let mut write_row = |line: &str| -> io::Result<()> {
            crossterm::execute!(stderr, Clear(ClearType::CurrentLine))?;
            write!(stderr, "{line}\r\n")
        };
        write_row(&format!("  {}", paint("38;2;82;121;84", "│")))?;
        write_row(&format!(
            "  {} {}",
            paint("1;38;2;212;255;94", "●"),
            paint("1;38;2;238;245;238", &prompt),
        ))?;
        write_row(&format!("  {}", paint("38;2;118;185;0", "┃")))?;
        for (index, (label, detail)) in sanitized.iter().enumerate() {
            let num = index + 1;
            let bar = paint("38;2;118;185;0", "┃");
            let padded = format!("{label:<label_width$}");
            if index == selected {
                write_row(&format!(
                    "  {bar} {} {} {} {}  {}",
                    paint("38;2;126;145;128", &num.to_string()),
                    paint("1;38;2;163;230;53", "›"),
                    paint("1;38;2;163;230;53", "●"),
                    paint("1;38;2;238;245;238", &padded),
                    paint("38;2;196;214;196", detail),
                ))?;
            } else {
                write_row(&format!(
                    "  {bar} {}   {} {}  {}",
                    paint("38;2;82;121;84", &num.to_string()),
                    paint("38;2;82;121;84", "○"),
                    paint("38;2;196;214;196", &padded),
                    paint("38;2;126;145;128", detail),
                ))?;
            }
        }
        write_row(&format!("  {}", paint("38;2;82;121;84", "┃")))?;
        write_row(&format!(
            "    {}",
            paint(
                "38;2;126;145;128",
                "↑/↓  choose     Enter  select     Esc  exit"
            )
        ))?;
        stderr.flush()
    };

    let clear_menu = |rendered: bool| {
        if rendered {
            let mut stderr = io::stderr();
            let _ = crossterm::execute!(
                stderr,
                cursor::MoveUp(menu_lines),
                cursor::MoveToColumn(0),
                Clear(ClearType::FromCursorDown),
            );
            let _ = stderr.flush();
        }
    };

    loop {
        if cancel.is_cancelled() {
            clear_menu(rendered);
            return Ok(SelectOutcome::Cancelled);
        }
        draw(selected, rendered)?;
        rendered = true;
        if !crossterm::event::poll(Duration::from_millis(50))? {
            continue;
        }
        let Event::Key(key) = crossterm::event::read()? else {
            continue;
        };
        if key.kind != KeyEventKind::Press {
            continue;
        }
        if key.code == KeyCode::Char('c') && key.modifiers.contains(KeyModifiers::CONTROL) {
            clear_menu(rendered);
            return Ok(SelectOutcome::Cancelled);
        }
        match key.code {
            KeyCode::Up | KeyCode::Char('k') => {
                selected = selected.checked_sub(1).unwrap_or(sanitized.len() - 1);
            }
            KeyCode::Down | KeyCode::Char('j') => {
                selected = (selected + 1) % sanitized.len();
            }
            KeyCode::Enter => {
                clear_menu(rendered);
                return Ok(SelectOutcome::Selected(selected));
            }
            KeyCode::Esc => {
                clear_menu(rendered);
                return Ok(SelectOutcome::Escaped);
            }
            KeyCode::Char(ch @ '1'..='9') => {
                let index = (ch as usize) - ('1' as usize);
                if index < sanitized.len() {
                    clear_menu(rendered);
                    return Ok(SelectOutcome::Selected(index));
                }
            }
            _ => {}
        }
    }
}

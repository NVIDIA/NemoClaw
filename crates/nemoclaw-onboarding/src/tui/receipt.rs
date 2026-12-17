// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! The receipt left in the scrollback once the terminal is restored: what
//! the saved configuration sets up, from the same summary the review showed.

use super::{
    app::JourneyWizard,
    labels::terminal_text,
    summary::{self, Facts},
};
use std::io::{self, Write};

/// What was saved, for the scrollback.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Receipt {
    name: Option<String>,
    rows: Vec<(String, String)>,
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
        };
        Self {
            name: Some(document.metadata.name.clone()),
            rows: summary::rows(document, &facts)
                .into_iter()
                .map(|row| (row.label.to_owned(), row.value))
                .collect(),
        }
    }

    /// Write the receipt, coloured when `color`. Every external value is
    /// escaped, so the scrollback can't be rewritten by a label.
    pub(crate) fn write(&self, output: &mut impl Write, color: bool) -> io::Result<()> {
        let paint = |code: &str, text: &str| {
            if color {
                format!("\x1b[{code}m{text}\x1b[0m")
            } else {
                text.to_owned()
            }
        };
        let name = self
            .name
            .as_deref()
            .map_or_else(|| "Your agent".to_owned(), terminal_text);
        writeln!(
            output,
            "{} {}  {}",
            paint("1;38;2;212;255;94", "◆"),
            paint("1;38;2;118;185;0", "NEMOCLAW"),
            paint("1", &format!("{name} is configured")),
        )?;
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
                terminal_text(value),
            )?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::Receipt;

    #[test]
    fn the_receipt_escapes_values_and_has_no_colour_when_asked() {
        let receipt = Receipt {
            name: Some("demo\u{1b}[2J".into()),
            rows: vec![("Agent".into(), "Open\u{1b}]0;x\u{7}Claw".into())],
        };
        let mut plain = Vec::new();
        receipt.write(&mut plain, false).unwrap();
        let plain = String::from_utf8(plain).unwrap();
        assert!(!plain.contains('\u{1b}'), "{plain}");
        assert!(plain.contains("Agent"), "{plain}");
        let mut colored = Vec::new();
        receipt.write(&mut colored, true).unwrap();
        let colored = String::from_utf8(colored).unwrap();
        assert!(!colored.contains("\u{1b}[2J"), "{colored}");
        assert!(!colored.contains("\u{1b}]0;"), "{colored}");
    }
}

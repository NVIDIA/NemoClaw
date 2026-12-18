// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::{
    app::{AutomaticImageKind, ExpressChoice, JourneyWizard},
    labels::{self, terminal_text},
    logo::BrandImage,
    summary::{self, Facts},
};
use nemoclaw_authoring::{
    AgentImageSource, CompatibilityStatus, DiscoveryAssessment, JourneyQuestion,
    JourneyQuestionKind,
};
use nemoclaw_sdk::{
    config::ComputeDriver,
    discovery::{AgentImagesObservation, ObservationStatus},
};
use ratatui::{
    Frame,
    layout::{Constraint, Layout, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Block, Paragraph, Scrollbar, ScrollbarOrientation, ScrollbarState, Wrap},
};
use serde_json::Value;

/// Terminals shorter than this get the one-line wordmark, so questions and
/// the review keep their room.
const FULL_WORDMARK_HEIGHT: u16 = 50;
const NVIDIA_GREEN: Color = Color::Rgb(118, 185, 0);
const BRIGHT_GREEN: Color = Color::Rgb(163, 230, 53);
const DIM: Color = Color::Rgb(82, 121, 84);
pub(super) const MUTED: Color = Color::Rgb(126, 145, 128);
const WHITE: Color = Color::Rgb(238, 245, 238);
pub(super) const WARNING: Color = Color::Rgb(255, 170, 70);
pub(super) const ERROR: Color = Color::Rgb(255, 95, 95);
const LOGO_GRADIENT: [Color; 6] = [
    Color::Rgb(180, 246, 72),
    Color::Rgb(154, 226, 51),
    Color::Rgb(128, 205, 31),
    Color::Rgb(105, 183, 24),
    Color::Rgb(82, 157, 28),
    Color::Rgb(61, 128, 31),
];
const TEXTURE_GRADIENT: [Color; 7] = [
    Color::Rgb(35, 75, 38),
    Color::Rgb(49, 105, 39),
    Color::Rgb(70, 139, 36),
    Color::Rgb(95, 174, 31),
    Color::Rgb(118, 185, 0),
    Color::Rgb(145, 213, 37),
    Color::Rgb(174, 238, 72),
];

impl JourneyWizard {
    #[cfg(test)]
    pub(super) fn render(&self, frame: &mut Frame<'_>) {
        self.render_with_brand(frame, None);
    }

    pub(super) fn render_with_brand(&self, frame: &mut Frame<'_>, brand: Option<BrandImage>) {
        let area = frame.area();
        frame.render_widget(
            Block::new().style(Style::new().bg(Color::Rgb(5, 10, 7))),
            area,
        );
        if area.width < 72 || area.height < 24 {
            frame.render_widget(
                Paragraph::new(
                    "NEMOCLAW\n\nThis experience needs a 72 × 24 terminal.\nResize to continue.",
                )
                .style(Style::new().fg(NVIDIA_GREEN)),
                area,
            );
            return;
        }
        let margin = if area.width >= 96 { 4 } else { 2 };
        let body = Rect::new(
            area.x.saturating_add(margin),
            area.y,
            area.width.saturating_sub(margin * 2),
            area.height,
        );
        let current = self.question();
        let reviewing = self.reviewing();
        // Keep the wordmark steady on the summary; compact only when the
        // terminal is short or the full YAML drawer is expanded.
        let compact = (reviewing && self.show_configuration) || area.height < FULL_WORDMARK_HEIGHT;
        let rows = Layout::vertical([
            Constraint::Length(if compact { 2 } else { 8 }),
            Constraint::Length(1),
            Constraint::Min(10),
            Constraint::Length(2),
        ])
        .split(body);
        self.render_logo(frame, rows[0], brand.filter(|_| body.width >= 80), compact);
        let asking = self.started && matches!(&current, Ok(Some(_)));
        // The line of the active choice, which must stay on screen, and the
        // question's title line, which stays above it when the list scrolls.
        let mut focus = None;
        let mut title = None;
        let mut lines = if !self.started {
            welcome(self.express.as_ref())
        } else if let Err(error) = &current {
            vec![
                Line::from(Span::styled(
                    terminal_text(&error.to_string()),
                    Style::new().fg(WARNING),
                )),
                Line::from(""),
                Line::from(Span::styled(
                    "The questionnaire cannot continue. Press ← to go back or Esc to cancel.",
                    Style::new().fg(MUTED),
                )),
            ]
        } else if let Ok(Some(question)) = current.as_ref() {
            let (lines, active) = self.question_lines(question, rows[2].width);
            focus = active;
            title = Some(0);
            lines
        } else {
            self.review_lines(review_text_area(rows[2]).width)
        };
        // Review lists them after the target, so the verdict opens the screen.
        if self.started
            && !reviewing
            && let Ok(resolution) = self.resolution()
        {
            let mut information = information_lines(&resolution);
            focus = focus.map(|line| line + information.len());
            title = title.map(|line| line + information.len());
            information.append(&mut lines);
            lines = information;
        }
        if reviewing {
            self.render_review(
                frame,
                rows[2],
                Paragraph::new(lines).wrap(Wrap { trim: false }),
            );
        } else {
            render_question(frame, rows[2], lines, focus, title);
        }
        let optional = matches!(&current, Ok(Some(question)) if question.omittable());
        let entry = match &current {
            Ok(Some(question))
                if question.kind()
                    == nemoclaw_authoring::JourneyQuestionKind::MultipleSelection =>
            {
                "↑/↓  Space  toggle"
            }
            Ok(Some(question)) if !question.choices().is_empty() && !self.custom_answer => {
                "↑/↓  choose"
            }
            Ok(Some(question)) if self.input.is_empty() && self.placeholder(question).is_some() => {
                "Tab  edit suggestion"
            }
            _ => "Type to answer",
        };
        self.render_footer(frame, rows[3], reviewing, asking, entry, optional);
    }

    /// Draw the scrolled review with a scrollbar when it exceeds `area`. The
    /// offset is clamped here as well as when scrolling, because a resize can
    /// shrink the limit after the last key press.
    fn render_review(&self, frame: &mut Frame<'_>, area: Rect, content: Paragraph<'_>) {
        let text = review_text_area(area);
        let height = content.line_count(text.width);
        let limit =
            u16::try_from(height.saturating_sub(usize::from(text.height))).unwrap_or(u16::MAX);
        self.review_scroll_limit.set(limit);
        let offset = self.review_scroll.min(limit);
        frame.render_widget(content.scroll((offset, 0)), text);
        if limit > 0 {
            render_scrollbar(frame, area, limit, offset);
        }
    }

    /// The question's lines, and the index of the active choice's line when
    /// the question offers choices.
    fn question_lines(
        &self,
        question: &JourneyQuestion,
        width: u16,
    ) -> (Vec<Line<'static>>, Option<usize>) {
        let mut title = vec![Span::styled(
            terminal_text(&labels::title(question)),
            Style::new().fg(WHITE).add_modifier(Modifier::BOLD),
        )];
        // The resolver reveals later questions as answers arrive, so there is
        // no stable total to show.
        title.extend([
            Span::raw("  "),
            Span::styled(
                format!("Step {}", self.history.len() + 1),
                Style::new().fg(DIM),
            ),
        ]);
        let mut lines = vec![Line::from(title)];
        if let Some(image) = &self.automatic_image {
            // The release's image comes with the harness; a local or runtime
            // image is a default that going back asks about.
            let notes = match image.kind {
                AutomaticImageKind::Agent(AgentImageSource::Release) => [
                    format!(
                        "Image for this harness: {}",
                        terminal_text(&image.reference)
                    ),
                    format!(
                        "Published by {}; apply pulls and verifies it.",
                        self.capabilities
                            .image_release(&image.reference)
                            .unwrap_or("this CLI's release")
                    ),
                    "Choose another harness to change it.".to_owned(),
                ],
                AutomaticImageKind::Agent(AgentImageSource::Local) => [
                    format!(
                        "Automatically selected image: {}",
                        terminal_text(&image.reference)
                    ),
                    "It is the only image discovered for this harness.".to_owned(),
                    "Press ← back to change it.".to_owned(),
                ],
                AutomaticImageKind::Runtime => [
                    format!(
                        "Automatically selected image: {}",
                        terminal_text(&image.reference)
                    ),
                    self.capabilities
                        .image_release(&image.reference)
                        .map_or_else(
                            || {
                                "It is the only image discovered for this service's runtime."
                                    .to_owned()
                            },
                            |release| {
                                format!("Suggested by {release}; apply pulls and verifies it.")
                            },
                        ),
                    "Press ← back to change it.".to_owned(),
                ],
            };
            for note in notes {
                lines.push(Line::from(Span::styled(note, Style::new().fg(MUTED))));
            }
        }
        if let Some(service) = labels::service(question) {
            lines.push(Line::from(Span::styled(
                format!("Service: {}", terminal_text(service)),
                Style::new().fg(MUTED),
            )));
        }
        lines.push(Line::from(""));
        if let Some(description) = labels::description(question) {
            lines.push(Line::from(Span::styled(
                terminal_text(&description),
                Style::new().fg(MUTED),
            )));
        }
        if question.omittable() {
            lines.push(Line::from(Span::styled(
                "Optional · Ctrl+O to skip",
                Style::new().fg(DIM),
            )));
        }
        if let Some(cause) = question.reopened_because() {
            lines.push(Line::from(Span::styled(
                format!(
                    "Recheck this answer because {} changed.",
                    terminal_text(cause)
                ),
                Style::new().fg(WARNING),
            )));
        }
        if let Some(note) = question.note() {
            lines.push(Line::from(Span::styled(
                terminal_text(note),
                Style::new().fg(WARNING),
            )));
        }
        lines.push(Line::from(""));
        let mut focus = None;
        if question.choices().is_empty() || self.custom_answer {
            let cursor = Span::styled("▌", Style::new().fg(BRIGHT_GREEN));
            let suggested = self.placeholder(question);
            let hint = match (&suggested, self.input.is_empty()) {
                // The cursor comes first and the text says what the value is,
                // so a placeholder never reads as typed text, even without colour.
                (Some(suggested), true) => {
                    lines.push(Line::from(vec![
                        cursor,
                        Span::styled(terminal_text(suggested), Style::new().fg(MUTED)),
                        Span::styled("  (suggested)", Style::new().fg(DIM)),
                    ]));
                    Some(if question.omittable() {
                        "Enter accepts the suggestion · Tab edits it · typing replaces it · Ctrl+O omits it"
                    } else {
                        "Enter accepts the suggestion · Tab edits it · typing replaces it"
                    })
                }
                (suggested, _) => {
                    lines.push(Line::from(vec![
                        Span::styled(terminal_text(&self.input), Style::new().fg(WHITE)),
                        cursor,
                    ]));
                    suggested
                        .is_some()
                        .then_some("Delete the text to use the suggestion again.")
                }
            };
            lines.push(Line::from(Span::styled(
                "─".repeat(width as usize),
                Style::new().fg(BRIGHT_GREEN),
            )));
            if let Some(hint) = hint {
                lines.push(Line::from(Span::styled(hint, Style::new().fg(MUTED))));
            }
        } else {
            let selected = self.choice_index(question);
            let images = self
                .state()
                .agent_images_request(question.id())
                .and_then(|request| self.observations().get(&request));
            let is_image_question = question.kind() == JourneyQuestionKind::Image
                || images.is_some()
                || question.id().ends_with("/image/ref");
            let mut choices: Vec<ChoiceItem> = question
                .choices()
                .iter()
                .map(|value| {
                    let label = labels::choice(question, value);
                    if question.kind() == nemoclaw_authoring::JourneyQuestionKind::MultipleSelection
                    {
                        let marker = if !question.choice_enabled(value) {
                            "-"
                        } else if self.checked(question).contains(value) {
                            "x"
                        } else {
                            " "
                        };
                        let description = nemoclaw_authoring::network_presets()
                            .iter()
                            .find(|preset| value.as_str() == Some(preset.name.as_str()))
                            .map_or("", |preset| preset.description.as_str());
                        return ChoiceItem::plain(format!("[{marker}] {label} · {description}"));
                    }
                    if question.id() == "/spec/gateway/target" {
                        let badge = value
                            .as_str()
                            .and_then(|choice| self.engine_target_badge(choice))
                            .map(|(text, color)| (text.to_owned(), color));
                        return ChoiceItem {
                            label,
                            badge,
                            group: None,
                        };
                    }
                    if is_image_question {
                        let (label, badge, group) =
                            self.image_choice_parts(question.id(), value, &label, images);
                        return ChoiceItem {
                            label,
                            badge,
                            group: Some(group),
                        };
                    }
                    ChoiceItem::plain(label)
                })
                .collect();
            let choice_count = choices.len();
            if is_image_question {
                // Hide the right-hand SHA column whenever each choice has a
                // distinct human-readable label; keep it only as a tie-breaker
                // when two images would otherwise look identical.
                let mut counts = std::collections::HashMap::<String, usize>::new();
                for item in &choices {
                    if item.group.is_some() {
                        *counts.entry(item.label.clone()).or_insert(0) += 1;
                    }
                }
                for item in &mut choices {
                    if item.group.is_some() && counts.get(&item.label).copied().unwrap_or(0) <= 1 {
                        item.badge = None;
                    }
                }
            }
            if question.allows_custom_answer() {
                let label = match question.kind() {
                    JourneyQuestionKind::Image => "Type another image",
                    _ => "Type another model",
                };
                choices.push(ChoiceItem::plain(label.into()));
            }
            if question.omittable() {
                choices.push(ChoiceItem::plain("Omit".into()));
            }
            let badge_col = usize::from(width).min(72);
            let mut current_group: Option<ImageGroup> = None;
            for (index, item) in choices.iter().enumerate() {
                if is_image_question {
                    if let Some(group) = item.group {
                        if current_group != Some(group) {
                            if current_group.is_some() {
                                lines.push(Line::from(""));
                            }
                            let heading = match group {
                                ImageGroup::Official => "  Official release",
                                ImageGroup::Local => "  Local images",
                            };
                            lines.push(Line::from(Span::styled(
                                heading,
                                Style::new().fg(DIM).add_modifier(Modifier::BOLD),
                            )));
                            current_group = Some(group);
                        }
                    } else if index == choice_count && current_group.is_some() {
                        lines.push(Line::from(""));
                    }
                }
                if index == selected {
                    focus = Some(lines.len());
                }
                lines.push(choice_line_with_badge(
                    &item.label,
                    item.badge
                        .as_ref()
                        .map(|(text, color)| (text.as_str(), *color)),
                    index == selected,
                    badge_col,
                ));
            }
            if let Some(images) = images {
                let selected_ref = question.choices().get(selected).and_then(Value::as_str);
                let detail = selected_ref.and_then(|reference| images.details.get(reference));
                let created = detail
                    .and_then(|detail| detail.created)
                    .and_then(|created| time::OffsetDateTime::from_unix_timestamp(created).ok())
                    .and_then(|created| {
                        created
                            .format(&time::format_description::well_known::Rfc3339)
                            .ok()
                    });
                let revision = detail.and_then(|detail| detail.revision.as_deref());
                let mut parts = Vec::new();
                if let Some(digest) = selected_ref.and_then(short_digest) {
                    parts.push(digest);
                }
                if let Some(created) = created {
                    parts.push(format!("created {created}"));
                }
                if let Some(revision) = revision {
                    parts.push(format!("revision {revision}"));
                }
                if !parts.is_empty() {
                    lines.push(Line::from(""));
                    lines.push(Line::from(Span::styled(
                        terminal_text(&format!("Selected image: {}", parts.join(" · "))),
                        Style::new().fg(MUTED),
                    )));
                }
            }
        }
        (lines, focus)
    }

    /// Observed status for a local container engine target (docker / podman),
    /// shown right-aligned beside the choice when discovery has probed it.
    fn engine_target_badge(&self, choice: &str) -> Option<(&'static str, Color)> {
        let driver = match choice {
            "docker" => ComputeDriver::Docker,
            "podman" => ComputeDriver::Podman,
            _ => return None,
        };
        let mut saw_unavailable = false;
        let mut saw_unknown = false;
        for candidate in self
            .local_engine_candidates
            .iter()
            .filter(|candidate| candidate.compute_driver == driver)
        {
            if let Some(observed) = self.observations().get(candidate) {
                match observed.status {
                    ObservationStatus::Available => return Some(("✓ detected", BRIGHT_GREEN)),
                    ObservationStatus::Unavailable => saw_unavailable = true,
                    ObservationStatus::Unknown => saw_unknown = true,
                }
            }
        }
        if saw_unknown {
            Some(("◌ not verified", WARNING))
        } else if saw_unavailable {
            Some(("○ not detected", DIM))
        } else {
            None
        }
    }

    /// Friendly harness label (e.g. "OpenClaw", "Hermes") for the sandbox
    /// owning `question_id`, when available.
    fn sandbox_harness_label(&self, question_id: &str) -> Option<String> {
        let sandbox = question_id.strip_suffix("/image/ref")?;
        let harness = self
            .state()
            .values()
            .pointer(&format!("{sandbox}/harness/kind"))?;
        Some(labels::field_value(
            "/spec/sandboxes/*/harness/kind",
            harness,
        ))
    }

    /// Readable primary label for an image choice, with its short digest as a
    /// right-aligned secondary badge so long tags never push the digest away
    /// and the SHA never appears twice.
    fn image_choice_parts(
        &self,
        question_id: &str,
        value: &Value,
        fallback: &str,
        images: Option<&AgentImagesObservation>,
    ) -> (String, Option<(String, Color)>, ImageGroup) {
        let Some(reference) = value.as_str() else {
            return (fallback.to_owned(), None, ImageGroup::Local);
        };
        let digest = short_digest(reference).map(|digest| (digest, DIM));
        let tags = images
            .and_then(|images| images.details.get(reference))
            .map(|details| details.tags.as_slice())
            .unwrap_or(&[]);
        let agent = self
            .sandbox_harness_label(question_id)
            .unwrap_or_else(|| "agent".to_owned());
        if let Some(release) = self.capabilities.image_release(reference) {
            return (
                format!("Official {agent} image · {release}"),
                digest,
                ImageGroup::Official,
            );
        }
        if reference.starts_with("ghcr.io/nvidia/nemoclaw/") {
            let version = tags
                .iter()
                .find_map(|tag| tag.rsplit_once(':').map(|(_, version)| version))
                .filter(|version| is_real_tag(version));
            let label = match version {
                Some(version) => format!("Official {agent} image · {version}"),
                None => format!("Official {agent} image"),
            };
            return (label, digest, ImageGroup::Official);
        }
        let primary = if let Some((first, rest)) = tags.split_first() {
            let short = friendly_image_name(first);
            if rest.is_empty() {
                short
            } else {
                format!("{short} (+{} more)", rest.len())
            }
        } else {
            friendly_image_name(reference)
        };
        (primary, digest, ImageGroup::Local)
    }

    /// The review, with the open configuration file wrapped to `width`.
    pub(super) fn review_lines(&self, width: u16) -> Vec<Line<'static>> {
        let resolution = match self.resolution() {
            Ok(resolution) => resolution,
            Err(error) => {
                return vec![
                    Line::from(Span::styled(
                        "Ready to set up your agent",
                        Style::new().fg(WHITE).add_modifier(Modifier::BOLD),
                    )),
                    Line::from(""),
                    Line::from(Span::styled(
                        terminal_text(&error.to_string()),
                        Style::new().fg(WARNING),
                    )),
                ];
            }
        };
        let heading = resolution
            .materialized_document()
            .map(|doc| format!("Ready to set up {}", terminal_text(&doc.metadata.name)))
            .unwrap_or_else(|| "Ready to set up your agent".to_owned());
        let mut lines = vec![
            Line::from(Span::styled(
                heading,
                Style::new().fg(WHITE).add_modifier(Modifier::BOLD),
            )),
            Line::from(Span::styled(
                "Check these settings. Nothing is installed or started yet.",
                Style::new().fg(MUTED),
            )),
            Line::from(""),
        ];
        let assessment = resolution.target_assessment();
        // A target that blocks saving without a conflict is one the journey
        // requires compatible evidence from.
        let blocked = assessment.is_some_and(|assessment| {
            assessment.status == CompatibilityStatus::Conflict
                || (resolution.materialized_document().is_some()
                    && resolution.ready_document().is_none())
        });
        // What prevents saving leads the screen; otherwise the target's
        // verdict is in the Image row and its reasons follow the summary.
        if let Some(assessment) = assessment.filter(|_| blocked) {
            lines.extend(target_lines(assessment, true));
            lines.push(Line::from(""));
        }
        let Some(document) = resolution.materialized_document() else {
            if let Some(assessment) = assessment.filter(|_| !blocked) {
                lines.extend(target_lines(assessment, false));
                lines.push(Line::from(""));
            }
            lines.extend(information_lines(&resolution));
            lines.extend(resolution.unverified().iter().map(|warning| {
                Line::from(Span::styled(
                    terminal_text(warning),
                    Style::new().fg(WARNING),
                ))
            }));
            lines.extend(
                resolution
                    .assessment()
                    .issues()
                    .iter()
                    .take(5)
                    .map(|issue| {
                        let text = match issue.path() {
                            "" => issue.rule().to_owned(),
                            path => format!("{path}: {}", issue.rule()),
                        };
                        Line::from(Span::styled(terminal_text(&text), Style::new().fg(WARNING)))
                    }),
            );
            lines.extend(template_value_lines(resolution.kept()));
            return lines;
        };
        let facts = Facts {
            capabilities: &self.capabilities,
            observations: self.observations(),
            target: assessment.map(|assessment| assessment.status),
        };
        lines.extend(
            summary::rows(document, &facts)
                .iter()
                .flat_map(|row| summary_lines(row, width.into())),
        );
        lines.push(Line::from(""));
        let next_steps = summary::next_steps(document, &facts);
        if !next_steps.is_empty() {
            for step in &next_steps {
                lines.push(Line::from(Span::styled(
                    terminal_text(&step.headline),
                    Style::new().fg(WHITE),
                )));
                if let Some(detail) = &step.detail {
                    lines.push(Line::from(Span::styled(
                        terminal_text(detail),
                        Style::new().fg(MUTED),
                    )));
                }
            }
            lines.push(Line::from(""));
        }
        if let Some(assessment) = assessment.filter(|_| !blocked)
            && !assessment.reasons.is_empty()
        {
            lines.extend(reason_lines(assessment, false));
            lines.push(Line::from(""));
        }
        lines.extend(information_lines(&resolution));
        match self.configuration() {
            Some(Ok(yaml)) => lines.extend(self.configuration_lines(&yaml, width)),
            Some(Err(reason)) => lines.push(Line::from(Span::styled(
                terminal_text(&format!("Cannot save: {reason}")),
                Style::new().fg(ERROR),
            ))),
            None => {}
        }
        lines.extend(template_value_lines(resolution.kept()));
        if self.saveable() {
            let cta = match &self.output {
                Some(path) => format!("Press Enter to save to {}.", path.display()),
                None => "Press Enter to save.".to_owned(),
            };
            lines.push(Line::from(""));
            lines.push(Line::from(Span::styled(
                terminal_text(&cta),
                Style::new().fg(BRIGHT_GREEN).add_modifier(Modifier::BOLD),
            )));
        }
        lines
    }

    /// The saved YAML as a box under the summary: one line while collapsed,
    /// the complete file behind a rule while open.
    fn configuration_lines(&self, yaml: &str, width: u16) -> Vec<Line<'static>> {
        let (marker, hint) = if self.show_configuration {
            ("▾", "Tab hides it")
        } else {
            ("▸", "Tab shows it")
        };
        let mut lines = vec![Line::from(vec![
            Span::styled(format!("{marker} "), Style::new().fg(BRIGHT_GREEN)),
            Span::styled(
                "Show YAML",
                Style::new().fg(WHITE).add_modifier(Modifier::BOLD),
            ),
            Span::styled(format!("  {hint}"), Style::new().fg(DIM)),
        ])];
        if self.show_configuration {
            lines.extend(
                yaml.lines()
                    .flat_map(|line| ruled_lines(line, width.into())),
            );
            lines.push(Line::from(Span::styled("╰─", Style::new().fg(DIM))));
        }
        lines
    }

    fn render_footer(
        &self,
        frame: &mut Frame<'_>,
        area: Rect,
        reviewing: bool,
        asking: bool,
        entry: &str,
        optional: bool,
    ) {
        let rows = Layout::vertical([Constraint::Length(1); 2]).split(area);
        let controls = if !self.started {
            if matches!(self.express, Some(ExpressChoice::Offered { .. })) {
                "Enter  Express     G  choose step by step     Esc  quit".to_owned()
            } else {
                "Enter  start     Esc  quit".to_owned()
            }
        } else if reviewing {
            format!(
                "{}↑/↓  scroll     Tab  YAML     ←  back     Esc  quit",
                if self.saveable() {
                    "Enter  save     "
                } else {
                    ""
                }
            )
        } else {
            format!("{entry}     Enter  continue     ←  back     Esc  quit")
        };
        let (controls, color) = match &self.error {
            Some(error) => (terminal_text(error), WARNING),
            None => (controls, MUTED),
        };
        frame.render_widget(
            Paragraph::new(controls).style(Style::new().fg(color)),
            rows[0],
        );
        // Omission shares the second row, so the first fits a 72-column terminal.
        if asking {
            frame.render_widget(
                Paragraph::new(format!(
                    "{}Ctrl+D  use defaults for the rest and review",
                    if optional { "Ctrl+O  skip     " } else { "" }
                ))
                .style(Style::new().fg(MUTED)),
                rows[1],
            );
        }
    }

    fn render_logo(
        &self,
        frame: &mut Frame<'_>,
        area: Rect,
        brand: Option<BrandImage>,
        compact: bool,
    ) {
        if compact {
            // The brand image spans two rows: the wordmark and the texture.
            let mut wordmark = Vec::new();
            let mut texture = Vec::new();
            if let Some(brand) = brand {
                wordmark.extend([brand.placeholder(0), Span::raw("  ")]);
                texture.extend([brand.placeholder(1), Span::raw("  ")]);
            }
            wordmark.push(Span::styled(
                "NEMOCLAW",
                Style::new()
                    .fg(LOGO_GRADIENT[0])
                    .add_modifier(Modifier::BOLD),
            ));
            let used = texture.iter().map(Span::width).sum::<usize>();
            texture.extend(texture_line(usize::from(area.width).saturating_sub(used)).spans);
            frame.render_widget(
                Paragraph::new(vec![Line::from(wordmark), Line::from(texture)]),
                area,
            );
            return;
        }
        let rows = [
            "███╗   ██╗███████╗███╗   ███╗ ██████╗  ██████╗██╗      █████╗ ██╗    ██╗",
            "████╗  ██║██╔════╝████╗ ████║██╔═══██╗██╔════╝██║     ██╔══██╗██║    ██║",
            "██╔██╗ ██║█████╗  ██╔████╔██║██║   ██║██║     ██║     ███████║██║ █╗ ██║",
            "██║╚██╗██║██╔══╝  ██║╚██╔╝██║██║   ██║██║     ██║     ██╔══██║██║███╗██║",
            "██║ ╚████║███████╗██║ ╚═╝ ██║╚██████╔╝╚██████╗███████╗██║  ██║╚███╔███╔╝",
            "╚═╝  ╚═══╝╚══════╝╚═╝     ╚═╝ ╚═════╝  ╚═════╝╚══════╝╚═╝  ╚═╝ ╚══╝╚══╝ ",
        ];
        let mut lines = vec![Line::from("")];
        for (index, row) in rows.into_iter().enumerate() {
            let mut spans = Vec::new();
            if let Some(brand) = brand {
                if (2..=3).contains(&index) {
                    spans.push(brand.placeholder(index - 2));
                } else {
                    spans.push(Span::raw("      "));
                }
                spans.push(Span::raw("  "));
            }
            spans.push(Span::styled(row, Style::new().fg(LOGO_GRADIENT[index])));
            lines.push(Line::from(spans));
        }
        lines.push(texture_line(area.width as usize));
        frame.render_widget(Paragraph::new(lines), area);
    }
}

fn welcome(express: Option<&ExpressChoice>) -> Vec<Line<'static>> {
    let muted = |text: String| Line::from(Span::styled(text, Style::new().fg(MUTED)));
    let mut lines = vec![
        Line::from(Span::styled(
            "Welcome to NemoClaw",
            Style::new().fg(WHITE).add_modifier(Modifier::BOLD),
        )),
        Line::from(""),
        muted("Set up an AI agent in an isolated sandbox on this machine.".into()),
        Line::from(""),
    ];
    match express {
        Some(ExpressChoice::Offered { express, .. }) => {
            let platform = express.platform.name();
            lines.extend([
                Line::from(Span::styled(
                    format!(
                        "Detected {platform} with {}.",
                        terminal_text(&express.gpu)
                    ),
                    Style::new().fg(WHITE).add_modifier(Modifier::BOLD),
                )),
                muted(format!(
                    "Express sets up OpenClaw with {} running locally on this GPU — no API key needed.",
                    terminal_text(&express.model)
                )),
                muted("You'll review everything before saving. Nothing is installed or started yet.".into()),
                Line::from(""),
                muted("Press Enter for Express, or G to choose step by step.".into()),
            ]);
        }
        Some(ExpressChoice::Unavailable { platform, reason }) => {
            lines.extend([
                muted(format!(
                    "Express isn't available on this {}: {}",
                    platform.name(),
                    terminal_text(reason)
                )),
                Line::from(""),
                muted("Answer a few quick questions: which agent, which model, and what it may reach.".into()),
                muted("Nothing is installed or started until you run it.".into()),
                Line::from(""),
                muted("Press Enter to start.".into()),
            ]);
        }
        None => lines.extend([
            muted(
                "Answer a few quick questions: which agent, which model, and what it may reach."
                    .into(),
            ),
            muted("Nothing is installed or started until you run it.".into()),
            Line::from(""),
            muted("Press Enter to start.".into()),
        ]),
    }
    lines
}

/// The algorithm and first 12 hex digits of `reference`'s digest, as Docker
/// abbreviates image IDs, or `None` when it names no digest.
struct ChoiceItem {
    label: String,
    badge: Option<(String, Color)>,
    group: Option<ImageGroup>,
}

impl ChoiceItem {
    fn plain(label: String) -> Self {
        Self {
            label,
            badge: None,
            group: None,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ImageGroup {
    Official,
    Local,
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
fn is_real_tag(tag: &str) -> bool {
    !tag.is_empty()
        && tag != "<none>"
        && !(tag.len() >= 7 && tag.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

fn short_digest(reference: &str) -> Option<String> {
    let (_, hex) = reference.rsplit_once("@sha256:")?;
    Some(format!("sha256:{}", hex.get(..12)?))
}

fn choice_line_with_badge(
    value: &str,
    badge: Option<(&str, Color)>,
    active: bool,
    width: usize,
) -> Line<'static> {
    let prefix = if active { "  ●  " } else { "  ○  " };
    let label = terminal_text(value);
    let label_style = if active {
        Style::new().fg(WHITE).add_modifier(Modifier::BOLD)
    } else {
        Style::new().fg(MUTED)
    };
    let Some((badge_text, badge_color)) = badge else {
        return Line::from(vec![
            Span::styled(
                prefix,
                Style::new().fg(if active { BRIGHT_GREEN } else { MUTED }),
            ),
            Span::styled(label, label_style),
        ]);
    };
    let badge_clean = terminal_text(badge_text);
    let prefix_w = Span::raw(prefix).width();
    let badge_w = Span::raw(badge_clean.as_str()).width();
    let max_label_w = width.saturating_sub(prefix_w + badge_w + 2);
    let shown = truncate_cells(&label, max_label_w);
    let shown_w = Span::raw(shown.as_str()).width();
    let gap = width.saturating_sub(prefix_w + shown_w + badge_w).max(2);
    Line::from(vec![
        Span::styled(
            prefix,
            Style::new().fg(if active { BRIGHT_GREEN } else { MUTED }),
        ),
        Span::styled(shown, label_style),
        Span::raw(" ".repeat(gap)),
        Span::styled(badge_clean, Style::new().fg(badge_color)),
    ])
}

/// Truncate text to at most max_cells terminal columns, ending with an ellipsis
/// when shortened.
fn truncate_cells(text: &str, max_cells: usize) -> String {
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

/// Draw a question's `lines` in `area`. When they don't fit, scroll just far
/// enough to show the whole active choice at `focus`, or its first row when it
/// alone is taller than the area, so the row marked active is always the one
/// Enter accepts. The offset comes from the current size on every draw, so a
/// resize can't leave the choice offscreen. When that scrolls the `title`
/// line away, it is pinned above the rest instead.
fn render_question(
    frame: &mut Frame<'_>,
    area: Rect,
    lines: Vec<Line<'static>>,
    focus: Option<usize>,
    title: Option<usize>,
) {
    let wrapped = |lines: &[Line<'static>], width| {
        Paragraph::new(lines.to_vec())
            .wrap(Wrap { trim: false })
            .line_count(width)
    };
    let focus = focus.filter(|&line| {
        line < lines.len() && wrapped(&lines, area.width) > usize::from(area.height)
    });
    let Some(focus) = focus else {
        frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), area);
        return;
    };
    let mut text = review_text_area(area);
    let start = wrapped(&lines[..focus], text.width);
    let end = start + wrapped(&lines[focus..=focus], text.width);
    let offset_in = |height: u16| end.saturating_sub(usize::from(height)).min(start);
    let mut offset = offset_in(text.height);
    if let Some(title) = title.filter(|&title| title < focus)
        && offset > wrapped(&lines[..title], text.width)
    {
        let rows = u16::try_from(wrapped(&lines[title..=title], text.width))
            .unwrap_or(u16::MAX)
            .min(text.height.saturating_sub(1));
        let pinned = Rect {
            height: rows,
            ..text
        };
        frame.render_widget(
            Paragraph::new(lines[title].clone()).wrap(Wrap { trim: false }),
            pinned,
        );
        text.y += rows;
        text.height -= rows;
        offset = offset_in(text.height);
    }
    let limit = wrapped(&lines, text.width).saturating_sub(usize::from(text.height));
    let offset = u16::try_from(offset).unwrap_or(u16::MAX);
    let limit = u16::try_from(limit).unwrap_or(u16::MAX);
    frame.render_widget(
        Paragraph::new(lines)
            .wrap(Wrap { trim: false })
            .scroll((offset, 0)),
        text,
    );
    if limit > 0 {
        let scrolled = Rect {
            width: area.width,
            ..text
        };
        render_scrollbar(frame, scrolled, limit, offset);
    }
}

/// Draw a vertical scrollbar in `area`'s last column for content scrolled to
/// `offset` of `limit`.
fn render_scrollbar(frame: &mut Frame<'_>, area: Rect, limit: u16, offset: u16) {
    let mut scrollbar = ScrollbarState::new(usize::from(limit))
        .position(usize::from(offset))
        .viewport_content_length(usize::from(area.height));
    frame.render_stateful_widget(
        Scrollbar::new(ScrollbarOrientation::VerticalRight)
            .begin_symbol(None)
            .end_symbol(None)
            .track_symbol(Some("│"))
            .thumb_symbol("┃")
            .style(Style::new().fg(DIM)),
        area,
        &mut scrollbar,
    );
}

/// The review's scrollbar takes the last column, so its text is one short.
fn review_text_area(area: Rect) -> Rect {
    Rect {
        width: area.width.saturating_sub(1),
        ..area
    }
}

/// The resolution's informational notes, muted, then a blank line; nothing
/// when there are none.
fn information_lines(resolution: &nemoclaw_authoring::JourneyResolution) -> Vec<Line<'static>> {
    let mut lines = resolution
        .information()
        .iter()
        .map(|note| Line::from(Span::styled(terminal_text(note), Style::new().fg(MUTED))))
        .collect::<Vec<_>>();
    if !lines.is_empty() {
        lines.push(Line::from(""));
    }
    lines
}

/// One YAML line behind the box's rule. Continuation rows start with `↪`
/// past the line's own indentation, so they don't read as lines of the file.
fn ruled_lines(line: &str, width: usize) -> Vec<Line<'static>> {
    let gutter = || Span::styled("│ ", Style::new().fg(DIM));
    let indent = (line.len() - line.trim_start().len()).min(width.saturating_sub(2) / 2);
    let continuation = [
        gutter(),
        Span::raw(" ".repeat(indent)),
        Span::styled("↪ ", Style::new().fg(DIM)),
    ];
    hanging_lines(vec![gutter()], &continuation, yaml_line(line).spans, width)
}

/// `content` after `first`, wrapped at words to `width` here rather than by
/// the paragraph, so every continuation row starts with `continuation`. A
/// word longer than a row breaks anywhere.
fn hanging_lines(
    first: Vec<Span<'static>>,
    continuation: &[Span<'static>],
    content: Vec<Span<'static>>,
    width: usize,
) -> Vec<Line<'static>> {
    let start = continuation.iter().map(Span::width).sum::<usize>();
    let mut used = first.iter().map(Span::width).sum::<usize>();
    let mut rows = Vec::new();
    let mut row = first;
    // Whether this row holds any visible content yet; until it does, the row
    // takes a word of any length.
    let mut filled = false;
    let mut wrap = |row: &mut Vec<Span<'static>>, text: &mut String, style, used: &mut usize| {
        if !text.is_empty() {
            row.push(Span::styled(std::mem::take(text), style));
        }
        rows.push(Line::from(std::mem::replace(row, continuation.to_vec())));
        *used = start;
    };
    for span in content {
        let mut text = String::new();
        for word in words(&span.content) {
            let cells = Span::raw(word).width();
            if filled && used + cells > width {
                wrap(&mut row, &mut text, span.style, &mut used);
                filled = false;
                if word.trim().is_empty() {
                    continue;
                }
            }
            if used + cells <= width {
                text.push_str(word);
                used += cells;
                // Indentation alone leaves room for a long word after it.
                filled |= !word.trim().is_empty();
                continue;
            }
            for character in word.chars() {
                let cells = Span::raw(&*character.encode_utf8(&mut [0; 4])).width();
                if filled && used + cells > width {
                    wrap(&mut row, &mut text, span.style, &mut used);
                }
                text.push(character);
                used += cells;
                filled = true;
            }
        }
        if !text.is_empty() {
            row.push(Span::styled(text, span.style));
        }
    }
    rows.push(Line::from(row));
    rows
}

/// `text` as alternating runs of whitespace and of everything else.
fn words(text: &str) -> Vec<&str> {
    let mut words = Vec::new();
    let mut start = 0;
    let mut previous = None;
    for (index, character) in text.char_indices() {
        let space = character.is_whitespace();
        if previous.is_some_and(|previous| previous != space) {
            words.push(&text[start..index]);
            start = index;
        }
        previous = Some(space);
    }
    if start < text.len() {
        words.push(&text[start..]);
    }
    words
}

/// Mute YAML keys so the authored values stand out.
fn yaml_line(line: &str) -> Line<'static> {
    let line = terminal_text(line);
    let body = line.trim_start().trim_start_matches("- ");
    let key_end = body
        .find(": ")
        .or_else(|| body.ends_with(':').then(|| body.len() - 1))
        .filter(|&end| {
            body[..end]
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        });
    match key_end {
        Some(end) => {
            let split = line.len() - body.len() + end + 1;
            Line::from(vec![
                Span::styled(line[..split].to_owned(), Style::new().fg(MUTED)),
                Span::styled(line[split..].to_owned(), Style::new().fg(WHITE)),
            ])
        }
        None => Line::from(Span::styled(line, Style::new().fg(WHITE))),
    }
}

fn texture_line(width: usize) -> Line<'static> {
    const CELLS: [char; 14] = [
        '⠁', '⠃', '⠇', '⡇', '⣇', '⣧', '⣷', '⣿', '⣾', '⣼', '⣸', '⢸', '⠸', '⠘',
    ];
    Line::from(
        (0..width)
            .map(|column| {
                let wave = column % CELLS.len();
                let color = TEXTURE_GRADIENT[(column / 7) % TEXTURE_GRADIENT.len()];
                Span::styled(CELLS[wave].to_string(), Style::new().fg(color))
            })
            .collect::<Vec<_>>(),
    )
}

/// The target's status and every reason. A reason that blocks saving is an
/// error; one that only leaves the target unverified is a warning.
fn target_lines(assessment: &DiscoveryAssessment, blocked: bool) -> Vec<Line<'static>> {
    let headline = match (blocked, assessment.status) {
        (true, _) | (_, CompatibilityStatus::Conflict) => {
            "This setup can't run on this machine yet:"
        }
        (_, CompatibilityStatus::Unverified) => {
            "Couldn't check this machine yet — NemoClaw will check again when you start the agent."
        }
        (_, CompatibilityStatus::Compatible) => "This machine is ready for this setup.",
    };
    let mut lines = vec![Line::from(Span::styled(
        headline,
        Style::new()
            .fg(target_color(assessment, blocked))
            .add_modifier(Modifier::BOLD),
    ))];
    lines.extend(reason_lines(assessment, blocked));
    lines
}

fn reason_lines(assessment: &DiscoveryAssessment, blocked: bool) -> Vec<Line<'static>> {
    let style = Style::new().fg(target_color(assessment, blocked));
    assessment
        .reasons
        .iter()
        .map(|reason| Line::from(Span::styled(terminal_text(reason), style)))
        .collect()
}

fn target_color(assessment: &DiscoveryAssessment, blocked: bool) -> Color {
    match (blocked, assessment.status) {
        (true, _) => ERROR,
        (false, CompatibilityStatus::Unverified) => WARNING,
        (false, _) => MUTED,
    }
}

/// A summary row: the label in a column, the value, then its status.
fn summary_lines(row: &summary::Row, width: usize) -> Vec<Line<'static>> {
    const LABEL_WIDTH: usize = 10;
    let hang = [Span::raw(" ".repeat(2 + LABEL_WIDTH + 1))];
    let mut content = vec![Span::styled(
        terminal_text(&row.value),
        Style::new().fg(WHITE),
    )];
    if let Some(status) = &row.status {
        content.push(Span::styled(" · ", Style::new().fg(MUTED)));
        content.push(Span::styled(
            status.text,
            Style::new().fg(if status.attention { WARNING } else { MUTED }),
        ));
    }
    let label = Span::styled(
        format!("  {:<LABEL_WIDTH$} ", row.label),
        Style::new().fg(MUTED),
    );
    let mut lines = hanging_lines(vec![label], &hang, content, width);
    if let Some(detail) = &row.detail {
        lines.extend(hanging_lines(
            hang.to_vec(),
            &hang,
            vec![Span::styled(terminal_text(detail), Style::new().fg(MUTED))],
            width,
        ));
    }
    lines
}

/// Template values that omission kept without a question, so the person sees
/// where their template replaced a default.
fn template_value_lines(kept: &[(String, Value)]) -> Vec<Line<'static>> {
    if kept.is_empty() {
        return Vec::new();
    }
    let mut lines = vec![
        Line::from(""),
        Line::from(Span::styled(
            "From your template:",
            Style::new().fg(WHITE).add_modifier(Modifier::BOLD),
        )),
    ];
    lines.extend(kept.iter().map(|(id, value)| {
        Line::from(Span::styled(
            terminal_text(&format!(
                "{}: {}",
                labels::readable(id),
                labels::display_value(value)
            )),
            Style::new().fg(MUTED),
        ))
    }));
    lines
}

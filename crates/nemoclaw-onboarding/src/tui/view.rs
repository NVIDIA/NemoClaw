// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::{
    app::{AutomaticImageKind, ExpressChoice, JourneyWizard, RailStep, filterable, numbered},
    hero,
    labels::{self, terminal_text},
    logo::BrandImage,
    motion::Scene,
    prism::{LIME, mix, ramp, rgb},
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
    widgets::{Paragraph, Scrollbar, ScrollbarOrientation, ScrollbarState, Wrap},
};
use serde_json::Value;

/// Terminals shorter than this get the compact header, so questions, the
/// rail of answers, and the review keep their room.
const FULL_WORDMARK_HEIGHT: u16 = 42;
/// The surface tint behind the highlighted choice.
const NVIDIA_GREEN: Color = Color::Rgb(118, 185, 0);
const BRIGHT_GREEN: Color = Color::Rgb(163, 230, 53);
const DIM: Color = Color::Rgb(82, 121, 84);
pub(super) const MUTED: Color = Color::Rgb(126, 145, 128);
const WHITE: Color = Color::Rgb(238, 245, 238);
pub(super) const WARNING: Color = Color::Rgb(255, 170, 70);
pub(super) const ERROR: Color = Color::Rgb(255, 95, 95);

impl JourneyWizard {
    #[cfg(test)]
    pub(super) fn render(&self, frame: &mut Frame<'_>) {
        self.render_with_brand(frame, None);
    }

    #[cfg(test)]
    pub(super) fn render_with_brand(&self, frame: &mut Frame<'_>, brand: Option<BrandImage>) {
        self.render_scene(frame, brand, &Scene::settled());
    }

    /// Draw the screen for one frame of `scene`. Nothing fills the
    /// background, so the terminal's own theme and transparency show; without
    /// colour every cell keeps the terminal's colours.
    pub(super) fn render_scene(
        &self,
        frame: &mut Frame<'_>,
        brand: Option<BrandImage>,
        scene: &Scene,
    ) {
        self.render_frame(frame, brand, scene);
        if !scene.color {
            for cell in frame.buffer_mut().content.iter_mut() {
                cell.set_fg(Color::Reset).set_bg(Color::Reset);
            }
        }
    }

    fn render_frame(&self, frame: &mut Frame<'_>, brand: Option<BrandImage>, scene: &Scene) {
        let area = frame.area();
        self.hero.set(None);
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
        // Keep the full wordmark steady across questions and review (including
        // when YAML is expanded, since the review scrolls cleanly).
        let compact = area.height < FULL_WORDMARK_HEIGHT;
        let rows = Layout::vertical([
            Constraint::Length(if compact {
                hero::COMPACT_HEIGHT
            } else {
                hero::FULL_HEIGHT
            }),
            Constraint::Length(1),
            Constraint::Min(10),
            Constraint::Length(2),
        ])
        .split(body);
        self.hero.set(Some((rows[0], compact)));
        self.loading.set(None);
        hero::render(
            frame.buffer_mut(),
            rows[0],
            scene,
            brand.filter(|_| body.width >= 80),
            compact,
        );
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
            let (lines, active) =
                self.question_lines(question, rows[2].width.saturating_sub(GUTTER), scene);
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
        } else if asking {
            self.render_asking(frame, rows[2], lines, focus, title, scene);
        } else {
            render_question(frame, rows[2], lines, focus, title);
        }
        if let Some(progress) = scene.wave {
            wave(
                frame,
                Rect::new(area.x, area.y, area.width, rows[3].y),
                progress,
            );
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
        scene: &Scene,
    ) -> (Vec<Line<'static>>, Option<usize>) {
        let mut title = decode_spans(
            &terminal_text(&labels::title(question)),
            scene,
            Style::new().fg(WHITE).add_modifier(Modifier::BOLD),
        );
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
        let loading_options = scene.status.is_some()
            && (question.id().ends_with("/image/ref")
                || question.kind() == JourneyQuestionKind::Image
                || question.kind() == JourneyQuestionKind::InferenceModel);
        if loading_options {
            lines.extend(loading_lines(scene, usize::from(width)));
            return (lines, None);
        }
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
                    lines.push(self.input_line(cursor));
                    suggested
                        .is_some()
                        .then_some("Delete the text to use the suggestion again.")
                }
            };
            lines.push(rule_line(width, scene));
            if let Some(hint) = hint {
                lines.push(Line::from(Span::styled(hint, Style::new().fg(MUTED))));
            }
        } else {
            let selected = self.choice_index(question);
            let is_multi = question.kind() == JourneyQuestionKind::MultipleSelection;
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
            let hotkeys = numbered(question);
            if filterable(question) {
                lines.push(self.filter_line(question));
            }
            let mut current_group: Option<ImageGroup> = None;
            let mut visible_row = 0usize;
            for (index, item) in choices.iter().enumerate() {
                if !self.entry_visible(question, index) {
                    continue;
                }
                let row_decode = if scene.choices_reveal < 1.0 {
                    let row_start = (visible_row as f32 * 0.07).min(0.58);
                    if scene.choices_reveal <= row_start {
                        break;
                    }
                    ((scene.choices_reveal - row_start) / 0.42).clamp(0.0, 1.0)
                } else {
                    1.0
                };
                visible_row += 1;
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
                if is_multi && index < choice_count {
                    let raw = &question.choices()[index];
                    let label = labels::choice(question, raw);
                    let description = nemoclaw_authoring::network_presets()
                        .iter()
                        .find(|preset| raw.as_str() == Some(preset.name.as_str()))
                        .map_or("", |preset| preset.description.as_str());
                    let state = if !question.choice_enabled(raw) {
                        CheckState::Disabled
                    } else if self.checked(question).contains(raw) {
                        CheckState::Checked
                    } else {
                        CheckState::Unchecked
                    };
                    let col_w = question
                        .choices()
                        .iter()
                        .map(|v| Span::raw(labels::choice(question, v)).width())
                        .max()
                        .unwrap_or(12);
                    lines.push(checkbox_line(
                        &label,
                        description,
                        state,
                        index == selected,
                        col_w,
                        hotkeys.then_some(index + 1),
                        scene.selection,
                    ));
                } else {
                    lines.push(choice_line_with_badge(
                        &item.label,
                        item.badge
                            .as_ref()
                            .map(|(text, color)| (text.as_str(), *color)),
                        index == selected,
                        badge_col,
                        hotkeys.then_some(index + 1),
                        scene.selection,
                    ));
                }
                if row_decode < 1.0
                    && let Some(line) = lines.last_mut()
                {
                    let row_scene = Scene {
                        decode: row_decode,
                        seed: scene.seed.wrapping_add(index as u32 * 0x045d_9f3b),
                        ..scene.clone()
                    };
                    let decoded_spans: Vec<Span<'static>> = line
                        .spans
                        .iter()
                        .enumerate()
                        .flat_map(|(si, span)| {
                            // Keep leading hotkey/dot/chevron glyphs crisp; decode the label text.
                            if si < 3 || span.content.trim().is_empty() {
                                vec![span.clone()]
                            } else {
                                decode_spans(&span.content, &row_scene, span.style)
                            }
                        })
                        .collect();
                    *line = Line::from(decoded_spans);
                }
            }
            if let Some(images) = images {
                let detail = question
                    .choices()
                    .get(selected)
                    .and_then(Value::as_str)
                    .and_then(|reference| images.details.get(reference));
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
            // While text is typed, ← moves the cursor, so back is ⇧Tab.
            let back = if self.input.is_empty() {
                "←"
            } else {
                "⇧Tab"
            };
            format!("{entry}     Enter  continue     {back}  back     Esc  quit")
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
    let label = vec![
        Span::styled("◇ ", Style::new().fg(NVIDIA_GREEN)),
        Span::styled(
            format!("{:<LABEL_WIDTH$} ", row.label),
            Style::new().fg(MUTED),
        ),
    ];
    let mut lines = hanging_lines(label, &hang, content, width);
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

/// The columns the focus bar takes beside the active question.
const GUTTER: u16 = 2;

impl JourneyWizard {
    /// Draw the rail of completed steps above the active question, with the
    /// luminous focus bar beside the question. The question keeps the room
    /// it needs; the rail shows the latest steps that fit.
    fn render_asking(
        &self,
        frame: &mut Frame<'_>,
        area: Rect,
        lines: Vec<Line<'static>>,
        focus: Option<usize>,
        title: Option<usize>,
        scene: &Scene,
    ) {
        let width = area.width.saturating_sub(GUTTER);
        let needed = Paragraph::new(lines.clone())
            .wrap(Wrap { trim: false })
            .line_count(width);
        let steps: Vec<&RailStep> = self.rail.iter().flatten().collect();
        let room = usize::from(area.height).saturating_sub(needed + 1);
        let floor = if area.height >= 18 { 2 } else { 0 };
        let rows = steps
            .len()
            .min(room.max(floor))
            .min(usize::from(area.height / 2));
        let mut question = area;
        if rows > 0 {
            let rail = rail_lines(&steps, rows, area.width, scene);
            let height = u16::try_from(rail.len()).unwrap_or(0).min(area.height);
            frame.render_widget(Paragraph::new(rail), Rect { height, ..area });
            question.y += height;
            question.height = question.height.saturating_sub(height);
        }
        let text = Rect {
            x: question.x + GUTTER,
            width,
            ..question
        };
        render_question(frame, text, lines, focus, title);
        if scene.status.is_some() && needed >= 1 {
            let start_y = text.y + u16::try_from(needed.saturating_sub(1)).unwrap_or(0);
            if start_y < text.bottom() {
                self.loading
                    .set(Some(Rect::new(text.x, start_y, text.width, 1)));
            }
        }
        let bar = Rect {
            width: 1,
            height: u16::try_from(needed.saturating_add(5))
                .unwrap_or(u16::MAX)
                .min(question.height),
            ..question
        };
        focus_bar(frame.buffer_mut(), bar, scene);
    }

    /// The typed answer with its cursor: a bar after the text, or the
    /// character under it shown in reverse.
    fn input_line(&self, cursor: Span<'static>) -> Line<'static> {
        let at = self.cursor_index();
        let characters: Vec<char> = self.input.chars().collect();
        let text = |range: &[char]| terminal_text(&range.iter().collect::<String>());
        if at >= characters.len() {
            return Line::from(vec![
                Span::styled(terminal_text(&self.input), Style::new().fg(WHITE)),
                cursor,
            ]);
        }
        Line::from(vec![
            Span::styled(text(&characters[..at]), Style::new().fg(WHITE)),
            Span::styled(
                text(&characters[at..=at]),
                Style::new()
                    .fg(BRIGHT_GREEN)
                    .add_modifier(Modifier::REVERSED | Modifier::BOLD),
            ),
            Span::styled(text(&characters[at + 1..]), Style::new().fg(WHITE)),
        ])
    }

    /// The filter prompt over a long menu, or how to open it.
    fn filter_line(&self, question: &JourneyQuestion) -> Line<'static> {
        let Some(filter) = &self.filter else {
            return Line::from(Span::styled("/  filter", Style::new().fg(DIM)));
        };
        let matches = (0..question.choices().len())
            .filter(|&index| self.entry_visible(question, index))
            .count();
        Line::from(vec![
            Span::styled(
                "/ ",
                Style::new().fg(rgb(LIME)).add_modifier(Modifier::BOLD),
            ),
            Span::styled(terminal_text(filter), Style::new().fg(WHITE)),
            Span::styled("▌", Style::new().fg(BRIGHT_GREEN)),
            Span::styled(
                format!("  {matches} of {} · Esc clears", question.choices().len()),
                Style::new().fg(DIM),
            ),
        ])
    }
}

/// The latest `rows` completed steps as an aligned rail; when they don't
/// all fit, the first row counts the earlier ones.
fn rail_lines(steps: &[&RailStep], rows: usize, width: u16, scene: &Scene) -> Vec<Line<'static>> {
    let label_width = steps
        .iter()
        .map(|step| Span::raw(step.label.as_str()).width())
        .max()
        .unwrap_or(0)
        .min(24);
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
    for (index, step) in shown.iter().enumerate() {
        let latest = index == last;
        let (marker, marker_color) = if latest {
            (
                "◇",
                rgb(mix((118, 185, 0), LIME, 0.35 + scene.pose.flash * 0.65)),
            )
        } else {
            ("◇", NVIDIA_GREEN)
        };
        let label = truncate_cells(&terminal_text(&step.label), label_width);
        let pad = label_width.saturating_sub(Span::raw(label.as_str()).width());
        let used = 2 + label_width + 2;
        let value = truncate_cells(
            &terminal_text(&step.value),
            usize::from(width).saturating_sub(used),
        );
        lines.push(Line::from(vec![
            Span::styled(format!("{marker} "), Style::new().fg(marker_color)),
            Span::styled(
                format!("{label}{}  ", " ".repeat(pad)),
                Style::new().fg(MUTED),
            ),
            Span::styled(
                value,
                Style::new().fg(if latest { WHITE } else { MUTED_VALUE }),
            ),
        ]));
    }
    // Vertical connector stem joining the last completed ◇ directly into the
    // active question's ● node.
    if !lines.is_empty() {
        let stem_color = rgb(mix((82, 121, 84), LIME, scene.pose.flash * 0.85));
        lines.push(Line::from(Span::styled("│", Style::new().fg(stem_color))));
    }
    lines
}

/// Earlier answers on the rail, quieter than the latest.
const MUTED_VALUE: Color = Color::Rgb(196, 214, 196);

/// `text` resolving from Braille noise into `style` as `scene.decode` runs
/// from 0 to 1, sweeping left to right with a little scatter.
fn decode_spans(text: &str, scene: &Scene, style: Style) -> Vec<Span<'static>> {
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
fn rule_line(width: u16, scene: &Scene) -> Line<'static> {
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

/// The luminous bar beside the active question: lime at the title, fading
/// down, with a slow pulse of light running along it.
fn focus_bar(buffer: &mut ratatui::buffer::Buffer, area: Rect, scene: &Scene) {
    let rows = area.height.max(1);
    for row in 0..area.height {
        let depth = f32::from(row) / f32::from(rows);
        let tail = area.height.saturating_sub(1 + row);
        let pulse = scene.shimmer.map_or(0.0, |time| {
            let position = (time * 0.5).rem_euclid(1.0) * (f32::from(rows) + 6.0) - 3.0;
            let distance = (f32::from(row) - position) / 1.8;
            (-distance * distance).exp()
        });
        let (symbol, color) = if row == 0 {
            (
                '●',
                mix(LIME, (240, 255, 200), 0.35 + scene.pose.flash * 0.65),
            )
        } else if area.height > 4 && tail == 0 {
            ('╵', (14, 30, 16))
        } else if area.height > 4 && tail <= 2 {
            let t = f32::from(tail) / 3.0;
            ('│', mix((16, 36, 18), (62, 118, 36), t * t))
        } else {
            (
                '┃',
                mix(
                    ramp((1.0 - depth * 0.92).max(0.0)),
                    (240, 255, 200),
                    pulse * 0.4 + scene.pose.flash * 0.3,
                ),
            )
        };
        if let Some(cell) = buffer.cell_mut((area.x, area.y + row)) {
            let mut style = Style::new().fg(rgb(color));
            if row == 0 {
                style = style.add_modifier(Modifier::BOLD);
            }
            cell.set_char(symbol).set_style(style);
        }
    }
}

/// The celebratory wave: a band of lime light running down `area`.
fn wave(frame: &mut Frame<'_>, area: Rect, progress: f32) {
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
pub(super) fn render_loading(buffer: &mut ratatui::buffer::Buffer, area: Rect, scene: &Scene) {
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

fn loading_lines(scene: &Scene, _width: usize) -> Vec<Line<'static>> {
    const SPINNER: [char; 8] = ['⣾', '⣽', '⣻', '⢿', '⡿', '⣟', '⣯', '⣷'];
    const DOTS: [char; 6] = ['⠁', '⠂', '⠄', '⡀', '⢀', '⠐'];
    let time = scene.pose.time;
    let frame = (time * 12.0) as usize;
    let status = scene.status.unwrap_or("Loading…");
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

#[derive(Clone, Copy, PartialEq, Eq)]
enum CheckState {
    Checked,
    Unchecked,
    Disabled,
}

fn checkbox_line(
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

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::{
    app::{AutomaticImageKind, ExpressChoice, JourneyWizard, RailStep, filterable, numbered},
    choices::{
        CheckState, ChoiceItem, ImageGroup, checkbox_line, choice_line_with_badge, is_real_tag,
        short_digest,
    },
    hero,
    labels::{self, terminal_text},
    logo::BrandImage,
    motion::Scene,
    prism::{LIME, rgb},
    rail::{
        MUTED_VALUE, decode_line, decode_spans, focus_bar, loading_lines, rail_label_width,
        rail_lines, rail_row_prefix, rule_line, wave,
    },
    summary::{self, Facts},
};
pub(super) use super::{choices::friendly_image_name, rail::render_loading};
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
pub(super) const NVIDIA_GREEN: Color = Color::Rgb(118, 185, 0);
const BRIGHT_GREEN: Color = Color::Rgb(163, 230, 53);
pub(super) const DIM: Color = Color::Rgb(82, 121, 84);
pub(super) const MUTED: Color = Color::Rgb(126, 145, 128);
pub(super) const WHITE: Color = Color::Rgb(238, 245, 238);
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
        if too_small(area) {
            let mut text =
                "NEMOCLAW\n\nThis experience needs a 72 × 24 terminal.\nResize to continue."
                    .to_owned();
            if self.quit_pending {
                text.push_str("\n\n");
                text.push_str(super::app::QUIT_PROMPT);
            }
            frame.render_widget(
                Paragraph::new(text)
                    .style(Style::new().fg(NVIDIA_GREEN))
                    .wrap(Wrap { trim: false }),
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
        let mut loading_reserved = false;
        let mut review_loading_line = None;
        let mut lines = if !self.started {
            let (lines, loading) = welcome(
                self.express.as_ref(),
                self.welcome_notice.as_deref(),
                rows[2].width,
                scene,
            );
            loading_reserved = loading;
            lines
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
            let question_view =
                self.question_lines(question, rows[2].width.saturating_sub(GUTTER), scene);
            focus = question_view.focus;
            title = Some(0);
            loading_reserved = question_view.loading_reserved;
            question_view.lines
        } else {
            let (lines, loading) =
                self.review_lines_with_scene(review_text_area(rows[2]).width, scene);
            review_loading_line = loading;
            lines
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
            self.render_review(frame, rows[2], lines, review_loading_line);
        } else if asking {
            self.render_asking(
                frame,
                rows[2],
                QuestionView {
                    lines,
                    focus,
                    title,
                    loading_reserved,
                },
                scene,
            );
        } else {
            let needed = loading_reserved.then(|| {
                Paragraph::new(lines.clone())
                    .wrap(Wrap { trim: false })
                    .line_count(rows[2].width)
            });
            render_question(frame, rows[2], lines, focus, title);
            if let Some(needed) = needed
                && needed >= 1
            {
                let start_y = rows[2].y + u16::try_from(needed.saturating_sub(1)).unwrap_or(0);
                if start_y < rows[2].bottom() {
                    self.loading
                        .set(Some(Rect::new(rows[2].x, start_y, rows[2].width, 1)));
                }
            }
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
    fn render_review(
        &self,
        frame: &mut Frame<'_>,
        area: Rect,
        lines: Vec<Line<'static>>,
        loading_line: Option<usize>,
    ) {
        let text = review_text_area(area);
        let loading_row = loading_line.map(|index| {
            Paragraph::new(lines[..index].to_vec())
                .wrap(Wrap { trim: false })
                .line_count(text.width)
        });
        let content = Paragraph::new(lines).wrap(Wrap { trim: false });
        let height = content.line_count(text.width);
        let limit =
            u16::try_from(height.saturating_sub(usize::from(text.height))).unwrap_or(u16::MAX);
        self.review_scroll_limit.set(limit);
        let offset = self.review_scroll.min(limit);
        frame.render_widget(content.scroll((offset, 0)), text);
        if let Some(row) = loading_row
            && let Some(visible_row) = row.checked_sub(usize::from(offset))
            && visible_row < usize::from(text.height)
        {
            self.loading.set(Some(Rect::new(
                text.x,
                text.y + u16::try_from(visible_row).unwrap_or(0),
                text.width,
                1,
            )));
        }
        if limit > 0 {
            render_scrollbar(frame, area, limit, offset);
        }
    }

    /// The question's lines, the index of the active choice's line when the
    /// question offers choices, and whether the final line was reserved for
    /// the inline discovery loading shimmer.
    fn question_lines(
        &self,
        question: &JourneyQuestion,
        width: u16,
        scene: &Scene,
    ) -> QuestionView {
        let title = decode_spans(
            &terminal_text(&labels::title(question)),
            scene,
            Style::new().fg(WHITE).add_modifier(Modifier::BOLD),
        );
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
        if let Some(note) = self.note(question) {
            lines.push(Line::from(Span::styled(
                terminal_text(&note),
                Style::new().fg(WARNING),
            )));
        }
        if let Some(warning) = self
            .release_warning
            .as_ref()
            .filter(|_| is_sandbox_image(question))
        {
            lines.push(Line::from(Span::styled(
                terminal_text(warning),
                Style::new().fg(WARNING),
            )));
        }
        lines.push(Line::from(""));
        let mut focus = None;
        let loading_options = (scene.pose.scanning || scene.status.is_some())
            && (question.id().ends_with("/image/ref")
                || question.kind() == JourneyQuestionKind::Image
                || question.kind() == JourneyQuestionKind::InferenceModel);
        if loading_options {
            lines.extend(loading_lines(scene, usize::from(width)));
            return QuestionView {
                lines,
                focus: None,
                title: None,
                loading_reserved: true,
            };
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
                    *line = decode_line(line, scene, row_decode, index, 3);
                }
            }
            if is_image_question {
                let selected_ref = question.choices().get(selected).and_then(Value::as_str);
                let detail = selected_ref
                    .and_then(|reference| images.and_then(|images| images.details.get(reference)));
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
        QuestionView {
            lines,
            focus,
            title: None,
            loading_reserved: false,
        }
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
        let subject = self.image_subject_label(Some(question_id));
        if self.capabilities.image_release(reference).is_some() {
            return (
                summary::format_image_value(reference, subject.as_deref(), &self.capabilities),
                digest,
                ImageGroup::Official,
            );
        }
        if reference.starts_with("ghcr.io/nvidia/nemoclaw/") {
            let version = tags
                .iter()
                .find_map(|tag| tag.rsplit_once(':').map(|(_, version)| version))
                .filter(|version| is_real_tag(version));
            let base =
                summary::format_image_value(reference, subject.as_deref(), &self.capabilities);
            let label = match version {
                Some(version) => format!("{base} · {version}"),
                None => base,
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
    #[cfg(test)]
    pub(super) fn review_lines(&self, width: u16) -> Vec<Line<'static>> {
        self.review_lines_with_scene(width, &Scene::settled()).0
    }

    fn review_lines_with_scene(
        &self,
        width: u16,
        scene: &Scene,
    ) -> (Vec<Line<'static>>, Option<usize>) {
        let resolution = match self.resolution() {
            Ok(resolution) => resolution,
            Err(error) => {
                return (
                    vec![
                        Line::from(Span::styled(
                            "Ready to set up your agent",
                            Style::new().fg(WHITE).add_modifier(Modifier::BOLD),
                        )),
                        Line::from(""),
                        Line::from(Span::styled(
                            terminal_text(&error.to_string()),
                            Style::new().fg(WARNING),
                        )),
                    ],
                    None,
                );
            }
        };
        let heading = resolution
            .materialized_document()
            .map(|doc| format!("Ready to set up {}", terminal_text(&doc.metadata.name)))
            .unwrap_or_else(|| "Ready to set up your agent".to_owned());
        let mut lines = Vec::new();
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
        // An image chosen without its question on screen still needs this.
        if let Some(warning) = &self.release_warning {
            lines.push(Line::from(Span::styled(
                terminal_text(warning),
                Style::new().fg(WARNING),
            )));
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
            return (lines, None);
        };
        let facts = Facts {
            capabilities: &self.capabilities,
            observations: self.observations(),
            target: assessment.map(|assessment| assessment.status),
            network_tier: self.state().network_tier(),
        };
        let rows = summary::rows(document, &facts);
        let label_width = rail_label_width(rows.iter().map(|row| row.label.as_str()));
        lines.extend(
            rows.iter()
                .flat_map(|row| summary_lines(row, label_width, width.into())),
        );
        // Connect the completed ◇ stack directly into the Ready checkpoint with
        // the same │ -> ● rail geometry so nothing jumps when entering review.
        let checkpoint_start = lines.len();
        lines.push(Line::from(Span::styled("│", Style::new().fg(DIM))));
        lines.push(Line::from(vec![
            Span::styled(
                "● ",
                Style::new().fg(rgb(LIME)).add_modifier(Modifier::BOLD),
            ),
            Span::styled(heading, Style::new().fg(WHITE).add_modifier(Modifier::BOLD)),
        ]));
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
        let mut loading_line = None;
        if scene.pose.scanning || scene.status.is_some() {
            loading_line = Some(lines.len());
            lines.extend(loading_lines(scene, usize::from(width)));
            lines.push(Line::from(""));
        } else if self.saveable() {
            let mut cta = vec![
                Span::styled("Press ", Style::new().fg(WHITE)),
                Span::styled(
                    "Enter",
                    Style::new().fg(BRIGHT_GREEN).add_modifier(Modifier::BOLD),
                ),
            ];
            match &self.output {
                Some(path) => {
                    cta.push(Span::styled(" to save to ", Style::new().fg(WHITE)));
                    cta.push(Span::styled(
                        terminal_text(&path.display().to_string()),
                        Style::new().fg(MUTED),
                    ));
                    cta.push(Span::styled(".", Style::new().fg(MUTED)));
                }
                None => {
                    cta.push(Span::styled(" to save.", Style::new().fg(WHITE)));
                }
            }
            lines.push(Line::from(cta));
            lines.push(Line::from(""));
        }
        match self.configuration() {
            Some(Ok(yaml)) => lines.extend(self.configuration_lines(&yaml, width)),
            Some(Err(reason)) => lines.push(Line::from(Span::styled(
                terminal_text(&format!("Cannot save: {reason}")),
                Style::new().fg(ERROR),
            ))),
            None => {}
        }
        lines.extend(template_value_lines(resolution.kept()));
        if scene.decode < 1.0 && checkpoint_start < lines.len() {
            let mut revealed = lines[..checkpoint_start].to_vec();
            for (offset, line) in lines[checkpoint_start..].iter().enumerate() {
                let row_start = (offset as f32 * 0.06).min(0.58);
                if scene.decode <= row_start {
                    break;
                }
                let row_decode = ((scene.decode - row_start) / 0.42).clamp(0.0, 1.0);
                if row_decode >= 1.0 || line.spans.is_empty() {
                    revealed.push(line.clone());
                } else {
                    revealed.push(decode_line(line, scene, row_decode, offset, 0));
                }
            }
            let loading_line = loading_line.filter(|&index| index < revealed.len());
            return (revealed, loading_line);
        }
        (lines, loading_line)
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
            // Esc leaves a custom answer's text for the choices.
            let escape = if self.custom_answer {
                "choices"
            } else {
                "quit"
            };
            format!("{entry}     Enter  continue     {back}  back     Esc  {escape}")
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

/// Whether `area` is too small to show the questionnaire, which then only
/// asks for a larger terminal.
pub(super) fn too_small(area: Rect) -> bool {
    area.width < 72 || area.height < 24
}

/// Whether `question` asks for a sandbox's image.
fn is_sandbox_image(question: &JourneyQuestion) -> bool {
    question.id().starts_with("/spec/sandboxes/") && question.id().ends_with("/image/ref")
}

fn welcome(
    express: Option<&ExpressChoice>,
    notice: Option<&str>,
    width: u16,
    scene: &Scene,
) -> (Vec<Line<'static>>, bool) {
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
    if let Some(notice) = notice {
        lines.extend(
            notice.lines().map(|line| {
                Line::from(Span::styled(terminal_text(line), Style::new().fg(WARNING)))
            }),
        );
        lines.push(Line::from(""));
    }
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
    let loading = scene.pose.scanning || scene.status.is_some();
    if loading {
        lines.push(Line::from(""));
        lines.extend(loading_lines(scene, usize::from(width)));
    }
    (lines, loading)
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
        (_, CompatibilityStatus::Compatible) => "No conflicts found on this machine.",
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
fn summary_lines(row: &summary::Row, label_width: usize, width: usize) -> Vec<Line<'static>> {
    let hang = [Span::raw(" ".repeat(2 + label_width + 2))];
    let mut content = vec![Span::styled(
        terminal_text(&row.value),
        Style::new().fg(MUTED_VALUE),
    )];
    if let Some(status) = &row.status {
        content.push(Span::styled(" · ", Style::new().fg(MUTED)));
        content.push(Span::styled(
            status.text,
            Style::new().fg(if status.attention { WARNING } else { MUTED }),
        ));
    }
    let label = rail_row_prefix(&row.label, label_width, NVIDIA_GREEN);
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

/// Prepared lines and metadata for rendering an active question.
struct QuestionView {
    lines: Vec<Line<'static>>,
    focus: Option<usize>,
    title: Option<usize>,
    loading_reserved: bool,
}

impl JourneyWizard {
    /// Draw the rail of completed steps above the active question, with the
    /// luminous focus bar beside the question. The question keeps the room
    /// it needs; the rail shows the latest steps that fit.
    fn render_asking(
        &self,
        frame: &mut Frame<'_>,
        area: Rect,
        question_view: QuestionView,
        scene: &Scene,
    ) {
        let QuestionView {
            lines,
            focus,
            title,
            loading_reserved,
        } = question_view;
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
        if loading_reserved && needed >= 1 {
            let start_y = text.y + u16::try_from(needed.saturating_sub(1)).unwrap_or(0);
            if start_y < text.bottom() {
                self.loading
                    .set(Some(Rect::new(text.x, start_y, text.width, 1)));
            }
        }
        let bar = Rect {
            width: 1,
            height: question.height.min(17),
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

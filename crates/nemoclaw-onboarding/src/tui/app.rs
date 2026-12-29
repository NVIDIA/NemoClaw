// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::labels::display_value;
use crate::express::{Express, Platform};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use nemoclaw_authoring::{
    AgentImageSource, Capabilities, Diagnostics, JourneyQuestion, JourneyQuestionKind,
    JourneyResolution, JourneyState,
};
use nemoclaw_sdk::discovery::DiscoveryObservations;
use nemoclaw_sdk::{
    config::Document,
    discovery::{DiscoveryQuery, DiscoveryRequest},
};
use serde_json::Value;
use std::{
    cell::{Cell, RefCell},
    path::PathBuf,
};

/// Where an automatically selected image came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum AutomaticImageKind {
    Agent(AgentImageSource),
    Runtime,
}

/// An image the journey chose automatically, shown on the following question.
pub(super) struct AutomaticImage {
    pub(super) reference: String,
    pub(super) kind: AutomaticImageKind,
}

/// One answered step on the rail above the active question.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct RailStep {
    pub(super) label: String,
    pub(super) value: String,
}

/// What the welcome screen offers this machine.
pub(super) enum ExpressChoice {
    /// Express for this machine and the journey it starts. The guided journey
    /// stays available.
    Offered {
        express: Express,
        state: Box<JourneyState>,
        guided: Box<JourneyState>,
    },
    /// A DGX Spark or DGX Station that doesn't qualify, and why.
    Unavailable { platform: Platform, reason: String },
}

pub(crate) struct JourneyWizard {
    pub(super) capabilities: Capabilities,
    /// Private, with `observations`, so every change clears `resolution`.
    state: JourneyState,
    pub(super) history: Vec<(JourneyState, Option<Vec<Value>>)>,
    /// What each entry of `history` answered, for the rail of completed
    /// steps. `None` for steps the rail doesn't name.
    pub(super) rail: Vec<Option<RailStep>>,
    pub(super) selected: usize,
    pub(super) selection_changed: bool,
    pub(super) custom_answer: bool,
    pub(super) checked: Option<Vec<Value>>,
    observations: DiscoveryObservations,
    /// The last resolution of `state` with `observations`. Resolving
    /// validates and parses the whole document, and the view, the next
    /// question, and each step ask for it again.
    resolution: RefCell<Option<Result<JourneyResolution, Diagnostics>>>,
    resolutions: Cell<usize>,
    /// The configuration of the cached resolution, once built. Building it
    /// serializes, reads back, and validates the whole document.
    configuration: RefCell<Option<Option<Result<String, String>>>>,
    configurations: Cell<usize>,
    /// The engines this machine's environment names, read before the first question.
    pub(super) local_engine_candidates: Vec<DiscoveryRequest>,
    pub(super) input: String,
    /// Where typing goes in `input`, in characters; `None` is the end.
    pub(super) cursor: Option<usize>,
    /// The text narrowing a long choice menu, while `/` filtering is open.
    pub(super) filter: Option<String>,
    /// The image the journey selected and where it came from, shown on the
    /// following question.
    pub(super) automatic_image: Option<AutomaticImage>,
    /// The user went back and hasn't answered since. A read that lands
    /// meanwhile doesn't answer an image question, so it can't replace the
    /// question going back reached.
    returned: bool,
    pub(super) error: Option<String>,
    pub(super) started: bool,
    pub(super) accepted: bool,
    pub(super) review_scroll: u16,
    /// The furthest the review can scroll, as of its last render: the view
    /// alone knows how its wrapped text fits.
    pub(super) review_scroll_limit: Cell<u16>,
    /// Where saving writes, named on the review.
    pub(super) output: Option<PathBuf>,
    /// Whether the review shows the saved YAML under its summary.
    pub(super) show_configuration: bool,
    /// Express on this machine, once it has been read.
    pub(super) express: Option<ExpressChoice>,
    /// Whether this machine has been read for Express.
    pub(super) express_checked: bool,
    /// Where the last render drew the header, and whether compact, so it can
    /// keep animating while the target is read.
    pub(super) hero: Cell<Option<(ratatui::layout::Rect, bool)>>,
    /// Where the inline loading shimmer sits while discovery fetches options.
    pub(super) loading: Cell<Option<ratatui::layout::Rect>>,
    /// Why the release's image suggestions couldn't be read, for the
    /// sandbox image question.
    pub(super) release_warning: Option<String>,
    /// What the caller wants said before the first question, such as a
    /// state directory that already holds another deployment.
    pub(super) welcome_notice: Option<String>,
    /// Esc was pressed once with answers to lose; the next Esc quits.
    pub(super) quit_pending: bool,
    /// Reads the user escaped. Each is left unread rather than attempted on
    /// every pass, until the next answer: then only an escaped engine read
    /// stays skipped, since the answers don't change what an engine says.
    pub(super) skipped_reads: Vec<DiscoveryQuery>,
    /// Whether answers naming a file on this machine, such as a local NIM's
    /// NGC key file, are checked against it. Only a real run reads the
    /// machine.
    #[cfg_attr(
        not(unix),
        allow(dead_code, reason = "only Unix checks who owns a host file")
    )]
    pub(super) check_host_files: bool,
}

/// What the first Esc says once answers would be lost.
pub(super) const QUIT_PROMPT: &str = "Press Esc again to quit; nothing is saved.";

impl JourneyWizard {
    pub(crate) fn new(capabilities: Capabilities, state: JourneyState) -> Self {
        Self {
            capabilities,
            state,
            history: Vec::new(),
            rail: Vec::new(),
            selected: 0,
            selection_changed: false,
            custom_answer: false,
            checked: None,
            observations: DiscoveryObservations::new(),
            resolution: RefCell::new(None),
            resolutions: Cell::new(0),
            configuration: RefCell::new(None),
            configurations: Cell::new(0),
            local_engine_candidates: Vec::new(),
            input: String::new(),
            cursor: None,
            filter: None,
            automatic_image: None,
            returned: false,
            error: None,
            started: false,
            accepted: false,
            review_scroll: 0,
            review_scroll_limit: Cell::new(0),
            output: None,
            show_configuration: false,
            express: None,
            express_checked: false,
            hero: Cell::new(None),
            loading: Cell::new(None),
            release_warning: None,
            welcome_notice: None,
            quit_pending: false,
            skipped_reads: Vec::new(),
            check_host_files: false,
        }
    }

    /// Say `warning` on the sandbox image question: the release's image
    /// suggestions couldn't be read.
    pub(crate) fn with_release_warning(mut self, warning: String) -> Self {
        self.release_warning = Some(warning);
        self
    }

    /// Say `notice` on the welcome screen, before the first question.
    pub(crate) fn with_welcome_notice(mut self, notice: String) -> Self {
        self.welcome_notice = Some(notice);
        self
    }

    /// Offer `express`, which starts `state`, beside the guided journey.
    pub(super) fn offer_express(&mut self, express: Express, state: JourneyState) {
        self.express = Some(ExpressChoice::Offered {
            express,
            state: Box::new(state),
            guided: Box::new(self.state.clone()),
        });
    }

    /// Offer the qualified NIM models `host` runs as a provider choice.
    pub(super) fn offer_local_nim(&mut self, host: nemoclaw_authoring::LocalNimHost) {
        self.state.offer_local_nim(host.clone());
        if let Some(ExpressChoice::Offered { state, guided, .. }) = &mut self.express {
            state.offer_local_nim(host.clone());
            guided.offer_local_nim(host);
        }
        self.changed();
    }

    /// Say why this DGX Spark or DGX Station doesn't qualify for Express.
    pub(super) fn express_unavailable(&mut self, platform: Platform, reason: String) {
        self.express = Some(ExpressChoice::Unavailable { platform, reason });
    }

    /// Leave the welcome screen: for Express when `express` and it is
    /// offered, otherwise for the guided questions.
    pub(super) fn begin(&mut self, express: bool) {
        if let Some(ExpressChoice::Offered { state, guided, .. }) = &self.express {
            self.state = if express { state } else { guided }.as_ref().clone();
            self.history.clear();
            self.rail.clear();
            self.automatic_image = None;
            self.returned = false;
            self.changed();
        }
        self.selected = 0;
        self.selection_changed = false;
        self.custom_answer = false;
        self.checked = None;
        self.clear_input();
        self.error = None;
        self.started = true;
    }

    /// Name `output` on the review as the file saving writes.
    pub(crate) fn with_output(mut self, output: PathBuf) -> Self {
        self.output = Some(output);
        self
    }

    /// Read `candidates` as this machine's engines.
    pub(crate) fn with_local_engine_candidates(
        mut self,
        candidates: Vec<DiscoveryRequest>,
    ) -> Self {
        self.local_engine_candidates = candidates;
        self
    }

    /// Keep what the target said, and which of this machine's engines answered.
    pub(super) fn remember(&mut self, observed: DiscoveryObservations) {
        self.observations.merge(observed);
        self.state
            .use_local_engines(&self.local_engine_candidates, &self.observations);
        self.changed();
    }

    /// Keep what this host reported about its GPUs and memory so guided
    /// onboarding can offer qualified managed vLLM and Ollama setups.
    pub(super) fn use_local_hardware(
        &mut self,
        observation: nemoclaw_sdk::hardware_discovery::HardwareObservation,
    ) {
        self.state.use_local_hardware(observation);
        self.changed();
    }

    /// Keep models reported by a local loopback Ollama daemon so guided
    /// onboarding can offer reusing it through `ollamaProxy`.
    pub(super) fn use_local_ollama(
        &mut self,
        observation: nemoclaw_authoring::LocalOllamaObservation,
    ) {
        self.state.use_local_ollama(observation);
        self.changed();
    }

    /// Keep one observation of the target.
    #[cfg(test)]
    pub(super) fn record(
        &mut self,
        query: nemoclaw_sdk::discovery::DiscoveryQuery,
        observation: nemoclaw_sdk::discovery::DiscoveryObservation,
    ) {
        self.observations.record(query, observation);
        self.changed();
    }

    pub(crate) fn state(&self) -> &JourneyState {
        &self.state
    }

    pub(super) fn observations(&self) -> &DiscoveryObservations {
        &self.observations
    }

    /// The journey resolved with what the target said, reused until the
    /// state or observations change.
    pub(super) fn resolution(&self) -> Result<JourneyResolution, Diagnostics> {
        if let Some(resolved) = self.resolution.borrow().as_ref() {
            return resolved.clone();
        }
        let resolved = self
            .state
            .resolve_with_observations(&self.capabilities, &self.observations);
        self.resolutions.set(self.resolutions.get() + 1);
        *self.resolution.borrow_mut() = Some(resolved.clone());
        resolved
    }

    /// How many times the journey was resolved.
    #[cfg(test)]
    pub(super) fn resolutions(&self) -> usize {
        self.resolutions.get()
    }

    /// How many times the saved configuration was built.
    #[cfg(test)]
    pub(super) fn configurations(&self) -> usize {
        self.configurations.get()
    }

    /// Make the current configuration unsaveable for `reason`, a failure no
    /// supported document produces.
    #[cfg(test)]
    pub(super) fn fail_configuration(&self, reason: &str) {
        *self.configuration.borrow_mut() = Some(Some(Err(reason.into())));
    }

    /// Ask again, after an answer, for the reads the user escaped that the
    /// answers decide.
    fn forget_skipped_reads(&mut self) {
        self.skipped_reads
            .retain(|query| matches!(query, DiscoveryQuery::Engine(_)));
    }

    /// Answer an image question the engine's images settle, then forget what
    /// the old state resolved to.
    fn changed(&mut self) {
        // An image chosen for the user that the review's read rejects is asked
        // for again, with why.
        if self.state.withdraw_rejected_images(&self.observations) {
            let image_label = super::labels::step_for_id("/spec/sandboxes/*/image/ref");
            for slot in &mut self.rail {
                if slot.as_ref().is_some_and(|step| step.label == image_label) {
                    *slot = None;
                }
            }
            if matches!(
                self.automatic_image,
                Some(AutomaticImage {
                    kind: AutomaticImageKind::Agent(_),
                    ..
                })
            ) {
                self.automatic_image = None;
            }
        }
        if !self.returned {
            self.answer_single_images();
        }
        self.invalidate();
    }

    /// Answer an agent or runtime image question that has one image to offer,
    /// and name the image on the following question.
    fn answer_single_images(&mut self) {
        let before = self.state.clone();
        if let Some(source) = self
            .state
            .answer_single_agent_images(&self.capabilities, &self.observations)
        {
            let image = self
                .state
                .values()
                .pointer("/spec/sandboxes")
                .and_then(Value::as_object)
                .and_then(|sandboxes| {
                    sandboxes
                        .values()
                        .find_map(|sandbox| sandbox.pointer("/image/ref").and_then(Value::as_str))
                })
                .map(str::to_owned);
            // A local image is a default the user didn't confirm: going back
            // from the next question asks for it, even when the release also
            // lists it. The release's image comes with the harness, so going
            // back asks for the harness instead.
            if source == AgentImageSource::Local {
                self.history.push((before, None));
                let agent = self.sandbox_harness_label(None);
                self.rail.push(image.as_deref().map(|reference| RailStep {
                    label: super::labels::step_for_id("/spec/sandboxes/*/image/ref"),
                    value: super::summary::format_image_value(
                        reference,
                        agent.as_deref(),
                        &self.capabilities,
                    ),
                }));
            }
            self.automatic_image = image.map(|reference| AutomaticImage {
                reference,
                kind: AutomaticImageKind::Agent(source),
            });
        }
        let before = self.state.clone();
        if let Some(reference) = self
            .state
            .answer_single_runtime_images(&self.capabilities, &self.observations)
        {
            self.history.push((before, None));
            self.rail.push(Some(RailStep {
                label: "Service image".into(),
                value: super::view::friendly_image_name(&reference),
            }));
            self.automatic_image = Some(AutomaticImage {
                reference,
                kind: AutomaticImageKind::Runtime,
            });
        }
    }

    fn invalidate(&mut self) {
        *self.resolution.get_mut() = None;
        *self.configuration.get_mut() = None;
        // A changed review starts at its target verdict again.
        self.review_scroll = 0;
    }

    /// Whether the journey is complete, its target allows saving, and its
    /// configuration can be written.
    pub(super) fn saveable(&self) -> bool {
        self.resolution()
            .is_ok_and(|resolution| resolution.ready_document().is_some())
            && matches!(self.configuration(), Some(Ok(_)))
    }

    pub(crate) fn question(&self) -> Result<Option<JourneyQuestion>, Diagnostics> {
        Ok(self.resolution()?.next_question().cloned())
    }

    /// Every question is answered and the review is open.
    pub(super) fn reviewing(&self) -> bool {
        self.started && matches!(self.question(), Ok(None))
    }

    pub(super) fn checked<'a>(&'a self, question: &'a JourneyQuestion) -> &'a [Value] {
        self.checked
            .as_deref()
            .or_else(|| question.suggestion()?.as_array().map(Vec::as_slice))
            .unwrap_or_default()
    }

    fn toggle_choice(&mut self) {
        let Ok(Some(question)) = self.question() else {
            return;
        };
        let Some(choice) = question.choices().get(self.choice_index(&question)) else {
            return;
        };
        if !question.choice_enabled(choice) {
            self.error = Some("This preset conflicts with a grant supplied by the template. Rename that grant or edit network access manually.".into());
            return;
        }
        let mut checked = self.checked(&question).to_vec();
        if checked.contains(choice) {
            checked.retain(|value| value != choice);
        } else {
            checked.push(choice.clone());
        }
        self.checked = Some(checked);
        self.error = None;
    }

    pub(super) fn choice_index(&self, question: &JourneyQuestion) -> usize {
        if self.selection_changed
            || question.kind() == nemoclaw_authoring::JourneyQuestionKind::MultipleSelection
        {
            return self.selected;
        }
        question
            .suggestion()
            .and_then(|suggested| {
                question
                    .choices()
                    .iter()
                    .position(|choice| choice == suggested)
            })
            .unwrap_or_else(|| {
                if question.omittable() {
                    question.choices().len()
                } else {
                    0
                }
            })
    }

    pub(crate) fn submit(&mut self, answer: Option<Value>) -> Result<(), Diagnostics> {
        let question = self
            .question()?
            .expect("submit requires an active question");
        let previous = self.state.clone();
        let step = self.rail_step(&question, answer.as_ref());
        let answered = self.state.answer(&self.capabilities, question.id(), answer);
        if answered.is_err() {
            // A rejected answer leaves the state as it was; choosing the
            // image here would replace the question the user is answering.
            self.invalidate();
        }
        answered?;
        self.automatic_image = None;
        self.history.push((previous, self.checked.take()));
        self.rail.push(Some(step));
        self.returned = false;
        self.forget_skipped_reads();
        self.changed();
        self.selected = 0;
        self.selection_changed = false;
        self.custom_answer = false;
        self.checked = None;
        self.clear_input();
        self.error = None;
        Ok(())
    }

    /// Esc outside a filter: leave a custom answer's text for the choices,
    /// or quit, asking first when that would lose answers. Returns whether
    /// to quit.
    pub(super) fn escape(&mut self) -> bool {
        if self.custom_answer && !self.quit_pending {
            self.custom_answer = false;
            self.clear_input();
            self.error = None;
            return false;
        }
        if self.quit_pending || self.history.is_empty() {
            return true;
        }
        self.quit_pending = true;
        self.error = Some(QUIT_PROMPT.into());
        false
    }

    /// Take back the first Esc: the next one asks again.
    pub(super) fn dismiss_quit(&mut self) {
        self.quit_pending = false;
        if self.error.as_deref() == Some(QUIT_PROMPT) {
            self.error = None;
        }
    }

    pub(super) fn can_delegate(&self) -> bool {
        self.input.is_empty()
            && !self.selection_changed
            && !self.custom_answer
            && self.checked.is_none()
    }

    pub(super) fn delegate(&mut self) {
        match self
            .state
            .delegate_remaining(&self.capabilities, &self.observations)
        {
            Ok(delegated) => {
                self.history.push((self.state.clone(), self.checked.take()));
                self.rail.push(Some(RailStep {
                    label: "Everything else".into(),
                    value: "Defaults".into(),
                }));
                self.state = delegated;
                self.returned = false;
                self.forget_skipped_reads();
                self.changed();
                self.error = None;
            }
            // The resolver already supplies a catalog credential note. Keep
            // its deferred model check separate from compatibility failures.
            Err(error)
                if error
                    .items()
                    .iter()
                    .all(|item| item.field() == "inference:catalog:credential") =>
            {
                self.error = None;
            }
            Err(error) => self.error = Some(error.to_string()),
        }
    }

    pub(super) fn back(&mut self) {
        self.automatic_image = None;
        if let Some((previous, checked)) = self.history.pop() {
            self.rail.truncate(self.history.len());
            self.state = previous;
            // Answering the image again would skip the question going back
            // just reached, now or when a read lands before the next answer.
            self.returned = true;
            self.invalidate();
            self.selected = 0;
            self.selection_changed = false;
            self.custom_answer = false;
            self.checked = checked;
            self.clear_input();
            self.error = None;
        } else {
            self.started = false;
        }
    }

    /// Show or hide the saved YAML on the review.
    pub(super) fn toggle_configuration(&mut self) {
        if self.reviewing() {
            self.show_configuration = !self.show_configuration;
        }
    }

    // A resolver failure has no choices to move through; the view shows it.
    pub(super) fn previous(&mut self) {
        match self.question() {
            Ok(None) if self.started => {
                self.review_scroll = self
                    .review_scroll
                    .min(self.review_scroll_limit.get())
                    .saturating_sub(1);
            }
            Ok(Some(question)) if !question.choices().is_empty() => {
                let current = self.choice_index(&question);
                let previous = self
                    .visible_entries(&question)
                    .into_iter()
                    .rev()
                    .find(|&index| index < current)
                    .unwrap_or(current.min(menu_length(&question).saturating_sub(1)));
                self.select(previous);
            }
            _ => {}
        }
    }

    pub(super) fn next(&mut self) {
        match self.question() {
            Ok(None) if self.started => {
                self.review_scroll = self
                    .review_scroll
                    .saturating_add(1)
                    .min(self.review_scroll_limit.get());
            }
            Ok(Some(question)) if !question.choices().is_empty() => {
                // The choices, then a custom entry ("Type another ...") or
                // "Omit" where offered, skipping what the filter hides.
                let current = self.choice_index(&question);
                let next = self
                    .visible_entries(&question)
                    .into_iter()
                    .find(|&index| index > current)
                    .unwrap_or(current.min(menu_length(&question).saturating_sub(1)));
                self.select(next);
            }
            _ => {}
        }
    }

    /// The suggestion a text question shows while its answer is empty, and
    /// accepts on Enter. The text a choice menu opens for a custom answer has
    /// none: Enter there needs a typed value.
    pub(super) fn placeholder(&self, question: &JourneyQuestion) -> Option<String> {
        if !question.choices().is_empty() {
            return None;
        }
        question
            .suggestion()
            .map(display_value)
            .filter(|suggested| !suggested.is_empty())
    }

    pub(super) fn answer_from_input(
        &self,
        question: &JourneyQuestion,
    ) -> Result<Option<Value>, String> {
        if question.kind() == nemoclaw_authoring::JourneyQuestionKind::MultipleSelection {
            return Ok(Some(Value::Array(self.checked(question).to_vec())));
        }
        if !question.choices().is_empty() {
            if question.allows_custom_answer() && self.custom_answer {
                return if self.input.trim().is_empty() {
                    let message = match question.kind() {
                        JourneyQuestionKind::Image => "Enter an image reference.",
                        _ => "Enter a model identifier.",
                    };
                    Err(message.into())
                } else {
                    Ok(Some(Value::String(self.input.clone())))
                };
            }
            return Ok(question.choices().get(self.choice_index(question)).cloned());
        }
        // Enter on the suggestion answers with it as it is, keeping its type.
        if self.input.is_empty()
            && self.placeholder(question).is_some()
            && let Some(suggested) = question.suggestion()
        {
            return Ok(Some(suggested.clone()));
        }
        let raw = self.input.clone();
        if raw.trim().is_empty() {
            return if !question.omittable() {
                Err("A value is required.".into())
            } else {
                Ok(None)
            };
        }
        if question.schema()["type"] == "integer" {
            // A JSON parse error says nothing a person can act on, and a
            // unit such as `128k` is a common way to write a token limit.
            return raw
                .trim()
                .parse::<i64>()
                .map(|number| Some(number.into()))
                .map_err(|_| {
                    if is_token_limit(question.id()) {
                        "Enter a whole number of tokens.".into()
                    } else {
                        "Enter a whole number.".into()
                    }
                });
        }
        if question.schema()["type"] == "string"
            || (question.schema()["type"].is_null()
                && question.schema().get("oneOf").is_none()
                && question.schema().get("anyOf").is_none())
        {
            Ok(Some(Value::String(raw)))
        } else {
            // A field that also takes text, such as `bearer` or an object,
            // takes text that isn't JSON as itself; the schema check decides.
            serde_json::from_str(&raw).map(Some).or_else(|error| {
                if accepts_text(question.schema()) {
                    Ok(Some(Value::String(raw)))
                } else {
                    Err(format!("Enter a JSON value: {error}"))
                }
            })
        }
    }

    /// Refuse a local NIM's NGC key file that NIM couldn't read on this
    /// machine, before apply would find out.
    fn check_host_file(
        &self,
        question: &JourneyQuestion,
        answer: Option<&Value>,
    ) -> Result<(), String> {
        #[cfg(unix)]
        if self.check_host_files
            && question.id().ends_with("/ngcCredential/file")
            && let Some(Value::String(path)) = answer
            && path.starts_with('/')
        {
            let engine = self
                .state
                .values()
                .pointer("/spec/gateway/target/docker/engine")
                .and_then(Value::as_str);
            let socket = engine.map(nemoclaw_sdk::config::engine_socket);
            // A remote engine's key file is on that engine's host.
            if socket.is_some_and(|socket| socket.is_none()) {
                return Ok(());
            }
            let rootless = socket
                .flatten()
                .is_some_and(crate::local_nim::rootless_engine);
            if let Some(problem) =
                crate::local_nim::ngc_key_problem(std::path::Path::new(path), !rootless)
            {
                return Err(problem);
            }
        }
        #[cfg(not(unix))]
        let _ = (question, answer);
        Ok(())
    }

    pub(super) fn advance(&mut self) {
        if !self.started {
            self.begin(true);
            return;
        }
        let resolution = match self.resolution() {
            Ok(resolution) => resolution,
            Err(error) => {
                self.error = Some(error.to_string());
                return;
            }
        };
        let Some(question) = resolution.next_question().cloned() else {
            // A review that cannot be saved already says why, so Enter does nothing.
            if self.saveable() {
                self.accepted = true;
            }
            return;
        };
        if question.allows_custom_answer()
            && !question.choices().is_empty()
            && self.choice_index(&question) == question.choices().len()
            && !self.custom_answer
        {
            self.custom_answer = true;
            self.clear_input();
            return;
        }
        let result = self.answer_from_input(&question).and_then(|value| {
            self.check_host_file(&question, value.as_ref())?;
            self.submit(value).map_err(|error| answer_error(&error))
        });
        if let Err(error) = result {
            self.error = Some(error);
        }
    }

    /// Apply a key that only changes the questionnaire: answering, moving,
    /// omitting, and editing the text answer. The terminal loop handles the
    /// keys that exit or read the target before passing the rest here.
    pub(super) fn press(&mut self, key: KeyEvent) {
        let control = key.modifiers.contains(KeyModifiers::CONTROL);
        let alt = key.modifiers.contains(KeyModifiers::ALT);
        let question = self
            .started
            .then(|| self.question().ok().flatten())
            .flatten();
        let typing = question
            .as_ref()
            .is_some_and(|question| question.choices().is_empty() || self.custom_answer);
        let menu = question.as_ref().filter(|_| !typing);
        let multiple = question
            .as_ref()
            .is_some_and(|question| question.kind() == JourneyQuestionKind::MultipleSelection);
        if let (Some(filter), Some(question)) = (self.filter.clone(), menu)
            && let Some(()) = self.press_filter(key, filter, question)
        {
            return;
        }
        match key.code {
            KeyCode::Char('g' | 'G') if !self.started => self.begin(false),
            KeyCode::Char('o') if control && self.started => self.omit(),
            KeyCode::Char('a') if control && typing => self.cursor = Some(0),
            KeyCode::Char('e') if control && typing => self.cursor = None,
            KeyCode::Char('u') if control && typing => {
                let at = self.byte_at(self.cursor_index());
                self.input.replace_range(..at, "");
                self.cursor = Some(0);
            }
            KeyCode::Char('w') if control && typing => self.delete_word(),
            KeyCode::BackTab => self.back(),
            KeyCode::Left if alt => self.back(),
            KeyCode::Tab if self.reviewing() => self.toggle_configuration(),
            KeyCode::Tab => self.edit_suggestion(),
            KeyCode::Char(' ') if multiple && !typing => self.toggle_choice(),
            KeyCode::Enter => self.advance(),
            // While typing, ← moves through the text; with nothing typed it
            // still goes back, as the screen says.
            KeyCode::Left if typing && !self.input.is_empty() => {
                self.cursor = Some(self.cursor_index().saturating_sub(1));
            }
            KeyCode::Left => self.back(),
            KeyCode::Right if typing => {
                let next = self.cursor_index() + 1;
                self.cursor = (next < self.input.chars().count()).then_some(next);
            }
            KeyCode::Home if typing => self.cursor = Some(0),
            KeyCode::End if typing => self.cursor = None,
            KeyCode::Home => {
                if let Some(first) =
                    menu.and_then(|question| self.visible_entries(question).first().copied())
                {
                    self.select(first);
                }
            }
            KeyCode::End => {
                if let Some(last) =
                    menu.and_then(|question| self.visible_entries(question).last().copied())
                {
                    self.select(last);
                }
            }
            KeyCode::Up => self.previous(),
            KeyCode::Down => self.next(),
            KeyCode::Char('k') if menu.is_some() && !control && !alt => self.previous(),
            KeyCode::Char('j') if menu.is_some() && !control && !alt => self.next(),
            KeyCode::Char('/') if menu.is_some_and(filterable) => {
                self.filter = Some(String::new());
                self.error = None;
            }
            KeyCode::Char(digit @ '1'..='9') if menu.is_some() && !control && !alt => {
                if let Some(question) = menu {
                    self.hotkey(question, digit);
                }
            }
            KeyCode::Backspace if typing => {
                let at = self.cursor_index();
                if at > 0 {
                    let (start, end) = (self.byte_at(at - 1), self.byte_at(at));
                    self.input.replace_range(start..end, "");
                    self.cursor = self.cursor.map(|_| at - 1);
                }
            }
            KeyCode::Delete if typing => {
                let at = self.cursor_index();
                if at < self.input.chars().count() {
                    let (start, end) = (self.byte_at(at), self.byte_at(at + 1));
                    self.input.replace_range(start..end, "");
                }
            }
            KeyCode::Char(character) if typing && !control && !alt => {
                self.insert(&character.to_string());
            }
            _ => {}
        }
    }

    /// Insert pasted text at the cursor of a text answer. Answers are one
    /// line, so line breaks become spaces and other controls are dropped.
    pub(super) fn paste(&mut self, text: &str) {
        let typing = self.started
            && self
                .question()
                .ok()
                .flatten()
                .is_some_and(|question| question.choices().is_empty() || self.custom_answer);
        if !typing {
            return;
        }
        let text = text.trim_end_matches(['\r', '\n']);
        let clean: String = text
            .chars()
            .filter_map(|character| match character {
                '\r' | '\n' | '\t' => Some(' '),
                character if character.is_control() => None,
                character => Some(character),
            })
            .collect();
        self.insert(&clean);
    }

    /// The cursor's position in `input`, in characters.
    pub(super) fn cursor_index(&self) -> usize {
        let length = self.input.chars().count();
        self.cursor.map_or(length, |cursor| cursor.min(length))
    }

    fn byte_at(&self, index: usize) -> usize {
        self.input
            .char_indices()
            .nth(index)
            .map_or(self.input.len(), |(byte, _)| byte)
    }

    fn insert(&mut self, text: &str) {
        let at = self.cursor_index();
        let byte = self.byte_at(at);
        self.input.insert_str(byte, text);
        self.cursor = self.cursor.map(|_| at + text.chars().count());
    }

    /// Delete the word before the cursor, and the spaces after it.
    fn delete_word(&mut self) {
        let at = self.cursor_index();
        let characters: Vec<char> = self.input.chars().collect();
        let mut start = at;
        while start > 0 && characters[start - 1].is_whitespace() {
            start -= 1;
        }
        while start > 0 && !characters[start - 1].is_whitespace() {
            start -= 1;
        }
        let (from, to) = (self.byte_at(start), self.byte_at(at));
        self.input.replace_range(from..to, "");
        self.cursor = self.cursor.map(|_| start);
    }

    fn clear_input(&mut self) {
        self.input.clear();
        self.cursor = None;
        self.filter = None;
    }

    /// Whether `/` is narrowing the current menu.
    pub(super) fn filtering(&self) -> bool {
        self.filter.is_some()
    }

    /// Handle `key` while the filter is open; `None` passes it on.
    fn press_filter(
        &mut self,
        key: KeyEvent,
        mut filter: String,
        question: &JourneyQuestion,
    ) -> Option<()> {
        let control = key
            .modifiers
            .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
        match key.code {
            KeyCode::Esc => self.filter = None,
            KeyCode::Left if !control => {}
            KeyCode::Enter
                if !self
                    .visible_entries(question)
                    .contains(&self.choice_index(question)) =>
            {
                self.error = Some("No choice matches the filter.".into());
            }
            KeyCode::Backspace if filter.is_empty() => self.filter = None,
            KeyCode::Backspace => {
                filter.pop();
                self.set_filter(question, filter);
            }
            KeyCode::Char('u') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                self.set_filter(question, String::new());
            }
            KeyCode::Char(character) if !control => {
                filter.push(character);
                self.set_filter(question, filter);
            }
            _ => return None,
        }
        Some(())
    }

    fn set_filter(&mut self, question: &JourneyQuestion, filter: String) {
        self.filter = Some(filter);
        if let Some(&first) = self.visible_entries(question).first() {
            self.select(first);
        }
    }

    fn select(&mut self, index: usize) {
        self.selected = index;
        self.selection_changed = true;
    }

    /// Whether `question` is an image menu, together with any observed local
    /// agent image details for it.
    pub(super) fn image_menu(
        &self,
        question: &JourneyQuestion,
    ) -> Option<Option<&nemoclaw_sdk::discovery::AgentImagesObservation>> {
        let images = self
            .state()
            .agent_images_request(question.id())
            .and_then(|request| self.observations().get(&request));
        let is_image_question = question.kind() == JourneyQuestionKind::Image
            || images.is_some()
            || question.id().ends_with("/image/ref");
        is_image_question.then_some(images)
    }

    /// Whether the menu entry at `index` matches the open filter. The custom
    /// and omit entries after the choices always do.
    pub(super) fn entry_visible(&self, question: &JourneyQuestion, index: usize) -> bool {
        let Some(filter) = self.filter.as_deref().filter(|filter| !filter.is_empty()) else {
            return true;
        };
        let Some(value) = question.choices().get(index) else {
            return true;
        };
        let needle = filter.to_lowercase();
        let fallback = super::labels::choice(question, value);
        if fallback.to_lowercase().contains(&needle)
            || display_value(value).to_lowercase().contains(&needle)
        {
            return true;
        }
        if let Some(images) = self.image_menu(question) {
            let (label, _, _) = self.image_choice_parts(question.id(), value, &fallback, images);
            if label.to_lowercase().contains(&needle) {
                return true;
            }
            if let Some(reference) = value.as_str() {
                if super::view::friendly_image_name(reference)
                    .to_lowercase()
                    .contains(&needle)
                {
                    return true;
                }
                if let Some(details) = images.and_then(|images| images.details.get(reference))
                    && details.tags.iter().any(|tag| {
                        tag.to_lowercase().contains(&needle)
                            || super::view::friendly_image_name(tag)
                                .to_lowercase()
                                .contains(&needle)
                    })
                {
                    return true;
                }
            }
        }
        false
    }

    /// The menu entries the filter leaves: the choices, then the custom
    /// entry and "Omit" where offered.
    pub(super) fn visible_entries(&self, question: &JourneyQuestion) -> Vec<usize> {
        (0..menu_length(question))
            .filter(|&index| self.entry_visible(question, index))
            .collect()
    }

    /// Choose the entry numbered `digit` on a short menu: a checklist toggles
    /// it, any other menu answers with it.
    fn hotkey(&mut self, question: &JourneyQuestion, digit: char) {
        let length = menu_length(question);
        let Some(index) = digit.to_digit(10).map(|digit| digit as usize - 1) else {
            return;
        };
        if length > 9 || index >= length {
            return;
        }
        self.select(index);
        if question.kind() == JourneyQuestionKind::MultipleSelection {
            if index < question.choices().len() {
                self.toggle_choice();
            }
        } else {
            self.advance();
        }
    }

    /// Copy the placeholder into the empty answer, so it can be edited.
    fn edit_suggestion(&mut self) {
        if self.input.is_empty()
            && let Ok(Some(question)) = self.question()
            && let Some(suggested) = self.placeholder(&question)
        {
            self.input = suggested;
            self.cursor = None;
        }
    }

    /// Leave the current question's value out, unless it is required.
    fn omit(&mut self) {
        if let Ok(Some(question)) = self.question() {
            if question.required() {
                self.error = Some("This question is required.".into());
            } else if let Err(error) = self.submit(None) {
                self.error = Some(answer_error(&error));
            }
        }
    }

    pub(super) fn document(&self) -> Result<Document, Box<dyn std::error::Error>> {
        self.resolution()?
            .ready_document()
            .cloned()
            .ok_or_else(|| "the journey is not complete".into())
    }

    /// The configuration the journey saves: the reviewed deployment's
    /// authored values, leaving what nobody chose to the SDK's defaults.
    pub(crate) fn saved_yaml(&self) -> Result<String, Box<dyn std::error::Error>> {
        self.document()?;
        Ok(self
            .configuration()
            .ok_or("the journey is not complete")??)
    }

    /// The YAML the review shows and saving writes, once the document is
    /// complete, or why it cannot be written.
    pub(super) fn configuration(&self) -> Option<Result<String, String>> {
        if let Some(built) = self.configuration.borrow().as_ref() {
            return built.clone();
        }
        let built = self.resolution().ok().and_then(|resolution| {
            let document = resolution.materialized_document()?;
            self.configurations.set(self.configurations.get() + 1);
            Some(
                super::saved::authored_yaml(document, self.state.values())
                    .map_err(|error| error.to_string()),
            )
        });
        *self.configuration.borrow_mut() = Some(built.clone());
        built
    }
}

/// The entries of `question`'s menu: its choices, then a custom entry and
/// "Omit" where offered.
pub(super) fn menu_length(question: &JourneyQuestion) -> usize {
    question.choices().len()
        + usize::from(question.allows_custom_answer())
        + usize::from(question.omittable())
}

/// Whether `/` narrows `question`'s menu: one too long for number keys.
pub(super) fn filterable(question: &JourneyQuestion) -> bool {
    question.kind() != JourneyQuestionKind::MultipleSelection && menu_length(question) > 9
}

/// Whether a menu is short enough for number keys.
pub(super) fn numbered(question: &JourneyQuestion) -> bool {
    menu_length(question) <= 9
}

/// The rail's record of answering `question` with `answer`. A value the
/// schema marks as secret is never shown.
impl JourneyWizard {
    /// The rail's record of answering `question` with `answer`, using the exact
    /// same label and value formatters as the review summary so the transition
    /// into review is seamless.
    fn rail_step(&self, question: &JourneyQuestion, answer: Option<&Value>) -> RailStep {
        let label = super::labels::step(question);
        let secret = question.schema()["writeOnly"] == Value::Bool(true)
            || question.schema()["format"] == "password";
        let value = match answer {
            None => "Default".to_owned(),
            Some(_) if secret => "••••••".to_owned(),
            Some(Value::Array(items)) if question.id() == "network:presets" => {
                let grants = items
                    .iter()
                    .map(|item| super::labels::choice(question, item))
                    .collect::<Vec<_>>();
                super::summary::format_internet_grants(&grants, false, self.state().network_tier())
            }
            Some(Value::Array(items)) if items.is_empty() => "None".to_owned(),
            Some(Value::Array(items)) => items
                .iter()
                .map(|item| super::labels::choice(question, item))
                .collect::<Vec<_>>()
                .join(", "),
            Some(Value::String(choice)) if question.id() == "/spec/gateway/target" => {
                super::summary::format_runtime_choice(choice)
            }
            Some(value)
                if question.kind() == JourneyQuestionKind::Image
                    || question.id().ends_with("/image/ref") =>
            {
                let subject = self.image_subject_label(Some(question.id()));
                super::summary::format_image_value(
                    &display_value(value),
                    subject.as_deref(),
                    &self.capabilities,
                )
            }
            Some(value) => super::labels::choice(question, value),
        };
        RailStep { label, value }
    }

    /// The note on `question`. A sandbox image note names the agent by its
    /// label, not by the adapter ID the journey uses.
    pub(super) fn note(&self, question: &JourneyQuestion) -> Option<String> {
        let note = question.note()?;
        let kind = question
            .id()
            .strip_suffix("/image/ref")
            .and_then(|sandbox| {
                self.state
                    .values()
                    .pointer(&format!("{sandbox}/harness/kind"))
            })
            .and_then(Value::as_str);
        match (kind, self.sandbox_harness_label(Some(question.id()))) {
            (Some(kind), Some(label)) => Some(note.replace(kind, &label)),
            _ => Some(note.to_owned()),
        }
    }

    /// Friendly subject label for an image question: the runtime backend name
    /// (e.g. "vLLM", "Ollama") for `/spec/services/<name>/image`, or the
    /// sandbox harness label (e.g. "OpenClaw", "Hermes") for a sandbox image.
    pub(super) fn image_subject_label(&self, question_id: Option<&str>) -> Option<String> {
        if let Some(service) = question_id
            .and_then(|id| id.strip_prefix("/spec/services/"))
            .and_then(|rest| rest.strip_suffix("/image"))
            && !service.contains('/')
        {
            let kind = self
                .state
                .values()
                .pointer(&format!("/spec/services/{service}/kind"))
                .and_then(Value::as_str);
            return Some(match kind {
                Some("vllm") => "vLLM".into(),
                Some("ollama") => "Ollama".into(),
                Some("ollamaProxy") => "Ollama proxy".into(),
                Some("llamaCpp") => "llama.cpp".into(),
                Some("nim") => "NIM".into(),
                Some(other) => other.into(),
                None => "runtime".into(),
            });
        }
        self.sandbox_harness_label(question_id)
    }

    /// Friendly harness label (e.g. "OpenClaw", "Hermes") for the sandbox
    /// owning `question_id`, or for the first sandbox when `question_id` is
    /// `None`.
    pub(super) fn sandbox_harness_label(&self, question_id: Option<&str>) -> Option<String> {
        let kind = match question_id.and_then(|id| id.strip_suffix("/image/ref")) {
            Some(sandbox) => self
                .state
                .values()
                .pointer(&format!("{sandbox}/harness/kind")),
            None => self
                .state
                .values()
                .pointer("/spec/sandboxes")
                .and_then(Value::as_object)
                .and_then(|sandboxes| {
                    sandboxes
                        .values()
                        .find_map(|sandbox| sandbox.pointer("/harness/kind"))
                }),
        }?;
        Some(super::labels::field_value(
            "/spec/sandboxes/*/harness/kind",
            kind,
        ))
    }
}

/// Whether the question `id` asks a model's token limit.
fn is_token_limit(id: &str) -> bool {
    id.ends_with("/overrides/maxTokens") || id.ends_with("/extensions/context_window")
}

/// Why an answer was refused, for the screen that asks the question. A
/// diagnostic's field names the question already shown, or the journey
/// itself, so only the messages are said.
fn answer_error(error: &Diagnostics) -> String {
    error
        .items()
        .iter()
        .map(|item| item.message())
        .collect::<Vec<_>>()
        .join("; ")
}

/// Whether `schema` takes a string in one of its alternatives, following a
/// local `$ref` to its definition.
fn accepts_text(schema: &Value) -> bool {
    let is_text = |alternative: &Value| {
        let alternative = alternative["$ref"]
            .as_str()
            .and_then(|reference| reference.strip_prefix('#'))
            .and_then(|pointer| schema.pointer(pointer))
            .unwrap_or(alternative);
        alternative["type"] == "string"
    };
    ["oneOf", "anyOf"].iter().any(|key| {
        schema[*key]
            .as_array()
            .is_some_and(|alternatives| alternatives.iter().any(is_text))
    })
}

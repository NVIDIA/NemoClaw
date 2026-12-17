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
use nemoclaw_sdk::{config::Document, discovery::DiscoveryRequest};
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
}

impl JourneyWizard {
    pub(crate) fn new(capabilities: Capabilities, state: JourneyState) -> Self {
        Self {
            capabilities,
            state,
            history: Vec::new(),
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
        }
    }

    /// Offer `express`, which starts `state`, beside the guided journey.
    pub(super) fn offer_express(&mut self, express: Express, state: JourneyState) {
        self.express = Some(ExpressChoice::Offered {
            express,
            state: Box::new(state),
            guided: Box::new(self.state.clone()),
        });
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
            self.automatic_image = None;
            self.returned = false;
            self.changed();
        }
        self.selected = 0;
        self.selection_changed = false;
        self.custom_answer = false;
        self.checked = None;
        self.input.clear();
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

    /// Answer an image question the engine's images settle, then forget what
    /// the old state resolved to.
    fn changed(&mut self) {
        // An image chosen for the user that the review's read rejects is asked
        // for again, with why.
        self.state.withdraw_rejected_images(&self.observations);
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
        let answered = self.state.answer(&self.capabilities, question.id(), answer);
        if answered.is_err() {
            // A rejected answer leaves the state as it was; choosing the
            // image here would replace the question the user is answering.
            self.invalidate();
        }
        answered?;
        self.automatic_image = None;
        self.history.push((previous, self.checked.take()));
        self.returned = false;
        self.changed();
        self.selected = 0;
        self.selection_changed = false;
        self.custom_answer = false;
        self.checked = None;
        self.input.clear();
        self.error = None;
        Ok(())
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
                self.state = delegated;
                self.returned = false;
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
            self.state = previous;
            // Answering the image again would skip the question going back
            // just reached, now or when a read lands before the next answer.
            self.returned = true;
            self.invalidate();
            self.selected = 0;
            self.selection_changed = false;
            self.custom_answer = false;
            self.checked = checked;
            self.input.clear();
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
                self.selected = self.choice_index(&question).saturating_sub(1);
                self.selection_changed = true;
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
                // "Omit" where offered.
                let last = (question.choices().len()
                    + usize::from(question.allows_custom_answer())
                    + usize::from(question.omittable()))
                .saturating_sub(1);
                self.selected = (self.choice_index(&question) + 1).min(last);
                self.selection_changed = true;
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
        let raw = if self.input.is_empty() {
            self.placeholder(question).unwrap_or_default()
        } else {
            self.input.clone()
        };
        if raw.trim().is_empty() {
            return if !question.omittable() {
                Err("A value is required.".into())
            } else {
                Ok(None)
            };
        }
        if question.schema()["type"] == "string"
            || (question.schema()["type"].is_null()
                && question.schema().get("oneOf").is_none()
                && question.schema().get("anyOf").is_none())
        {
            Ok(Some(Value::String(raw)))
        } else {
            serde_json::from_str(&raw)
                .map(Some)
                .map_err(|error| format!("Enter a JSON value: {error}"))
        }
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
            self.input.clear();
            return;
        }
        let result = self
            .answer_from_input(&question)
            .and_then(|value| self.submit(value).map_err(|error| error.to_string()));
        if let Err(error) = result {
            self.error = Some(error);
        }
    }

    /// Apply a key that only changes the questionnaire: answering, moving,
    /// omitting, and editing the text answer. The terminal loop handles the
    /// keys that exit or read the target before passing the rest here.
    pub(super) fn press(&mut self, key: KeyEvent) {
        let control = key.modifiers.contains(KeyModifiers::CONTROL);
        match key.code {
            KeyCode::Char('g' | 'G') if !self.started => self.begin(false),
            KeyCode::Char('o') if control => self.omit(),
            KeyCode::Char('a') if control => self.input.clear(),
            KeyCode::Tab if self.reviewing() => self.toggle_configuration(),
            KeyCode::Tab => self.edit_suggestion(),
            KeyCode::Char(' ')
                if self.question().ok().flatten().is_some_and(|q| {
                    q.kind() == nemoclaw_authoring::JourneyQuestionKind::MultipleSelection
                }) =>
            {
                self.toggle_choice()
            }
            KeyCode::Enter => self.advance(),
            KeyCode::Left => self.back(),
            KeyCode::Up => self.previous(),
            KeyCode::Down => self.next(),
            KeyCode::Backspace => {
                self.input.pop();
            }
            KeyCode::Char(character)
                if !key
                    .modifiers
                    .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
            {
                self.input.push(character);
            }
            _ => {}
        }
    }

    /// Copy the placeholder into the empty answer, so it can be edited.
    fn edit_suggestion(&mut self) {
        if self.input.is_empty()
            && let Ok(Some(question)) = self.question()
            && let Some(suggested) = self.placeholder(&question)
        {
            self.input = suggested;
        }
    }

    /// Leave the current question's value out, unless it is required.
    fn omit(&mut self) {
        if let Ok(Some(question)) = self.question() {
            if question.required() {
                self.error = Some("This question is required.".into());
            } else if let Err(error) = self.submit(None) {
                self.error = Some(error.to_string());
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

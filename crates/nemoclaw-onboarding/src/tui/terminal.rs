// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::{app::JourneyWizard, logo::BrandImage};
use crate::express::{self, ExpressMode, Host, Offer};
use crossterm::event::{Event, KeyCode, KeyEventKind, KeyModifiers};
use nemoclaw_authoring::{
    Capabilities, DiscoveryAssessment, JourneyQuestionKind, JourneyState, credential_queries,
    discovery_queries, inference_request_for_document,
};
use nemoclaw_discovery::Direct;
use nemoclaw_sdk::discovery::{DiscoveryObservations, plan_queries};
use nemoclaw_sdk::{
    CancellationToken, EnvironmentSecrets, Error, config::Document, discovery::DiscoveryQuery,
};
use ratatui::{Terminal, TerminalOptions, Viewport, backend::CrosstermBackend, layout::Rect};
use std::{collections::VecDeque, io, path::Path, time::Duration};

struct TerminalGuard {
    brand: Option<BrandImage>,
}

impl TerminalGuard {
    fn enter() -> io::Result<Self> {
        crossterm::terminal::enable_raw_mode()?;
        if let Err(error) = crossterm::execute!(
            io::stderr(),
            crossterm::terminal::EnterAlternateScreen,
            crossterm::cursor::Hide
        ) {
            let _ = crossterm::terminal::disable_raw_mode();
            return Err(error);
        }
        Ok(Self { brand: None })
    }
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        if let Some(brand) = self.brand {
            let _ = brand.delete(&mut io::stderr());
        }
        let _ = crossterm::execute!(
            io::stderr(),
            crossterm::terminal::LeaveAlternateScreen,
            crossterm::cursor::Show
        );
        let _ = crossterm::terminal::disable_raw_mode();
    }
}

pub(crate) async fn run(
    capabilities: Capabilities,
    state: JourneyState,
    cancel: &CancellationToken,
    discover: bool,
    express: ExpressMode,
    output: &Path,
) -> Result<Option<String>, Box<dyn std::error::Error>> {
    let mut guard = TerminalGuard::enter()?;
    let area = crossterm::terminal::size().map(|(width, height)| Rect::new(0, 0, width, height))?;
    let brand =
        BrandImage::detect(area.width).filter(|brand| brand.transmit(&mut io::stderr()).is_ok());
    guard.brand = brand;
    let mut terminal = Terminal::with_options(
        CrosstermBackend::new(io::stderr()),
        TerminalOptions {
            viewport: Viewport::Fixed(area),
        },
    )?;
    let mut wizard = JourneyWizard::new(capabilities, state)
        .with_local_engine_candidates(nemoclaw_discovery::local_engine_candidates())
        .with_output(output.to_owned());
    let mut needs_render = true;
    let mut queued_events = VecDeque::new();
    loop {
        if cancel.is_cancelled() {
            return Err(Error::Cancelled.into());
        }
        // Ask the target what the journey needs at this point: this machine's
        // engines before the first question, the model catalog at its
        // question, and credentials at review. The answers depend only on the
        // state and observations, which change only when a render is pending.
        // Each read is attempted once, even when it fails.
        if discover
            && needs_render
            && !prepare_before_input(
                &mut wizard,
                express,
                read_target,
                read_host,
                cancel,
                &mut queued_events,
                poll_pending_event,
                |wizard| {
                    terminal
                        .draw(|frame| wizard.render_with_brand(frame, brand))
                        .map(|_| ())
                },
            )
            .await?
        {
            return Ok(None);
        }
        if needs_render {
            terminal.draw(|frame| wizard.render_with_brand(frame, brand))?;
            needs_render = false;
        }
        if wizard.accepted {
            return Ok(Some(wizard.saved_yaml()?));
        }
        let event = if let Some(event) = queued_events.pop_front() {
            event
        } else {
            if !crossterm::event::poll(Duration::from_millis(50))? {
                continue;
            }
            crossterm::event::read()?
        };
        if let Event::Resize(width, height) = event {
            terminal.resize(Rect::new(0, 0, width, height))?;
            needs_render = true;
            continue;
        }
        let Event::Key(key) = event else {
            continue;
        };
        if key.kind != KeyEventKind::Press {
            continue;
        }
        needs_render = true;
        if key.code == KeyCode::Char('c') && key.modifiers.contains(KeyModifiers::CONTROL) {
            return Err(Error::Cancelled.into());
        }
        if key.code == KeyCode::Char('d') && key.modifiers.contains(KeyModifiers::CONTROL) {
            if wizard.input.is_empty() && !wizard.selection_changed && !wizard.custom_answer {
                let document = wizard
                    .state()
                    .resolve(&wizard.capabilities)
                    .ok()
                    .and_then(|resolution| resolution.assessment().document().cloned());
                if let (true, Some(document)) = (discover, document) {
                    let discovery_cancel = cancel.child_token();
                    let observed = wait_for_discovery(
                        observe_target(
                            &document,
                            wizard.state().current_route(),
                            &discovery_cancel,
                        ),
                        cancel,
                        &discovery_cancel,
                        &mut queued_events,
                        poll_pending_event,
                    )
                    .await;
                    match observed {
                        Ok(Some(observations)) => {
                            wizard.remember(observations);
                            wizard.delegate();
                        }
                        Ok(None) => return Ok(None),
                        Err(Error::Cancelled) => return Err(Error::Cancelled.into()),
                        Err(error) => wizard.error = Some(error.to_string()),
                    }
                } else {
                    wizard.error = Some(
                        "Target discovery is unavailable. Continue answering individually.".into(),
                    );
                }
            } else {
                wizard.error =
                    Some("Press Enter to accept the current answer before delegating.".into());
            }
            continue;
        }
        match key.code {
            KeyCode::Esc => return Ok(None),
            KeyCode::Enter if discover && wizard.reviewing() => {
                match accept_review(
                    &mut wizard,
                    read_target,
                    cancel,
                    &mut queued_events,
                    poll_pending_event,
                )
                .await
                {
                    Ok(true) => {}
                    Ok(false) => return Ok(None),
                    Err(Error::Cancelled) => return Err(Error::Cancelled.into()),
                    Err(error) => wizard.error = Some(error.to_string()),
                }
            }
            _ => wizard.press(key),
        }
    }
}

fn poll_pending_event() -> io::Result<Option<Event>> {
    if crossterm::event::poll(Duration::ZERO)? {
        crossterm::event::read().map(Some)
    } else {
        Ok(None)
    }
}

enum DiscoveryInput {
    Idle,
    Queued,
    Escape,
}

fn poll_discovery_input(
    queue: &mut VecDeque<Event>,
    poll: impl FnOnce() -> io::Result<Option<Event>>,
) -> Result<DiscoveryInput, Error> {
    let Some(event) = poll().map_err(|_| Error::State("terminal input could not be read"))? else {
        return Ok(DiscoveryInput::Idle);
    };
    if let Event::Key(key) = event
        && key.kind == KeyEventKind::Press
    {
        if key.code == KeyCode::Char('c') && key.modifiers.contains(KeyModifiers::CONTROL) {
            return Err(Error::Cancelled);
        }
        if key.code == KeyCode::Esc {
            return Ok(DiscoveryInput::Escape);
        }
    }
    queue.push_back(event);
    Ok(DiscoveryInput::Queued)
}

/// Keep raw-mode cancellation responsive and queue keys typed during discovery.
async fn wait_for_discovery<T>(
    future: impl std::future::Future<Output = Result<T, Error>>,
    cancel: &CancellationToken,
    discovery_cancel: &CancellationToken,
    queue: &mut VecDeque<Event>,
    mut poll: impl FnMut() -> io::Result<Option<Event>>,
) -> Result<Option<T>, Error> {
    tokio::pin!(future);
    let mut interval = tokio::time::interval(Duration::from_millis(25));
    loop {
        tokio::select! {
            biased;
            () = cancel.cancelled() => {
                discovery_cancel.cancel();
                let _ = future.await;
                return Err(Error::Cancelled);
            }
            result = &mut future => return result.map(Some),
            _ = interval.tick() => {
                let outcome = match poll_discovery_input(queue, &mut poll) {
                    Ok(DiscoveryInput::Idle | DiscoveryInput::Queued) => continue,
                    Ok(DiscoveryInput::Escape) => Ok(None),
                    Err(error) => Err(error),
                };
                discovery_cancel.cancel();
                let _ = future.await;
                return outcome;
            }
        }
    }
}

/// Whether this machine is still to be read for Express: on the welcome
/// screen, once its engines have answered.
pub(super) fn express_pending(wizard: &JourneyWizard, mode: ExpressMode) -> bool {
    mode != ExpressMode::Off
        && !wizard.express_checked
        && !wizard.started
        && local_engine_probe(wizard).is_empty()
}

/// Offer Express from what `host` shows, on the first local Docker engine
/// that answered. With `ExpressMode::Require`, start Express, or fail with
/// why this machine doesn't qualify. Returns whether what is on screen changed.
pub(super) fn check_express(
    wizard: &mut JourneyWizard,
    mode: ExpressMode,
    host: Host,
) -> Result<bool, Box<dyn std::error::Error>> {
    wizard.express_checked = true;
    let engine = local_docker_engine(wizard);
    match express::assess(&host, engine.as_deref().map_err(Clone::clone)) {
        Some(Offer::Available(offer)) => {
            match crate::express_journey(&offer.template, &wizard.capabilities) {
                Ok(state) => {
                    wizard.offer_express(offer, state);
                    if mode == ExpressMode::Require {
                        wizard.begin(true);
                    }
                }
                Err(error) if mode == ExpressMode::Require => return Err(error),
                Err(error) => {
                    wizard.express_unavailable(offer.platform, error.to_string());
                }
            }
            Ok(true)
        }
        Some(Offer::Unavailable { platform, reason }) => {
            if mode == ExpressMode::Require {
                return Err(format!(
                    "Express isn't available on this {}: {reason}",
                    platform.name()
                )
                .into());
            }
            wizard.express_unavailable(platform, reason);
            Ok(true)
        }
        None if mode == ExpressMode::Require => {
            Err("Express needs a DGX Spark or DGX Station.".into())
        }
        None => Ok(false),
    }
}

/// The first local Docker engine on a Unix socket that answered, or why none
/// did: the first such engine's read failure, which names a refused socket.
fn local_docker_engine(wizard: &JourneyWizard) -> Result<String, String> {
    use nemoclaw_sdk::discovery::ObservationStatus;
    let local: Vec<_> = wizard
        .local_engine_candidates
        .iter()
        .filter(|candidate| {
            candidate.compute_driver == nemoclaw_sdk::config::ComputeDriver::Docker
                && candidate.engine.starts_with("unix://")
        })
        .collect();
    if let Some(answered) = local.iter().find(|candidate| {
        wizard
            .observations()
            .get(**candidate)
            .is_some_and(|engine| engine.status == ObservationStatus::Available)
    }) {
        return Ok(answered.engine.clone());
    }
    let refused = local.iter().find_map(|candidate| {
        let reason = wizard.observations().get(*candidate)?.reason.as_deref()?;
        let mut message = format!(
            "The Docker engine at {} didn't answer: {}.",
            candidate.engine,
            reason.trim_end_matches('.')
        );
        if reason.contains("permission denied") {
            message.push_str(" Add your user to the docker group, then log in again.");
        }
        Some(message)
    });
    Err(refused.unwrap_or_else(|| {
        "No local Docker engine answered. Start Docker, then run onboarding again.".into()
    }))
}

/// This machine's candidate engines, until each has been asked about once.
pub(super) fn local_engine_probe(wizard: &JourneyWizard) -> Vec<DiscoveryQuery> {
    let queries: Vec<DiscoveryQuery> = wizard
        .local_engine_candidates
        .iter()
        .cloned()
        .map(DiscoveryQuery::Engine)
        .collect();
    wizard.observations().missing(&queries)
}

/// The images that would answer the current sandbox image question, once
/// they have not been read.
pub(super) fn agent_images_probe(wizard: &JourneyWizard) -> Option<DiscoveryQuery> {
    let question = wizard.question().ok()??;
    let query = DiscoveryQuery::AgentImages(wizard.state().agent_images_request(question.id())?);
    (!wizard.observations().contains(&query)).then_some(query)
}

/// The runtime images that would answer the current service image question,
/// once they have not been read.
pub(super) fn runtime_images_probe(wizard: &JourneyWizard) -> Option<DiscoveryQuery> {
    let question = wizard.question().ok()??;
    let query =
        DiscoveryQuery::RuntimeImages(wizard.state().runtime_images_request(question.id())?);
    (!wizard.observations().contains(&query)).then_some(query)
}

/// Every read the journey needs from the target now and has not made.
fn target_probe(wizard: &JourneyWizard) -> Vec<DiscoveryQuery> {
    let mut queries = local_engine_probe(wizard);
    queries.extend(agent_images_probe(wizard));
    queries.extend(runtime_images_probe(wizard));
    queries.extend(model_catalog_probe(wizard));
    queries.extend(credential_probe(wizard));
    queries.extend(image_probe(wizard));
    queries
}

/// The engine and image reads plan makes for the current document, once the
/// journey is at review and each has not been made. The review's Image row
/// states their verdict, so it shows before Enter saves.
pub(super) fn image_probe(wizard: &JourneyWizard) -> Vec<DiscoveryQuery> {
    if !wizard.reviewing() {
        return Vec::new();
    }
    let Some(document) = wizard
        .resolution()
        .ok()
        .and_then(|resolution| resolution.assessment().document().cloned())
    else {
        return Vec::new();
    };
    let queries: Vec<DiscoveryQuery> = plan_queries(&document)
        .unwrap_or_default()
        .into_iter()
        .filter(|query| matches!(query, DiscoveryQuery::Engine(_) | DiscoveryQuery::Fabric(_)))
        .collect();
    wizard.observations().missing(&queries)
}

/// Read the target again for the reviewed document, then save it only when
/// the target's verdict is the one the review showed; otherwise the review
/// shows the new verdict and the next Enter saves. `false` means the user
/// escaped while it was being read.
pub(super) async fn accept_review(
    wizard: &mut JourneyWizard,
    read: impl AsyncFnOnce(
        Vec<DiscoveryQuery>,
        &CancellationToken,
    ) -> Result<DiscoveryObservations, Error>,
    cancel: &CancellationToken,
    queued_events: &mut VecDeque<Event>,
    mut poll: impl FnMut() -> io::Result<Option<Event>>,
) -> Result<bool, Error> {
    let enter = crossterm::event::KeyEvent::from(KeyCode::Enter);
    let Some(document) = wizard
        .resolution()
        .ok()
        .and_then(|resolution| resolution.materialized_document().cloned())
    else {
        wizard.press(enter);
        return Ok(true);
    };
    let queries = discovery_queries(&document, wizard.state().current_route())
        .map_err(|_| Error::State("invalid discovery selection"))?;
    let shown = target_verdict(wizard);
    if !ask_target(wizard, read, queries, cancel, queued_events, &mut poll).await? {
        return Ok(false);
    }
    if target_verdict(wizard) == shown {
        // The final read can finish before the periodic poll sees cancellation.
        while !cancel.is_cancelled() {
            match poll_discovery_input(queued_events, &mut poll)? {
                DiscoveryInput::Idle => break,
                DiscoveryInput::Queued => tokio::task::yield_now().await,
                DiscoveryInput::Escape => return Ok(false),
            }
        }
        if cancel.is_cancelled() {
            return Err(Error::Cancelled);
        }
        wizard.press(enter);
    }
    Ok(true)
}

fn target_verdict(wizard: &JourneyWizard) -> Option<DiscoveryAssessment> {
    wizard
        .resolution()
        .ok()
        .and_then(|resolution| resolution.target_assessment().cloned())
}

/// The current document's credential references, once the journey is at
/// review and each has not been checked. Review is where availability shows.
pub(super) fn credential_probe(wizard: &JourneyWizard) -> Vec<DiscoveryQuery> {
    if !wizard.reviewing() {
        return Vec::new();
    }
    let Some(document) = wizard
        .resolution()
        .ok()
        .and_then(|resolution| resolution.assessment().document().cloned())
    else {
        return Vec::new();
    };
    wizard
        .observations()
        .missing(&credential_queries(&document))
}

/// The model catalog of the route being asked about, once the journey is at its
/// model question and that catalog has not been read.
pub(super) fn model_catalog_probe(wizard: &JourneyWizard) -> Option<DiscoveryQuery> {
    if !wizard.question().is_ok_and(|question| {
        question.is_some_and(|question| question.kind() == JourneyQuestionKind::InferenceModel)
    }) {
        return None;
    }
    let resolution = wizard.state().resolve(&wizard.capabilities).ok()?;
    let document = resolution.assessment().document()?;
    let request =
        inference_request_for_document(document, wizard.state().current_route()).ok()??;
    let query = DiscoveryQuery::Inference(request);
    (!wizard.observations().contains(&query)).then_some(query)
}

/// Read the target and, on the welcome screen once this machine's engines
/// have answered, check whether it qualifies for Express. `false` means the
/// user escaped while a read was in progress.
#[expect(
    clippy::too_many_arguments,
    reason = "internal helper taking the terminal loop's I/O callbacks so tests drive it directly"
)]
pub(super) async fn prepare_before_input(
    wizard: &mut JourneyWizard,
    express: ExpressMode,
    read_target: impl AsyncFn(
        Vec<DiscoveryQuery>,
        &CancellationToken,
    ) -> Result<DiscoveryObservations, Error>,
    read_host: impl AsyncFn(&CancellationToken) -> Result<Host, Error>,
    cancel: &CancellationToken,
    queued_events: &mut VecDeque<Event>,
    mut poll: impl FnMut() -> io::Result<Option<Event>>,
    mut draw: impl FnMut(&JourneyWizard) -> io::Result<()>,
) -> Result<bool, Box<dyn std::error::Error>> {
    if !discover_before_input(
        wizard,
        &read_target,
        cancel,
        queued_events,
        &mut poll,
        &mut draw,
    )
    .await?
    {
        return Ok(false);
    }
    if express_pending(wizard, express) {
        draw(wizard)?;
        let discovery_cancel = cancel.child_token();
        let Some(host) = wait_for_discovery(
            read_host(&discovery_cancel),
            cancel,
            &discovery_cancel,
            queued_events,
            &mut poll,
        )
        .await?
        else {
            return Ok(false);
        };
        if check_express(wizard, express, host)? {
            // Keys typed while the welcome screen offered only "Press Enter
            // to begin" must not accept the Express offer or submit Express's
            // first question unseen, but Esc and Ctrl+C still cancel.
            queued_events.retain(|event| !matches!(event, Event::Key(_)));
            while let Some(event) = poll()? {
                match event {
                    Event::Key(key) if key.kind == KeyEventKind::Press => {
                        if key.code == KeyCode::Char('c')
                            && key.modifiers.contains(KeyModifiers::CONTROL)
                        {
                            return Err(Error::Cancelled.into());
                        }
                        if key.code == KeyCode::Esc {
                            return Ok(false);
                        }
                    }
                    Event::Key(_) => {}
                    other => queued_events.push_back(other),
                }
            }
        }
        if wizard.started
            && !discover_before_input(
                wizard,
                &read_target,
                cancel,
                queued_events,
                &mut poll,
                &mut draw,
            )
            .await?
        {
            return Ok(false);
        }
    }
    Ok(true)
}

async fn read_host(cancel: &CancellationToken) -> Result<Host, Error> {
    tokio::select! {
        () = cancel.cancelled() => Err(Error::Cancelled),
        host = Host::read() => Ok(host),
    }
}

/// Read what the journey needs from the target before it takes input, drawing
/// the screen before each read. A read can answer the question on screen, as
/// the one local image does, and the next question can need a read of its
/// own, such as the model catalog. `false` means the user escaped.
pub(super) async fn discover_before_input(
    wizard: &mut JourneyWizard,
    read: impl AsyncFn(Vec<DiscoveryQuery>, &CancellationToken) -> Result<DiscoveryObservations, Error>,
    cancel: &CancellationToken,
    queued_events: &mut VecDeque<Event>,
    mut poll: impl FnMut() -> io::Result<Option<Event>>,
    mut draw: impl FnMut(&JourneyWizard) -> io::Result<()>,
) -> Result<bool, Box<dyn std::error::Error>> {
    loop {
        let queries = target_probe(wizard);
        if queries.is_empty() {
            return Ok(true);
        }
        draw(wizard)?;
        let asked = current_question(wizard);
        if !ask_target(wizard, &read, queries, cancel, queued_events, &mut poll).await? {
            return Ok(false);
        }
        if current_question(wizard) == asked {
            return Ok(true);
        }
    }
}

/// Ask the target with `read` and keep what it says. `false` means the user
/// escaped while it was being read, which abandons the questionnaire.
pub(super) async fn ask_target(
    wizard: &mut JourneyWizard,
    read: impl AsyncFnOnce(
        Vec<DiscoveryQuery>,
        &CancellationToken,
    ) -> Result<DiscoveryObservations, Error>,
    queries: Vec<DiscoveryQuery>,
    cancel: &CancellationToken,
    queued_events: &mut VecDeque<Event>,
    poll: impl FnMut() -> io::Result<Option<Event>>,
) -> Result<bool, Error> {
    let discovery_cancel = cancel.child_token();
    let asked = current_question(wizard);
    let queries_for_replay = queries.clone();
    let Some(observed) = wait_for_discovery(
        read(queries, &discovery_cancel),
        cancel,
        &discovery_cancel,
        queued_events,
        poll,
    )
    .await?
    else {
        return Ok(false);
    };
    // The menu this read produces can differ from the one on screen while it
    // ran: a recommended model the endpoint does not list is dropped, and the
    // suggestion moves. A key typed before that menu was drawn must not choose
    // from it, so the user confirms again once they see it.
    if selects_a_model(&queries_for_replay) {
        queued_events.clear();
    }
    wizard.remember(observed);
    // Keys typed during the read answer the question that was on screen.
    // When the read answered it, they would answer the next one unseen.
    if current_question(wizard) != asked {
        queued_events.retain(|event| !matches!(event, Event::Key(_)));
    }
    Ok(true)
}

/// The ID of the question the wizard asks, if it asks one.
fn current_question(wizard: &JourneyWizard) -> Option<String> {
    let question = wizard.question().ok()??;
    Some(question.id().to_owned())
}

/// Whether answering the question that follows these reads means choosing a
/// model from the endpoint's catalog.
fn selects_a_model(queries: &[DiscoveryQuery]) -> bool {
    queries
        .iter()
        .any(|query| matches!(query, DiscoveryQuery::Inference(_)))
}

/// Read the target directly. A read that fails is an unknown observation,
/// never absence, so it is not asked again on every pass.
async fn read_target(
    queries: Vec<DiscoveryQuery>,
    cancel: &CancellationToken,
) -> Result<DiscoveryObservations, Error> {
    nemoclaw_discovery::observe(&queries, &Direct, &EnvironmentSecrets, cancel).await
}

/// Read again everything the journey needs about the target for `document`.
async fn observe_target(
    document: &Document,
    route: Option<&str>,
    cancel: &CancellationToken,
) -> Result<DiscoveryObservations, Error> {
    let queries = discovery_queries(document, route)
        .map_err(|_| Error::State("invalid discovery selection"))?;
    read_target(queries, cancel).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn escape_cancels_discovery_and_restores_the_questionnaire() {
        let cancel = CancellationToken::new();
        let discovery_cancel = cancel.child_token();
        let mut queue = std::collections::VecDeque::new();
        let future = async {
            discovery_cancel.cancelled().await;
            Err::<(), _>(Error::Cancelled)
        };
        let result = wait_for_discovery(future, &cancel, &discovery_cancel, &mut queue, || {
            Ok(Some(Event::Key(crossterm::event::KeyEvent::new(
                KeyCode::Esc,
                KeyModifiers::NONE,
            ))))
        })
        .await;
        assert!(matches!(result, Ok(None)));
        assert!(discovery_cancel.is_cancelled());
        assert!(queue.is_empty());
    }
}

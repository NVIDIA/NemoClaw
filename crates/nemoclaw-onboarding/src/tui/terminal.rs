// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::{
    app::JourneyWizard,
    hero,
    logo::BrandImage,
    motion::{Motion, Scene, reduced_motion_enabled},
    receipt::Receipt,
};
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
use ratatui::{
    Terminal, TerminalOptions, Viewport, backend::CrosstermBackend, buffer::Buffer, layout::Rect,
};
use std::{
    cell::RefCell,
    collections::VecDeque,
    io,
    path::Path,
    time::{Duration, Instant},
};

/// One frame every ~33 ms: about 30 frames a second.
const FRAME: Duration = Duration::from_millis(33);
/// With reduced motion, how long to wait for input before checking for
/// cancellation again. Nothing is drawn when the wait ends.
const IDLE_WAIT: Duration = Duration::from_millis(250);

/// When frames are due: about 30 a second, or none at rest with reduced motion.
struct Pace {
    drawn: Instant,
    reduced: bool,
}

impl Pace {
    fn new(now: Instant, reduced: bool) -> Self {
        Self {
            drawn: now,
            reduced,
        }
    }

    /// Whether the next idle frame is due; with reduced motion, never.
    fn due(&self, now: Instant) -> bool {
        !self.reduced && now.saturating_duration_since(self.drawn) >= FRAME
    }

    /// How long to wait for input before the next idle frame.
    fn until_due(&self, now: Instant) -> Duration {
        if self.reduced {
            return IDLE_WAIT;
        }
        FRAME
            .saturating_sub(now.saturating_duration_since(self.drawn))
            .max(Duration::from_millis(1))
    }
}

/// What the questionnaire saved, and the receipt to leave in the scrollback
/// once the file is written.
pub(crate) struct Saved {
    pub(crate) yaml: String,
    pub(crate) receipt: Receipt,
}

struct TerminalGuard {
    brand: Option<BrandImage>,
}

impl TerminalGuard {
    fn enter() -> io::Result<Self> {
        crossterm::terminal::enable_raw_mode()?;
        if let Err(error) = crossterm::execute!(
            io::stderr(),
            crossterm::terminal::EnterAlternateScreen,
            crossterm::cursor::Hide,
            crossterm::event::EnableBracketedPaste
        ) {
            let _ = crossterm::execute!(
                io::stderr(),
                crossterm::event::DisableBracketedPaste,
                crossterm::terminal::LeaveAlternateScreen,
                crossterm::cursor::Show
            );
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
            crossterm::event::DisableBracketedPaste,
            crossterm::terminal::LeaveAlternateScreen,
            crossterm::cursor::Show
        );
        let _ = crossterm::terminal::disable_raw_mode();
    }
}

/// Whether colour is wanted: `NO_COLOR` set to anything but empty turns it off.
pub(crate) fn color_enabled() -> bool {
    std::env::var_os("NO_COLOR").is_none_or(|value| value.is_empty())
}

/// The terminal with its clock: full frames of the questionnaire, and while
/// the target is read, the header alone repainted over the last full frame.
struct Stage {
    terminal: Terminal<CrosstermBackend<io::Stderr>>,
    motion: Motion,
    brand: Option<BrandImage>,
    snapshot: Option<Buffer>,
    hero: Option<(Rect, bool)>,
    loading: Option<Rect>,
    pace: Pace,
    /// The scene last drawn, so reduced motion repaints only what changed.
    shown: Option<Scene>,
}

impl Stage {
    /// Whether the next frame is due.
    fn due(&self, now: Instant) -> bool {
        self.pace.due(now)
    }

    /// How long until the next frame.
    fn until_due(&self, now: Instant) -> Duration {
        self.pace.until_due(now)
    }

    /// Draw the whole questionnaire for this moment.
    fn draw(&mut self, wizard: &JourneyWizard) -> io::Result<()> {
        let now = Instant::now();
        self.motion.observe(wizard, now);
        let scene = self.motion.scene(now);
        let brand = self.brand;
        let completed = self
            .terminal
            .draw(|frame| wizard.render_scene(frame, brand, &scene))?;
        self.snapshot = Some(completed.buffer.clone());
        self.hero = wizard.hero.get();
        self.loading = wizard.loading.get();
        self.pace.drawn = now;
        self.shown = Some(scene);
        Ok(())
    }

    /// Draw the questionnaire while the target answers `status`.
    fn scan(&mut self, wizard: &JourneyWizard, status: &'static str) -> io::Result<()> {
        let now = Instant::now();
        self.motion.begin_scan(status, now);
        // Settle title decode immediately so the heading never freezes as
        // braille dots while a network or engine read runs.
        self.motion.observe(wizard, now);
        self.motion.skip();
        self.draw(wizard)
    }

    /// While a read holds the questionnaire, keep the header alive: repaint
    /// it over the last full frame when a frame is due. With reduced motion,
    /// repaint only when the scene changed, as when the read's status shows.
    fn tick(&mut self) -> io::Result<()> {
        let now = Instant::now();
        let reduced = self.pace.reduced;
        if !reduced && !self.due(now) {
            return Ok(());
        }
        let (Some(snapshot), Some((area, compact))) = (&self.snapshot, self.hero) else {
            return Ok(());
        };
        // A resize lands after the read; until then the last frame stands.
        if self.terminal.get_frame().area() != snapshot.area {
            return Ok(());
        }
        let scene = self.motion.scene(now);
        if reduced && self.shown.as_ref() == Some(&scene) {
            return Ok(());
        }
        let brand = self.brand;
        self.terminal.draw(|frame| {
            let buffer = frame.buffer_mut();
            buffer.clone_from(snapshot);
            for y in area.top()..area.bottom() {
                for x in area.left()..area.right() {
                    if let Some(cell) = buffer.cell_mut((x, y)) {
                        cell.reset();
                    }
                }
            }
            hero::render(
                buffer,
                area,
                &scene,
                brand.filter(|_| area.width >= hero::MIN_BRAND_WIDTH),
                compact,
            );
            if let Some(loading_area) = self.loading {
                super::view::render_loading(buffer, loading_area, &scene);
            }
            if !scene.color {
                for cell in buffer.content.iter_mut() {
                    cell.set_fg(ratatui::style::Color::Reset)
                        .set_bg(ratatui::style::Color::Reset);
                }
            }
        })?;
        self.pace.drawn = now;
        self.shown = Some(scene);
        Ok(())
    }
}

/// What the header says while the target answers what `wizard` needs.
fn scan_status(wizard: &JourneyWizard) -> &'static str {
    match target_probe(wizard).first() {
        Some(DiscoveryQuery::Engine(_)) => "Scanning local engines…",
        Some(DiscoveryQuery::Inference(_)) => "Querying model catalog…",
        Some(DiscoveryQuery::AgentImages(_) | DiscoveryQuery::RuntimeImages(_)) => {
            "Listing local images…"
        }
        Some(DiscoveryQuery::Fabric(_)) => "Inspecting the agent image…",
        Some(DiscoveryQuery::Credential(_)) => "Checking credentials…",
        Some(DiscoveryQuery::Gateway(_)) => "Reaching the gateway…",
        Some(DiscoveryQuery::Hardware(_)) => "Reading this machine…",
        None => "Reading this machine…",
    }
}

/// What onboarding says beyond its questions.
#[derive(Default)]
pub(crate) struct Notes {
    /// Why the release's image suggestions couldn't be read, for the sandbox
    /// image question.
    pub(crate) release_warning: Option<String>,
    /// The caller's notice for the welcome screen.
    pub(crate) welcome_notice: Option<String>,
}

pub(crate) async fn run(
    capabilities: Capabilities,
    state: JourneyState,
    cancel: &CancellationToken,
    discover: bool,
    express: ExpressMode,
    output: &Path,
    notes: Notes,
) -> Result<Option<Saved>, Box<dyn std::error::Error>> {
    let mut guard = TerminalGuard::enter()?;
    let area = crossterm::terminal::size().map(|(width, height)| Rect::new(0, 0, width, height))?;
    let brand =
        BrandImage::detect(area.width).filter(|brand| brand.transmit(&mut io::stderr()).is_ok());
    guard.brand = brand;
    let terminal = Terminal::with_options(
        CrosstermBackend::new(io::stderr()),
        TerminalOptions {
            viewport: Viewport::Fixed(area),
        },
    )?;
    let now = Instant::now();
    let reduced = reduced_motion_enabled();
    let stage = RefCell::new(Stage {
        terminal,
        motion: Motion::new(now, color_enabled()).with_reduced_motion(reduced),
        brand,
        snapshot: None,
        hero: None,
        loading: None,
        pace: Pace::new(now, reduced),
        shown: None,
    });
    let mut wizard = JourneyWizard::new(capabilities, state)
        .with_local_engine_candidates(nemoclaw_discovery::local_engine_candidates())
        .with_output(output.to_owned());
    wizard.check_host_files = true;
    if let Some(warning) = notes.release_warning {
        wizard = wizard.with_release_warning(warning);
    }
    if let Some(notice) = notes.welcome_notice {
        wizard = wizard.with_welcome_notice(notice);
    }
    let mut needs_render = true;
    let mut queued_events = VecDeque::new();
    // Keep the header alive while a read holds the questionnaire.
    let animated_poll = || {
        let _ = stage.borrow_mut().tick();
        poll_pending_event()
    };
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
                animated_poll,
                |wizard| stage.borrow_mut().scan(wizard, scan_status(wizard)),
            )
            .await?
        {
            return Ok(None);
        }
        {
            let mut stage = stage.borrow_mut();
            if stage.motion.clear_scan() {
                stage.motion.trigger_reveal(Instant::now());
            }
            if needs_render || stage.due(Instant::now()) {
                stage.draw(&wizard)?;
                needs_render = false;
            }
        }
        if wizard.accepted {
            celebrate(&stage, &wizard)?;
            let receipt = Receipt::of(&wizard);
            return Ok(Some(Saved {
                yaml: wizard.saved_yaml()?,
                receipt,
            }));
        }
        let event = if let Some(event) = queued_events.pop_front() {
            event
        } else {
            let wait = stage.borrow().until_due(Instant::now());
            if !crossterm::event::poll(wait)? {
                continue;
            }
            crossterm::event::read()?
        };
        if let Event::Resize(width, height) = event {
            stage
                .borrow_mut()
                .terminal
                .resize(Rect::new(0, 0, width, height))?;
            needs_render = true;
            continue;
        }
        if let Event::Paste(text) = &event {
            let area = stage.borrow_mut().terminal.get_frame().area();
            paste_action(&mut wizard, text, area);
            needs_render = true;
            continue;
        }
        let Event::Key(key) = event else {
            continue;
        };
        if key.kind != KeyEventKind::Press {
            continue;
        }
        // A key never waits for a transition: it finishes any still playing.
        stage.borrow_mut().motion.skip();
        needs_render = true;
        let area = stage.borrow_mut().terminal.get_frame().area();
        match key_action(&mut wizard, key, discover, area) {
            KeyAction::Cancel => return Err(Error::Cancelled.into()),
            KeyAction::Quit => return Ok(None),
            KeyAction::Handled => {}
            KeyAction::Delegate => {
                let document = wizard
                    .state()
                    .resolve(&wizard.capabilities)
                    .ok()
                    .and_then(|resolution| resolution.assessment().document().cloned());
                if let (true, Some(document)) = (discover, document) {
                    stage
                        .borrow_mut()
                        .scan(&wizard, "Reading the target for defaults…")?;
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
                        animated_poll,
                    )
                    .await;
                    match observed {
                        Ok(Some(observations)) => {
                            wizard.remember(observations);
                            wizard.delegate();
                        }
                        // Esc cancels the read, not the questionnaire.
                        Ok(None) => {}
                        Err(Error::Cancelled) => return Err(Error::Cancelled.into()),
                        Err(error) => wizard.error = Some(error.to_string()),
                    }
                } else {
                    wizard.error = Some(
                        "Target discovery is unavailable. Continue answering individually.".into(),
                    );
                }
            }
            KeyAction::Review => {
                stage
                    .borrow_mut()
                    .scan(&wizard, "Checking your environment…")?;
                match accept_review(
                    &mut wizard,
                    read_target,
                    cancel,
                    &mut queued_events,
                    animated_poll,
                )
                .await
                {
                    // Esc cancels the check and keeps the review open.
                    Ok(true | false) => {}
                    Err(Error::Cancelled) => return Err(Error::Cancelled.into()),
                    Err(error) => wizard.error = Some(error.to_string()),
                }
            }
        }
    }
}

/// What the questionnaire loop does with a key once [`key_action`] has
/// applied what only changes the questionnaire.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum KeyAction {
    /// Ctrl+C: stop as cancelled.
    Cancel,
    /// Esc confirmed: leave without saving.
    Quit,
    /// Ctrl+D: read the target and use defaults for the rest.
    Delegate,
    /// Enter on the review: read the target again, then save.
    Review,
    /// The key changed the questionnaire, or nothing.
    Handled,
}

/// Apply pasted `text` to `wizard` on a terminal of `area` as [`key_action`]
/// applies a key: it takes back a first Esc and does nothing else, and it
/// can't change a question the screen doesn't show.
pub(super) fn paste_action(wizard: &mut JourneyWizard, text: &str, area: Rect) {
    if wizard.quit_pending {
        wizard.dismiss_quit();
        return;
    }
    if !super::view::too_small(area) {
        wizard.paste(text);
    }
}

/// Apply `key` to `wizard` on a terminal of `area`, and say what the loop
/// must do that the wizard can't: cancel, quit, or read the target.
pub(super) fn key_action(
    wizard: &mut JourneyWizard,
    key: crossterm::event::KeyEvent,
    discover: bool,
    area: Rect,
) -> KeyAction {
    let control = key.modifiers.contains(KeyModifiers::CONTROL);
    if key.code == KeyCode::Char('c') && control {
        return KeyAction::Cancel;
    }
    if key.code == KeyCode::Esc {
        // Esc closes an open filter first.
        if wizard.filtering() {
            wizard.press(key);
            return KeyAction::Handled;
        }
        return if wizard.escape() {
            KeyAction::Quit
        } else {
            KeyAction::Handled
        };
    }
    // Any other key takes back the first Esc, and does nothing else.
    if wizard.quit_pending {
        wizard.dismiss_quit();
        return KeyAction::Handled;
    }
    // A key must not answer a question the screen doesn't show.
    if super::view::too_small(area) {
        return KeyAction::Handled;
    }
    if key.code == KeyCode::Char('d') && control {
        if wizard.can_delegate() {
            return KeyAction::Delegate;
        }
        wizard.error = Some("Press Enter to accept the current answer before delegating.".into());
        return KeyAction::Handled;
    }
    if key.code == KeyCode::Enter && discover && wizard.reviewing() {
        return KeyAction::Review;
    }
    wizard.press(key);
    KeyAction::Handled
}

/// Run the celebratory wave down the completed steps. Any key ends it at
/// once; Ctrl+C still cancels. With reduced motion there is no wave.
fn celebrate(stage: &RefCell<Stage>, wizard: &JourneyWizard) -> Result<(), Error> {
    let terminal_error = |_| Error::State("terminal output could not be drawn");
    stage.borrow_mut().motion.celebrate(Instant::now());
    while stage.borrow().motion.celebrating(Instant::now()) {
        stage.borrow_mut().draw(wizard).map_err(terminal_error)?;
        let wait = stage.borrow().until_due(Instant::now());
        if crossterm::event::poll(wait).map_err(terminal_error)?
            && let Event::Key(key) = crossterm::event::read().map_err(terminal_error)?
            && key.kind == KeyEventKind::Press
        {
            if key.code == KeyCode::Char('c') && key.modifiers.contains(KeyModifiers::CONTROL) {
                return Err(Error::Cancelled);
            }
            break;
        }
    }
    Ok(())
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
    // Often enough to keep keys responsive and the header at ~30 frames a second.
    let mut interval = tokio::time::interval(Duration::from_millis(16));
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

/// Whether this machine's GPUs are still to be read, for Express and local
/// NVIDIA NIM: on the welcome screen, once its engines have answered.
pub(super) fn host_pending(wizard: &JourneyWizard) -> bool {
    !wizard.express_checked && !wizard.started && local_engine_probe(wizard).is_empty()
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
    if let Some(observation) = host.hardware_observation() {
        wizard.use_local_hardware(observation);
    }
    if let Some(ollama) = host.ollama.clone() {
        wizard.use_local_ollama(ollama);
    }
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
        // The engine's own error already names the endpoint and the fix.
        if reason.starts_with("Cannot connect to engine") {
            return Some(format!("{}.", reason.trim_end_matches('.')));
        }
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
    if refused.is_none()
        && local.iter().any(|candidate| {
            wizard
                .skipped_reads
                .contains(&DiscoveryQuery::Engine((*candidate).clone()))
        })
    {
        return Err(
            "the Docker engine check was skipped. Run onboarding again to check for Express."
                .into(),
        );
    }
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
        // An engine whose read the user escaped counts as asked.
        .filter(|query| !wizard.skipped_reads.contains(query))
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
    queries.retain(|query| !wizard.skipped_reads.contains(query));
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
/// escaped while it was being read, which leaves the review open.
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
/// user pressed Esc on the welcome screen once Express was checked, which
/// quits: nothing has been answered.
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
    discover_before_input(
        wizard,
        &read_target,
        cancel,
        queued_events,
        &mut poll,
        &mut draw,
    )
    .await?;
    // Required Express can't be assessed without its engine, so escaping that
    // read leaves onboarding, as before reads could be escaped.
    if express == ExpressMode::Require
        && !wizard.express_checked
        && wizard
            .skipped_reads
            .iter()
            .any(|query| matches!(query, DiscoveryQuery::Engine(_)))
    {
        return Err(Error::Cancelled.into());
    }
    if host_pending(wizard) {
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
            if express == ExpressMode::Require {
                return Err(Error::Cancelled.into());
            }
            // Esc cancels the read: the welcome screen offers no Express, and
            // the provider question says why it offers no local NIM.
            wizard.express_checked = true;
            wizard.offer_local_nim(nemoclaw_authoring::LocalNimHost::Unreadable(
                "the GPU check was skipped".into(),
            ));
            return Ok(true);
        };
        wizard.express_checked = true;
        wizard.offer_local_nim(crate::local_nim::assess(&host));
        if express != ExpressMode::Off && check_express(wizard, express, host)? {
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
        if wizard.started {
            discover_before_input(
                wizard,
                &read_target,
                cancel,
                queued_events,
                &mut poll,
                &mut draw,
            )
            .await?;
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
/// own, such as the model catalog. Esc cancels a read and leaves it unread:
/// the screen shows without what the read would have said.
pub(super) async fn discover_before_input(
    wizard: &mut JourneyWizard,
    read: impl AsyncFn(Vec<DiscoveryQuery>, &CancellationToken) -> Result<DiscoveryObservations, Error>,
    cancel: &CancellationToken,
    queued_events: &mut VecDeque<Event>,
    mut poll: impl FnMut() -> io::Result<Option<Event>>,
    mut draw: impl FnMut(&JourneyWizard) -> io::Result<()>,
) -> Result<(), Box<dyn std::error::Error>> {
    loop {
        let queries = target_probe(wizard);
        if queries.is_empty() {
            return Ok(());
        }
        draw(wizard)?;
        let asked = current_question(wizard);
        if !ask_target(
            wizard,
            &read,
            queries.clone(),
            cancel,
            queued_events,
            &mut poll,
        )
        .await?
        {
            wizard.skipped_reads.extend(queries);
            continue;
        }
        if current_question(wizard) == asked {
            return Ok(());
        }
    }
}

/// Ask the target with `read` and keep what it says. `false` means the user
/// escaped while it was being read, which cancels the read.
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

    #[test]
    fn reduced_motion_never_schedules_an_idle_frame() {
        let start = Instant::now();
        let pace = Pace::new(start, true);
        for ms in [0, 33, 100, 10_000] {
            let now = start + Duration::from_millis(ms);
            assert!(!pace.due(now), "due at {ms} ms");
            assert!(pace.until_due(now) >= IDLE_WAIT, "at {ms} ms");
        }
    }

    #[test]
    fn full_motion_draws_about_thirty_frames_a_second() {
        let start = Instant::now();
        let pace = Pace::new(start, false);
        assert!(!pace.due(start));
        assert!(pace.until_due(start) <= FRAME);
        assert!(pace.due(start + FRAME));
    }
}

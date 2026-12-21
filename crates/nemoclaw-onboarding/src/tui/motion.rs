// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Time for the screen. `Motion` follows the questionnaire and the clock, and
//! hands the view a `Scene`: every animated value for one frame. The view is a
//! pure function of the wizard and the scene, so tests draw the settled scene
//! and see exactly what a person sees once each transition ends.
//!
//! Transitions never hold input: keys are handled as they arrive, and any key
//! finishes a transition that is still playing.
//!
//! With reduced motion, set by `REDUCED_MOTION` or `CI`, every frame is the
//! settled scene: nothing moves, so the screen redraws only when what it says
//! changes. Colour is independent and follows `NO_COLOR` alone.

use super::{app::JourneyWizard, prism::Pose};
use std::{
    ffi::OsString,
    time::{Duration, Instant},
};

/// How long a new question's title takes to resolve from Braille noise.
const DECODE: Duration = Duration::from_millis(240);
/// How long the selection marker takes to grow.
const SELECT: Duration = Duration::from_millis(240);
/// How long the celebratory wave takes to run down the completed steps.
pub(super) const WAVE: Duration = Duration::from_millis(350);
/// Radians per second while cruising.
const CRUISE: f32 = 0.85;
/// The extra spin at the peak of an answer's boost, as a multiple of cruise.
const BOOST: f32 = 7.0;
/// The boost's spring stiffness: higher settles sooner.
const SPRING: f32 = 4.5;
/// How fast the answer's lime flash fades, per second.
const FLASH_DECAY: f32 = 5.5;

/// The emblem's resting angle.
const REST_ANGLE: f32 = 0.65;

/// Whether the environment asks for reduced motion.
pub(crate) fn reduced_motion_enabled() -> bool {
    reduced_motion_from(|name| std::env::var_os(name))
}

/// Whether reduced motion is wanted: `REDUCED_MOTION` or `CI` set to anything
/// but empty, `0`, or `false` (in any case) turns it on.
pub(super) fn reduced_motion_from(env: impl Fn(&str) -> Option<OsString>) -> bool {
    ["REDUCED_MOTION", "CI"].into_iter().any(|name| {
        env(name).is_some_and(|value| {
            let value = value.to_string_lossy();
            let value = value.trim();
            !value.is_empty() && value != "0" && !value.eq_ignore_ascii_case("false")
        })
    })
}

/// Every animated value of one frame.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Scene {
    pub pose: Pose,
    /// Seconds driving the wordmark's traveling shimmer; `None` draws the
    /// wordmark at rest.
    pub shimmer: Option<f32>,
    /// 0 when a new question's title is noise, 1 once it reads.
    pub decode: f32,
    /// 0 when choices begin expanding, 1 once every row is visible.
    pub choices_reveal: f32,
    /// Varies the noise from one question to the next.
    pub seed: u32,
    /// 0 when the selection just moved, 1 once its marker settled.
    pub selection: f32,
    /// The celebratory wave's progress down the completed steps.
    pub wave: Option<f32>,
    /// What the target is being asked, while it is.
    pub status: Option<&'static str>,
    /// Whether colour is drawn; `NO_COLOR` turns it off.
    pub color: bool,
}

impl Scene {
    /// The scene once everything has settled, as tests draw it.
    #[cfg(test)]
    pub(super) fn settled() -> Self {
        Self {
            pose: Pose {
                time: 0.0,
                angle: REST_ANGLE,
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
            color: true,
        }
    }
}

/// What the questionnaire shows, as far as transitions care.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
struct Moment {
    started: bool,
    steps: usize,
    question: Option<String>,
    reviewing: bool,
    selection: (usize, bool, bool),
}

/// The clock behind the scene: spin, spring, flash, and transitions.
pub(super) struct Motion {
    origin: Instant,
    last: Instant,
    angle: f32,
    kicked: Option<Instant>,
    decoded: Option<Instant>,
    choices_revealed: Option<Instant>,
    selected: Option<Instant>,
    waved: Option<Instant>,
    seed: u32,
    moment: Option<Moment>,
    status: Option<(&'static str, Instant)>,
    color: bool,
    reduced: bool,
}

impl Motion {
    pub(super) fn new(now: Instant, color: bool) -> Self {
        Self {
            origin: now,
            last: now,
            angle: REST_ANGLE,
            kicked: None,
            decoded: None,
            choices_revealed: None,
            selected: None,
            waved: None,
            seed: 0,
            moment: None,
            status: None,
            color,
            reduced: false,
        }
    }

    /// Draw every frame settled when `reduced` is set.
    pub(super) fn with_reduced_motion(mut self, reduced: bool) -> Self {
        self.reduced = reduced;
        self
    }

    /// Notice what changed on screen since the last frame: an answer kicks
    /// the emblem, a new question decodes, and a moved selection grows.
    pub(super) fn observe(&mut self, wizard: &JourneyWizard, now: Instant) {
        let question = wizard
            .question()
            .ok()
            .flatten()
            .map(|question| question.id().to_owned());
        let moment = Moment {
            started: wizard.started,
            steps: wizard.history.len(),
            reviewing: wizard.reviewing(),
            question,
            selection: (
                wizard.selected,
                wizard.selection_changed,
                wizard.custom_answer,
            ),
        };
        let Some(previous) = self.moment.replace(moment.clone()) else {
            self.decoded = Some(now);
            return;
        };
        let advanced = moment.steps > previous.steps
            || (moment.started && !previous.started)
            || (moment.reviewing && !previous.reviewing);
        if advanced {
            self.kicked = Some(now);
        }
        if (moment.question.clone(), moment.steps, moment.started)
            != (previous.question, previous.steps, previous.started)
        {
            self.decoded = Some(now);
            self.choices_revealed = Some(now);
            self.seed = self.seed.wrapping_add(0x9e37_79b9);
            self.selected = None;
        } else if moment.selection != previous.selection {
            self.selected = Some(now);
        }
    }

    /// Finish every transition still playing: a key never waits for one.
    pub(super) fn skip(&mut self) {
        self.decoded = None;
        self.choices_revealed = None;
        self.selected = None;
    }

    /// Start a fresh expanding reveal (for example when discovery finishes
    /// loading a question's choices).
    pub(super) fn trigger_reveal(&mut self, now: Instant) {
        self.choices_revealed = Some(now);
        self.seed = self.seed.wrapping_add(0x9e37_79b9);
    }

    /// Start the celebratory wave; with reduced motion there is none.
    pub(super) fn celebrate(&mut self, now: Instant) {
        if self.reduced {
            return;
        }
        self.kicked = Some(now);
        self.waved = Some(now);
    }

    /// Record an in-flight discovery read; its inline label stays hidden for
    /// 150 ms so fast local reads never flash across the screen.
    pub(super) fn begin_scan(&mut self, status: &'static str, now: Instant) {
        self.status = Some((status, now));
    }

    /// Clear any active discovery read, returning whether one was active.
    pub(super) fn clear_scan(&mut self) -> bool {
        self.status.take().is_some()
    }

    /// Whether the wave is still running.
    pub(super) fn celebrating(&self, now: Instant) -> bool {
        self.waved
            .is_some_and(|start| now.saturating_duration_since(start) < WAVE)
    }

    /// Advance the clock to `now` and describe the frame.
    pub(super) fn scene(&mut self, now: Instant) -> Scene {
        let status = self.status.and_then(|(text, started)| {
            (now.saturating_duration_since(started) >= Duration::from_millis(150)).then_some(text)
        });
        if self.reduced {
            self.last = now;
            return Scene {
                pose: Pose {
                    time: 0.0,
                    angle: REST_ANGLE,
                    flash: 0.0,
                    scanning: self.status.is_some(),
                },
                shimmer: None,
                decode: 1.0,
                choices_reveal: 1.0,
                seed: self.seed,
                selection: 1.0,
                wave: None,
                status,
                color: self.color,
            };
        }
        let since =
            |start: Option<Instant>| start.map(|start| now.saturating_duration_since(start));
        let boost = since(self.kicked).map_or(0.0, |elapsed| {
            let t = elapsed.as_secs_f32() * SPRING;
            (1.0 + t) * (-t).exp()
        });
        let flash =
            since(self.kicked).map_or(0.0, |elapsed| (-elapsed.as_secs_f32() * FLASH_DECAY).exp());
        let step = now
            .saturating_duration_since(self.last)
            .as_secs_f32()
            .min(0.25);
        self.last = now;
        self.angle = (self.angle + step * CRUISE * (1.0 + BOOST * boost))
            .rem_euclid(std::f32::consts::TAU * 4.0);
        let progress = |start: Option<Instant>, length: Duration| {
            since(start).map_or(1.0, |elapsed| {
                (elapsed.as_secs_f32() / length.as_secs_f32()).min(1.0)
            })
        };
        let time = now.saturating_duration_since(self.origin).as_secs_f32();
        Scene {
            pose: Pose {
                time,
                angle: self.angle,
                flash: if self.color { flash } else { 0.0 },
                scanning: self.status.is_some(),
            },
            shimmer: Some(time),
            decode: progress(self.decoded, DECODE),
            choices_reveal: progress(self.choices_revealed, DECODE),
            seed: self.seed,
            selection: progress(self.selected, SELECT),
            wave: since(self.waved)
                .filter(|elapsed| *elapsed < WAVE)
                .map(|elapsed| elapsed.as_secs_f32() / WAVE.as_secs_f32()),
            status,
            color: self.color,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_answer_spins_the_emblem_faster_then_it_settles_back_to_cruise() {
        let start = Instant::now();
        let mut motion = Motion::new(start, true);
        let at = |ms| start + Duration::from_millis(ms);
        let cruise = {
            let before = motion.scene(at(0)).pose.angle;
            motion.scene(at(100)).pose.angle - before
        };
        motion.celebrate(at(100));
        let boosted = {
            let before = motion.scene(at(100)).pose.angle;
            motion.scene(at(200)).pose.angle - before
        };
        assert!(boosted > cruise * 3.0, "{boosted} vs {cruise}");
        assert!(motion.scene(at(150)).pose.flash > 0.5);
        motion.scene(at(3000));
        let settled = {
            let before = motion.scene(at(3000)).pose.angle;
            motion.scene(at(3100)).pose.angle - before
        };
        assert!(
            (settled - cruise).abs() < cruise * 0.1,
            "{settled} vs {cruise}"
        );
        assert!(motion.scene(at(3100)).pose.flash < 0.01);
    }

    #[test]
    fn the_wave_ends_and_a_key_finishes_a_transition() {
        let start = Instant::now();
        let mut motion = Motion::new(start, true);
        motion.decoded = Some(start);
        assert!(motion.scene(start).decode < 1.0);
        motion.skip();
        assert_eq!(motion.scene(start).decode, 1.0);
        motion.celebrate(start);
        assert!(motion.celebrating(start + WAVE / 2));
        assert!(!motion.celebrating(start + WAVE));
        assert_eq!(motion.scene(start + WAVE).wave, None);
    }

    fn env<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<OsString> + 'a {
        move |name| {
            pairs
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| OsString::from(value))
        }
    }

    #[test]
    fn reduced_motion_follows_reduced_motion_and_ci() {
        assert!(reduced_motion_from(env(&[("REDUCED_MOTION", "1")])));
        assert!(reduced_motion_from(env(&[("REDUCED_MOTION", "yes")])));
        assert!(!reduced_motion_from(env(&[("REDUCED_MOTION", "0")])));
        assert!(!reduced_motion_from(env(&[("REDUCED_MOTION", "false")])));
        assert!(!reduced_motion_from(env(&[("REDUCED_MOTION", "FALSE")])));
        assert!(!reduced_motion_from(env(&[("REDUCED_MOTION", "")])));
        assert!(reduced_motion_from(env(&[("CI", "true")])));
        assert!(reduced_motion_from(env(&[("CI", "1")])));
        assert!(!reduced_motion_from(env(&[("CI", "false")])));
        assert!(!reduced_motion_from(env(&[("CI", "0")])));
        assert!(!reduced_motion_from(env(&[])));
        assert!(reduced_motion_from(env(&[
            ("REDUCED_MOTION", "0"),
            ("CI", "true")
        ])));
        // `NO_COLOR` is about colour, not motion.
        assert!(!reduced_motion_from(env(&[("NO_COLOR", "1")])));
    }

    #[test]
    fn reduced_motion_draws_every_frame_settled() {
        let start = Instant::now();
        let mut motion = Motion::new(start, true).with_reduced_motion(true);
        let at = |ms| start + Duration::from_millis(ms);
        let wizard_free_settled = Scene::settled();
        for ms in [0, 16, 100, 500, 2000] {
            let scene = motion.scene(at(ms));
            assert_eq!(scene, wizard_free_settled, "at {ms} ms");
        }
        motion.decoded = Some(at(2000));
        motion.choices_revealed = Some(at(2000));
        motion.selected = Some(at(2000));
        motion.kicked = Some(at(2000));
        let scene = motion.scene(at(2001));
        assert_eq!(scene, wizard_free_settled);
        assert!(scene.color, "reduced motion keeps colour");
    }

    #[test]
    fn reduced_motion_saves_without_a_wave() {
        let start = Instant::now();
        let mut motion = Motion::new(start, true).with_reduced_motion(true);
        motion.celebrate(start);
        assert!(!motion.celebrating(start));
        let scene = motion.scene(start);
        assert_eq!(scene.wave, None);
        assert_eq!(scene.pose.flash, 0.0);
    }

    #[test]
    fn reduced_motion_changes_the_scene_only_when_the_status_shows() {
        let start = Instant::now();
        let mut motion = Motion::new(start, true).with_reduced_motion(true);
        let at = |ms| start + Duration::from_millis(ms);
        motion.begin_scan("Reading this machine…", start);
        let hidden = motion.scene(at(0));
        assert_eq!(hidden.status, None);
        assert_eq!(motion.scene(at(100)), hidden);
        let shown = motion.scene(at(150));
        assert_eq!(shown.status, Some("Reading this machine…"));
        assert_eq!(motion.scene(at(1000)), shown);
        assert_eq!(motion.scene(at(5000)), shown);
    }

    #[test]
    fn without_colour_the_answer_does_not_flash() {
        let start = Instant::now();
        let mut motion = Motion::new(start, false);
        motion.celebrate(start);
        assert_eq!(motion.scene(start).pose.flash, 0.0);
    }
}

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Terminal frontend over the single sparse journey resolver.

mod app;
mod choices;
mod hero;
mod labels;
mod logo;
mod motion;
mod prism;
mod rail;
mod receipt;
mod saved;
mod select;
mod summary;
mod terminal;
#[cfg(test)]
mod tests;
mod view;

#[cfg(test)]
pub(crate) use app::JourneyWizard;
pub use select::{SelectOption, SelectOutcome, select_inline};
pub(crate) use terminal::color_enabled;
pub(crate) use terminal::{Notes, run};

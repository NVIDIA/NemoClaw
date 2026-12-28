// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Discovery integration tests, linked into one binary so the crate links once.

#[cfg(feature = "client")]
#[path = "../../test-support/http.rs"]
mod transport;

#[cfg(feature = "client")]
#[path = "facts.rs"]
mod facts;
#[cfg(feature = "client")]
#[path = "inference.rs"]
mod inference;
#[path = "observations.rs"]
mod observations;
#[cfg(feature = "client")]
#[path = "observe.rs"]
mod observe;

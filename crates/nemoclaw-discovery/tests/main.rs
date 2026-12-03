// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Discovery integration tests, linked into one binary so the crate links once.

#[cfg(unix)]
#[path = "../../test-support/docker_engine.rs"]
mod docker_engine;
#[path = "../../test-support/http.rs"]
mod transport;

#[path = "facts.rs"]
mod facts;
#[path = "gateway_files.rs"]
mod gateway_files;
#[path = "inference.rs"]
mod inference;
#[path = "observations.rs"]
mod observations;
#[path = "observe.rs"]
mod observe;

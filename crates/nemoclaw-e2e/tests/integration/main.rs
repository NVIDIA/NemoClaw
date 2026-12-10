// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Integration tests: the SDK, the CLI, and a bundle's OpenTofu and providers
//! against local fixtures, without Docker workloads, a cluster, or inference.
//!
//! - `hcl/` holds the `tofu test` scenarios, the main format; `tofu_test/`
//!   is their runner, the `hcl_integration` module.
//! - `rust/` holds the Rust tests for what `tofu test` cannot
//!   express: provider errors and the SDK's recovery from them, saved state
//!   and intent, export, interrupted operations, and CLI output.
//! - The other files are offline checks of the fixtures and clients these
//!   tests use, and run with the unit tests.
//!
//! Module paths keep each file's module name, so test names do not depend on
//! the directory. Shared helpers are declared once here.

#[path = "agent_compatibility.rs"]
mod agent_compatibility;
#[cfg(unix)]
#[path = "rust/container_service.rs"]
mod container_service;
#[path = "rust/definition_file.rs"]
mod definition_file;
#[path = "rust/deployment.rs"]
mod deployment;
#[path = "rust/discovery.rs"]
mod discovery;
#[path = "../../../test-support/docker_engine.rs"]
mod docker_engine;
#[path = "docker_fixture.rs"]
mod docker_fixture;
#[path = "rust/export_observations.rs"]
mod export_observations;
#[path = "rust/fabric_deployment.rs"]
mod fabric_deployment;
// Scenarios with a managed gateway name the Docker alias of the Unix fixture
// engine socket, so they run only on Unix; the runner skips them elsewhere.
#[path = "tofu_test/mod.rs"]
mod hcl_integration;
#[cfg(unix)]
#[path = "rust/helm_recovery.rs"]
mod helm_recovery;
#[cfg(unix)]
#[path = "../../../test-support/kube_api.rs"]
mod kube_api;
#[path = "rust/multi_agent.rs"]
mod multi_agent;
#[path = "openshell_contract_fixtures.rs"]
mod openshell_contract_fixtures;
#[path = "rust/remote_service.rs"]
mod remote_service;
#[path = "rust/signed_bundle.rs"]
mod signed_bundle;
// The bundled OpenShell CLI runs on Linux and on Apple silicon.
#[cfg(any(target_os = "linux", all(target_os = "macos", target_arch = "aarch64")))]
#[path = "tls.rs"]
mod tls;
#[path = "../../../test-support/http.rs"]
mod transport;
#[path = "web_search.rs"]
mod web_search;

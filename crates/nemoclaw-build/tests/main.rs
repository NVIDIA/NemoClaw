// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Build tool integration tests, linked into one binary.
//! Each file is a module; shared helpers are declared once here.

#[path = "artifacts.rs"]
mod artifacts;
#[path = "bake.rs"]
mod bake;
#[cfg(unix)]
mod brev;
#[path = "builder_dependencies.rs"]
mod builder_dependencies;
#[path = "catalog_sources.rs"]
mod catalog_sources;
#[cfg(unix)]
mod changes;
#[path = "ci.rs"]
mod ci;
#[cfg(unix)]
mod ci_lifecycle;
#[cfg(unix)]
mod dependency_sources;
mod diagnostics;
#[path = "docs.rs"]
mod docs;
#[path = "fabric_cache.rs"]
mod fabric_cache;
#[cfg(feature = "sdk")]
#[path = "fern.rs"]
mod fern;
mod glibc;
#[path = "hcl_cases.rs"]
mod hcl_cases;
#[cfg(feature = "sdk")]
#[path = "image_metadata.rs"]
mod image_metadata;
#[path = "images.rs"]
mod images;
#[cfg(unix)]
mod pinned_rust_toolchain;
mod protoc_environment;
#[path = "provider_dependencies.rs"]
mod provider_dependencies;
#[path = "qualify.rs"]
mod qualify;
#[path = "registry_metadata.rs"]
mod registry_metadata;
#[path = "release_assessment.rs"]
mod release_assessment;
// GNU tar, zip, and sha256sum, as on the release runner.
#[cfg(unix)]
mod macos_signatures;
#[cfg(all(target_os = "linux", feature = "sdk"))]
mod release_bundles;
#[cfg(unix)]
mod release_gate;
#[path = "release_notes.rs"]
mod release_notes;
#[path = "release_pins.rs"]
mod release_pins;
#[cfg(all(unix, feature = "sdk"))]
#[path = "release_preflight.rs"]
mod release_preflight;
#[cfg(all(unix, feature = "sdk"))]
#[path = "release_staging.rs"]
mod release_staging;
#[path = "schema.rs"]
mod schema;
#[cfg(target_os = "linux")]
mod setup_rust;
mod workflows;

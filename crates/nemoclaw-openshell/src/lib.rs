// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! OpenShell rules shared by the SDK compiler and the providers: gateway
//! connections and capabilities, compute drivers, and object lifecycles.

pub mod api;
mod capabilities;
mod connection;
pub mod credential_metadata;
mod driver;
pub mod fields;
mod inputs;
mod lifecycle;
mod names;
mod observation;
pub mod pairs;
pub mod policy;
pub mod profile;
pub mod runtime;
mod wait;

pub use capabilities::{GatewayCapabilities, OPENSHELL_VERSION};
pub use connection::{
    Connection, IdentityFiles, RejectableOperation, TlsFiles, capabilities, client, health,
    remote_error, remote_rejection, request, tls_failure,
};
pub use driver::ComputeDriver;
pub use inputs::{
    GATEWAY_FIELDS, GATEWAY_TYPE, INFERENCE_SERVER_TYPE, export, flatten, gateway_reference,
    references, structured_inputs, without_gateway,
};
pub use lifecycle::{
    INSTALLATION_TYPES, OpenShellLifecycle, PROVIDER_TYPE, RESOURCE_TYPES, installation_type,
    object_kind, openshell_lifecycle, ref_type, registration_name, resource_type, type_name,
};
pub use names::{NAME_PATTERN, valid_name};
pub use observation::GatewayObservation;
pub use wait::observe_with_wait;

/// The providers OpenShell attaches to one sandbox: `MAX_PROVIDERS` in
/// `crates/openshell-server/src/grpc/mod.rs:152` at the pinned OpenShell
/// revision 5d25211. OpenShell refuses a sandbox with more; recheck the value
/// when the pin changes.
pub const SANDBOX_PROVIDERS: usize = 32;

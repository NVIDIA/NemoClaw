// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Shared OpenShell resource field and attribute names used by both the SDK
//! compiler and the `openshell` provider.

// Common identity, metadata, and lifecycle fields shared across OpenShell resources.
pub const ID: &str = "id";
pub const NAME: &str = "name";
pub const WORKSPACE: &str = "workspace";
pub const OWNER: &str = "owner";
pub const GENERATION: &str = "generation";
pub const POLICY_AUTHORITY: &str = "policy_authority";
pub const REGISTRATION: &str = "registration";
pub const GATEWAY: &str = "gateway";

// Shared provider (API and inference) fields.
pub const CREDENTIAL_ENV: &str = "credential_env";
pub const CREDENTIAL_SOURCE: &str = "credential_source";
pub const CREDENTIAL_DIGEST: &str = "credential_digest";
pub const BINARIES: &str = "binaries";
pub const BINARIES_JSON: &str = "binaries_json";
pub const SANDBOX_ENV: &str = "sandbox_env";

/// Fields specific to `openshell_api`.
pub mod api {
    pub const ENDPOINTS: &str = "endpoints";
    pub const ENDPOINTS_JSON: &str = "endpoints_json";
    pub const AUTH_STYLE: &str = "auth_style";
    pub const HEADER_NAME: &str = "header_name";
    pub const PATH_TEMPLATE: &str = "path_template";
    pub const MCP: &str = "mcp";
    pub const REST: &str = "rest";
    pub use crate::api::{MCP_POLICY, REST_POLICY};
}

/// Fields specific to `openshell_inference`.
pub mod inference {
    pub const API: &str = "api";
    pub const ENDPOINT: &str = "endpoint";
    pub const SERVER: &str = "server";
    pub const CLUSTER_SOURCE: &str = "cluster_source";
}

/// Fields of the `openshell_gateway` ref object and gateway data source connection.
pub mod gateway {
    pub const ENDPOINT: &str = "endpoint";
    pub const CREDENTIAL_ENV: &str = "credential_env";
    pub const TLS_CA_ENV: &str = "tls_ca_env";
    pub const TLS_CERTIFICATE_ENV: &str = "tls_certificate_env";
    pub const TLS_KEY_ENV: &str = "tls_key_env";
    pub const KUBERNETES: &str = "kubernetes";
}

/// Fields specific to `openshell_sandbox`.
pub mod sandbox {
    pub const IMAGE: &str = "image";
    pub const LAUNCH_JSON: &str = "launch_json";
    pub const POLICY: &str = "policy";
    pub const POLICY_JSON: &str = "policy_json";
    pub const POLICY_HASH: &str = "policy_hash";
    pub const POLICY_PROVENANCE: &str = "policy_provenance";
    pub const EXITED: &str = "exited";
    pub const PROVIDERS: &str = "providers";
    pub const PROVIDER_NAMES_JSON: &str = "provider_names_json";
    pub const DRIVER_CONFIG: &str = "driver_config";
    pub const DRIVER_CONFIG_JSON: &str = "driver_config_json";
    pub const GPU_COUNT: &str = "gpu_count";
    pub const CPU: &str = "cpu";
    pub const MEMORY: &str = "memory";
    pub const SERVICE: &str = "service";
    pub const SERVICES_JSON: &str = "services_json";
    pub const SERVICE_URLS: &str = "service_urls";
    pub const SERVICE_URLS_JSON: &str = "service_urls_json";

    /// Fields of each `openshell_sandbox` `service` entry.
    pub mod service {
        pub const NAME: &str = "name";
        pub const TARGET_PORT: &str = "target_port";
        pub const AUTHORIZATION_MODE: &str = "authorization_mode";
    }
}

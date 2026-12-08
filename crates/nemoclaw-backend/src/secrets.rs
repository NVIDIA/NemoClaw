// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use crate::ObservationError;
use nemoclaw_runtime::config::ConfigError;

/// Pattern for an environment variable name in configuration references.
pub const ENV_VAR_PATTERN: &str = r"^[A-Z_][A-Z0-9_]{0,127}$";

/// Environment variable name reserved for managed Kubernetes deployment state.
pub const RESERVED_KUBERNETES_STATE_ENV: &str = "NEMOCLAW_KUBERNETES_STATE";

/// Environment variable prefixes reserved for managed Kubernetes runtime controls.
pub const RESERVED_SECRET_ENV_PREFIXES: [&str; 4] = [
    "NEMOCLAW_MANAGED_K8S_",
    "HELM_",
    "KUBE_",
    "KUBERNETES_SERVICE_",
];

/// Validate a secret reference environment variable name against the same rules
/// as the configuration schema's `SecretRef`.
pub fn validate_secret_reference(reference: &str) -> Result<(), ConfigError> {
    let first_ok = reference
        .as_bytes()
        .first()
        .is_some_and(|&b| b.is_ascii_uppercase() || b == b'_');
    let valid_env = first_ok
        && reference.len() <= 128
        && reference
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_');
    let reserved = reference == RESERVED_KUBERNETES_STATE_ENV
        || RESERVED_SECRET_ENV_PREFIXES
            .iter()
            .any(|prefix| reference.starts_with(prefix));
    if valid_env && !reserved {
        Ok(())
    } else {
        Err(ConfigError::new(
            "secret reference must name a valid environment variable that does not shadow managed Kubernetes runtime controls",
        ))
    }
}

pub trait Secrets: Send + Sync {
    fn resolve(&self, reference: &str) -> Result<String, ObservationError>;
}
pub struct EnvironmentSecrets;
impl Secrets for EnvironmentSecrets {
    fn resolve(&self, reference: &str) -> Result<String, ObservationError> {
        std::env::var(reference)
            .ok()
            .filter(|v| !v.is_empty())
            .ok_or(ObservationError::Authentication)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_references_accept_uppercase_env_names_and_reject_reserved_controls() {
        let max_len = "A".repeat(128);
        for valid in ["API_KEY", "_TOKEN_1", "A", max_len.as_str()] {
            assert!(validate_secret_reference(valid).is_ok(), "{valid}");
        }
        let too_long = "A".repeat(129);
        for invalid in [
            "",
            "1ABC",
            "api_key",
            "API-KEY",
            "not a credential name",
            too_long.as_str(),
            "NEMOCLAW_KUBERNETES_STATE",
            "NEMOCLAW_MANAGED_K8S_TOKEN",
            "HELM_DRIVER",
            "KUBE_TOKEN",
            "KUBERNETES_SERVICE_HOST",
        ] {
            assert!(validate_secret_reference(invalid).is_err(), "{invalid}");
        }
    }
}

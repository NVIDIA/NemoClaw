// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use crate::ObservationError;
use nemoclaw_runtime::config::ConfigError;
use std::io::Read as _;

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
        resolve_env_or_file(reference, |name| std::env::var(name).ok())
    }
}

/// Largest credential file `NAME_FILE` may name.
const MAX_SECRET_FILE_BYTES: u64 = 64 * 1024;

/// `NAME` when set and nonempty, else the contents of the file `NAME_FILE`
/// names without trailing line breaks. Errors never carry the path or contents.
fn resolve_env_or_file(
    reference: &str,
    lookup: impl Fn(&str) -> Option<String>,
) -> Result<String, ObservationError> {
    if let Some(value) = lookup(reference).filter(|value| !value.is_empty()) {
        return Ok(value);
    }
    let path = lookup(&format!("{reference}_FILE"))
        .filter(|path| !reference.is_empty() && !path.is_empty())
        .ok_or(ObservationError::Authentication)?;
    let mut text = String::new();
    std::fs::File::open(path)
        .and_then(|file| {
            file.take(MAX_SECRET_FILE_BYTES + 1)
                .read_to_string(&mut text)
        })
        .map_err(|_| ObservationError::Authentication)?;
    let value = text.trim_end_matches(['\r', '\n']);
    if text.len() as u64 > MAX_SECRET_FILE_BYTES || value.is_empty() {
        return Err(ObservationError::Authentication);
    }
    Ok(value.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resolve(reference: &str, entries: &[(&str, &str)]) -> Result<String, ObservationError> {
        resolve_env_or_file(reference, |name| {
            entries
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| (*value).to_owned())
        })
    }

    #[test]
    fn credentials_resolve_from_name_before_name_file() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("token");
        std::fs::write(&file, "  from-file \r\n\n").unwrap();
        let path = file.to_str().unwrap();

        assert_eq!(
            resolve(
                "API_KEY",
                &[("API_KEY", "from-env"), ("API_KEY_FILE", path)]
            )
            .unwrap(),
            "from-env"
        );
        for entries in [
            &[("API_KEY_FILE", path)][..],
            &[("API_KEY", ""), ("API_KEY_FILE", path)],
        ] {
            assert_eq!(resolve("API_KEY", entries).unwrap(), "  from-file ");
        }
        assert_eq!(
            resolve("", &[("_FILE", path)]),
            Err(ObservationError::Authentication)
        );
    }

    #[test]
    fn unreadable_credential_files_fail_without_their_path() {
        let directory = tempfile::tempdir().unwrap();
        let missing = directory.path().join("does-not-exist");
        let empty = directory.path().join("empty");
        let binary = directory.path().join("binary");
        let oversize = directory.path().join("oversize");
        std::fs::write(&empty, "\r\n\n").unwrap();
        std::fs::write(&binary, [0xff, 0xfe, 0xfd]).unwrap();
        std::fs::write(&oversize, vec![b'a'; MAX_SECRET_FILE_BYTES as usize + 1]).unwrap();

        for file in [missing, empty, binary, oversize] {
            let error =
                resolve("API_KEY", &[("API_KEY_FILE", file.to_str().unwrap())]).unwrap_err();
            assert_eq!(error, ObservationError::Authentication);
            assert!(!error.to_string().contains(file.to_str().unwrap()));
        }
    }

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

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use crate::ObservationError;
use nemoclaw_runtime::config::ConfigError;
use std::io::Read as _;

/// Upper bound on the size of a credential file referenced by `NAME_FILE`.
/// Keeps malformed mounts or special files from exhausting memory.
const MAX_SECRET_FILE_BYTES: usize = 64 * 1024;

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

/// Resolve a credential reference from `reference` when set and nonempty, or
/// fall back to reading the file path in `{reference}_FILE` (trimming trailing
/// ASCII line breaks). Direct `reference` always takes precedence over
/// `{reference}_FILE`. Never includes paths or secret bytes in errors.
pub fn resolve_env_or_file(
    reference: &str,
    lookup: impl Fn(&str) -> Option<String>,
) -> Result<String, ObservationError> {
    if reference.is_empty() {
        return Err(ObservationError::Authentication);
    }
    if let Some(value) = lookup(reference).filter(|v| !v.is_empty()) {
        return Ok(value);
    }
    let file_var = format!("{reference}_FILE");
    let path = lookup(&file_var)
        .filter(|v| !v.is_empty())
        .ok_or(ObservationError::Authentication)?;
    let file = std::fs::File::open(path).map_err(|_| ObservationError::Authentication)?;
    let mut bytes = Vec::new();
    file.take(MAX_SECRET_FILE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ObservationError::Authentication)?;
    if bytes.len() > MAX_SECRET_FILE_BYTES {
        return Err(ObservationError::Authentication);
    }
    let text = String::from_utf8(bytes).map_err(|_| ObservationError::Authentication)?;
    let value = text.trim_end_matches(['\r', '\n']);
    if value.is_empty() {
        return Err(ObservationError::Authentication);
    }
    Ok(value.to_owned())
}

pub struct EnvironmentSecrets;
impl Secrets for EnvironmentSecrets {
    fn resolve(&self, reference: &str) -> Result<String, ObservationError> {
        resolve_env_or_file(reference, |name| std::env::var(name).ok())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn env_map(entries: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> + use<> {
        let map: BTreeMap<String, String> = entries
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        move |name| map.get(name).cloned()
    }

    struct TempDir(std::path::PathBuf);
    impl TempDir {
        fn new() -> Self {
            let mut id = [0u8; 8];
            getrandom::fill(&mut id).unwrap();
            let suffix: String = id.iter().map(|b| format!("{b:02x}")).collect();
            let path = std::env::temp_dir().join(format!("nemoclaw-secrets-test-{suffix}"));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
        fn path(&self) -> &std::path::Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn direct_variable_takes_precedence_over_file_variable() {
        let dir = TempDir::new();
        let file = dir.path().join("token");
        std::fs::write(&file, "from-file\n").unwrap();
        let lookup = env_map(&[
            ("API_KEY", "from-env"),
            ("API_KEY_FILE", file.to_str().unwrap()),
        ]);
        assert_eq!(resolve_env_or_file("API_KEY", lookup).unwrap(), "from-env");
    }

    #[test]
    fn reads_file_variable_when_direct_variable_is_unset_or_empty() {
        let dir = TempDir::new();
        let file = dir.path().join("secret");
        std::fs::write(&file, "  secret-value \r\n\n").unwrap();
        let path = file.to_str().unwrap();

        assert_eq!(
            resolve_env_or_file("API_KEY", env_map(&[("API_KEY_FILE", path)])).unwrap(),
            "  secret-value "
        );
        assert_eq!(
            resolve_env_or_file(
                "API_KEY",
                env_map(&[("API_KEY", ""), ("API_KEY_FILE", path)])
            )
            .unwrap(),
            "  secret-value "
        );
    }

    #[test]
    fn rejects_missing_empty_invalid_utf8_and_oversize_secret_files_without_leaking_details() {
        let dir = TempDir::new();

        let missing = dir.path().join("does-not-exist");
        let err = resolve_env_or_file(
            "API_KEY",
            env_map(&[("API_KEY_FILE", missing.to_str().unwrap())]),
        )
        .unwrap_err();
        assert_eq!(err, ObservationError::Authentication);
        assert!(!err.to_string().contains("does-not-exist"));

        let empty = dir.path().join("empty");
        std::fs::write(&empty, "\r\n\n").unwrap();
        assert_eq!(
            resolve_env_or_file(
                "API_KEY",
                env_map(&[("API_KEY_FILE", empty.to_str().unwrap())])
            ),
            Err(ObservationError::Authentication)
        );

        let non_utf8 = dir.path().join("non-utf8");
        std::fs::write(&non_utf8, [0xff, 0xfe, 0xfd]).unwrap();
        assert_eq!(
            resolve_env_or_file(
                "API_KEY",
                env_map(&[("API_KEY_FILE", non_utf8.to_str().unwrap())])
            ),
            Err(ObservationError::Authentication)
        );

        let oversize = dir.path().join("oversize");
        std::fs::write(&oversize, vec![b'a'; MAX_SECRET_FILE_BYTES + 1]).unwrap();
        assert_eq!(
            resolve_env_or_file(
                "API_KEY",
                env_map(&[("API_KEY_FILE", oversize.to_str().unwrap())])
            ),
            Err(ObservationError::Authentication)
        );
    }

    #[test]
    fn empty_reference_never_probes_bare_file_variable() {
        let dir = TempDir::new();
        let file = dir.path().join("secret");
        std::fs::write(&file, "should-not-read\n").unwrap();
        assert_eq!(
            resolve_env_or_file("", env_map(&[("_FILE", file.to_str().unwrap())])),
            Err(ObservationError::Authentication)
        );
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

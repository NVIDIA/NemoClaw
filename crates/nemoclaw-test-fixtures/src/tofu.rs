// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Owned OpenTofu workspaces for explicitly selected test executables.

use crate::Bundle;
use std::{
    ffi::OsStr,
    fs,
    path::{Path, PathBuf},
    process::Command,
};
use tempfile::TempDir;

/// Where Unix sockets are missing, fake engines are reached over SSH. Windows
/// resolves a bare program name in the launching executable's directory
/// before `PATH`, so providers copied here run the relay as `ssh`.
fn install_ssh_relay(directory: &Path) {
    if cfg!(not(unix)) {
        fs::copy(
            crate::fixture_executable("nemoclaw-fixture-ssh"),
            directory.join(crate::executable("ssh")),
        )
        .unwrap();
    }
}

/// Stage a provider executable in a workspace. Unix links to it instead of
/// copying: a Linux debug provider is about 150 MB, every contract test stages
/// one, and macOS verifies each new copy before its first launch. Windows
/// copies, so the provider finds the relay beside it.
fn stage(executable: &Path, staged: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(std::path::absolute(executable).unwrap(), staged).unwrap();
    #[cfg(not(unix))]
    fs::copy(executable, staged).unwrap();
}

/// A provider's address: `nvidia.github.io/nemoclaw/NAME`, or
/// `registry.opentofu.org/NAME` when `name` names a namespace, such as
/// `kreuzwerker/docker`.
pub(crate) fn provider_address(name: &str) -> String {
    if name.contains('/') {
        format!("registry.opentofu.org/{name}")
    } else {
        format!("nvidia.github.io/nemoclaw/{name}")
    }
}

pub struct TofuWorkspace {
    directory: TempDir,
    tofu: PathBuf,
}

impl TofuWorkspace {
    /// A workspace whose OpenTofu and NVIDIA providers are the bundle's, so
    /// compiled graphs find every provider they require.
    pub fn new(bundle: &Bundle) -> Self {
        Self::bundled(bundle, None)
    }

    /// A workspace like [`Self::new`] that also serves a test fixture
    /// provider, `fixture`, as `nvidia.github.io/nemoclaw/nemoclaw`.
    pub fn with_fixture(bundle: &Bundle, fixture: impl AsRef<Path>) -> Self {
        Self::bundled(bundle, Some(fixture.as_ref()))
    }

    fn bundled(bundle: &Bundle, fixture: Option<&Path>) -> Self {
        let providers = [
            ("openshell", bundle.provider("openshell")),
            ("fabric", bundle.provider("fabric")),
            ("vllm", bundle.provider("vllm")),
            ("ollama", bundle.provider("ollama")),
            ("host", bundle.provider("host")),
        ];
        let mut providers: Vec<(&str, &Path)> = providers
            .iter()
            .map(|(name, path)| (*name, path.as_path()))
            .collect();
        if let Some(fixture) = fixture {
            providers.push(("nemoclaw", fixture));
        }
        Self::with_providers(bundle.test_engine(), &providers)
    }

    /// A workspace whose OpenTofu uses only the given `(name, executable)`
    /// providers: `nvidia.github.io/nemoclaw/NAME`, or
    /// `registry.opentofu.org/NAME` when `name` names a namespace, such as
    /// `kreuzwerker/docker`.
    pub fn with_providers(tofu: impl AsRef<Path>, providers: &[(&str, &Path)]) -> Self {
        let directory = tempfile::tempdir().unwrap();
        for (name, executable) in providers {
            let kind = name.rsplit('/').next().unwrap();
            stage(
                executable,
                &directory
                    .path()
                    .join(crate::executable(&format!("terraform-provider-{kind}"))),
            );
        }
        if !providers.is_empty() {
            install_ssh_relay(directory.path());
        }
        let path = serde_json::to_string(directory.path()).unwrap();
        let overrides = providers
            .iter()
            .map(|(name, _)| format!("\"{}\" = {path}", provider_address(name)))
            .collect::<Vec<_>>()
            .join(" ");
        fs::write(
            directory.path().join("tofu.rc"),
            format!("provider_installation {{ dev_overrides {{ {overrides} }} direct {{}} }}"),
        )
        .unwrap();
        Self {
            directory,
            tofu: tofu.as_ref().to_owned(),
        }
    }

    pub fn path(&self) -> &Path {
        self.directory.path()
    }

    pub fn command(&self) -> Command {
        let mut command = Command::new(&self.tofu);
        command
            .current_dir(self.path())
            .env("TF_CLI_CONFIG_FILE", self.path().join("tofu.rc"))
            .env("TF_IN_AUTOMATION", "1")
            .env("CHECKPOINT_DISABLE", "1");
        command
    }

    /// Copy an authored module directory, its `tests` included, into the
    /// workspace.
    pub fn copy(&self, module: impl AsRef<Path>) {
        fn copy(from: &Path, to: &Path) {
            fs::create_dir_all(to).unwrap();
            for entry in fs::read_dir(from).unwrap() {
                let entry = entry.unwrap();
                let target = to.join(entry.file_name());
                if entry.file_type().unwrap().is_dir() {
                    copy(&entry.path(), &target);
                } else {
                    fs::copy(entry.path(), target).unwrap();
                }
            }
        }
        copy(module.as_ref(), self.path());
    }

    /// The workspace's native test files, such as `tests/lifecycle.tftest.hcl`.
    #[must_use]
    pub fn test_files(&self) -> Vec<String> {
        let mut files: Vec<String> = fs::read_dir(self.path().join("tests"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tftest.hcl"))
            .map(|name| format!("tests/{name}"))
            .collect();
        files.sort();
        assert!(!files.is_empty(), "{} has no tests", self.path().display());
        files
    }

    /// Run each native test file in turn with `environment`, and return
    /// OpenTofu's outputs.
    pub fn test_all<K: AsRef<OsStr>, V: AsRef<OsStr>>(
        &self,
        environment: &[(K, V)],
    ) -> Vec<String> {
        self.test_files()
            .iter()
            .map(|file| self.test(file, environment))
            .collect()
    }

    /// Run one native test file with `tofu test` and `environment`, and
    /// return OpenTofu's output. Panics with that output unless every run
    /// passed and the file's state was destroyed.
    pub fn test<K: AsRef<OsStr>, V: AsRef<OsStr>>(
        &self,
        file: &str,
        environment: &[(K, V)],
    ) -> String {
        let output = self
            .command()
            .args(["test", "-no-color", &format!("-filter={file}")])
            .envs(environment.iter().map(|(name, value)| (name, value)))
            .output()
            .unwrap();
        let text = format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(output.status.success(), "tofu test {file}\n{text}");
        text
    }
}

/// The text of every file under `directory`: a contract binary's Rust
/// tests, authored modules, and generated fixtures, for its coverage test.
/// The binary's own `main.rs` is left out: it holds the coverage test, whose
/// type names and comments would otherwise count as tests of those types.
/// Escaped quotes are unescaped, so HCL and JSON in Rust strings read as
/// written.
#[must_use]
pub fn contract_sources(directory: impl AsRef<Path>) -> String {
    fn read(directory: &Path, top: bool, sources: &mut String) {
        for entry in fs::read_dir(directory).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                read(&path, false, sources);
            } else if !(top && path.file_name().is_some_and(|name| name == "main.rs")) {
                *sources += &fs::read_to_string(&path).unwrap_or_default();
            }
        }
    }
    let mut sources = String::new();
    read(directory.as_ref(), true, &mut sources);
    sources.replace("\\\"", "\"")
}

/// Whether `sources` declare a block of the type `kind`, as a configuration
/// does: `data "kind" "name"` in HCL, or a `"kind":` key in JSON. A bare
/// substring would let `openshell_gateway` match inside
/// `openshell_gateway_storage`, and a value such as a reference's
/// `type = "fabric_harness"` declares nothing.
#[must_use]
pub fn declares(sources: &str, kind: &str) -> bool {
    sources.contains(&format!("\"{kind}\" \"")) || sources.contains(&format!("\"{kind}\":"))
}

#[cfg(test)]
mod coverage_tests {
    use super::*;

    #[test]
    fn a_type_counts_only_where_a_test_outside_main_rs_declares_it() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        fs::write(root.join("main.rs"), r#"data "example_agent" "x" {}"#).unwrap();
        fs::create_dir_all(root.join("hcl/storage")).unwrap();
        fs::write(
            root.join("hcl/storage/main.tf"),
            "resource \"example_gateway_storage\" \"kept\" {}\nref = { type = \"example_ref\" }\n",
        )
        .unwrap();
        fs::write(
            root.join("failures.rs"),
            r#"let graph = json!({"data": {"example_capacity": {}}}); let hcl = "resource \"example_sandbox\" \"x\" {}";"#,
        )
        .unwrap();
        let sources = contract_sources(root);
        for declared in [
            "example_gateway_storage",
            "example_capacity",
            "example_sandbox",
        ] {
            assert!(declares(&sources, declared), "{declared}");
        }
        assert!(
            !declares(&sources, "example_gateway"),
            "a type name inside a longer one counted"
        );
        assert!(
            !declares(&sources, "example_ref"),
            "a reference's type value counted"
        );
        assert!(
            !declares(&sources, "example_agent"),
            "the coverage test's own file counted"
        );
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn stages_only_the_selected_provider_and_cleans_only_its_workspace() {
        let sources = tempfile::tempdir().unwrap();
        let mut workspaces = Vec::new();
        for selected in ["production", "fixture"] {
            let provider = sources.path().join(selected);
            let script = format!("#!/bin/sh\nprintf '%s' '{selected}'\n");
            fs::write(&provider, &script).unwrap();
            fs::set_permissions(&provider, fs::Permissions::from_mode(0o700)).unwrap();
            let workspace = TofuWorkspace::with_providers("/bin/sh", &[("nemoclaw", &provider)]);
            let staged = workspace
                .path()
                .join(crate::executable("terraform-provider-nemoclaw"));
            // OpenTofu executes the staged provider, so staging must keep the
            // executable bit even though this test runs it through /bin/sh.
            assert_ne!(
                fs::metadata(&staged).unwrap().permissions().mode() & 0o111,
                0
            );
            let output = Command::new("/bin/sh").arg(&staged).output().unwrap();
            assert!(output.status.success());
            assert_eq!(output.stdout, selected.as_bytes());
            assert_eq!(fs::read_to_string(&provider).unwrap(), script);
            let config = fs::read_to_string(workspace.path().join("tofu.rc")).unwrap();
            assert!(config.contains("nvidia.github.io/nemoclaw/nemoclaw"));
            assert!(config.contains(&serde_json::to_string(workspace.path()).unwrap()));
            workspaces.push(workspace);
        }
        assert_ne!(workspaces[0].path(), workspaces[1].path());
        let removed = workspaces.pop().unwrap();
        let path = removed.path().to_owned();
        drop(removed);
        assert!(!path.exists());
        assert!(workspaces[0].path().exists());
        assert!(sources.path().join("fixture").exists());
    }

    #[test]
    fn command_preserves_failure_output_and_allows_scenario_environment() {
        let sources = tempfile::tempdir().unwrap();
        let provider = sources.path().join("provider");
        fs::write(&provider, b"explicit provider").unwrap();
        let workspace = TofuWorkspace::with_providers("/bin/sh", &[("nemoclaw", &provider)]);
        let output = workspace.command()
            .args(["-c", r#"pwd -P; printf '%s\n' "$TF_CLI_CONFIG_FILE" "$TF_IN_AUTOMATION" "$CHECKPOINT_DISABLE" "$SCENARIO_VALUE"; printf 'expected failure' >&2; exit 23"#])
            .env("SCENARIO_VALUE", "literal scenario value")
            .output().unwrap();
        let working_directory = workspace.path().canonicalize().unwrap();
        assert_eq!(output.status.code(), Some(23));
        assert_eq!(output.stderr, b"expected failure");
        assert_eq!(
            String::from_utf8(output.stdout)
                .unwrap()
                .lines()
                .collect::<Vec<_>>(),
            [
                working_directory.to_str().unwrap(),
                workspace.path().join("tofu.rc").to_str().unwrap(),
                "1",
                "1",
                "literal scenario value",
            ]
        );
    }
}

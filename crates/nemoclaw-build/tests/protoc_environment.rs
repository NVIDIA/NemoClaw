// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Run Cargo with the repository configuration, outside the `cargo ci` process.
use std::{fs, path::PathBuf, process::Command};

struct Build {
    root: tempfile::TempDir,
    caller: PathBuf,
}

impl Build {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let repository = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
        let versions: serde_json::Value =
            serde_json::from_slice(&fs::read(repository.join("versions.json")).unwrap()).unwrap();
        let version = versions["protobuf"].as_str().unwrap();
        fs::create_dir(root.path().join(".cargo")).unwrap();
        fs::copy(
            repository.join(".cargo/config.toml"),
            root.path().join(".cargo/config.toml"),
        )
        .unwrap();
        fs::write(
            root.path().join("Cargo.toml"),
            "[package]\nname = \"protoc-build-fixture\"\nversion = \"0.0.0\"\nedition = \"2024\"\n[workspace]\n",
        )
        .unwrap();
        fs::create_dir(root.path().join("src")).unwrap();
        fs::write(root.path().join("src/lib.rs"), "").unwrap();
        fs::write(
            root.path().join("build.rs"),
            r#"use std::{env, process::Command};
fn main() {
    println!("cargo:rerun-if-env-changed=PROTOC");
    let compiler = env::var_os("PROTOC").unwrap_or_else(|| "protoc".into());
    let result = Command::new(compiler).arg("--version").output().expect("run protoc");
    assert!(result.status.success());
    assert_eq!(String::from_utf8(result.stdout).unwrap().trim(), env::var("EXPECTED_COMPILER").unwrap());
}
"#,
        )
        .unwrap();
        let source = root.path().join("compiler.rs");
        fs::write(
            &source,
            r#"fn main() {
    let path = std::env::current_exe().unwrap();
    println!("{}", path.file_stem().unwrap().to_str().unwrap());
}
"#,
        )
        .unwrap();
        let caller = root
            .path()
            .join(format!("caller-protoc{}", std::env::consts::EXE_SUFFIX));
        let output = Command::new(std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into()))
            .args(["--edition=2024"])
            .arg(&source)
            .arg("-o")
            .arg(&caller)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let bin = root.path().join(format!(".tools/protoc-{version}/bin"));
        fs::create_dir_all(&bin).unwrap();
        fs::copy(
            &caller,
            bin.join(format!("protoc{}", std::env::consts::EXE_SUFFIX)),
        )
        .unwrap();
        Self { root, caller }
    }

    fn run(&self, override_compiler: bool) -> std::process::Output {
        let mut cargo = Command::new(std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into()));
        cargo
            .args(["build", "--offline", "--quiet"])
            .current_dir(self.root.path())
            .env("CARGO_TARGET_DIR", self.root.path().join("target"))
            .env_remove("PROTOC")
            .env(
                "EXPECTED_COMPILER",
                if override_compiler {
                    "caller-protoc"
                } else {
                    "protoc"
                },
            );
        if override_compiler {
            cargo.env("PROTOC", &self.caller);
        }
        cargo.output().unwrap()
    }
}

#[test]
fn bare_cargo_build_scripts_find_the_pinned_protoc() {
    let output = Build::new().run(false);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn caller_protoc_overrides_the_pinned_default() {
    let output = Build::new().run(true);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

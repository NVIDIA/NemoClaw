// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! The model server's engine caches, kept between hardware cases in a Docker
//! volume on the runner's engine: the kernels vLLM compiles and its autotune
//! results, which the runtime keeps in `/data/vllm-cache`.
use serde_json::Value;
use std::process::{Command, Stdio};

const VOLUME: &str = "nemoclaw-ci-engine-cache";

/// Copy the kept directory `$1` into a model volume that has no caches yet.
const RESTORE: &str = r#"
test -d "/cache/$1/vllm-cache" && test ! -e /data/vllm-cache || exit 1
cp -a "/cache/$1/vllm-cache" /data/ || { rm -rf /data/vllm-cache; exit 1; }
"#;

/// Add this run's caches to the kept directory `$1`. tar skips a kept file in
/// every version; cp spells that differently from one coreutils release to the
/// next.
const PUBLISH: &str = r#"
test -d /data/vllm-cache && mkdir -p "/cache/$1" || exit 1
tar -C /data -cf - vllm-cache | tar -C "/cache/$1" --skip-old-files -xf -
"#;

/// One case's model volume, the image whose tools copy, and the directory of
/// the kept volume that its model selects.
pub struct EngineCache {
    volume: String,
    image: String,
    model: String,
}

impl EngineCache {
    /// For a document that the host model cache supports.
    pub fn of(document: &Value, workspace: &str) -> Option<Self> {
        let (service_name, service) = super::model_cache::local_vllm(document)?;
        let text = |pointer| service.pointer(pointer).and_then(Value::as_str);
        let model = format!(
            "{}/{}",
            text("/model/repository")?,
            text("/model/revision")?
        );
        // The model names a directory, so it holds plain path segments only.
        let plain = |part: &str| {
            !part.is_empty()
                && !part.starts_with('.')
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        };
        (plain(service_name) && model.split('/').all(plain)).then(|| Self {
            volume: format!("{workspace}-inference-{service_name}-data"),
            image: text("/image").unwrap_or_default().to_owned(),
            model,
        })
    }

    /// Copy what earlier cases kept into this run's model volume. Only the
    /// host model cache creates that volume before apply, so a run without it
    /// starts cold.
    pub fn restore(&self, docker: impl Fn() -> Command) -> bool {
        self.copy(docker, ["/cache:ro", "/data"], RESTORE)
    }

    /// Add what this successful run compiled. A kept file is never replaced,
    /// so no run changes what an earlier one relies on.
    pub fn publish(&self, docker: impl Fn() -> Command) -> bool {
        self.copy(docker, ["/cache", "/data:ro"], PUBLISH)
    }

    /// Run `script` offline in a container that mounts the kept volume and this
    /// run's. Docker would create a missing run volume without its owner's label.
    fn copy(&self, docker: impl Fn() -> Command, [kept, data]: [&str; 2], script: &str) -> bool {
        let succeeds = |command: &mut Command| {
            command
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
        };
        succeeds(docker().args(["volume", "inspect", &self.volume]))
            && succeeds(
                docker()
                    .args(["run", "--rm", "--runtime=runc", "--network=none"])
                    .args(["--entrypoint", "/bin/sh", "--volume"])
                    .arg(format!("{VOLUME}:{kept}"))
                    .arg("--volume")
                    .arg(format!("{}:{data}", self.volume))
                    .args([&self.image, "-c", script, "sh", &self.model]),
            )
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::{fs, path::Path};

    /// Docker with volumes as directories; `run` executes the script on them
    /// in place of /cache and /data.
    fn fake_docker(root: &Path) -> impl Fn() -> Command {
        let script = root.join("docker");
        fs::write(
            &script,
            r#"cd "$(dirname "$0")" || exit 1
case "$1 $2" in
"volume inspect") test -d "$3" ;;
"run --rm")
    while [ "$1" != --volume ]; do shift; done
    kept=${2%%:*} data=${4%%:*}
    mkdir -p "$kept"
    sh -c "$(printf %s "$7" | sed "s#/cache#$PWD/$kept#g; s#/data#$PWD/$data#g")" sh "$9" ;;
*) exit 2 ;;
esac
"#,
        )
        .unwrap();
        move || {
            let mut command = Command::new("sh");
            command.arg(&script);
            command
        }
    }

    #[test]
    fn a_case_starts_from_what_earlier_successful_cases_kept_and_replaces_none_of_it() {
        let root = tempfile::tempdir().unwrap();
        let docker = fake_docker(root.path());
        let document = serde_json::json!({"spec":{
            "gateway":{"management":"managed","target":{"docker":{"engine":"unix:///var/run/docker.sock"}}},
            "services":{"super":{"kind":"vllm","image":"vllm@sha256:1",
            "model":{"repository":"nvidia/model","revision":"abc"}}}}});
        let run = |workspace: &str| EngineCache::of(&document, workspace).unwrap();
        let cache = |volume: &str| root.path().join(volume).join("vllm-cache");
        let kept = cache("nemoclaw-ci-engine-cache/nvidia/model/abc");

        // Without a model volume, and then with nothing kept, a run starts cold.
        assert!(!run("nc-1").restore(&docker));
        assert!(!root.path().join("nc-1-inference-super-data").exists());
        fs::create_dir(root.path().join("nc-1-inference-super-data")).unwrap();
        assert!(!run("nc-1").restore(&docker));

        fs::create_dir(cache("nc-1-inference-super-data")).unwrap();
        fs::write(cache("nc-1-inference-super-data").join("kernel"), "first").unwrap();
        assert!(run("nc-1").publish(&docker));

        fs::create_dir(root.path().join("nc-2-inference-super-data")).unwrap();
        assert!(run("nc-2").restore(&docker));
        let second = cache("nc-2-inference-super-data");
        assert_eq!(fs::read_to_string(second.join("kernel")).unwrap(), "first");
        fs::write(second.join("kernel"), "changed").unwrap();
        fs::write(second.join("other"), "second").unwrap();
        assert!(run("nc-2").publish(&docker));
        assert_eq!(fs::read_to_string(kept.join("kernel")).unwrap(), "first");
        assert_eq!(fs::read_to_string(kept.join("other")).unwrap(), "second");

        // Another model revision keeps its own directory, and an unsafe one keeps none.
        let mut other = document.clone();
        other["spec"]["services"]["super"]["model"]["revision"] = "def".into();
        fs::create_dir(root.path().join("nc-3-inference-super-data")).unwrap();
        assert!(!EngineCache::of(&other, "nc-3").unwrap().restore(&docker));
        other["spec"]["services"]["super"]["model"]["revision"] = "../abc".into();
        assert!(EngineCache::of(&other, "nc-3").is_none());
    }
}

#[cfg(all(test, unix))]
mod service_tests {
    use super::*;

    #[test]
    fn qwen_uses_its_admitted_docker_volume() {
        let document = serde_json::json!({"spec":{
            "gateway":{"management":"managed","target":{"docker":{"engine":"unix:///var/run/docker.sock"}}},
            "services":{"qwen":{"kind":"vllm","image":"vllm@sha256:1",
                "model":{"repository":"nvidia/Qwen3.6-35B-A3B-NVFP4","revision":"abc"}}}}});
        let cache = EngineCache::of(&document, "nc-rtx").unwrap();
        // The Docker boundary exposes only this deployment's qwen volume.
        let docker = || {
            let mut command = Command::new("sh");
            command.args(["-c", "case \"$1 $2 $3\" in 'volume inspect nc-rtx-inference-qwen-data'|'run --rm --runtime=runc') exit 0;; *) exit 1;; esac", "docker"]);
            command
        };
        assert!(cache.publish(docker));
    }
}

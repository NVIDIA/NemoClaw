// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! The optional, host-installed cache boundary for prioritized Nemotron cases.
use serde_json::{Value, json};
use std::{
    fs,
    io::Write as _,
    path::{Path, PathBuf},
    process::Command,
};

const HELPER: &str = "/usr/local/libexec/colorunner-model-cache";

fn local_vllm(document: &Value) -> Option<(&str, &Value)> {
    if document.pointer("/spec/gateway/management")?.as_str()? != "managed"
        || document
            .pointer("/spec/gateway/target/docker/engine")?
            .as_str()?
            != "unix:///var/run/docker.sock"
    {
        return None;
    }
    let mut services = document
        .pointer("/spec/services")?
        .as_object()?
        .iter()
        .filter(|(_, service)| service["kind"] == "vllm");
    let (name, service) = services.next()?;
    if services.next().is_some() {
        return None;
    }
    Some((name, service))
}

/// Cache prioritized Nemotron weights using the shared Spark/Station service.
pub fn supports(document: &Value) -> bool {
    local_vllm(document).is_some_and(|(name, service)| {
        name == "super"
            && service
                .pointer("/model/repository")
                .and_then(Value::as_str)
                .is_some_and(|repository| repository.starts_with("nvidia/NVIDIA-Nemotron-"))
    })
}

/// Recovery must still inspect retained claims after model priorities change.
pub fn supports_cleanup(document: &Value) -> bool {
    local_vllm(document).is_some()
}

/// Only the privileged external host boundary is substituted in tests.
pub trait Backend {
    fn available(&self) -> Result<bool, String>;
    fn call(&self, operation: &str, arguments: &[String]) -> Result<Value, String>;
}

pub struct Installed;

impl Backend for Installed {
    fn available(&self) -> Result<bool, String> {
        let metadata = match fs::symlink_metadata(HELPER) {
            Ok(value) => value,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(_) => return Err("Cannot inspect the host model cache helper".into()),
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt as _;
            if !metadata.is_file() || metadata.uid() != 0 || metadata.mode() & 0o022 != 0 {
                return Err("Host model cache helper ownership changed".into());
            }
            Ok(metadata.mode() & 0o111 != 0)
        }
        #[cfg(not(unix))]
        {
            let _ = metadata;
            Ok(false)
        }
    }

    fn call(&self, operation: &str, arguments: &[String]) -> Result<Value, String> {
        let failed = || {
            format!("Host model cache {operation} is unconfirmed; preserve the run for recovery")
        };
        let result = Command::new("/usr/bin/sudo")
            .args(["-n", HELPER, operation])
            .args(arguments)
            .output()
            .map_err(|_| failed())?;
        if !result.status.success() || result.stdout.len() > 4 * 1024 * 1024 {
            return Err(failed());
        }
        serde_json::from_slice(&result.stdout).map_err(|_| failed())
    }
}

pub struct Session<B: Backend> {
    backend: B,
    reports: PathBuf,
    uid: String,
    model_arguments: Vec<String>,
    state: String,
    closed: bool,
    report: Value,
}

fn field(value: &Value, pointer: &str) -> Result<String, String> {
    value
        .pointer(pointer)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| format!("Model cache input lacks {pointer}"))
}

fn write_report(reports: &Path, value: &Value) -> Result<(), String> {
    persist_report(reports, value, false)
}

fn create_report(reports: &Path, value: &Value) -> Result<(), String> {
    persist_report(reports, value, true)
}

fn persist_report(reports: &Path, value: &Value, create: bool) -> Result<(), String> {
    let mut temporary = tempfile::NamedTempFile::new_in(reports).map_err(|e| e.to_string())?;
    serde_json::to_writer(&mut temporary, value).map_err(|e| e.to_string())?;
    temporary.flush().map_err(|e| e.to_string())?;
    temporary.as_file().sync_all().map_err(|e| e.to_string())?;
    let path = reports.join("model-cache.json");
    if create {
        // Atomically reserve a fresh receipt before any host operation. A retry
        // must never replace an interrupted run's pending recovery intent.
        temporary.persist_noclobber(path).map_err(|e| {
            format!("Cannot create model cache receipt; use a fresh run directory: {e}")
        })?;
    } else {
        temporary.persist(path).map_err(|e| e.to_string())?;
    }
    #[cfg(unix)]
    fs::File::open(reports)
        .and_then(|directory| directory.sync_all())
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Record that this fresh run did not attempt a cache attachment.
pub fn record_unused(uid: &str, reports: &Path) -> Result<(), String> {
    create_report(
        reports,
        &json!({"version":1,"uid":uid,"state":"unused","recovery_required":false}),
    )
}

/// Reserve a fresh receipt before checks that can refuse this hardware run.
pub fn prepare<B: Backend>(
    backend: B,
    document: &mut Value,
    reports: &Path,
    preflight: impl FnOnce(&mut Value),
) -> Result<Option<Session<B>>, String> {
    let uid = field(document, "/metadata/uid")?;
    record_unused(&uid, reports)?;
    preflight(document);
    if field(document, "/metadata/uid")? != uid {
        return Err("Hardware preflight changed the deployment identity".into());
    }
    if supports(document) {
        Session::start_reserved(backend, document, reports).map(Some)
    } else {
        Ok(None)
    }
}

fn ready(backend: &impl Backend) -> Result<bool, String> {
    if !backend.available()? {
        return Ok(false);
    }
    if backend.call("info", &[])?["version"].as_u64() != Some(1) {
        return Err("Unsupported host model cache protocol".into());
    }
    Ok(true)
}

impl<B: Backend> Session<B> {
    /// The caller supplies an eligible, already-bound document before apply.
    pub fn start(backend: B, document: &Value, reports: &Path) -> Result<Self, String> {
        record_unused(&field(document, "/metadata/uid")?, reports)?;
        Self::start_reserved(backend, document, reports)
    }

    // Only a newly reserved receipt may advance toward attachment. Public
    // entrypoints reserve atomically so retries cannot erase recovery intent.
    fn start_reserved(backend: B, document: &Value, reports: &Path) -> Result<Self, String> {
        let uid = field(document, "/metadata/uid")?;
        if !supports(document) {
            return Err(
                "The host cache requires one prioritized Nemotron vLLM service on local Docker"
                    .into(),
            );
        }
        let model_arguments = vec![
            "--uid".into(),
            uid.clone(),
            "--service".into(),
            "super".into(),
            "--repository".into(),
            field(document, "/spec/services/super/model/repository")?,
            "--revision".into(),
            field(document, "/spec/services/super/model/revision")?,
        ];
        let report = json!({"version":1,"uid":uid,"state":"unavailable","recovery_required":false});
        write_report(reports, &report)?;
        let mut session = Self {
            backend,
            reports: reports.into(),
            uid,
            model_arguments,
            state: "unavailable".into(),
            closed: false,
            report,
        };
        if ready(&session.backend)? {
            let recovered = session.backend.call("recover", &[])?;
            if recovered["status"] != "recovered" {
                return Err("Host cache recovery is unconfirmed".into());
            }
            let mut arguments = session.model_arguments.clone();
            arguments.extend(["--pid".into(), std::process::id().to_string()]);
            // Persist before attach: a lost reply can leave a host mount even
            // though the client never learned that it was a cache hit.
            session.report["state"] = json!("attach-pending");
            session.report["recovery_required"] = json!(true);
            write_report(&session.reports, &session.report)?;
            let attached = session.backend.call("attach", &arguments)?;
            session.state = field(&attached, "/status")?;
            if !matches!(session.state.as_str(), "hit" | "miss" | "unavailable") {
                return Err("Host cache did not establish a usable outcome".into());
            }
            session.report["state"] = json!(session.state);
            session.report["recovery_required"] = json!(session.state == "hit");
        }
        write_report(&session.reports, &session.report)?;
        Ok(session)
    }

    /// Publish a successful cold run, or release a hit after scenario destroy.
    /// Failed publication affects cache availability, never the inference result.
    pub fn finish(&mut self, succeeded: bool) -> Result<(), String> {
        if self.closed {
            return Ok(());
        }
        if self.state == "hit" {
            match self
                .backend
                .call("release", &["--uid".into(), self.uid.clone()])
            {
                Ok(result) if result["status"] == "released" => {
                    self.report["cleanup"] = json!("released");
                    self.report["recovery_required"] = json!(false);
                    self.closed = true;
                }
                _ => {
                    self.report["cleanup"] = json!("unconfirmed");
                    write_report(&self.reports, &self.report)?;
                    return Err("Cached model mount remains unconfirmed; run the existing destroy and cache recovery steps".into());
                }
            }
        } else {
            if self.state == "miss" && succeeded {
                // Publication copies shared artifacts without mounts or per-run
                // claims. Interrupted staging is shared cache maintenance for
                // the helper's next recover, not this run's mount recovery.
                let published = self.backend.call("publish", &self.model_arguments);
                self.report["publication"] = json!(match published {
                    Ok(value) if value["status"] == "published" => "published",
                    _ => "unavailable",
                });
            }
            self.closed = true;
        }
        write_report(&self.reports, &self.report)
    }
}

impl<B: Backend> Drop for Session<B> {
    fn drop(&mut self) {
        // Panic/unwind can reach here before the workflow's always-run destroy.
        // The host refuses release while any container still uses the volume;
        // its journal then retains the claim for the later recovery step.
        if !self.closed && self.state == "hit" && self.finish(false).is_err() {
            eprintln!("Host model cache release unconfirmed; keep the run for recovery");
        }
    }
}

/// Recover after attempted SDK destroy; the helper retains live references.
pub fn cleanup(backend: impl Backend, uid: &str, reports: &Path) -> Result<(), String> {
    let receipt = match fs::read(reports.join("model-cache.json")) {
        Ok(bytes) => Some(serde_json::from_slice::<Value>(&bytes).map_err(|_| {
            "Cannot read model cache receipt; preserve the original run for recovery".to_owned()
        })?),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return Err("Cannot read model cache receipt; preserve the run".into()),
    };
    if receipt
        .as_ref()
        .is_some_and(|value| value["version"].as_u64() != Some(1) || value["uid"] != uid)
    {
        return Err(
            "Model cache receipt does not identify this run; use its original document and executable for recovery".into(),
        );
    }
    if !ready(&backend)? {
        // Absence of the helper proves nothing about a previous attachment.
        // Only this run's durable no-mount/released receipt permits a no-op.
        return if receipt.as_ref().is_some_and(|value| {
            value["version"].as_u64() == Some(1)
                && value["uid"] == uid
                && value["recovery_required"] == false
        }) {
            Ok(())
        } else {
            Err("Host model cache helper unavailable; mount recovery is unconfirmed, preserve the run".into())
        };
    }
    let value = backend.call("recover", &["--uid".into(), uid.into()])?;
    if value["status"] != "recovered"
        || !value["runs"]
            .as_array()
            .is_some_and(|runs| runs.iter().all(|run| run["status"] == "released"))
    {
        return Err("Cached model mount recovery is unconfirmed; preserve the run".into());
    }
    let new_receipt = receipt.is_none();
    let mut receipt = receipt.unwrap_or_else(|| json!({"version":1,"uid":uid,"state":"recovered"}));
    receipt["recovery_required"] = json!(false);
    receipt["cleanup"] = json!("released");
    if new_receipt {
        create_report(reports, &receipt)
    } else {
        write_report(reports, &receipt)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::Cell, rc::Rc};

    #[derive(Clone)]
    struct Host {
        available: bool,
        state: &'static str,
        mounted: Rc<Cell<bool>>,
        published: Rc<Cell<bool>>,
        release_fails: bool,
        publication_fails: bool,
        recovery_active: bool,
        attach_fails: bool,
        observed: Rc<Cell<bool>>,
    }

    impl Host {
        fn new(state: &'static str) -> Self {
            Self {
                available: true,
                state,
                mounted: Rc::new(Cell::new(false)),
                published: Rc::new(Cell::new(false)),
                release_fails: false,
                publication_fails: false,
                recovery_active: false,
                attach_fails: false,
                observed: Rc::new(Cell::new(false)),
            }
        }
    }

    impl Backend for Host {
        fn available(&self) -> Result<bool, String> {
            self.observed.set(true);
            Ok(self.available)
        }
        fn call(&self, operation: &str, _arguments: &[String]) -> Result<Value, String> {
            match operation {
                "info" => Ok(json!({"version":1})),
                "recover" => {
                    if !self.recovery_active {
                        self.mounted.set(false);
                    }
                    Ok(json!({"status":"recovered", "runs":
                        if self.recovery_active { vec![json!({"status":"active"})] } else { vec![] }}))
                }
                "attach" => {
                    self.mounted.set(self.state == "hit");
                    if self.attach_fails {
                        return Err("fixture attach reply lost after mounting".into());
                    }
                    Ok(json!({"status":self.state}))
                }
                "release" if !self.release_fails => {
                    self.mounted.set(false);
                    Ok(json!({"status":"released"}))
                }
                "publish" if !self.publication_fails => {
                    self.published.set(true);
                    Ok(json!({"status":"published"}))
                }
                _ => Err("fixture host operation unconfirmed".into()),
            }
        }
    }

    fn document() -> Value {
        json!({"metadata":{"uid":"12345678-1234-4234-8234-123456789abc"},
            "spec":{"gateway":{"management":"managed","target":{"docker":{
                "engine":"unix:///var/run/docker.sock"}}},"services":{"super":{"kind":"vllm", "model":{
                "repository":"nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-NVFP4", "revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}}}})
    }

    fn report(path: &Path) -> Value {
        serde_json::from_slice(&fs::read(path.join("model-cache.json")).unwrap()).unwrap()
    }

    #[test]
    fn a_rejected_preflight_needs_no_cache_recovery_without_the_helper() {
        for repository in [
            "nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-NVFP4",
            "Qwen/Qwen3-4B",
        ] {
            let reports = tempfile::tempdir().unwrap();
            let mut host = Host::new("hit");
            host.available = false;
            let mut config = document();
            config["spec"]["services"]["super"]["model"]["repository"] = json!(repository);
            let rejected = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                prepare(host.clone(), &mut config, reports.path(), |_| {
                    panic!("another deployment is still running");
                })
            }));
            assert!(rejected.is_err(), "preserve the preflight failure");
            assert!(!host.observed.get(), "preflight precedes cache host access");
            cleanup(
                host,
                config["metadata"]["uid"].as_str().unwrap(),
                reports.path(),
            )
            .expect("a rejected preflight never attempted a cache attachment");
        }
    }

    #[test]
    fn a_hit_is_released_after_the_scenario() {
        let reports = tempfile::tempdir().unwrap();
        let host = Host::new("hit");
        let mut session = prepare(host.clone(), &mut document(), reports.path(), |_| {
            assert!(!host.observed.get(), "preflight precedes cache host access");
        })
        .unwrap()
        .expect("the configured host prepares the eligible cache");
        assert_eq!(report(reports.path())["state"], "hit");
        assert!(host.mounted.get());
        session.finish(true).unwrap();
        assert!(!host.mounted.get());
        assert_eq!(report(reports.path())["cleanup"], "released");
    }

    #[test]
    fn only_prioritized_nemotron_weights_are_eligible_for_the_hardware_cache() {
        for repository in [
            "nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-NVFP4",
            "nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4",
            "nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-NVFP4",
        ] {
            let mut config = document();
            config["spec"]["services"]["super"]["model"]["repository"] = json!(repository);
            assert!(supports(&config), "{repository}");
        }
        for repository in [
            "Qwen/Qwen3-4B",
            "example/other-model",
            "example/NVIDIA-Nemotron-model",
        ] {
            let mut config = document();
            config["spec"]["services"]["super"]["model"]["repository"] = json!(repository);
            assert!(
                !supports(&config),
                "{repository} must keep normal acquisition"
            );
            assert!(
                supports_cleanup(&config),
                "retained claims still need recovery"
            );
            let host = Host::new("hit");
            let reports = tempfile::tempdir().unwrap();
            assert!(Session::start(host.clone(), &config, reports.path()).is_err());
            assert!(!host.mounted.get());
            assert!(!host.published.get());
        }
    }

    #[test]
    fn unsupported_engines_remote_docker_and_multiple_models_keep_normal_acquisition() {
        for kind in ["ollama", "llamaCpp", "nim"] {
            let mut config = document();
            config["spec"]["services"]["super"]["kind"] = json!(kind);
            assert!(!supports(&config));
        }
        let mut remote = document();
        remote["spec"]["gateway"]["target"]["docker"]["engine"] = json!("ssh://other-host");
        assert!(!supports(&remote));
        assert!(!supports_cleanup(&remote));
        let mut multiple = document();
        multiple["spec"]["services"]["other"] = multiple["spec"]["services"]["super"].clone();
        assert!(!supports(&multiple));
    }

    #[test]
    fn a_successful_miss_publishes_but_a_failed_scenario_does_not() {
        for succeeded in [false, true] {
            let reports = tempfile::tempdir().unwrap();
            let host = Host::new("miss");
            let mut session = Session::start(host.clone(), &document(), reports.path()).unwrap();
            assert!(!host.mounted.get());
            session.finish(succeeded).unwrap();
            assert_eq!(host.published.get(), succeeded);
        }
    }

    #[test]
    fn an_unconfigured_host_can_run_the_original_scenario() {
        let reports = tempfile::tempdir().unwrap();
        let mut host = Host::new("hit");
        host.available = false;
        let mut session = Session::start(host.clone(), &document(), reports.path()).unwrap();
        session.finish(true).unwrap();
        assert_eq!(report(reports.path())["state"], "unavailable");
        assert!(!host.mounted.get());
        assert!(!host.published.get());
        cleanup(
            host,
            document()["metadata"]["uid"].as_str().unwrap(),
            reports.path(),
        )
        .unwrap();
    }

    #[test]
    fn an_unconfirmed_release_cannot_be_reported_as_success() {
        let reports = tempfile::tempdir().unwrap();
        let mut host = Host::new("hit");
        host.release_fails = true;
        let mut session = Session::start(host.clone(), &document(), reports.path()).unwrap();
        assert!(session.finish(true).is_err());
        assert!(host.mounted.get());
        assert_eq!(report(reports.path())["cleanup"], "unconfirmed");
    }

    #[test]
    fn unwind_guard_releases_an_unused_mount() {
        let reports = tempfile::tempdir().unwrap();
        let host = Host::new("hit");
        let session = Session::start(host.clone(), &document(), reports.path()).unwrap();
        drop(session);
        assert!(!host.mounted.get());
    }

    #[test]
    fn failed_publication_preserves_the_successful_inference_outcome() {
        let reports = tempfile::tempdir().unwrap();
        let mut host = Host::new("miss");
        host.publication_fails = true;
        let mut session = Session::start(host, &document(), reports.path()).unwrap();
        session.finish(true).unwrap();
        assert_eq!(report(reports.path())["publication"], "unavailable");
    }

    #[test]
    fn cleanup_cannot_confirm_release_while_a_holder_is_active() {
        let reports = tempfile::tempdir().unwrap();
        let mut host = Host::new("hit");
        host.recovery_active = true;
        assert!(
            cleanup(
                host.clone(),
                "12345678-1234-4234-8234-123456789abc",
                reports.path()
            )
            .is_err()
        );
        host.recovery_active = false;
        cleanup(host, "12345678-1234-4234-8234-123456789abc", reports.path()).unwrap();
    }

    #[test]
    fn a_missing_helper_cannot_confirm_cleanup_of_a_cache_hit() {
        let reports = tempfile::tempdir().unwrap();
        let mut host = Host::new("hit");
        host.release_fails = true;
        let _session = Session::start(host.clone(), &document(), reports.path()).unwrap();
        host.available = false;
        assert!(
            cleanup(
                host.clone(),
                document()["metadata"]["uid"].as_str().unwrap(),
                reports.path()
            )
            .is_err()
        );
        assert!(host.mounted.get(), "the helper never confirmed unmount");
    }

    #[test]
    fn a_lost_attach_reply_retains_recovery_intent_before_the_hit_is_known() {
        let reports = tempfile::tempdir().unwrap();
        let mut host = Host::new("hit");
        host.attach_fails = true;
        assert!(Session::start(host.clone(), &document(), reports.path()).is_err());
        assert!(host.mounted.get());
        assert_eq!(report(reports.path())["recovery_required"], true);
        host.available = false;
        assert!(
            cleanup(
                host.clone(),
                document()["metadata"]["uid"].as_str().unwrap(),
                reports.path()
            )
            .is_err()
        );
        assert!(host.mounted.get());
        host.available = true;
        cleanup(
            host.clone(),
            document()["metadata"]["uid"].as_str().unwrap(),
            reports.path(),
        )
        .unwrap();
        assert!(!host.mounted.get());
        host.available = false;
        cleanup(
            host,
            document()["metadata"]["uid"].as_str().unwrap(),
            reports.path(),
        )
        .unwrap();
    }

    #[test]
    fn cleanup_cannot_replace_another_runs_recovery_record() {
        let reports = tempfile::tempdir().unwrap();
        let mut host = Host::new("hit");
        host.attach_fails = true;
        assert!(Session::start(host.clone(), &document(), reports.path()).is_err());
        let pending = report(reports.path());
        assert!(cleanup(host.clone(), "another-run", reports.path()).is_err());
        assert_eq!(report(reports.path()), pending);
        assert!(host.mounted.get());
    }

    #[test]
    fn restarting_a_run_cannot_erase_its_pending_recovery() {
        for retry_as in ["unused", "start", "prepare"] {
            let reports = tempfile::tempdir().unwrap();
            let mut host = Host::new("hit");
            host.attach_fails = true;
            assert!(Session::start(host.clone(), &document(), reports.path()).is_err());
            let pending = report(reports.path());
            host.available = false;
            let uid = document()["metadata"]["uid"].as_str().unwrap().to_owned();
            let retried = match retry_as {
                "unused" => record_unused(&uid, reports.path()),
                "start" => Session::start(host.clone(), &document(), reports.path()).map(|_| ()),
                _ => prepare(host.clone(), &mut document(), reports.path(), |_| {
                    panic!("an existing receipt must refuse preflight")
                })
                .map(|_| ()),
            };
            assert!(retried.is_err(), "retry must use a fresh run directory");
            assert_eq!(report(reports.path()), pending);
            assert!(cleanup(host.clone(), &uid, reports.path()).is_err());
            assert!(host.mounted.get());
        }
    }

    #[test]
    fn an_unused_or_released_run_can_finish_without_the_helper() {
        for state in ["miss", "hit"] {
            let reports = tempfile::tempdir().unwrap();
            let mut host = Host::new(state);
            let mut session = Session::start(host.clone(), &document(), reports.path()).unwrap();
            session.finish(true).unwrap();
            host.available = false;
            cleanup(
                host.clone(),
                document()["metadata"]["uid"].as_str().unwrap(),
                reports.path(),
            )
            .unwrap();
            assert!(!host.mounted.get());
        }
    }

    #[test]
    fn a_missing_helper_requires_a_matching_explicit_safe_receipt() {
        let reports = tempfile::tempdir().unwrap();
        let mut host = Host::new("hit");
        host.available = false;
        let uid = document()["metadata"]["uid"].as_str().unwrap().to_owned();
        assert!(cleanup(host.clone(), &uid, reports.path()).is_err());
        for value in [
            json!({"version":1,"state":"unavailable"}),
            json!({"version":1,"uid":"another-run","recovery_required":false}),
            json!({"version":1,"uid":uid,"recovery_required":true}),
        ] {
            write_report(reports.path(), &value).unwrap();
            assert!(cleanup(host.clone(), &uid, reports.path()).is_err());
        }
        let unused_reports = tempfile::tempdir().unwrap();
        record_unused(&uid, unused_reports.path()).unwrap();
        cleanup(host, &uid, unused_reports.path()).unwrap();
    }
}

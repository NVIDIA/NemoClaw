// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Live HCL scenarios. `case` runs `tests/e2e/hcl/tests/<case>.tftest.hcl`
//! against `cases/<case>.yaml`, or the bound copy that `NEMOCLAW_HCL_DOCUMENT`
//! names. Its run blocks drive the bundled CLI through `tests/e2e/hcl/cli` and
//! run `probe` from this binary once per target through `tests/e2e/hcl/verifier`.
//! OpenTofu installs providers that a case's own modules use, such as Helm for
//! a kind case's fixtures, from the bundle. A kind case's `tests/e2e/hcl/kind`
//! module runs `issuer` once for its existing OIDC issuer, and `gateway_ca`
//! once for the CA of an external gateway it installed, and
//! `tests/e2e/hcl/admission` runs `admission` to refuse, then allow,
//! StatefulSets in a kind case's namespace. For `docker-dummy`, `case` also
//! serves the external middleware and HTTP effect recorder that the case's
//! gateway and sandbox reach, which write the requests they see to
//! `middleware-effects.json` in the run's reports. The caller
//! destroys the deployment, so cleanup also runs after a failed, cancelled, or
//! timed-out job: `nemoclaw destroy --state-dir "$NEMOCLAW_HCL_RUN/deployment"`.
//! After `tofu test`, `case` reports how long each run block took, on stderr
//! and in the GitHub job summary, because nextest shows nothing of a passing
//! test.

use fabric_provider::AgentBridge as _;
use nemoclaw_e2e::state::{
    bound, gateway_release, runtime_id, sandbox_binding, successful_invocation,
};
use nemoclaw_sdk::{EnvironmentSecrets, config::Document};
use nemoclaw_test_fixtures::Bundle;
use openshell_provider::OpenShell;
use serde_json::{Value, json};
use std::{
    env::var,
    fs,
    io::Write as _,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
    time::Duration,
};

/// Keep cancellation handling outside the scenario's process. Its local-exec
/// commands must finish saving state before another step attempts destroy.
#[cfg(target_os = "linux")]
#[tokio::test]
#[ignore = "live: supervises one HCL case and records whether cleanup can proceed"]
async fn supervised_case() {
    use std::time::{SystemTime, UNIX_EPOCH};
    use tokio::signal::unix::{SignalKind, signal};
    let run = PathBuf::from(var("NEMOCLAW_HCL_RUN").unwrap());
    let reports = run.join("reports");
    fs::create_dir_all(&reports).unwrap();
    let receipt = |started, stopped, terminated| {
        let mut file = tempfile::NamedTempFile::new_in(&reports).unwrap();
        serde_json::to_writer(
            &mut file,
            &json!({"started":started,"stopped":stopped,"terminated":terminated}),
        )
        .unwrap();
        file.persist(reports.join("processes.json")).unwrap();
    };
    // Fail closed if the supervisor itself is killed before it can confirm
    // shutdown; never turn missing or partial evidence into permission to clean.
    receipt(true, false, false);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let remaining = var("NEMOCLAW_HCL_DEADLINE")
        .map(|value| {
            Duration::from_secs(
                value
                    .parse::<u64>()
                    .expect("a Unix deadline")
                    .saturating_sub(now),
            )
        })
        .unwrap_or(Duration::from_secs(45 * 60));
    let mut interrupt = signal(SignalKind::interrupt()).unwrap();
    let mut terminate = signal(SignalKind::terminate()).unwrap();
    let mut command = tokio::process::Command::new(std::env::current_exe().unwrap());
    command.args(["hcl_live::case", "--exact", "--ignored", "--nocapture"]);
    let outcome = nemoclaw_build::ci::supervised::run(
        &mut command,
        remaining,
        Duration::from_secs(120),
        async {
            tokio::select! { _ = interrupt.recv() => {}, _ = terminate.recv() => {} }
        },
    )
    .await
    .expect("cannot supervise live case; preserve this run");
    receipt(outcome.started, outcome.stopped, outcome.terminated);
    assert!(
        outcome.stopped,
        "graceful command shutdown unconfirmed; state-based destroy disabled"
    );
    assert!(
        !outcome.interrupted,
        "live case interrupted or its execution window expired"
    );
    assert!(
        outcome.status.is_some_and(|status| status.success()),
        "live case failed"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "live: needs NEMOCLAW_TEST_BUNDLE, NEMOCLAW_HCL_CASE, NEMOCLAW_HCL_RUN, Docker, and the case's images and credentials"]
async fn case() {
    let bundle = Bundle::from_env();
    let case = var("NEMOCLAW_HCL_CASE").unwrap();
    let run = PathBuf::from(var("NEMOCLAW_HCL_RUN").unwrap());
    // Reports are published; command output and replies stay in `work`.
    let (reports, work) = (run.join("reports"), run.join("work"));
    for directory in [&reports, &work] {
        fs::create_dir_all(directory).unwrap();
    }
    // A registered case's document and scenario come from the case registry;
    // NEMOCLAW_HCL_TEST_DIRECTORY names a scenario outside it, such as a
    // manual case's, with NEMOCLAW_HCL_SCENARIO when its name differs.
    let registered = nemoclaw_build::hcl_cases::files(Path::new("../.."), &case).unwrap();
    let config =
        var("NEMOCLAW_HCL_DOCUMENT").unwrap_or_else(|_| format!("../../{}", registered[0]));
    let (directory, scenario) = match var("NEMOCLAW_HCL_TEST_DIRECTORY") {
        Ok(directory) => (
            directory,
            var("NEMOCLAW_HCL_SCENARIO").unwrap_or_else(|_| case.clone()),
        ),
        Err(_) => {
            let scenario = registered[1]
                .strip_prefix("crates/nemoclaw-e2e/tests/e2e/hcl/")
                .and_then(|path| path.strip_suffix(".tftest.hcl"))
                .and_then(|path| path.split_once('/'))
                .expect("a registered scenario under tests/e2e/hcl");
            (scenario.0.to_owned(), scenario.1.to_owned())
        }
    };
    let persistent = var("NEMOCLAW_HCL_PERSISTENT").as_deref() == Ok("true");
    if persistent {
        assert!(!run.join("deployment").exists(), "use a fresh run");
        assert_eq!(
            fs::canonicalize(&config).unwrap().parent().unwrap(),
            fs::canonicalize(&run).unwrap(),
            "bind a private copy inside this run"
        );
        for label in ["nemoclaw.nvidia.com/uid", "openshell.ai/sandbox-namespace"] {
            assert!(
                docker_list(
                    &["container", "ls", "--quiet", "--filter"],
                    &format!("label={label}")
                )
                .is_empty(),
                "another deployment is still running"
            );
        }
    }
    #[cfg(unix)]
    let config = if let Some(profile) = expected_express_profile(&case) {
        let destination = if persistent {
            PathBuf::from(&config)
        } else {
            work.join("express.yaml")
        };
        author_express(&bundle, &work, profile, &destination);
        destination.to_string_lossy().into_owned()
    } else {
        config
    };
    if persistent {
        let mut document: Value =
            serde_saphyr::from_str(&fs::read_to_string(&config).unwrap()).unwrap();
        let ids = docker(&["network", "ls", "--quiet"]);
        let mut occupied = Vec::new();
        for id in ids.lines() {
            occupied.extend(
                docker(&[
                    "network",
                    "inspect",
                    "--format",
                    "{{range .IPAM.Config}}{{.Subnet}} {{end}}",
                    id,
                ])
                .split_whitespace()
                .map(str::to_owned),
            );
        }
        let target = document["spec"]["gateway"]["target"]
            .as_object_mut()
            .and_then(|target| target.values_mut().next())
            .expect("a local case names its gateway target");
        target["networkCIDR"] = nemoclaw_build::ci::live::free_subnet(&occupied, &[])
            .unwrap()
            .into();
        fs::write(&config, serde_json::to_vec_pretty(&document).unwrap()).unwrap();
        fs::write(reports.join("identity.json"), json!({"candidate":var("GITHUB_SHA").unwrap(),"uid":document["metadata"]["uid"],"case":case}).to_string()).unwrap();
    }
    let document: Value = serde_saphyr::from_str(&fs::read_to_string(&config).unwrap()).unwrap();
    let mut model_cache = if persistent && nemoclaw_build::ci::model_cache::supports(&document) {
        Some(
            nemoclaw_build::ci::model_cache::Session::start(
                nemoclaw_build::ci::model_cache::Installed,
                &document,
                &reports,
            )
            .expect("host model cache preparation failed; preserve this run for recovery"),
        )
    } else {
        if persistent {
            nemoclaw_build::ci::model_cache::record_unused(
                document["metadata"]["uid"].as_str().unwrap(),
                &reports,
            )
            .expect("cannot record that this run did not use the host model cache");
        }
        None
    };
    // A case the host model cache supports also starts from the engine caches
    // that earlier successful cases kept on this engine.
    let local_docker = || {
        let mut docker = Command::new("docker");
        docker.args(["--host", "unix:///var/run/docker.sock"]);
        docker
    };
    let engine_cache = model_cache.as_ref().and_then(|_| {
        let workspace = Document::parse(fs::File::open(&config).unwrap())
            .unwrap()
            .workspace();
        nemoclaw_build::ci::engine_cache::EngineCache::of(&document, &workspace)
    });
    let restored = engine_cache
        .as_ref()
        .is_some_and(|cache| cache.restore(local_docker));
    // The dummy case's middleware and effect recorder listen on the ports its
    // document names until the case ends, including after a failed run block.
    let _middleware = if case == "docker-dummy" {
        let document: Value =
            serde_saphyr::from_str(&fs::read_to_string(&config).unwrap()).unwrap();
        let grpc = &document["spec"]["gateway"]["config"]["openshell.supervisor.middleware"][0]["grpc_endpoint"];
        let recorder = &document["spec"]["sandboxes"]["assistant"]["network"]["policy"]["explicit"]
            ["network_policies"]["fixture"]["endpoints"][0]["port"];
        Some(
            nemoclaw_test_fixtures::middleware::Fixture::start(
                url::Url::parse(grpc.as_str().unwrap())
                    .unwrap()
                    .port()
                    .unwrap(),
                recorder.as_u64().unwrap().try_into().unwrap(),
                reports.join("middleware-effects.json"),
            )
            .await,
        )
    } else {
        None
    };
    let context = json!({
        "config": fs::canonicalize(&config).unwrap(),
        "state_dir": run.join("deployment"),
        "cli": bundle.root().join("bin").join(nemoclaw_sdk::bundle::executable("nemoclaw")),
        "probe_executable": std::env::current_exe().unwrap(),
        // The pinned OpenShell CLI, for a case that forwards interfaces.
        "openshell": var("NEMOCLAW_TEST_OPENSHELL").unwrap_or_default(),
        "work_dir": work,
        "evidence_dir": reports,
        "versions": fs::canonicalize("../../versions.json").unwrap(),
    });
    let modules = fs::canonicalize("tests/e2e/hcl").unwrap();
    assert!(
        modules
            .join(&directory)
            .join(format!("{scenario}.tftest.hcl"))
            .is_file(),
        "missing HCL case"
    );
    let providers = run.join("providers.tfrc");
    fs::write(
        &providers,
        format!(
            "provider_installation {{ filesystem_mirror {{ path = {} }} }}\n",
            json!(bundle.root().join("providers"))
        ),
    )
    .unwrap();
    // `tofu init` writes its dependency lock file beside the root module, so
    // the run initializes a copy of the modules in its own directory.
    let root = run.join("hcl");
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(&root).unwrap();
    let tofu = || {
        let mut tofu = Command::new(bundle.tofu());
        tofu.current_dir(&root)
            .env("TF_DATA_DIR", run.join("tofu"))
            .env("TF_CLI_CONFIG_FILE", &providers)
            .env("TF_VAR_context", context.to_string());
        tofu
    };
    let initialized = tofu()
        .args(["init", "-input=false", "-no-color"])
        .arg(format!("-test-directory={directory}"))
        .arg(format!("-from-module={}", modules.display()))
        .status();
    assert!(initialized.unwrap().success(), "tofu init failed");
    // The test's core log times its runs.
    let log = CoreLog::create(work.join("tofu-test.log"));
    let filter = format!("-filter={directory}/{scenario}.tftest.hcl");
    let tested = tofu()
        .args([
            "test",
            "-no-color",
            &format!("-test-directory={directory}"),
            &filter,
        ])
        .env("TF_LOG_CORE", "debug")
        .env("TF_LOG_PATH", &log.0)
        .stdout(std::process::Stdio::piped())
        .spawn()
        .and_then(|mut child| {
            // Echo the report as it arrives, and keep it to read each run
            // block's result.
            let mut report = String::new();
            for line in
                std::io::BufRead::lines(std::io::BufReader::new(child.stdout.take().unwrap()))
            {
                let line = line?;
                println!("{line}");
                report.push_str(&line);
                report.push('\n');
            }
            Ok((child.wait()?, report))
        });
    report_timings(&case, &log.run_durations());
    if let Ok((_, report)) = &tested {
        write_results(&case, report, &reports);
    }
    let tested = tested.map(|(status, _)| status);
    let succeeded = tested.as_ref().is_ok_and(|status| status.success());
    if let Some(cache) = &mut model_cache {
        let finished = cache.finish(succeeded);
        // A failed scenario can stop before its destroy run, so the deployment
        // may still hold the mount and its release fail too. The always-run
        // Destroy and cache recovery steps release it; report the scenario.
        if succeeded {
            finished.expect("host model cache cleanup failed; preserve this run for recovery");
        }
    }
    if let Some(cache) = &engine_cache {
        let published = succeeded && cache.publish(local_docker);
        fs::write(
            reports.join("engine-cache.json"),
            json!({"restored": restored, "published": published}).to_string(),
        )
        .unwrap();
    }
    // The job's cleanup removes a failed case's service containers, so keep
    // the end of their logs in the run's private state first.
    if persistent
        && !succeeded
        && let Ok(file) = fs::File::open(&config)
        && let Ok(parsed) = Document::parse(file)
    {
        nemoclaw_build::ci::service_logs::retain(
            local_docker,
            &document,
            &parsed.workspace(),
            &run.join("deployment"),
        )
        .await;
    }
    assert!(tested.unwrap().success(), "tofu test failed");
    // tofu test exits successfully even when it cannot destroy the state its
    // run blocks created; it then writes that state here
    // (https://github.com/opentofu/opentofu/issues/4879). Remove this check
    // once the bundled OpenTofu fails such a run.
    assert!(
        !root.join("errored_test.tfstate").exists(),
        "tofu test could not clean up its run blocks' state; see errored_test.tfstate in {}",
        root.display()
    );
}

/// The hardware profile expected from `nemoclaw onboard --express` for an
/// Express live case, or `None` for cases that deploy their checked-in file.
#[cfg(unix)]
fn expected_express_profile(case: &str) -> Option<&'static str> {
    match case {
        "dgx-spark-express" => Some("dgx-spark"),
        "dgx-station-express" => Some("dgx-station"),
        _ => None,
    }
}

/// The 64-hex SHA-256 digest of a digest-pinned image reference.
#[cfg(unix)]
fn image_digest(reference: &str) -> Option<&str> {
    let (_, hex) = reference.rsplit_once("@sha256:")?;
    (hex.len() == 64 && hex.bytes().all(|byte| byte.is_ascii_hexdigit())).then_some(hex)
}

/// The `sha256:<12 hex>` abbreviation `nemoclaw onboard` leads agent image
/// choices with, and that also appears in full runtime image references.
#[cfg(unix)]
fn short_digest(reference: &str) -> Option<String> {
    Some(format!("sha256:{}", image_digest(reference)?.get(..12)?))
}

#[cfg(unix)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ExpressAction {
    Down,
    Enter,
    Save,
    NotFound,
}

/// Decides the next key to send to `nemoclaw onboard --express` from the
/// rendered 40-by-120 terminal screen.
#[cfg(unix)]
struct ExpressDriver {
    expected_agent: Option<String>,
    expected_runtime: Option<String>,
    answered_agent: bool,
    answered_runtime: bool,
    agent_steps: usize,
    runtime_steps: usize,
}

#[cfg(unix)]
impl ExpressDriver {
    fn new(expected_agent: Option<String>, expected_runtime: Option<String>) -> Self {
        Self {
            expected_agent,
            expected_runtime,
            answered_agent: false,
            answered_runtime: false,
            agent_steps: 0,
            runtime_steps: 0,
        }
    }

    fn next_action(&mut self, screen: &str) -> Option<ExpressAction> {
        // Match the fixed footer ("Enter  save") rather than the scrollable
        // body so long review reasons cannot clip it off a 40-row terminal.
        if screen.contains("Ready to set up") && screen.contains("Enter  save") {
            return Some(ExpressAction::Save);
        }
        let active = screen.lines().find(|line| {
            line.contains('●') && !line.contains("Sandbox image") && !line.contains("Service image")
        })?;
        let choose = |expected: Option<&str>, steps: &mut usize, answered: &mut bool| {
            let Some(digest) = expected.and_then(short_digest) else {
                *answered = true;
                return ExpressAction::Enter;
            };
            let selected_matches = active.contains(&digest)
                || screen
                    .lines()
                    .any(|line| line.contains("Selected image:") && line.contains(&digest));
            if selected_matches {
                *answered = true;
                ExpressAction::Enter
            } else if active.contains("Type another image") || *steps >= 128 {
                ExpressAction::NotFound
            } else {
                *steps += 1;
                ExpressAction::Down
            }
        };
        if !self.answered_runtime && screen.contains("Service image") {
            Some(choose(
                self.expected_runtime.as_deref(),
                &mut self.runtime_steps,
                &mut self.answered_runtime,
            ))
        } else if !self.answered_agent && screen.contains("Sandbox image") {
            Some(choose(
                self.expected_agent.as_deref(),
                &mut self.agent_steps,
                &mut self.answered_agent,
            ))
        } else {
            None
        }
    }
}

/// Author the deployment with `nemoclaw onboard --express` in a 40-by-120
/// pseudo-terminal, selecting the candidate images bound in `destination`
/// when multiple images exist on a persistent runner, confirm the review,
/// validate the saved file, and copy it to `destination` so the host model
/// cache and HCL scenario deploy what Express wrote.
#[cfg(unix)]
fn author_express(bundle: &Bundle, work: &Path, profile: &str, destination: &Path) {
    use nix::pty::{Winsize, openpty};
    use std::{io::Read as _, sync::Mutex, time::Instant};

    // When Live / HCL bound candidate images into `destination`, require
    // Express to select those exact digests so a persistent runner never
    // tests a stale image from another run.
    let expected_image = |pointer: &str| -> Option<String> {
        let text = fs::read_to_string(destination).ok()?;
        let value: Value = serde_saphyr::from_str(&text).ok()?;
        let image = value.pointer(pointer)?.as_str()?;
        (!image.is_empty() && !nemoclaw_sdk::config::is_placeholder_image(image))
            .then(|| image.to_owned())
    };
    let expected_agent = expected_image("/spec/sandboxes/assistant/image/ref");
    let expected_runtime = expected_image("/spec/services/super/image");

    let output_path = work.join("express.yaml");
    let _ = fs::remove_file(&output_path);
    let size = Winsize {
        ws_row: 40,
        ws_col: 120,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    let pty = openpty(Some(&size), None).unwrap();
    let cli = bundle
        .root()
        .join("bin")
        .join(nemoclaw_sdk::bundle::executable("nemoclaw"));
    let mut command = Command::new(&cli);
    command
        .args(["onboard", "--express", "--write-only", "--output"])
        .arg(&output_path)
        .env("TERM", "xterm-256color")
        .stdin(pty.slave.try_clone().unwrap())
        .stdout(pty.slave.try_clone().unwrap())
        .stderr(pty.slave.try_clone().unwrap());
    let mut child = command.spawn().unwrap();
    drop(command);
    drop(pty.slave);

    // Emulate the 40-by-120 screen so ratatui's cursor-positioned differential
    // updates assemble into complete rows instead of partial cell diffs.
    let screen = Arc::new(Mutex::new((
        vt100::Parser::new(size.ws_row, size.ws_col, 0),
        String::new(),
        Instant::now(),
        0u64,
    )));
    let reader = {
        let screen = Arc::clone(&screen);
        let mut master = fs::File::from(pty.master.try_clone().unwrap());
        std::thread::spawn(move || {
            let mut buffer = [0; 8192];
            while let Ok(read @ 1..) = master.read(&mut buffer) {
                let mut guard = screen.lock().unwrap();
                guard.0.process(&buffer[..read]);
                let contents = guard.0.screen().contents();
                // Compare the body below the animated header so the header's
                // hairline shimmer does not reset the frame-settle timer.
                let body_changed = contents.lines().skip(4).ne(guard.1.lines().skip(4));
                if !contents.trim().is_empty() && body_changed {
                    guard.1 = contents;
                    guard.2 = Instant::now();
                    guard.3 += 1;
                }
            }
        })
    };
    let mut master = fs::File::from(pty.master);
    let deadline = Instant::now() + Duration::from_secs(120);
    let mut driver = ExpressDriver::new(expected_agent.clone(), expected_runtime.clone());
    let (mut last_step_at, mut last_step_seq, mut last_review_enter) =
        (None::<Instant>, None::<u64>, None::<Instant>);
    let mut trace = vec![format!(
        "expected_agent={expected_agent:?} expected_runtime={expected_runtime:?}"
    )];
    let mut not_found = false;
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break Some(status);
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        let (shown, quiet, seq) = {
            let guard = screen.lock().unwrap();
            (guard.0.screen().contents(), guard.2.elapsed(), guard.3)
        };
        // Wait for each frame to settle so discovery finishes before a key
        // is sent.
        if quiet < Duration::from_millis(300) {
            std::thread::sleep(Duration::from_millis(100));
            continue;
        }
        // Never send another navigation key until the TUI emits at least one
        // frame after the previous key (or 5s elapse), so a slow redraw cannot
        // queue duplicate Down keys and skip past the candidate image.
        let ready_for_step = match (last_step_seq, last_step_at) {
            (Some(prev_seq), Some(at)) => seq > prev_seq || at.elapsed() > Duration::from_secs(5),
            _ => true,
        };
        let ready_for_save =
            last_review_enter.is_none_or(|at| at.elapsed() > Duration::from_secs(3));
        if shown.contains("Ready to set up") && shown.contains("Enter  save") {
            if ready_for_save {
                trace.push("action=Save".to_owned());
                last_review_enter = Some(Instant::now());
                let _ = master.write_all(b"\r");
            } else {
                std::thread::sleep(Duration::from_millis(100));
            }
        } else if ready_for_step {
            let active_preview = shown
                .lines()
                .find(|line| line.contains('●'))
                .map(str::trim)
                .unwrap_or("<none>");
            match driver.next_action(&shown) {
                Some(ExpressAction::Down) => {
                    trace.push(format!("action=Down active={active_preview}"));
                    last_step_at = Some(Instant::now());
                    last_step_seq = Some(seq);
                    let _ = master.write_all(b"\x1b[B");
                }
                Some(ExpressAction::Enter) => {
                    trace.push(format!("action=Enter active={active_preview}"));
                    last_step_at = Some(Instant::now());
                    last_step_seq = Some(seq);
                    let _ = master.write_all(b"\r");
                }
                Some(ExpressAction::Save) => {
                    if ready_for_save {
                        trace.push("action=Save".to_owned());
                        last_review_enter = Some(Instant::now());
                        let _ = master.write_all(b"\r");
                    }
                }
                Some(ExpressAction::NotFound) => {
                    trace.push(format!("action=NotFound active={active_preview}"));
                    not_found = true;
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                None => std::thread::sleep(Duration::from_millis(100)),
            }
        } else {
            std::thread::sleep(Duration::from_millis(100));
        }
    };
    drop(master);
    let _ = reader.join();
    let transcript = {
        let guard = screen.lock().unwrap();
        let current = guard.0.screen().contents();
        if current.trim().is_empty() {
            guard.1.clone()
        } else {
            current
        }
    };
    let report = format!("{}\n---\n{transcript}", trace.join("\n"));
    fs::write(work.join("onboard-express.txt"), &report).unwrap();
    assert!(
        !not_found,
        "candidate image digest was not offered by nemoclaw onboard --express:\n{report}"
    );
    assert!(
        status.is_some_and(|status| status.success()),
        "nemoclaw onboard --express failed ({status:?}):\n{report}"
    );
    let yaml = fs::read_to_string(&output_path).expect("nemoclaw onboard --express wrote no file");
    Document::parse(yaml.as_bytes()).expect("Express wrote an invalid document");
    let value: Value = serde_saphyr::from_str(&yaml).unwrap();
    assert_eq!(
        value
            .pointer("/spec/services/super/hardware/profile")
            .and_then(Value::as_str),
        Some(profile),
        "Express selected the wrong hardware profile:\n{yaml}"
    );
    assert_eq!(
        value
            .pointer("/spec/gateway/target/docker/engine")
            .and_then(Value::as_str),
        Some("unix:///var/run/docker.sock"),
        "Express did not target the local Docker socket:\n{yaml}"
    );
    assert!(
        nemoclaw_build::ci::model_cache::supports(&value),
        "Express document is not eligible for the host model cache:\n{yaml}"
    );
    for (pointer, expected) in [
        ("/spec/sandboxes/assistant/image/ref", expected_agent),
        ("/spec/services/super/image", expected_runtime),
    ] {
        let image = value
            .pointer(pointer)
            .and_then(Value::as_str)
            .unwrap_or_default();
        assert!(
            !image.is_empty() && !nemoclaw_sdk::config::is_placeholder_image(image),
            "Express left {pointer} unbound: {image}"
        );
        if let Some(expected) = expected {
            assert_eq!(
                image_digest(image),
                image_digest(&expected),
                "Express did not select this run's candidate image digest for {pointer}: \
                 got {image}, expected {expected}"
            );
        }
    }
    if destination != output_path {
        fs::copy(&output_path, destination).unwrap();
    }
}

/// For a case that a row of `examples/scenarios.md` names, writes the QA
/// team's run records to `results.json` in `reports`: each deployment's run ID
/// for each QA test, the tested commit, the result, and the workflow run, or
/// locally the reports directory, as the report.
fn write_results(case: &str, report: &str, reports: &Path) {
    let root = Path::new("../..");
    let Some(row) = nemoclaw_build::scenarios::read(root)
        .unwrap()
        .into_iter()
        .find(|row| row.case_id() == case)
    else {
        return;
    };
    let commit = var("GITHUB_SHA").unwrap_or_else(|_| {
        Command::new("git")
            .args(["rev-parse", "HEAD"])
            .output()
            .ok()
            .filter(|output| output.status.success())
            .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
            .unwrap_or_default()
    });
    let link = match (
        var("GITHUB_SERVER_URL"),
        var("GITHUB_REPOSITORY"),
        var("GITHUB_RUN_ID"),
    ) {
        (Ok(server), Ok(repository), Ok(run)) => format!(
            "{server}/{repository}/actions/runs/{run}/attempts/{}",
            var("GITHUB_RUN_ATTEMPT").unwrap_or_else(|_| "1".into())
        ),
        _ => reports.display().to_string(),
    };
    let outcomes = nemoclaw_build::scenarios::outcomes(report);
    let results = nemoclaw_build::scenarios::results(&row.ids, &outcomes, &commit, &link);
    fs::write(
        reports.join("results.json"),
        serde_json::to_vec_pretty(&results).unwrap(),
    )
    .unwrap();
}

#[test]
#[ignore = "live: recover this run's cached model mount after SDK destroy"]
fn model_cache_cleanup() {
    let config = var("NEMOCLAW_HCL_DOCUMENT").unwrap();
    let document: Value = serde_saphyr::from_str(&fs::read_to_string(config).unwrap()).unwrap();
    if !nemoclaw_build::ci::model_cache::supports_cleanup(&document) {
        return;
    }
    let uid = document["metadata"]["uid"].as_str().unwrap();
    let run = PathBuf::from(var("NEMOCLAW_HCL_RUN").unwrap());
    fs::create_dir_all(run.join("reports")).unwrap();
    let result = nemoclaw_build::ci::model_cache::cleanup(
        nemoclaw_build::ci::model_cache::Installed,
        uid,
        &run.join("reports"),
    );
    fs::write(
        run.join("reports/model-cache-cleanup.json"),
        json!({"succeeded": result.is_ok()}).to_string(),
    )
    .unwrap();
    result.expect("host model cache recovery failed; preserve this run");
}

#[test]
#[ignore = "live: remove this completed hardware run's retained Docker objects"]
fn retained_cleanup() {
    assert_eq!(var("NEMOCLAW_HCL_PERSISTENT").as_deref(), Ok("true"));
    let document =
        Document::parse(fs::File::open(var("NEMOCLAW_HCL_DOCUMENT").unwrap()).unwrap()).unwrap();
    // An interrupted run can leave running containers and gateway sandboxes.
    let force = var("NEMOCLAW_HCL_FORCE").as_deref() == Ok("true");
    let (uid, workspace) = (&document.metadata.uid, document.workspace());
    let owner = format!("label=nemoclaw.nvidia.com/uid={uid}");
    let sandbox = format!("label=openshell.ai/sandbox-namespace={workspace}-gateway");
    for filter in [sandbox, owner] {
        nemoclaw_build::ci::live::remove_retained(|| Command::new("docker"), &filter, force)
            .expect("retained Docker cleanup failed");
    }
}

fn docker(args: &[&str]) -> String {
    nemoclaw_build::ci::live::docker_lines(
        Command::new("docker")
            .args(["--host", "unix:///var/run/docker.sock"])
            .args(args),
    )
    .expect("Docker observation failed")
    .join("\n")
}

fn docker_list(args: &[&str], filter: &str) -> Vec<String> {
    let args: Vec<_> = args.iter().copied().chain([filter]).collect();
    docker(&args).lines().map(str::to_owned).collect()
}

#[test]
#[ignore = "live: independently verifies owned Docker objects after SDK destroy"]
fn docker_cleanup() {
    let run = PathBuf::from(var("NEMOCLAW_HCL_RUN").unwrap());
    let document =
        Document::parse(fs::File::open(var("NEMOCLAW_HCL_DOCUMENT").unwrap()).unwrap()).unwrap();
    let workspace = document.workspace();
    let owner = format!("label=nemoclaw.nvidia.com/uid={}", document.metadata.uid);
    let sandbox = format!("label=openshell.ai/sandbox-namespace={workspace}-gateway");
    let containers = &["container", "ls", "--all", "--quiet", "--filter"];
    let mut clean = docker_list(containers, &sandbox).is_empty();
    for id in docker_list(containers, &owner) {
        let rows: Vec<Value> =
            serde_json::from_str(&docker(&["container", "inspect", &id])).unwrap();
        clean &= rows.len() == 1
            && rows[0]["Name"] == format!("/{workspace}-gateway-initialize")
            && rows[0]["State"]["Status"] == "exited"
            && rows[0]["State"]["ExitCode"] == 0;
    }
    let volumes = nemoclaw_e2e::state::docker_volumes(&run.join("deployment"));
    if volumes.is_err() {
        fs::write(
            run.join("reports/cleanup.json"),
            json!({"succeeded":false,"state":"unavailable"}).to_string(),
        )
        .unwrap();
    }
    let volumes = volumes.expect("deployment state unavailable; preserve this run");
    for (kind, expected) in [
        ("volume", volumes),
        ("network", vec![format!("{workspace}-network")]),
    ] {
        clean &= docker_list(&[kind, "ls", "--format", "{{.Name}}", "--filter"], &owner)
            .iter()
            .all(|name| expected.contains(name));
    }
    fs::write(
        run.join("reports/cleanup.json"),
        json!({"succeeded":clean}).to_string(),
    )
    .unwrap();
    assert!(
        clean,
        "owned Docker objects remain outside the retained state"
    );
}

/// Invoke one target's agent. The published report records the outcome; the
/// reply text stays in the private work directory for `hcl/verifier`.
#[tokio::test]
#[ignore = "run by tests/e2e/hcl/verifier for one target"]
async fn probe() {
    let input = |name: &str| var(format!("NEMOCLAW_HCL_{name}")).unwrap();
    let (state, agent) = (PathBuf::from(input("STATE")), input("AGENT"));
    let document = Document::parse(fs::File::open(input("CONFIG")).unwrap()).unwrap();
    let sandbox = document
        .sandboxes()
        .find(|s| s.agent.name == agent)
        .unwrap();
    let recorded = sandbox_binding(&state, sandbox.name);
    let runtime = runtime_id(&state, sandbox.name);
    let request: Value = serde_json::from_str(&input("REQUEST")).unwrap();
    // A managed Kubernetes gateway is reached through a port-forward that the
    // connection holds, as the SDK's providers reach it. A gateway published
    // through expose is dialed at its endpoint instead, as another client
    // would dial it, with the same client certificate and token.
    let published = document
        .spec
        .gateway
        .as_kubernetes()
        .and_then(|cluster| Some(cluster.expose.as_ref()?.endpoint.clone()));
    let (_forward, client) = match kubernetes_operations(&document, &state).await {
        Some(operations) => {
            let (forward, client) =
                kubernetes_gateway(&operations, &recorded, published.as_deref()).await;
            (Some(forward), client)
        }
        None => {
            let connection = document.spec.gateway.connection();
            (
                None,
                OpenShell::connect(&connection, Arc::new(EnvironmentSecrets)).unwrap(),
            )
        }
    };
    let binding = fabric_provider::fabric_binding(recorded).unwrap();
    let response = client.invoke_agent(&binding, &runtime, &request).await.ok();
    let field = |name: &str| response.as_ref().and_then(|r| r.pointer(name)?.as_str());
    let reply = field(&input("RESPONSE_POINTER")).unwrap_or_default();
    let report = json!({
        "agent": {"expected": agent, "observed": field("/agent_name")},
        "runtime": {"expected": runtime, "observed": field("/runtime_id")},
        "succeeded": response.as_ref().is_some_and(|r| successful_invocation(r.to_string().as_bytes())),
        "reply": !reply.trim().is_empty(),
    });
    fs::write(input("REPLY"), reply).unwrap();
    fs::write(input("REPORT"), report.to_string()).unwrap();
}

/// Request one service a sandbox exposes, as a person would with what apply
/// reports: read the interface's token in the sandbox and forward its port
/// with the pinned OpenShell CLI, then send one request, with the token as a
/// Bearer credential when there is one. A service without a token file can
/// name the page global that holds its session token, which a browser reads
/// from the page. With a prompt, the request is a browser chat instead: see
/// `browser_chat`. The published report holds the status, how a chat's
/// connection ended early, and where the token appears that it must not: in
/// the deployment's state or apply's output. The token stays in memory and the
/// body in the private work directory for `hcl/interface`.
#[tokio::test]
#[ignore = "run by tests/e2e/hcl/interface for one target"]
async fn interface() {
    use std::{
        net::{TcpListener, TcpStream},
        process::Stdio,
        time::Instant,
    };
    let input = |name: &str| var(format!("NEMOCLAW_HCL_{name}")).unwrap();
    let sandbox = input("SANDBOX");
    let token = match input("TOKEN_PATH").as_str() {
        "" => None,
        path => {
            let output = sandbox_exec(&sandbox, &["cat", path]).output().unwrap();
            assert!(output.status.success(), "cannot read the interface's token");
            Some(String::from_utf8(output.stdout).unwrap().trim().to_owned())
        }
    };
    // NemoClaw reports where an interface's token is and never reads it, so
    // the token must be in neither the deployment's state nor apply's output.
    let state = PathBuf::from(input("STATE"));
    assert!(
        state.join("terraform.tfstate").is_file(),
        "the deployment has no state"
    );
    let mut exposed = Vec::new();
    if let Some(token) = &token {
        if holds(&state, token.as_bytes()) {
            exposed.push("the deployment's state");
        }
        if input("REPORTED").contains(token.as_str()) {
            exposed.push("apply's output");
        }
    }
    let local = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let mut forward = openshell()
        .args([
            "forward",
            "service",
            &sandbox,
            "--target-port",
            &input("PORT"),
        ])
        .args(["--local", &format!("127.0.0.1:{local}")])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    // The forward listens once OpenShell sets it up, and its first connection
    // can still fail while the tunnel opens.
    let deadline = Instant::now() + Duration::from_secs(30);
    while TcpStream::connect(("127.0.0.1", local)).is_err() {
        assert!(Instant::now() < deadline, "the forward does not listen");
        std::thread::sleep(Duration::from_millis(200));
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .build()
        .unwrap();
    let base = format!("http://127.0.0.1:{local}");
    let token = match input("PAGE_TOKEN").as_str() {
        "" => token,
        name => {
            let (_, page) = through_forward(|| client.get(&base), deadline).await;
            page_global(&page, name)
        }
    };
    let (status, text, closed) = match input("PROMPT").as_str() {
        "" => {
            let url = format!("{base}{}", input("PATH"));
            let body = input("BODY");
            let (status, text) = through_forward(
                || {
                    let request = if body.is_empty() {
                        client.get(&url)
                    } else {
                        client
                            .post(&url)
                            .header("Content-Type", "application/json")
                            .body(body.clone())
                    };
                    match &token {
                        Some(token) => request.bearer_auth(token),
                        None => request,
                    }
                },
                deadline,
            )
            .await;
            (status, text, None)
        }
        prompt => {
            let path = input("PATH");
            let token = token.as_deref().unwrap_or_default();
            browser_chat(local, &path, token, prompt, &input("CONTAINS"), deadline).await
        }
    };
    let _ = forward.kill();
    let _ = forward.wait();
    fs::write(input("RESPONSE"), text).unwrap();
    fs::write(
        input("REPORT"),
        json!({"sandbox": sandbox, "port": input("PORT"), "status": status,
            "closed": closed, "exposed": exposed})
        .to_string(),
    )
    .unwrap();
}

/// Chat in the terminal UI that a page serves over a WebSocket at `path`, as
/// a browser does in Hermes's dashboard at `/api/pty`: connect with the
/// page's session token and the page's origin, wait for the screen to draw and
/// settle, type the prompt, then Enter on its own, which a terminal UI would
/// otherwise read as part of a paste, and read the screen until it shows
/// `reply`. Returns the upgrade's status, what the screen showed after the
/// prompt, and how the connection ended if it ended first.
async fn browser_chat(
    local: u16,
    path: &str,
    token: &str,
    prompt: &str,
    reply: &str,
    deadline: std::time::Instant,
) -> (u16, String, Option<String>) {
    use futures_util::{SinkExt as _, StreamExt as _};
    use std::time::Instant;
    use tokio_tungstenite::tungstenite::{Error, Message, client::IntoClientRequest as _};
    let mut url = url::Url::parse(&format!("ws://127.0.0.1:{local}{path}")).unwrap();
    url.query_pairs_mut().append_pair("token", token);
    let origin = format!("http://127.0.0.1:{local}");
    let (mut chat, status) = loop {
        let mut request = url.as_str().into_client_request().unwrap();
        request
            .headers_mut()
            .insert("Origin", origin.parse().unwrap());
        match tokio_tungstenite::connect_async(request).await {
            Ok((chat, response)) => break (chat, response.status().as_u16()),
            // Hermes closes a socket with 4401 for a bad credential and 4403
            // for a host or origin it doesn't trust, before accepting it,
            // which uvicorn sends as 403 to the upgrade.
            Err(Error::Http(response)) => {
                let status = response.status().as_u16();
                let why = if status == 403 {
                    "the dashboard refused the session token (4401) or the origin (4403); its log says which"
                } else {
                    "the dashboard refused the WebSocket"
                };
                return (status, String::new(), Some(format!("HTTP {status}: {why}")));
            }
            Err(_) if Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            Err(error) => panic!("the WebSocket through the forward failed: {error}"),
        }
    };
    let mut screen = Vec::new();
    let mut typed = None;
    let started = Instant::now();
    let (mut drawn, mut quiet_since) = (None::<Instant>, Instant::now());
    let closed = loop {
        if started.elapsed() > Duration::from_secs(90) {
            break None;
        }
        let output = match tokio::time::timeout(Duration::from_millis(500), chat.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => text.as_bytes().to_vec(),
            Ok(Some(Ok(Message::Binary(bytes)))) => bytes.to_vec(),
            Ok(Some(Ok(Message::Close(frame)))) => {
                break Some(match frame {
                    Some(frame) => {
                        format!("closed with {}: {}", u16::from(frame.code), frame.reason)
                    }
                    None => "closed without a code".to_owned(),
                });
            }
            Ok(Some(Err(error))) => break Some(format!("failed: {error}")),
            Ok(None) => break Some("closed without a code".to_owned()),
            Ok(Some(Ok(_))) | Err(_) => Vec::new(),
        };
        if !output.is_empty() {
            screen.extend_from_slice(&output);
            quiet_since = Instant::now();
            drawn.get_or_insert(quiet_since);
        }
        match typed {
            Some(at) if visible(&screen[at..]).contains(reply) => break None,
            // Type once the terminal UI has drawn and gone quiet; its title
            // can keep changing, so type 8 seconds after it drew regardless.
            None if drawn.is_some_and(|drawn| {
                quiet_since.elapsed() > Duration::from_secs(2)
                    || drawn.elapsed() > Duration::from_secs(8)
            }) =>
            {
                chat.send(Message::text(prompt)).await.unwrap();
                tokio::time::sleep(Duration::from_millis(500)).await;
                chat.send(Message::text("\r")).await.unwrap();
                typed = Some(screen.len());
            }
            _ => {}
        }
    };
    let _ = chat.close(None).await;
    (status, visible(&screen[typed.unwrap_or(0)..]), closed)
}

/// Whether a file under `directory`, without following links, holds `text`.
fn holds(directory: &std::path::Path, text: &[u8]) -> bool {
    fs::read_dir(directory)
        .into_iter()
        .flatten()
        .flatten()
        .any(|entry| match entry.file_type() {
            Ok(kind) if kind.is_dir() => holds(&entry.path(), text),
            Ok(kind) if kind.is_file() => fs::read(entry.path())
                .is_ok_and(|bytes| bytes.windows(text.len()).any(|window| window == text)),
            _ => false,
        })
}

/// The status and body of a request through a forward, retried until
/// `deadline` while the forward's tunnel opens.
async fn through_forward(
    request: impl Fn() -> reqwest::RequestBuilder,
    deadline: std::time::Instant,
) -> (u16, String) {
    loop {
        match request().send().await {
            Ok(response) => {
                let status = response.status().as_u16();
                return (status, response.text().await.unwrap_or_default());
            }
            Err(_) if std::time::Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            Err(error) => panic!("the request through the forward failed: {error}"),
        }
    }
}

/// The string that a page's script assigns to `window.NAME`.
fn page_global(page: &str, name: &str) -> Option<String> {
    let global = format!("window.{name}");
    let value = page[page.find(&global)? + global.len()..]
        .trim_start()
        .strip_prefix('=')?;
    serde_json::Deserializer::from_str(value)
        .into_iter()
        .next()?
        .ok()
}

/// The pinned OpenShell CLI, on the gateway and workspace that apply reports.
fn openshell() -> Command {
    let input = |name: &str| var(format!("NEMOCLAW_HCL_{name}")).unwrap();
    let mut command = Command::new(input("OPENSHELL"));
    command
        .env_remove("OPENSHELL_GATEWAY")
        .env("OPENSHELL_GATEWAY_ENDPOINT", input("ENDPOINT"))
        .env("OPENSHELL_WORKSPACE", input("WORKSPACE"))
        .stdin(std::process::Stdio::null());
    command
}

/// `openshell sandbox exec` of `command` in `sandbox`, as a person would run
/// it.
fn sandbox_exec(sandbox: &str, command: &[&str]) -> Command {
    let mut exec = openshell();
    exec.args(["sandbox", "exec", "-n", sandbox, "--no-tty", "--"])
        .args(command);
    exec
}

/// Run one command in a sandbox with `openshell sandbox exec`, or on a managed
/// Kubernetes gateway with the gateway's exec, through the port-forward that
/// `probe` uses. Without a sandbox, run the OpenShell CLI itself with the
/// command as its arguments, on the gateway and workspace apply reports. The
/// published report holds its exit status and whether its output contains the
/// expected text and none of the forbidden text: standard output and error
/// together from the CLI, standard output alone from the gateway's exec, which
/// keeps no standard error. The output stays in the private work directory.
#[tokio::test]
#[ignore = "run by tests/e2e/hcl/command for one target"]
async fn command() {
    let input = |name: &str| var(format!("NEMOCLAW_HCL_{name}")).unwrap();
    let sandbox = input("SANDBOX");
    let command: Vec<String> = serde_json::from_str(&input("COMMAND")).unwrap();
    let state = PathBuf::from(input("STATE"));
    let document = Document::parse(fs::File::open(input("CONFIG")).unwrap()).unwrap();
    let (exit_code, text) = match kubernetes_operations(&document, &state).await {
        Some(operations) => {
            assert!(!sandbox.is_empty(), "a Kubernetes target names its sandbox");
            let binding = sandbox_binding(&state, &sandbox);
            let (_forward, client) = kubernetes_gateway(&operations, &binding, None).await;
            let (code, output) = client
                .exec_bound(&binding, command, Default::default(), 60)
                .await
                .unwrap();
            (Some(code), output)
        }
        None => {
            let command: Vec<&str> = command.iter().map(String::as_str).collect();
            let output = if sandbox.is_empty() {
                openshell().args(&command).output().unwrap()
            } else {
                sandbox_exec(&sandbox, &command).output().unwrap()
            };
            let mut text = output.stdout;
            text.extend_from_slice(&output.stderr);
            (output.status.code(), text)
        }
    };
    let text = String::from_utf8_lossy(&text);
    let (contains, excludes) = (input("CONTAINS"), input("EXCLUDES"));
    let matched = text.contains(&contains) && (excludes.is_empty() || !text.contains(&excludes));
    fs::write(input("OUTPUT"), text.as_bytes()).unwrap();
    fs::write(
        input("REPORT"),
        json!({"sandbox": sandbox, "exit_code": exit_code, "matched": matched}).to_string(),
    )
    .unwrap();
}

/// The SDK's operations on the cluster of `document`'s managed Kubernetes
/// gateway, keeping their state under the deployment's `state`, or `None` for
/// another gateway.
async fn kubernetes_operations(
    document: &Document,
    state: &std::path::Path,
) -> Option<nemoclaw_sdk::kubernetes::operations::Operations> {
    let kubernetes = document.spec.gateway.as_kubernetes()?;
    let target = nemoclaw_sdk::kubernetes::ClusterTarget {
        kubeconfig: var(&kubernetes.kubeconfig.as_ref().unwrap().env)
            .unwrap()
            .into(),
        context: kubernetes.context.clone().unwrap(),
    };
    Some(nemoclaw_sdk::kubernetes::operations::Operations {
        client: nemoclaw_sdk::kubernetes::connect(&target).await.unwrap(),
        state: state.join("kubernetes"),
    })
}

/// Open a terminal UI in a sandbox with `openshell sandbox exec --tty` in a
/// 40-by-120 pseudo-terminal, as a person would from a terminal: wait for the
/// ready text, type the prompt, then Enter, which a terminal UI reads as a
/// paste when it arrives with the prompt; wait for the reply; then press
/// Ctrl-D and wait for the command to exit. A `TOKEN` argument becomes the
/// token that `TOKEN_PATH` names, read with `openshell sandbox exec`. The
/// published report holds the exit status and the steps that saw their text;
/// the screen output and the token stay private for `hcl/terminal`.
#[cfg(unix)]
#[test]
#[ignore = "run by tests/e2e/hcl/terminal for one target"]
fn terminal() {
    use nix::pty::{Winsize, openpty};
    use std::{io::Read as _, sync::Mutex, time::Instant};
    let input = |name: &str| var(format!("NEMOCLAW_HCL_{name}")).unwrap();
    let sandbox = input("SANDBOX");
    let token = match input("TOKEN_PATH").as_str() {
        "" => None,
        path => {
            let output = sandbox_exec(&sandbox, &["cat", path]).output().unwrap();
            assert!(output.status.success(), "cannot read the interface's token");
            Some(String::from_utf8(output.stdout).unwrap().trim().to_owned())
        }
    };
    let command: Vec<String> = serde_json::from_str(&input("COMMAND")).unwrap();
    let command: Vec<&str> = command
        .iter()
        .map(|argument| match (&token, argument.as_str()) {
            (Some(token), "TOKEN") => token.as_str(),
            _ => argument.as_str(),
        })
        .collect();
    let size = Winsize {
        ws_row: 40,
        ws_col: 120,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    let pty = openpty(Some(&size), None).unwrap();
    let mut exec = openshell();
    exec.args(["sandbox", "exec", "-n", &sandbox, "--tty", "--"])
        .args(&command)
        .stdin(pty.slave.try_clone().unwrap())
        .stdout(pty.slave.try_clone().unwrap())
        .stderr(pty.slave.try_clone().unwrap());
    let mut child = exec.spawn().unwrap();
    // Reading the terminal ends once no process holds its other side open.
    drop(exec);
    drop(pty.slave);
    let screen = Arc::new(Mutex::new(Vec::new()));
    let reader = {
        let screen = Arc::clone(&screen);
        let mut master = fs::File::from(pty.master.try_clone().unwrap());
        std::thread::spawn(move || {
            let mut buffer = [0; 8192];
            // Reading fails with EIO once the command closes the terminal.
            while let Ok(read @ 1..) = master.read(&mut buffer) {
                screen.lock().unwrap().extend_from_slice(&buffer[..read]);
            }
        })
    };
    let mut master = fs::File::from(pty.master);
    let shown = |text: &str, within: Duration| {
        let deadline = Instant::now() + within;
        loop {
            if visible(&screen.lock().unwrap()).contains(text) {
                return true;
            }
            if Instant::now() > deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    };
    let ready = shown(&input("READY"), Duration::from_secs(60));
    let replied = ready && {
        master.write_all(input("PROMPT").as_bytes()).unwrap();
        std::thread::sleep(Duration::from_millis(500));
        master.write_all(b"\r").unwrap();
        shown(&input("REPLY"), Duration::from_secs(60))
    };
    let _ = master.write_all(b"\x04");
    let deadline = Instant::now() + Duration::from_secs(30);
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break Some(status);
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(Duration::from_millis(200));
    };
    drop(master);
    let _ = reader.join();
    fs::write(input("OUTPUT"), visible(&screen.lock().unwrap())).unwrap();
    fs::write(
        input("REPORT"),
        json!({"sandbox": sandbox, "ready": ready, "replied": replied,
            "exit_code": status.and_then(|status| status.code())})
        .to_string(),
    )
    .unwrap();
}

/// What a terminal shows of `output`, roughly: its text without control
/// sequences.
fn visible(output: &[u8]) -> String {
    let text = String::from_utf8_lossy(output);
    let mut shown = String::with_capacity(text.len());
    let mut characters = text.chars().peekable();
    while let Some(character) = characters.next() {
        match (character, characters.peek()) {
            // CSI: parameters and intermediates, then one final byte. Cursor
            // forward, `C`, skips cells that show as spaces.
            ('\x1b', Some('[')) => {
                characters.next();
                let mut parameters = String::new();
                for character in characters.by_ref() {
                    if ('@'..='~').contains(&character) {
                        if character == 'C' {
                            let cells = parameters.parse().unwrap_or(1).max(1);
                            shown.extend(std::iter::repeat_n(' ', cells));
                        }
                        break;
                    }
                    parameters.push(character);
                }
            }
            // OSC, DCS and the like: up to BEL or ST.
            ('\x1b', Some(']' | 'P' | '_' | '^')) => {
                while let Some(character) = characters.next() {
                    if character == '\x07'
                        || (character == '\x1b' && characters.next_if_eq(&'\\').is_some())
                    {
                        break;
                    }
                }
            }
            // A character set designation: two more characters.
            ('\x1b', Some('(' | ')')) => {
                characters.next();
                characters.next();
            }
            ('\x1b', Some(_)) => {
                characters.next();
            }
            (character, _) if character.is_control() && character != '\n' => {}
            (character, _) => shown.push(character),
        }
    }
    shown
}

/// The managed Kubernetes gateway that `binding` records, reached as the
/// SDK's providers reach it: through the port-forward the returned connection
/// holds, with the token and TLS files in its environment. With `published`,
/// the client dials that endpoint instead of the forward.
async fn kubernetes_gateway(
    operations: &nemoclaw_sdk::kubernetes::operations::Operations,
    binding: &nemoclaw_sdk::backend::Row,
    published: Option<&str>,
) -> (nemoclaw_sdk::kubernetes::Connection, OpenShell) {
    use nemoclaw_sdk::{
        ObservationError,
        config::{ExternalGateway, FileRef, Gateway, SecretRef, TLS},
        kubernetes::{CA_ENV, CERT_ENV, KEY_ENV, Spec, TOKEN_ENV},
    };
    struct Values(std::collections::BTreeMap<String, String>);
    impl openshell_provider::Secrets for Values {
        fn resolve(&self, key: &str) -> Result<String, ObservationError> {
            self.0
                .get(key)
                .cloned()
                .ok_or(ObservationError::Authentication)
        }
    }
    let spec: Spec = binding
        .get("gateway_kubernetes")
        .and_then(|spec| serde_json::from_str(spec).ok())
        .expect("the binding names a managed Kubernetes gateway");
    let connection = operations.connect(&spec).await.unwrap();
    let file = |env: &str| FileRef { env: env.into() };
    let gateway = Gateway::External(ExternalGateway {
        endpoint: published.unwrap_or(connection.endpoint()).to_owned(),
        credential: Some(SecretRef {
            env: TOKEN_ENV.into(),
        }),
        tls: Some(TLS {
            ca: file(CA_ENV),
            certificate: Some(file(CERT_ENV)),
            key: Some(file(KEY_ENV)),
        }),
        ..Default::default()
    });
    let client = OpenShell::connect(
        &gateway.connection(),
        Arc::new(Values(connection.environment())),
    )
    .unwrap();
    (connection, client)
}

/// Create the existing OIDC issuer a kind case names: the SDK's development
/// issuer material for its service and namespace, the objects that serve its
/// discovery document and key set, and one token for the case's audience.
/// OpenTofu cannot sign the token, which must come from the issuer's key. The
/// token goes only to a private credentials file, which the cli and verifier
/// modules export as the case's `token.env`; it is valid for an hour.
#[test]
#[ignore = "run by tests/e2e/hcl/kind for a case with an existing OIDC issuer"]
fn issuer() {
    use nemoclaw_sdk::kubernetes::{auth::Development, issuer};
    let input = |name: &str| var(format!("NEMOCLAW_HCL_{name}")).unwrap();
    let (name, namespace) = (input("ISSUER_NAME"), input("ISSUER_NAMESPACE"));
    let material = Development::new(input("KEYS").into(), &name, &namespace, &input("AUDIENCE"))
        .ensure()
        .unwrap();
    assert_eq!(
        material.issuer(),
        input("ISSUER"),
        "the case names this issuer"
    );
    fs::write(
        input("OBJECTS"),
        serde_json::to_vec(&issuer::objects(&material, &name, &namespace)).unwrap(),
    )
    .unwrap();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let token = PathBuf::from(input("TOKEN"));
    fs::create_dir_all(token.parent().unwrap()).unwrap();
    let mut file = fs::OpenOptions::new();
    file.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut file, 0o600);
    file.open(token)
        .unwrap()
        .write_all(material.token(i64::try_from(now).unwrap()).as_bytes())
        .unwrap();
}

/// Hand a kind case the CA of the external gateway that its kind module
/// installed, as an operator hands it to clients: read `ca.crt` from the
/// Secret that the chart's PKI job wrote, in the kubeconfig's current context,
/// write it to a private file, and write that file's path to the private
/// credentials file that the cli and verifier modules export as the case's
/// `tls.ca` variable.
#[tokio::test]
#[ignore = "run by tests/e2e/hcl/kind for a case with an external gateway"]
async fn gateway_ca() {
    use k8s_openapi::api::core::v1::Secret;
    let input = |name: &str| var(format!("NEMOCLAW_HCL_{name}")).unwrap();
    let kubeconfig = PathBuf::from(input("KUBECONFIG"));
    let context = kube::config::Kubeconfig::read_from(&kubeconfig)
        .unwrap()
        .current_context
        .expect("the case's kubeconfig selects its cluster");
    let target = nemoclaw_sdk::kubernetes::ClusterTarget {
        kubeconfig,
        context,
    };
    let client = nemoclaw_sdk::kubernetes::connect(&target).await.unwrap();
    let secret = kube::Api::<Secret>::namespaced(client, &input("NAMESPACE"))
        .get(&input("SECRET"))
        .await
        .unwrap();
    let ca = secret
        .data
        .and_then(|mut data| data.remove("ca.crt"))
        .expect("the chart's PKI job wrote the gateway's CA");
    let private = |path: &Path, bytes: &[u8]| {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut file = fs::OpenOptions::new();
        file.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut file, 0o600);
        file.open(path).unwrap().write_all(bytes).unwrap();
    };
    let path = PathBuf::from(input("CA"));
    private(&path, &ca.0);
    private(
        Path::new(&input("CREDENTIAL")),
        path.to_str().unwrap().as_bytes(),
    );
}

/// The message of the admission policy that `admission` creates: one word, so
/// that OpenTofu's line wrapping can't split it in the CLI's error.
const REFUSAL: &str = "nemoclaw-live-test-refuses-statefulsets";

/// Refuse or allow StatefulSets in a kind case's namespace with a
/// `ValidatingAdmissionPolicy`, so that a gateway install fails after Helm has
/// stored its release (#14155). `refuse` creates the policy and its binding and
/// reports whether the API server enforces them within a minute; `allow`
/// removes them and reports how many records of the gateway's release remain
/// and which resources the state binds.
#[tokio::test]
#[ignore = "run by tests/e2e/hcl/admission for a kind case"]
async fn admission() {
    use k8s_openapi::api::{
        admissionregistration::v1::{ValidatingAdmissionPolicy, ValidatingAdmissionPolicyBinding},
        apps::v1::StatefulSet,
        core::v1::Secret,
    };
    use kube::{
        Api,
        api::{DeleteParams, ListParams, PostParams},
    };
    let input = |name: &str| var(format!("NEMOCLAW_HCL_{name}")).unwrap();
    let document = Document::parse(fs::File::open(input("CONFIG")).unwrap()).unwrap();
    let kubernetes = document
        .spec
        .gateway
        .as_kubernetes()
        .expect("a kind case has a managed Kubernetes gateway");
    let target = nemoclaw_sdk::kubernetes::ClusterTarget {
        kubeconfig: var(&kubernetes.kubeconfig.as_ref().unwrap().env)
            .unwrap()
            .into(),
        context: kubernetes.context.clone().unwrap(),
    };
    let client = nemoclaw_sdk::kubernetes::connect(&target).await.unwrap();
    let namespace = &kubernetes.namespace;
    // Cluster-scoped, so named for the case's namespace.
    let name = format!("{namespace}-refuse-statefulsets");
    let policies = Api::<ValidatingAdmissionPolicy>::all(client.clone());
    let bindings = Api::<ValidatingAdmissionPolicyBinding>::all(client.clone());
    let report = match input("ACTION").as_str() {
        "refuse" => {
            let policy = serde_json::from_value(json!({
                "metadata": {"name": name},
                "spec": {
                    "failurePolicy": "Fail",
                    "matchConstraints": {"resourceRules": [{
                        "apiGroups": ["apps"], "apiVersions": ["v1"],
                        "operations": ["CREATE"], "resources": ["statefulsets"],
                    }]},
                    "validations": [{"expression": "false", "message": REFUSAL}],
                },
            }))
            .unwrap();
            let binding = serde_json::from_value(json!({
                "metadata": {"name": name},
                "spec": {
                    "policyName": name, "validationActions": ["Deny"],
                    "matchResources": {"namespaceSelector": {"matchLabels": {
                        "kubernetes.io/metadata.name": namespace,
                    }}},
                },
            }))
            .unwrap();
            policies
                .create(&PostParams::default(), &policy)
                .await
                .unwrap();
            bindings
                .create(&PostParams::default(), &binding)
                .await
                .unwrap();
            // The API server enforces a new policy once it has loaded it: wait
            // until it refuses a dry-run StatefulSet.
            let probe: StatefulSet = serde_json::from_value(json!({
                "metadata": {"name": "admission-probe"},
                "spec": {
                    "serviceName": "admission-probe",
                    "selector": {"matchLabels": {"probe": "admission"}},
                    "template": {
                        "metadata": {"labels": {"probe": "admission"}},
                        "spec": {"containers": [{"name": "probe", "image": "probe"}]},
                    },
                },
            }))
            .unwrap();
            let sets = Api::<StatefulSet>::namespaced(client.clone(), namespace);
            let dry_run = PostParams {
                dry_run: true,
                ..Default::default()
            };
            let mut refusing = false;
            for _ in 0..60 {
                if let Err(error) = sets.create(&dry_run, &probe).await
                    && error.to_string().contains(REFUSAL)
                {
                    refusing = true;
                    break;
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            json!({"refusing": refusing})
        }
        "allow" => {
            bindings
                .delete(&name, &DeleteParams::default())
                .await
                .unwrap();
            policies
                .delete(&name, &DeleteParams::default())
                .await
                .unwrap();
            let state = PathBuf::from(input("STATE"));
            let (release, release_namespace) = gateway_release(&state);
            let records = Api::<Secret>::namespaced(client.clone(), &release_namespace)
                .list(&ListParams::default().labels(&format!("owner=helm,name={release}")))
                .await
                .unwrap()
                .items
                .len();
            json!({"releases": records, "bound": bound(&state)})
        }
        action => panic!("unknown admission action {action}"),
    };
    fs::write(input("REPORT"), report.to_string()).unwrap();
}

/// The row for the time `tofu test` spends destroying the runs' state after
/// the last run. Parentheses can't occur in a run block's name.
const CLEANUP: &str = "(cleanup)";

/// How long each run block took, in order, then the cleanup, from the debug
/// lines OpenTofu's test runner writes to its core log. `tofu test -json`
/// can't time them: OpenTofu 1.13 reports a file's runs only after the file
/// ends, all with one timestamp. A run lasts until the next run or the
/// cleanup starts, and the last until the test runner's last line. Only these
/// lines are read, so no value from the deployment reaches the table.
fn run_durations(log: &str) -> Vec<(String, Duration)> {
    let format = time::format_description::parse_borrowed::<2>(
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond]\
         [offset_hour sign:mandatory][offset_minute]",
    )
    .unwrap();
    let mut starts: Vec<(String, time::OffsetDateTime)> = Vec::new();
    let mut end = None;
    for line in log.lines() {
        let Some((stamp, message)) = line.split_once(" [DEBUG] ") else {
            continue;
        };
        // A UTC host logs `Z` in place of the numeric offset.
        let stamp = match stamp.strip_suffix('Z') {
            Some(utc) => std::borrow::Cow::Owned(format!("{utc}+0000")),
            None => std::borrow::Cow::Borrowed(stamp),
        };
        let Ok(at) = time::OffsetDateTime::parse(&stamp, &format) else {
            continue;
        };
        if let Some(run) = message.strip_prefix("TestFileRunner: starting validate for ") {
            let name = run.rsplit_once('/').map_or(run, |(_, name)| name);
            starts.push((name.to_owned(), at));
        } else if message.starts_with("TestStateManager: cleaning up state for ") {
            if starts.last().is_some_and(|(name, _)| name != CLEANUP) {
                starts.push((CLEANUP.to_owned(), at));
            }
        } else if !message.starts_with("TestFileRunner: ") {
            continue;
        }
        end = Some(at);
    }
    let ends = starts.iter().skip(1).map(|(_, at)| *at).chain(end);
    starts
        .iter()
        .zip(ends)
        .map(|((name, start), end)| {
            let took = (end - *start).try_into().unwrap_or_default();
            (name.clone(), took)
        })
        .collect()
}

/// A Markdown table of each run's seconds, headed by their total.
fn timing_table(case: &str, runs: &[(String, Duration)]) -> String {
    let total: Duration = runs.iter().map(|(_, took)| *took).sum();
    let mut table = format!(
        "#### Runs of the {case} case: {:.1} s\n\n| Run | Time |\n|---|---|\n",
        total.as_secs_f64()
    );
    for (run, took) in runs {
        table.push_str(&format!("| {run} | {:.1} s |\n", took.as_secs_f64()));
    }
    table
}

/// OpenTofu's core log of one `tofu test`, which OpenTofu appends to. It can
/// hold provider configuration and plan values, so it is created empty and
/// owner-only, never printed, and removed once read or when the test panics.
struct CoreLog(PathBuf);

impl CoreLog {
    fn create(path: PathBuf) -> Self {
        // A log left by a killed run may have another mode; start a new one.
        let _ = fs::remove_file(&path);
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        options.open(&path).unwrap();
        Self(path)
    }

    /// The runs' durations; the log is removed when `self` drops.
    fn run_durations(self) -> Vec<(String, Duration)> {
        fs::read(&self.0)
            .map(|log| run_durations(&String::from_utf8_lossy(&log)))
            .unwrap_or_default()
    }
}

impl Drop for CoreLog {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// Print how long each run took, and add it to the GitHub job summary, where
/// nextest shows nothing of a passing test.
fn report_timings(case: &str, runs: &[(String, Duration)]) {
    if runs.is_empty() {
        eprintln!("OpenTofu's log times no run of the {case} case");
        return;
    }
    let table = timing_table(case, runs);
    eprintln!("{table}");
    if let Some(summary) = std::env::var_os("GITHUB_STEP_SUMMARY") {
        // One write, so concurrent tests' tables don't interleave.
        let appended = fs::OpenOptions::new()
            .append(true)
            .create(true)
            .open(summary)
            .and_then(|mut file| file.write_all(format!("{table}\n").as_bytes()));
        if let Err(error) = appended {
            eprintln!("cannot write the job summary: {error}");
        }
    }
}

#[test]
fn the_core_log_is_owner_only_and_removed_once_read_or_dropped() {
    let work = tempfile::tempdir().unwrap();
    let path = work.path().join("tofu-test.log");
    fs::write(&path, "left by a killed run").unwrap();
    let log = CoreLog::create(path.clone());
    assert_eq!(fs::read(&path).unwrap(), b"");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    let line = "2026-11-02T21:15:23.632-0700 [DEBUG] TestFileRunner: starting validate for tests/case.tftest.hcl/apply\n";
    fs::write(&path, line).unwrap();
    assert_eq!(log.run_durations(), [("apply".to_owned(), Duration::ZERO)]);
    assert!(!path.exists());
    drop(CoreLog::create(path.clone()));
    assert!(!path.exists());
}

#[test]
fn run_durations_span_each_run_block_and_the_state_cleanup() {
    let log = "\
2026-11-02T21:15:23.631-0700 [DEBUG] TestCommand: found 1 files with 2 run blocks
2026-11-02T21:15:23.632-0700 [DEBUG] TestFileRunner: starting validate for tests/case.tftest.hcl/apply
2026-11-02T21:15:23.633-0700 [DEBUG] adding implicit provider configuration
continued line without a timestamp
2026-11-02T21:15:24.641-0700 [DEBUG] TestFileRunner: completed apply for tests/case.tftest.hcl/apply
2026-11-02T21:15:24.842-0700 [DEBUG] TestFileRunner: starting validate for tests/case.tftest.hcl/unchanged_plan
2026-11-02T21:15:30.100-0700 [DEBUG] TestFileRunner: completed plan for tests/case.tftest.hcl/unchanged_plan
2026-11-02T21:15:30.200-0700 [DEBUG] TestStateManager: cleaning up state for tests/case.tftest.hcl/unchanged_plan
2026-11-02T21:15:31.000-0700 [DEBUG] TestStateManager: cleaning up state for tests/case.tftest.hcl/apply
2026-11-02T21:15:32.500-0700 [DEBUG] TestFileRunner: completed apply for tests/case.tftest.hcl/apply
2026-11-02T21:15:33.000-0700 [DEBUG] some later line
";
    assert_eq!(
        run_durations(log),
        [
            ("apply".to_owned(), Duration::from_millis(1210)),
            ("unchanged_plan".to_owned(), Duration::from_millis(5358)),
            ("(cleanup)".to_owned(), Duration::from_millis(2300)),
        ]
    );
}

/// OpenTofu writes Go's `Z0700` layout, so a UTC host such as a GitHub
/// runner logs `Z` rather than `+0000`.
#[test]
fn run_durations_read_utc_timestamps() {
    let log = "\
2026-11-03T08:47:40.561Z [DEBUG] TestFileRunner: starting validate for tests/case.tftest.hcl/apply
2026-11-03T08:47:42.061Z [DEBUG] TestStateManager: cleaning up state for tests/case.tftest.hcl/apply
2026-11-03T08:47:43.000Z [DEBUG] TestFileRunner: completed apply for tests/case.tftest.hcl/apply
";
    assert_eq!(
        run_durations(log),
        [
            ("apply".to_owned(), Duration::from_millis(1500)),
            ("(cleanup)".to_owned(), Duration::from_millis(939)),
        ]
    );
}

#[test]
fn run_durations_follow_the_logged_offset_across_midnight() {
    let log = "\
2026-11-02T23:59:59.500-0700 [DEBUG] TestFileRunner: starting validate for tests/case.tftest.hcl/apply
2026-11-03T08:00:01.000+0100 [DEBUG] TestFileRunner: completed apply for tests/case.tftest.hcl/apply
";
    assert_eq!(
        run_durations(log),
        [("apply".to_owned(), Duration::from_millis(1500))]
    );
}

#[test]
fn timing_tables_list_each_run_in_order_with_their_total() {
    let runs = [
        ("apply".to_owned(), Duration::from_millis(40_240)),
        ("destroy".to_owned(), Duration::from_millis(33_800)),
    ];
    assert_eq!(
        timing_table("kind-kubernetes-oidc", &runs),
        "#### Runs of the kind-kubernetes-oidc case: 74.0 s\n\n\
         | Run | Time |\n|---|---|\n\
         | apply | 40.2 s |\n\
         | destroy | 33.8 s |\n"
    );
}

/// The terminal probe matches text a terminal UI shows, which arrives among
/// colors, a window title, cursor moves, and character set changes.
#[cfg(unix)]
#[test]
fn visible_text_drops_control_sequences() {
    let output = b"\x1b]0;openclaw tui\x07\x1b(B\x1b[?25l\x1b[1;32mconnected\x1b[0m | idle\r\n\x1b[2Knemoclaw-stub-reply";
    assert_eq!(visible(output), "connected | idle\nnemoclaw-stub-reply");
}

/// Hermes's terminal UI moves the cursor forward between words instead of
/// writing spaces.
#[test]
fn visible_text_shows_cursor_moves_forward_as_spaces() {
    let output = b"\x1b[2Cnemoclaw-stub-reply\x1b[1Cbrowser\x1b[Cnotes";
    assert_eq!(visible(output), "  nemoclaw-stub-reply browser notes");
}

/// Hermes's dashboard serves its page with the session token in a script.
#[test]
fn page_globals_read_the_string_a_script_assigns() {
    let page = r#"<script>window.__HERMES_SESSION_TOKEN__ = "a-b_c";window.__HERMES_AUTH_REQUIRED__=false;</script>"#;
    assert_eq!(
        page_global(page, "__HERMES_SESSION_TOKEN__").as_deref(),
        Some("a-b_c")
    );
    assert_eq!(page_global(page, "__HERMES_AUTH_REQUIRED__"), None);
    assert_eq!(page_global(page, "__HERMES_BASE_PATH__"), None);
}

/// Ratatui renders differential cursor-positioned cell updates without
/// newlines: unchanged characters from earlier frames are not resent, and
/// moving selection only flips `●`/`○` in place. Emulating the 40-by-120
/// screen lets `ExpressDriver` step to the candidate image and save on review.
#[cfg(unix)]
#[test]
fn express_driver_reads_differential_ratatui_frames_through_vt100() {
    let stale = "f925239ed27767ba68613d4ff1966f11df79748b121ec9f0e67c8a6ed42fdd5f";
    let candidate_agent = "e3f565edb694425583ab822fb798ef224ecd7dad2817c44c0f17d79f02a412aa";
    let candidate_runtime = "bbce8af2639beccc3efb9bba74a38fc681615ef045235a88ae53e44fcae854e9";
    let mut driver = ExpressDriver::new(
        Some(format!("nc-fabric@sha256:{candidate_agent}")),
        Some(format!("nc-prototype-vllm@sha256:{candidate_runtime}")),
    );
    let mut parser = vt100::Parser::new(40, 120, 0);

    // Frame 1: Sandbox image with stale image first and candidate second,
    // positioned via CSI H with no newlines (as ratatui emits).
    parser.process(
        format!(
            "\x1b[?1049h\x1b[4;5HSandbox image  ⟦ 1 ⟧\
             \x1b[8;5H  ●  sha256:{} · ghcr.io/nvidia/nemoclaw/v1-ci:openclaw-old\
             \x1b[9;5H  ○  sha256:{} · nc-fabric:openclaw, nc-live-images:openclaw\
             \x1b[39;5H↑/↓  choose     Enter  continue     ←  back     Esc  exit",
            &stale[..12],
            &candidate_agent[..12],
        )
        .as_bytes(),
    );
    assert_eq!(
        driver.next_action(&parser.screen().contents()),
        Some(ExpressAction::Down)
    );

    // Frame 2: Down only flips the bullets in place without resending digests.
    parser.process(b"\x1b[8;7H\xe2\x97\x8b\x1b[9;7H\xe2\x97\x8f");
    assert_eq!(
        driver.next_action(&parser.screen().contents()),
        Some(ExpressAction::Enter)
    );

    // Frame 3: Service image before runtime discovery settles (no choices yet),
    // updating only changed characters (e.g. '1' -> '2' inside ⟦ 2 ⟧).
    parser.process(
        "\x1b[4;5HService\x1b[4;22H2\x1b[8;1H\x1b[2K\x1b[9;1H\x1b[2K\
         \x1b[39;5HType to answer     Enter  continue     ←  back     Esc  exit"
            .as_bytes(),
    );
    assert_eq!(driver.next_action(&parser.screen().contents()), None);

    // Frame 4: Service image once multiple runtime images arrive, with a stale
    // runtime first and the candidate runtime second.
    parser.process(
        format!(
            "\x1b[8;5H  ●  nc-prototype-vllm@sha256:{stale}\
             \x1b[9;5H  ○  nc-prototype-vllm@sha256:{candidate_runtime}"
        )
        .as_bytes(),
    );
    assert_eq!(
        driver.next_action(&parser.screen().contents()),
        Some(ExpressAction::Down)
    );
    parser.process("\x1b[8;7H○\x1b[9;7H●".as_bytes());
    assert_eq!(
        driver.next_action(&parser.screen().contents()),
        Some(ExpressAction::Enter)
    );

    // Frame 5: Review screen reusing unchanged 'e' in "Review" and 'e'/'a' in
    // "Enter  save" (the exact diff pattern that broke stream stripping).
    parser.process(
        "\x1b[4;5HR\x1b[4;7Hady to set up openclaw\x1b[K\
         \x1b[39;5HEnt\x1b[39;9Hr  s\x1b[39;14Hve     ↑/↓  scroll\x1b[K"
            .as_bytes(),
    );
    assert_eq!(
        driver.next_action(&parser.screen().contents()),
        Some(ExpressAction::Save)
    );
}

#[cfg(unix)]
#[test]
fn express_driver_reports_not_found_instead_of_entering_custom_image_input() {
    let candidate = "e3f565edb694425583ab822fb798ef224ecd7dad2817c44c0f17d79f02a412aa";
    let mut driver = ExpressDriver::new(Some(format!("nc-fabric@sha256:{candidate}")), None);
    let screen = "Sandbox image  ⟦ 1 ⟧\n  ○  sha256:f925239ed277\n  ●  Type another image\n";
    assert_eq!(driver.next_action(screen), Some(ExpressAction::NotFound));
}

#[cfg(unix)]
#[test]
fn image_digest_compares_candidate_digests_across_repository_aliases() {
    let digest = "e3f565edb694425583ab822fb798ef224ecd7dad2817c44c0f17d79f02a412aa";
    assert_eq!(
        image_digest(&format!("nc-live-images@sha256:{digest}")),
        image_digest(&format!("nc-fabric@sha256:{digest}"))
    );
    assert_eq!(image_digest("nc-fabric:openclaw"), None);
    assert_eq!(image_digest("nc-fabric@sha256:short"), None);
}

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! The end of a failed hardware case's service logs, kept in the run's private
//! state: the job's cleanup removes the containers, and their logs with them.
use serde_json::Value;
use std::{
    fs,
    io::{Read, Seek, SeekFrom, Write},
    path::Path,
    process::{Command, Stdio},
    time::Duration,
};

/// A runner's private inspection reads a few small files, so each service
/// keeps its last `PARTS * PART` bytes, oldest part first.
const PART: usize = 16 << 10;
const PARTS: usize = 2;

/// Keep, beside Fabric's messages in `state`, the end of the log and the
/// container state of each service that `document` declares.
pub async fn retain(docker: impl Fn() -> Command, document: &Value, workspace: &str, state: &Path) {
    within(docker, document, workspace, state, Duration::from_secs(30)).await;
}

/// A Docker command that takes longer than `limit` is stopped, so that a
/// stalled engine cannot hold the case.
async fn within(
    docker: impl Fn() -> Command,
    document: &Value,
    workspace: &str,
    state: &Path,
    limit: Duration,
) {
    let services = document
        .pointer("/spec/services")
        .and_then(Value::as_object);
    // A case that never created its state has no containers either.
    let (Some(services), true) = (services, state.is_dir()) else {
        return;
    };
    let directory = state.join("diagnostics");
    // A service names files, so it holds plain characters only.
    let plain = |name: &&String| {
        !name.is_empty()
            && name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
    };
    for service in services.keys().filter(plain) {
        let container = format!("{workspace}-inference-{service}");
        let container = container.as_str();
        let log = output(docker(), &["logs", "--tail", "2000", container], limit).await;
        for (index, part) in log.iter().flat_map(|log| log.chunks(PART)).enumerate() {
            let name = format!("service-{service}.{}.log", index + 1);
            save(&directory, &name, part);
        }
        let inspect = [
            "container",
            "inspect",
            "--format",
            "{{json .State}}",
            container,
        ];
        if let Some(state) = output(docker(), &inspect, limit).await {
            let name = format!("service-{service}.state.json");
            save(&directory, &name, &state[..state.len().min(PART)]);
        }
    }
}

/// The end of what `command` writes with `arguments`, unless it fails. One
/// that is stopped at `limit` keeps what it wrote.
async fn output(mut command: Command, arguments: &[&str], limit: Duration) -> Option<Vec<u8>> {
    // One file for both streams keeps the order of log lines and tracebacks.
    let mut written = tempfile::tempfile().ok()?;
    command
        .args(arguments)
        .stdin(Stdio::null())
        .stdout(written.try_clone().ok()?)
        .stderr(written.try_clone().ok()?);
    let mut child = tokio::process::Command::from(command)
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    if let Ok(status) = tokio::time::timeout(limit, child.wait()).await
        && !status.ok()?.success()
    {
        return None;
    }
    let kept = (PARTS * PART) as u64;
    let start = written.metadata().ok()?.len().saturating_sub(kept);
    written.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    written.take(kept).read_to_end(&mut bytes).ok()?;
    Some(bytes)
}

/// Owner-only, as Fabric's messages in the same directory are. A file that
/// cannot be written is left out: collecting must not change the case's result.
fn save(directory: &Path, name: &str, bytes: &[u8]) {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    let mut options = fs::OpenOptions::new();
    options.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        builder.mode(0o700);
        options.mode(0o600);
    }
    if !bytes.is_empty() && builder.create(directory).is_ok() {
        let _ = options
            .open(directory.join(name))
            .and_then(|mut file| file.write_all(bytes));
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[tokio::test]
    async fn a_failed_case_keeps_the_end_of_a_service_log_even_from_a_stalled_engine() {
        let root = tempfile::tempdir().unwrap();
        let (script, state) = (root.path().join("docker"), root.path().join("deployment"));
        let log: String = (0..4000).map(|line| format!("line {line}\n")).collect();
        fs::write(root.path().join("log"), &log).unwrap();
        // Docker whose container logged on both streams, and whose `logs` never returns.
        let fake = "cd \"$(dirname \"$0\")\" || exit 1\ncase $1 in\n\
            logs) cat log; echo end >&2; exec sleep 30 ;;\n\
            *) echo '{\"OOMKilled\":true}' ;;\nesac\n";
        fs::write(&script, fake).unwrap();
        fs::create_dir(&state).unwrap();
        let docker = || {
            let mut command = Command::new("sh");
            command.arg(&script);
            command
        };
        let document = serde_json::json!({"spec": {"services": {"qwen": {}}}});
        let started = std::time::Instant::now();
        within(docker, &document, "nc-1", &state, Duration::from_secs(1)).await;
        assert!(started.elapsed() < Duration::from_secs(10));

        let kept = |name: &str| state.join("diagnostics").join(name);
        let read = |name: &str| fs::read(kept(name)).unwrap();
        let written = format!("{log}end\n");
        assert_eq!(
            [read("service-qwen.1.log"), read("service-qwen.2.log")].concat(),
            &written.as_bytes()[written.len() - PARTS * PART..]
        );
        assert_eq!(read("service-qwen.state.json"), b"{\"OOMKilled\":true}\n");
        let mode = fs::metadata(kept("service-qwen.1.log"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}

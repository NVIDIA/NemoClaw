// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Keep one failed setup per deployment, including failures before state exists.
use crate::args::{Cli, Command};
use nemoclaw_sdk::{Error, ObservationError, Progress};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

const LIMIT: u64 = 64 * 1024;
type Callback = Arc<dyn Fn(Progress) + Send + Sync>;

pub(crate) struct Capture {
    operation: Option<&'static str>,
    state: PathBuf,
    steps: Arc<Mutex<VecDeque<Value>>>,
}

fn location(state: &Path) -> io::Result<(String, PathBuf)> {
    let state = std::path::absolute(state)?;
    // Setup can fail before the directory exists. Strip trailing separators
    // without resolving symlinks or requiring a directory on disk.
    keyed_location(state.components().as_path())
}

fn keyed_location(state: &Path) -> io::Result<(String, PathBuf)> {
    let key = Sha256::digest(state.as_os_str().as_encoded_bytes())
        .iter()
        .fold(String::new(), |mut out, b| {
            use std::fmt::Write;
            let _ = write!(out, "{b:02x}");
            out
        });
    let root = std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(crate::telemetry::identity::directory)
        .ok_or_else(|| io::Error::other("user storage unavailable"))?;
    let file = root.join("nemoclaw-setup").join(format!("{key}.json"));
    Ok((key, file))
}

impl Capture {
    pub(crate) fn new(cli: &Cli) -> Self {
        Self {
            operation: match cli.command {
                Command::Plan { destroy: false, .. } => Some("plan"),
                Command::Apply { .. } => Some("apply"),
                _ => None,
            },
            state: cli.state_dir.clone(),
            steps: Default::default(),
        }
    }

    pub(crate) fn for_operation(operation: &'static str, state: &Path) -> Self {
        Self {
            operation: Some(operation),
            state: state.to_path_buf(),
            steps: Default::default(),
        }
    }

    pub(crate) fn watch(&self, display: Callback) -> Callback {
        if self.operation.is_none() {
            return display;
        }
        let steps = self.steps.clone();
        Arc::new(move |event| {
            let step = match &event {
                Progress::Completed {
                    operation,
                    elapsed,
                    outcome,
                } => Some(
                    json!({"step":operation,"ms":elapsed.as_millis(),"outcome":outcome.to_string()}),
                ),
                Progress::Resource {
                    resource,
                    action,
                    status,
                    elapsed,
                    ..
                } => Some(
                    json!({"resource":resource,"action":action,"status":status,"ms":elapsed.as_millis()}),
                ),
                _ => None,
            };
            if let Some(step) = step
                && let Ok(mut history) = steps.lock()
            {
                if history.len() == 32 {
                    history.pop_front();
                }
                history.push_back(step);
            }
            display(event);
        })
    }

    // Retention failure must never mask the operation's own error or exit code.
    pub(crate) fn save(&self, error: &(dyn std::error::Error + 'static)) {
        let Some(operation) = self.operation else {
            return;
        };
        let Ok((deployment, file)) = location(&self.state) else {
            return;
        };
        let Some(parent) = file.parent() else { return };
        let mut dir = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            dir.mode(0o700);
        }
        if dir.recursive(true).create(parent).is_err()
            || !fs::symlink_metadata(parent).is_ok_and(|m| m.is_dir())
        {
            return;
        }
        let message = error.to_string();
        let report = fabric(&self.state, &message).unwrap_or(json!("unavailable"));
        let summary = if error.is::<nemoclaw_sdk::config::ConfigError>() {
            format!(
                "invalid deployment configuration: {}",
                ObservationError::sanitized_detail(&message)
            )
        } else if error.is::<crate::credentials::FulfillmentError>() {
            "credential unavailable".to_owned()
        } else {
            // OpenTofu joins diagnostics with newlines. A truncated report path
            // must not hide the next diagnostic or expose part of the path.
            let detail = message
                .lines()
                .map(|line| {
                    let Some((before, path)) = line.split_once("Fabric's message is in ") else {
                        return line.to_owned();
                    };
                    let after = path.rsplit_once(".start.json").map_or("", |(_, rest)| rest);
                    format!("{}{after}", before.trim_end_matches("; "))
                })
                .collect::<Vec<_>>()
                .join("\n");
            ObservationError::sanitized_detail(&detail).into_string()
        };
        let Ok(steps) = self.steps.lock() else { return };
        let record = json!({
            "deployment":deployment,"operation":operation,
            "time":time::OffsetDateTime::now_utc().unix_timestamp(),
            "cli":option_env!("NEMOCLAW_BUNDLE_VERSION").unwrap_or(env!("CARGO_PKG_VERSION")),
            "opentofuPin":nemoclaw_sdk::compile::OPENTOFU_VERSION,
            "outcome":if matches!(error.downcast_ref::<Error>(),Some(Error::Cancelled)){"interrupted"}else{"failed"},
            "fabric": report, "diagnostic":summary,"recentSteps":*steps,
        });
        if let Ok(bytes) = serde_json::to_vec_pretty(&record)
            && bytes.len() as u64 <= LIMIT
        {
            let _ = crate::io::write_output(Some(&file), &bytes, io::sink());
        }
    }
}

fn read(path: &Path) -> io::Result<Vec<u8>> {
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > LIMIT {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(bytes)
}

fn saved(key: String, file: PathBuf) -> io::Result<(i64, Vec<u8>)> {
    let bytes = read(&file)?;
    let record: Value = serde_json::from_slice(&bytes)?;
    if record["deployment"] != key {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let time = record["time"].as_i64().ok_or(io::ErrorKind::InvalidData)?;
    Ok((time, bytes))
}

pub(crate) fn archive(state: &Path, output: &Path) -> io::Result<()> {
    // Older clients could save failures under both spellings. Prefer the
    // normalized record if both failures occurred in the same second.
    let absolute = std::path::absolute(state)?;
    let current = location(&absolute)?;
    let legacy = keyed_location(&absolute.join(""))?;
    let (_, bytes) = [legacy, current]
        .into_iter()
        .filter_map(|(key, path)| saved(key, path).ok())
        .max_by_key(|(time, _)| *time)
        .ok_or_else(|| io::Error::other("no saved setup failure for this state directory"))?;
    let parent = output
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    let mut builder = tar::Builder::new(&mut temp);
    let mut header = tar::Header::new_ustar();
    header.set_mode(0o600);
    header.set_size(bytes.len() as u64);
    builder.append_data(&mut header, "setup.json", bytes.as_slice())?;
    builder.into_inner()?.as_file().sync_all()?;
    temp.persist_noclobber(output).map_err(|e| e.error)?;
    Ok(())
}

// Only the report named by this failure belongs to it. Never scan older files
// or follow a path supplied by a provider outside the diagnostics directory.
fn fabric(state: &Path, message: &str) -> Option<Value> {
    let state = std::path::absolute(state).ok()?;
    let directory = state.join("diagnostics");
    let prefix = format!(
        "Fabric's message is in {}{}fabric-",
        directory.display(),
        std::path::MAIN_SEPARATOR
    );
    let (_, tail) = message.split_once(&prefix)?;
    let (sandbox, _) = tail.split_once(".start.json")?;
    if sandbox.is_empty()
        || sandbox.len() > 128
        || !sandbox
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        || [&state, &directory]
            .iter()
            .any(|path| !fs::symlink_metadata(path).is_ok_and(|m| m.is_dir()))
    {
        return None;
    }
    let report: Value = serde_json::from_slice(
        &read(&directory.join(format!("fabric-{sandbox}.start.json"))).ok()?,
    )
    .ok()?;
    if report["operation"] != "start" {
        return None;
    }
    let allow = |key: &str, values: &[&str]| {
        report[key]
            .as_str()
            .filter(|v| values.contains(v))
            .unwrap_or("unknown")
    };
    Some(json!({
        "operation":"start",
        "stage":allow("stage",&["request","transport","validation","start"]),
        "code":allow("code",&["start_failed", "validation_failed", "validation_unavailable",
                    "invalid_input", "invalid_request", "interface_unsupported",
                    "wrong_agent", "platform_unsupported", "cleanup_unconfirmed",
                    "host_stopping", "host_unavailable", "runtime_unavailable",
                    "request_too_large", "response_too_large", "invalid_response",
                    "state_in_use", "runtime_busy", "start_uncertain",
                    "runtime_exists"]),
        "effects":allow("effects",&["none","applied","unknown"])
    }))
}

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use crate::highlight::highlight_rust_html;
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServerExit {
    Stopped,
    Restart,
}

#[derive(Serialize)]
struct SourceResponse {
    path: String,
    total_lines: usize,
    start: Option<usize>,
    end: Option<usize>,
    highlighted_html: String,
}

#[derive(Serialize)]
struct ErrorResponse {
    error: String,
}

struct Snapshot {
    version: u64,
    kind: String, // "data" | "page"
    html: String,
    json: String,
}

struct SharedState {
    boot_id: u64,
    port: u16,
    workspace_root: PathBuf,
    restart_requested: AtomicBool,
    snapshot: Mutex<Snapshot>,
    changed: Condvar,
}

#[derive(Clone)]
pub struct ReportHandle {
    state: Arc<SharedState>,
}

impl ReportHandle {
    pub fn update(&self, html: String, json: String, kind: &str) -> u64 {
        let mut snap = self.state.snapshot.lock().unwrap();
        snap.version += 1;
        snap.kind = kind.to_string();
        snap.html = html;
        snap.json = json;
        let v = snap.version;
        self.state.changed.notify_all();
        v
    }

    pub fn current_json(&self) -> String {
        self.state.snapshot.lock().unwrap().json.clone()
    }

    pub fn request_restart(&self) {
        self.state.restart_requested.store(true, Ordering::SeqCst);
        self.state.changed.notify_all();
        // Unblock the accept loop immediately so the listener can be dropped before exec().
        let _ = TcpStream::connect(("127.0.0.1", self.state.port));
    }
}

pub struct ReportServer {
    listener: TcpListener,
    addr: SocketAddr,
    state: Arc<SharedState>,
}

impl ReportServer {
    pub fn bind(
        port: u16,
        workspace_root: PathBuf,
        html: String,
        json: String,
    ) -> Result<Self, String> {
        let listener = TcpListener::bind(("127.0.0.1", port))
            .map_err(|e| format!("failed to bind 127.0.0.1:{port}: {e}"))?;
        let addr = listener
            .local_addr()
            .map_err(|e| format!("failed to read bound address: {e}"))?;
        let canonical_root = workspace_root.canonicalize().unwrap_or(workspace_root);
        let boot_id = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(1);
        let state = Arc::new(SharedState {
            boot_id,
            port: addr.port(),
            workspace_root: canonical_root,
            restart_requested: AtomicBool::new(false),
            snapshot: Mutex::new(Snapshot {
                version: 1,
                kind: "data".to_string(),
                html,
                json,
            }),
            changed: Condvar::new(),
        });
        Ok(Self {
            listener,
            addr,
            state,
        })
    }

    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}/", self.addr.port())
    }

    pub fn handle(&self) -> ReportHandle {
        ReportHandle {
            state: Arc::clone(&self.state),
        }
    }

    pub fn serve_one(&self) -> Result<(), String> {
        let (stream, _) = self
            .listener
            .accept()
            .map_err(|e| format!("accept failed: {e}"))?;
        handle_connection(stream, &self.state);
        Ok(())
    }

    pub fn serve_forever(self) -> Result<ServerExit, String> {
        for incoming in self.listener.incoming() {
            if self.state.restart_requested.load(Ordering::SeqCst) {
                return Ok(ServerExit::Restart);
            }
            match incoming {
                Ok(stream) => {
                    let state = Arc::clone(&self.state);
                    thread::spawn(move || handle_connection(stream, &state));
                }
                Err(e) => return Err(format!("accept failed: {e}")),
            }
        }
        Ok(ServerExit::Stopped)
    }
}

const MAX_SOURCE_BYTES: u64 = 2 * 1024 * 1024; // 2 MiB cap for /api/source

fn is_loopback_host(host: &str) -> bool {
    let trimmed = host.trim();
    if trimmed.is_empty() {
        return false;
    }
    let host_only = if let Some(rest) = trimmed.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        trimmed.split(':').next().unwrap_or("")
    };
    host_only.eq_ignore_ascii_case("localhost") || host_only == "127.0.0.1" || host_only == "::1"
}

fn is_allowed_source_file(path: &Path) -> bool {
    if path.extension().and_then(|s| s.to_str()) == Some("rs") {
        return true;
    }
    path.file_name().and_then(|s| s.to_str()) == Some("Cargo.toml")
}

fn handle_connection(mut stream: TcpStream, state: &SharedState) {
    let mut reader = BufReader::new(&stream);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).is_err() {
        return;
    }

    let mut host_header: Option<String> = None;
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) if line == "\r\n" || line == "\n" => break,
            Ok(_) => {
                if let Some((k, v)) = line.split_once(':')
                    && k.trim().eq_ignore_ascii_case("host")
                {
                    host_header = Some(v.trim().to_string());
                }
            }
        }
    }

    if let Some(host) = &host_header
        && !is_loopback_host(host)
    {
        let body = b"Forbidden: non-loopback Host header";
        let header = format!(
            "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        let _ = stream.write_all(header.as_bytes());
        let _ = stream.write_all(body);
        let _ = stream.flush();
        return;
    }

    let raw_target = request_line.split_whitespace().nth(1).unwrap_or("/");
    let (path, query) = match raw_target.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (raw_target, None),
    };

    if path == "/api/events" {
        serve_sse(stream, state);
        return;
    }

    let (status, content_type, body): (&str, &str, Vec<u8>) = match path {
        "/" | "/index.html" => {
            let html = state.snapshot.lock().unwrap().html.as_bytes().to_vec();
            ("200 OK", "text/html; charset=utf-8", html)
        }
        "/dataset.json" => {
            let json = state.snapshot.lock().unwrap().json.as_bytes().to_vec();
            ("200 OK", "application/json; charset=utf-8", json)
        }
        "/api/source" => serve_source_api(&state.workspace_root, query.unwrap_or("")),
        "/favicon.ico" => ("204 No Content", "text/plain", Vec::new()),
        _ => (
            "404 Not Found",
            "text/plain; charset=utf-8",
            b"Not Found".to_vec(),
        ),
    };

    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    if !body.is_empty() {
        let _ = stream.write_all(&body);
    }
    let _ = stream.flush();
}

fn serve_sse(mut stream: TcpStream, state: &SharedState) {
    let headers = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\n\r\n";
    if stream.write_all(headers.as_bytes()).is_err() || stream.flush().is_err() {
        return;
    }

    let mut last_seen = state.snapshot.lock().unwrap().version;
    let init_msg = format!(
        "event: connected\ndata: {{\"version\":{last_seen},\"boot_id\":{}}}\n\n",
        state.boot_id
    );
    if stream.write_all(init_msg.as_bytes()).is_err() || stream.flush().is_err() {
        return;
    }

    loop {
        if state.restart_requested.load(Ordering::SeqCst) {
            break;
        }
        let (version, kind) = {
            let guard = state.snapshot.lock().unwrap();
            let (guard, timeout) = state
                .changed
                .wait_timeout_while(guard, Duration::from_secs(15), |s| {
                    s.version == last_seen && !state.restart_requested.load(Ordering::SeqCst)
                })
                .unwrap();
            if state.restart_requested.load(Ordering::SeqCst) {
                break;
            }
            if timeout.timed_out() && guard.version == last_seen {
                if stream.write_all(b": keepalive\n\n").is_err() || stream.flush().is_err() {
                    break;
                }
                continue;
            }
            (guard.version, guard.kind.clone())
        };

        last_seen = version;
        let msg = format!("event: {kind}\ndata: {{\"version\":{version}}}\n\n");
        if stream.write_all(msg.as_bytes()).is_err() || stream.flush().is_err() {
            break;
        }
    }
}

fn serve_source_api(workspace_root: &Path, query: &str) -> (&'static str, &'static str, Vec<u8>) {
    let params = parse_query(query);
    let Some(rel_path) = params.get("file").filter(|s| !s.is_empty()) else {
        return json_err("400 Bad Request", "missing `file` query parameter");
    };

    let rel = Path::new(rel_path);
    if rel.is_absolute() {
        return json_err("400 Bad Request", "path must be relative to workspace root");
    }

    let candidate = workspace_root.join(rel);
    let Ok(canonical) = candidate.canonicalize() else {
        return json_err("404 Not Found", "file not found");
    };
    if !canonical.starts_with(workspace_root) || !canonical.is_file() {
        return json_err("403 Forbidden", "path escapes workspace root");
    }
    if !is_allowed_source_file(&canonical) {
        return json_err(
            "403 Forbidden",
            "source viewer only serves .rs and Cargo.toml files",
        );
    }
    match fs::metadata(&canonical) {
        Ok(meta) if meta.len() > MAX_SOURCE_BYTES => {
            return json_err("413 Payload Too Large", "file exceeds 2 MiB viewer limit");
        }
        Ok(_) => {}
        Err(_) => return json_err("500 Internal Server Error", "failed to stat file"),
    }

    let Ok(content) = fs::read_to_string(&canonical) else {
        return json_err("500 Internal Server Error", "failed to read file as UTF-8");
    };

    let start = params.get("start").and_then(|s| s.parse::<usize>().ok());
    let end = params.get("end").and_then(|s| s.parse::<usize>().ok());
    let total_lines = content.lines().count();
    let highlighted_html = highlight_rust_html(&content, start, end);

    let payload = SourceResponse {
        path: rel_path.clone(),
        total_lines,
        start,
        end,
        highlighted_html,
    };
    match serde_json::to_vec(&payload) {
        Ok(bytes) => ("200 OK", "application/json; charset=utf-8", bytes),
        Err(e) => json_err(
            "500 Internal Server Error",
            &format!("serialize error: {e}"),
        ),
    }
}

fn json_err(status: &'static str, msg: &str) -> (&'static str, &'static str, Vec<u8>) {
    let bytes = serde_json::to_vec(&ErrorResponse {
        error: msg.to_string(),
    })
    .unwrap_or_else(|_| b"{}".to_vec());
    (status, "application/json; charset=utf-8", bytes)
}

fn parse_query(query: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = match pair.split_once('=') {
            Some((k, v)) => (percent_decode(k), percent_decode(v)),
            None => (percent_decode(pair), String::new()),
        };
        map.insert(k, v);
    }
    map
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                    out.push((h << 4) | l);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

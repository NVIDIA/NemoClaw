// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use crate::highlight::highlight_rust_html;
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread;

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

pub struct ReportServer {
    listener: TcpListener,
    addr: SocketAddr,
    workspace_root: Arc<PathBuf>,
    html: Arc<String>,
    json: Arc<String>,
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
        Ok(Self {
            listener,
            addr,
            workspace_root: Arc::new(canonical_root),
            html: Arc::new(html),
            json: Arc::new(json),
        })
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}/", self.addr.port())
    }

    pub fn serve_one(&self) -> Result<(), String> {
        let (stream, _) = self
            .listener
            .accept()
            .map_err(|e| format!("accept failed: {e}"))?;
        handle_connection(stream, &self.workspace_root, &self.html, &self.json);
        Ok(())
    }

    pub fn serve_forever(self) -> Result<(), String> {
        for incoming in self.listener.incoming() {
            match incoming {
                Ok(stream) => {
                    let root = Arc::clone(&self.workspace_root);
                    let html = Arc::clone(&self.html);
                    let json = Arc::clone(&self.json);
                    thread::spawn(move || handle_connection(stream, &root, &html, &json));
                }
                Err(e) => return Err(format!("accept failed: {e}")),
            }
        }
        Ok(())
    }
}

fn handle_connection(mut stream: TcpStream, workspace_root: &Path, html: &str, json: &str) {
    let mut reader = BufReader::new(&stream);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).is_err() {
        return;
    }

    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) if line == "\r\n" || line == "\n" => break,
            Ok(_) => {}
        }
    }

    let raw_target = request_line.split_whitespace().nth(1).unwrap_or("/");
    let (path, query) = match raw_target.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (raw_target, None),
    };

    let (status, content_type, body): (&str, &str, Vec<u8>) = match path {
        "/" | "/index.html" => (
            "200 OK",
            "text/html; charset=utf-8",
            html.as_bytes().to_vec(),
        ),
        "/dataset.json" => (
            "200 OK",
            "application/json; charset=utf-8",
            json.as_bytes().to_vec(),
        ),
        "/api/source" => serve_source_api(workspace_root, query.unwrap_or("")),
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

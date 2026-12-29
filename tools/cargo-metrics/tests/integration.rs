// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use cargo_metrics::{AnalysisConfig, analyze, highlight, report, server::ReportServer};
use std::collections::HashSet;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::thread;
use tempfile::tempdir;

#[test]
fn analyzes_synthetic_workspace_metrics_cycles_and_html() {
    let dir = tempdir().expect("tempdir");
    let root = dir.path();

    fs::write(
        root.join("Cargo.toml"),
        r#"[workspace]
members = ["crates/alpha", "crates/beta"]
resolver = "3"
"#,
    )
    .unwrap();

    // Crate alpha: has a dev-dep cycle back to beta, internal module cycle a <-> b,
    // a complex prod function, and an inline #[cfg(test)] block.
    fs::create_dir_all(root.join("crates/alpha/src")).unwrap();
    fs::write(
        root.join("crates/alpha/Cargo.toml"),
        r#"[package]
name = "alpha"
version = "0.1.0"
edition = "2024"

[dev-dependencies]
beta = { path = "../beta" }
"#,
    )
    .unwrap();
    fs::write(
        root.join("crates/alpha/src/lib.rs"),
        r#"pub mod a;
pub mod b;

pub trait Engine {
    fn run(&self) -> usize;
}

pub fn complex_logic(items: &[i32]) -> i32 {
    let mut acc = 0;
    for &x in items {
        if x > 0 {
            match x {
                1 => acc += 1,
                2 if acc > 0 => acc += 2,
                _ => {
                    if acc > 10 && x < 100 {
                        acc -= 1;
                    }
                }
            }
        } else {
            acc -= x;
        }
    }
    acc
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_only_unwrap_not_counted_in_prod() {
        let v: Option<i32> = Some(complex_logic(&[1, 2]));
        assert!(v.unwrap() >= 0);
    }
}
"#,
    )
    .unwrap();
    fs::write(
        root.join("crates/alpha/src/a.rs"),
        "use crate::b::from_b;\npub fn from_a() -> usize { from_b() }\n",
    )
    .unwrap();
    fs::write(
        root.join("crates/alpha/src/b.rs"),
        "use crate::a::from_a;\npub fn from_b() -> usize { from_a() }\n",
    )
    .unwrap();

    // Crate beta: depends normally on alpha
    fs::create_dir_all(root.join("crates/beta/src")).unwrap();
    fs::write(
        root.join("crates/beta/Cargo.toml"),
        r#"[package]
name = "beta"
version = "0.1.0"
edition = "2024"

[dependencies]
alpha = { path = "../alpha" }
"#,
    )
    .unwrap();
    fs::write(
        root.join("crates/beta/src/lib.rs"),
        r#"use alpha::complex_logic;

pub fn call_alpha(xs: &[i32]) -> i32 {
    complex_logic(xs)
}
"#,
    )
    .unwrap();

    let cfg = AnalysisConfig {
        workspace_path: root.to_path_buf(),
        title: Some("Synthetic Workspace".to_string()),
        include_git: false,
        max_cochange_files: 25,
        extra_test_crates: HashSet::new(),
    };

    let ds = analyze(&cfg).expect("analyze should succeed");
    assert_eq!(ds.meta.parse_errors, 0);
    assert_eq!(ds.crates.len(), 2);

    // Dev-dependency cycle detected: alpha --dev--> beta while beta --normal--> alpha
    assert_eq!(ds.crate_graph.dev_cycle_edges.len(), 1);
    assert_eq!(ds.crate_graph.dev_cycle_edges[0].source, "alpha");
    assert_eq!(ds.crate_graph.dev_cycle_edges[0].target, "beta");

    // Internal module cycle detected inside alpha: [a, b]
    let alpha_mg = ds.module_graphs.get("alpha").expect("alpha module graph");
    assert_eq!(
        alpha_mg.cycles,
        vec![vec!["a".to_string(), "b".to_string()]]
    );

    // Inline #[cfg(test)] unwrap must NOT leak into prod_unwraps
    let alpha_summary = ds.crates.iter().find(|c| c.name == "alpha").unwrap();
    assert_eq!(alpha_summary.prod_unwraps, 0);
    assert_eq!(alpha_summary.pub_traits, 1);

    // Cognitive complexity of complex_logic > 0
    let complex_fn = ds
        .top_prod_functions
        .iter()
        .find(|f| f.name == "complex_logic")
        .expect("complex_logic in prod functions");
    assert!(
        complex_fn.cognitive >= 10,
        "expected cognitive >= 10, got {}",
        complex_fn.cognitive
    );
    assert!(complex_fn.max_nesting >= 3);

    // Cross-crate symbol matrix records beta -> alpha
    assert!(
        ds.symbol_matrix
            .iter()
            .any(|s| s.source == "beta" && s.target == "alpha" && s.distinct_symbols >= 1)
    );

    // Self-contained HTML renders cleanly with embedded dataset
    let html = report::render_html(&ds).expect("render_html");
    assert!(!html.contains("__DATASET_JSON__"));
    assert!(html.contains("Synthetic Workspace"));
}

#[test]
fn report_server_serves_html_dataset_and_highlighted_source() {
    let dir = tempdir().expect("tempdir");
    fs::create_dir_all(dir.path().join("src")).unwrap();
    fs::write(
        dir.path().join("src/lib.rs"),
        "/// Doc comment\npub fn greet<'a>(name: &'a str) -> String {\n    format!(\"hi <{name}>\")\n}\n",
    )
    .unwrap();
    fs::write(dir.path().join(".env"), "SECRET=do-not-expose\n").unwrap();

    let srv = ReportServer::bind(
        0,
        dir.path().to_path_buf(),
        "<!doctype html><h1>ok</h1>".to_string(),
        r#"{"ok":true}"#.to_string(),
    )
    .expect("bind");
    let url = srv.url();
    let host_port = url
        .strip_prefix("http://")
        .unwrap()
        .trim_end_matches('/')
        .to_string();

    let handle = thread::spawn(move || {
        srv.serve_one().expect("serve html");
        srv.serve_one().expect("serve json");
        srv.serve_one().expect("serve source");
        srv.serve_one().expect("serve traversal");
        srv.serve_one().expect("serve env forbidden");
        srv.serve_one().expect("serve bad host");
    });

    // Request 1: GET /
    let mut s1 = TcpStream::connect(&host_port).expect("connect 1");
    s1.write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .unwrap();
    let mut resp1 = String::new();
    s1.read_to_string(&mut resp1).unwrap();
    assert!(resp1.starts_with("HTTP/1.1 200 OK\r\n"));
    assert!(resp1.contains("Content-Type: text/html; charset=utf-8"));
    assert!(resp1.contains("<h1>ok</h1>"));

    // Request 2: GET /dataset.json
    let mut s2 = TcpStream::connect(&host_port).expect("connect 2");
    s2.write_all(b"GET /dataset.json HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .unwrap();
    let mut resp2 = String::new();
    s2.read_to_string(&mut resp2).unwrap();
    assert!(resp2.starts_with("HTTP/1.1 200 OK\r\n"));
    assert!(resp2.contains("Content-Type: application/json; charset=utf-8"));
    assert!(resp2.contains(r#"{"ok":true}"#));

    // Request 3: GET /api/source?file=src/lib.rs&start=2&end=3
    let mut s3 = TcpStream::connect(&host_port).expect("connect 3");
    s3.write_all(
        b"GET /api/source?file=src/lib.rs&start=2&end=3 HTTP/1.1\r\nHost: localhost\r\n\r\n",
    )
    .unwrap();
    let mut resp3 = String::new();
    s3.read_to_string(&mut resp3).unwrap();
    assert!(resp3.starts_with("HTTP/1.1 200 OK\r\n"));
    assert!(resp3.contains("hl-kw"));
    assert!(resp3.contains("hl-doc"));
    assert!(resp3.contains("hl-mac"));
    assert!(resp3.contains("hl-lt"));
    assert!(resp3.contains("hl-target"));
    assert!(resp3.contains("&lt;{name}&gt;"));

    // Request 4: path traversal blocked
    let mut s4 = TcpStream::connect(&host_port).expect("connect 4");
    s4.write_all(b"GET /api/source?file=../../etc/passwd HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .unwrap();
    let mut resp4 = String::new();
    s4.read_to_string(&mut resp4).unwrap();
    assert!(!resp4.starts_with("HTTP/1.1 200 OK\r\n"));

    // Request 5: non-.rs / non-Cargo.toml file (e.g. .env) blocked with 403
    let mut s5 = TcpStream::connect(&host_port).expect("connect 5");
    s5.write_all(b"GET /api/source?file=.env HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .unwrap();
    let mut resp5 = String::new();
    s5.read_to_string(&mut resp5).unwrap();
    assert!(resp5.starts_with("HTTP/1.1 403 Forbidden\r\n"));
    assert!(!resp5.contains("SECRET=do-not-expose"));

    // Request 6: non-loopback Host header rejected (DNS rebinding protection)
    let mut s6 = TcpStream::connect(&host_port).expect("connect 6");
    s6.write_all(b"GET / HTTP/1.1\r\nHost: evil.example.com\r\n\r\n")
        .unwrap();
    let mut resp6 = String::new();
    s6.read_to_string(&mut resp6).unwrap();
    assert!(resp6.starts_with("HTTP/1.1 403 Forbidden\r\n"));

    handle.join().unwrap();

    // HTML5 script-data escaping: both `</script>` and `<!-- <script>` must be escaped
    let tricky_json = r#"{"snippet":"<!-- <script>alert(1)</script>"}"#;
    let rendered =
        report::render_html_from_json(tricky_json, Some("<script>__DATASET_JSON__</script>"))
            .expect("render");
    assert!(!rendered.contains("<!--"));
    assert!(!rendered.contains("</script>\""));
    let inner = rendered
        .strip_prefix("<script>")
        .unwrap()
        .strip_suffix("</script>")
        .unwrap();
    let parsed: serde_json::Value = serde_json::from_str(inner).expect("valid JSON after escaping");
    assert_eq!(parsed["snippet"], "<!-- <script>alert(1)</script>");

    // Direct highlighter check for raw strings and block comments
    let hl = highlight::highlight_rust_html(
        "/* nested /* cmt */ */\nlet s = r#\"hi\"#;",
        Some(2),
        Some(2),
    );
    assert!(hl.contains("hl-cmt"));
    assert!(hl.contains("hl-str"));
    assert!(hl.contains("id=\"L2\""));
}

#[test]
fn report_server_pushes_sse_updates_on_reload() {
    use std::io::{BufRead, BufReader};
    use std::time::Duration;

    let dir = tempdir().expect("tempdir");
    let srv = ReportServer::bind(
        0,
        dir.path().to_path_buf(),
        "<h1>v1</h1>".to_string(),
        r#"{"v":1}"#.to_string(),
    )
    .expect("bind");
    let handle = srv.handle();
    let host_port = srv
        .url()
        .strip_prefix("http://")
        .unwrap()
        .trim_end_matches('/')
        .to_string();

    let server_thread = thread::spawn(move || {
        let _ = srv.serve_one();
    });

    let mut client = TcpStream::connect(&host_port).expect("connect sse");
    client
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    client
        .write_all(b"GET /api/events HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .unwrap();

    let mut reader = BufReader::new(client);
    let mut buf = String::new();
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        buf.push_str(&line);
        if buf.contains("event: connected") && line == "\n" {
            break;
        }
    }
    assert!(buf.contains("Content-Type: text/event-stream"));

    handle.update("<h1>v2</h1>".to_string(), r#"{"v":2}"#.to_string(), "data");
    let mut event_buf = String::new();
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        event_buf.push_str(&line);
        if event_buf.contains("event: data") && line == "\n" {
            break;
        }
    }
    assert!(event_buf.contains(r#"data: {"version":2}"#));

    drop(reader);
    // Two writes ensure the loopback socket observes RST/EPIPE immediately instead of waiting for keepalive.
    for v in 3..=4 {
        thread::sleep(Duration::from_millis(15));
        handle.update(format!("<h1>v{v}</h1>"), format!("{{\"v\":{v}}}"), "data");
    }
    let _ = server_thread.join();
}

#[test]
fn cli_skill_and_query_subcommands_work_end_to_end() {
    use std::process::Command;

    let bin = env!("CARGO_BIN_EXE_cargo-metrics");

    // --skill exits 0 without needing a workspace
    let skill_out = Command::new(bin)
        .arg("--skill")
        .output()
        .expect("run --skill");
    assert!(skill_out.status.success());
    let skill_txt = String::from_utf8_lossy(&skill_out.stdout);
    assert!(skill_txt.contains("cargo metrics serve"));
    assert!(skill_txt.contains("cargo metrics inspect"));

    // Run CLI queries against the cargo-metrics crate itself (fast, self-contained)
    let manifest_dir = env!("CARGO_MANIFEST_DIR");

    let ov = Command::new(bin)
        .args(["--path", manifest_dir, "--no-git"])
        .output()
        .expect("run overview");
    assert!(ov.status.success());
    let ov_txt = String::from_utf8_lossy(&ov.stdout);
    assert!(ov_txt.contains("Workspace Overview"));
    assert!(ov_txt.contains("cargo metrics --skill"));

    let fns_json = Command::new(bin)
        .args([
            "--path",
            manifest_dir,
            "--no-git",
            "--json",
            "health",
            "functions",
            "--limit",
            "3",
        ])
        .output()
        .expect("run health functions --json");
    assert!(fns_json.status.success());
    let parsed: serde_json::Value =
        serde_json::from_slice(&fns_json.stdout).expect("valid json array");
    assert!(parsed.as_array().map(|a| !a.is_empty()).unwrap_or(false));

    let insp = Command::new(bin)
        .args([
            "--path",
            manifest_dir,
            "--no-git",
            "--json",
            "inspect",
            "cargo-metrics",
        ])
        .output()
        .expect("run inspect");
    assert!(insp.status.success());
    let insp_val: serde_json::Value = serde_json::from_slice(&insp.stdout).expect("valid json");
    assert_eq!(insp_val["crate_summary"]["name"], "cargo-metrics");
}

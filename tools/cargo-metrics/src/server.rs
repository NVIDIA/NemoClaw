// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::Arc;
use std::thread;

pub struct ReportServer {
    listener: TcpListener,
    addr: SocketAddr,
    html: Arc<String>,
    json: Arc<String>,
}

impl ReportServer {
    pub fn bind(port: u16, html: String, json: String) -> Result<Self, String> {
        let listener = TcpListener::bind(("127.0.0.1", port))
            .map_err(|e| format!("failed to bind 127.0.0.1:{port}: {e}"))?;
        let addr = listener
            .local_addr()
            .map_err(|e| format!("failed to read bound address: {e}"))?;
        Ok(Self {
            listener,
            addr,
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
        handle_connection(stream, &self.html, &self.json);
        Ok(())
    }

    pub fn serve_forever(self) -> Result<(), String> {
        for incoming in self.listener.incoming() {
            match incoming {
                Ok(stream) => {
                    let html = Arc::clone(&self.html);
                    let json = Arc::clone(&self.json);
                    thread::spawn(move || handle_connection(stream, &html, &json));
                }
                Err(e) => return Err(format!("accept failed: {e}")),
            }
        }
        Ok(())
    }
}

fn handle_connection(mut stream: TcpStream, html: &str, json: &str) {
    let mut reader = BufReader::new(&stream);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).is_err() {
        return;
    }

    // Drain request headers until blank line.
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) if line == "\r\n" || line == "\n" => break,
            Ok(_) => {}
        }
    }

    let path = request_line
        .split_whitespace()
        .nth(1)
        .unwrap_or("/")
        .split('?')
        .next()
        .unwrap_or("/");

    let (status, content_type, body): (&str, &str, &[u8]) = match path {
        "/" | "/index.html" => ("200 OK", "text/html; charset=utf-8", html.as_bytes()),
        "/dataset.json" => ("200 OK", "application/json; charset=utf-8", json.as_bytes()),
        "/favicon.ico" => ("204 No Content", "text/plain", b""),
        _ => ("404 Not Found", "text/plain; charset=utf-8", b"Not Found"),
    };

    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    if !body.is_empty() {
        let _ = stream.write_all(body);
    }
    let _ = stream.flush();
}

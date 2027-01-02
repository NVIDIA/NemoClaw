// SPDX-FileCopyrightText: Copyright (c) 2027 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! A private operator connection for one candidate. Nothing from the agent is a grant.
use openshell_core::proto::{HttpHeader, HttpRequestTarget};
use serde::{Deserialize, Serialize};
use std::path::Path;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixStream,
};

#[derive(Serialize)]
struct Header<'a> {
    name: &'a str,
    value: &'a str,
}

#[derive(Deserialize)]
enum Reply {
    #[serde(rename = "approve")]
    Approve(String),
}

pub async fn check(
    socket: &Path,
    sandbox_id: &str,
    target: &HttpRequestTarget,
    headers: &[HttpHeader],
    body: &serde_json::Value,
) -> Option<()> {
    if sandbox_id.trim().is_empty() {
        return None;
    }
    let mut peer = UnixStream::connect(socket).await.ok()?;
    if peer.peer_cred().ok()?.uid() != rustix::process::geteuid().as_raw() {
        return None;
    }
    let (challenge, request) = envelope(sandbox_id, target, headers, body)?;
    peer.write_all(&request).await.ok()?;
    peer.shutdown().await.ok()?;
    // Require EOF. A valid prefix, a cached answer, or the request itself is not consent.
    let mut bytes = Vec::new();
    if peer.take(129).read_to_end(&mut bytes).await.ok()? > 128 {
        return None;
    }
    let Reply::Approve(code) = serde_json::from_slice(&bytes).ok()?;
    (code == challenge).then_some(())
}

pub(super) fn envelope(
    sandbox_id: &str,
    target: &HttpRequestTarget,
    headers: &[HttpHeader],
    body: &serde_json::Value,
) -> Option<(String, Vec<u8>)> {
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).ok()?;
    let challenge = format!("{:032x}", u128::from_be_bytes(random));
    let headers: Vec<_> = headers
        .iter()
        .map(|h| Header {
            name: &h.name,
            value: &h.value,
        })
        .collect();
    let purpose = if target.path == "/v1/messages/count_tokens" {
        "count_tokens"
    } else {
        "inference"
    };
    let request = serde_json::json!({
        "version": 1, "challenge": challenge, "sandbox_id": sandbox_id, "purpose": purpose,
        "target": {
            "scheme":target.scheme, "host":target.host, "port":target.port,
            "method":target.method, "path":target.path, "query":target.query,
        },
        "headers":headers, "body":body,
    });
    Some((challenge, serde_json::to_vec(&request).ok()?))
}

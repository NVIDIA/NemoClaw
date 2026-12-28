// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Native Podman reads use the same named-pipe connector as Bollard.

use http_body_util::BodyExt;
use nemoclaw_backend::{Error, ObservationError};
use std::time::Duration;

pub(crate) async fn read(endpoint: &str, path: &str) -> Result<serde_json::Value, Error> {
    let work = async {
        let name = endpoint
            .strip_prefix("npipe:////./pipe/")
            .ok_or(ObservationError::Incomplete)?;
        // The upstream connector waits for a busy pipe before sending a request.
        // Bound connection acquisition and the response together; never retry HTTP.
        let stream = hyper_named_pipe::NamedPipeStream::connect(format!(r"\\.\pipe\{name}"))
            .await
            .map_err(|_| ObservationError::Incomplete)?;
        let (mut sender, connection) = hyper::client::conn::http1::handshake(stream)
            .await
            .map_err(|_| ObservationError::Incomplete)?;
        tokio::spawn(async move {
            let _ = tokio::time::timeout(Duration::from_secs(10), connection).await;
        });
        let request = hyper::Request::get(format!("/v4.0.0/libpod/{path}"))
            .header(hyper::header::HOST, "localhost")
            .header(hyper::header::CONNECTION, "close")
            .body(bollard::body_full(hyper::body::Bytes::new()))
            .map_err(|_| ObservationError::Incomplete)?;
        let response = sender
            .send_request(request)
            .await
            .map_err(|_| ObservationError::Incomplete)?;
        if !response.status().is_success() {
            return Err(ObservationError::Incomplete.into());
        }
        let mut body = response.into_body();
        let mut bytes = Vec::new();
        while let Some(frame) = body.frame().await {
            let frame = frame.map_err(|_| ObservationError::Incomplete)?;
            if let Ok(chunk) = frame.into_data() {
                if bytes.len() + chunk.len() > 4 * 1024 * 1024 {
                    return Err(ObservationError::Incomplete.into());
                }
                bytes.extend_from_slice(&chunk);
            }
        }
        serde_json::from_slice(&bytes).map_err(|_| ObservationError::Incomplete.into())
    };
    tokio::time::timeout(Duration::from_secs(10), work)
        .await
        .map_err(|_| ObservationError::Incomplete)?
}

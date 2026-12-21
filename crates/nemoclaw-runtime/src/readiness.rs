// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use std::time::Duration;

pub(crate) fn client(error: &'static str) -> Result<reqwest::Client, crate::Error> {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .build()
        .map_err(|_| crate::Error::State(error))
}

pub(crate) async fn matches(
    client: &reqwest::Client,
    endpoint: &str,
    health_path: &str,
    model: &str,
    key: Option<&str>,
) -> bool {
    async fn get(
        client: &reqwest::Client,
        url: String,
        key: Option<&str>,
    ) -> Option<reqwest::Response> {
        let mut request = client.get(url);
        if let Some(key) = key {
            request = request.bearer_auth(key);
        }
        request
            .send()
            .await
            .ok()
            .filter(|r| r.status() == reqwest::StatusCode::OK)
    }
    if get(client, format!("{endpoint}{health_path}"), key)
        .await
        .is_none()
    {
        return false;
    }
    let Some(mut response) = get(client, format!("{endpoint}/v1/models"), key).await else {
        return false;
    };
    let mut bytes = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) if bytes.len() + chunk.len() <= 65536 => {
                bytes.extend_from_slice(&chunk)
            }
            Ok(None) => break,
            _ => return false,
        }
    }
    serde_json::from_slice::<serde_json::Value>(&bytes)
        .ok()
        .and_then(|v| {
            v.get("data").and_then(|d| d.as_array()).map(|models| {
                models
                    .iter()
                    .any(|entry| entry["id"].as_str() == Some(model))
            })
        })
        .unwrap_or(false)
}

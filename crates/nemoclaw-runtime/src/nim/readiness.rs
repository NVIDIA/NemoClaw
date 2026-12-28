// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

pub(super) fn client() -> Result<reqwest::Client, crate::Error> {
    crate::readiness::client("cannot initialize NIM readiness transport")
}

pub(super) async fn matches(
    client: &reqwest::Client,
    endpoint: &str,
    model: &str,
    key: Option<&str>,
) -> bool {
    crate::readiness::matches(client, endpoint, "/v1/health/ready", model, key).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn native_ready_and_authenticated_exact_inventory_are_both_required() {
        let ready = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let state = ready.clone();
        let server = crate::http_fixture::Fixture::start_tcp(move |r| {
            Some(if r.path == "/v1/health/ready" {
                (
                    if state.load(std::sync::atomic::Ordering::SeqCst) {
                        200
                    } else {
                        503
                    },
                    b"{}".to_vec(),
                )
            } else if r.path == "/v1/models" {
                if r.header("authorization") == Some("Bearer test-credential") {
                    (
                        200,
                        br#"{"data":[{"id":"meta/llama-3.1-8b-instruct"}]}"#.to_vec(),
                    )
                } else {
                    (401, Vec::new())
                }
            } else {
                (404, Vec::new())
            })
        })
        .await;
        let client = client().unwrap();
        assert!(
            !matches(
                &client,
                &server.endpoint,
                "meta/llama-3.1-8b-instruct",
                Some("test-credential")
            )
            .await
        );
        ready.store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(
            !matches(
                &client,
                &server.endpoint,
                "meta/llama-3.1-8b-instruct",
                None
            )
            .await
        );
        assert!(
            !matches(
                &client,
                &server.endpoint,
                "wrong-model",
                Some("test-credential")
            )
            .await
        );
        assert!(
            matches(
                &client,
                &server.endpoint,
                "meta/llama-3.1-8b-instruct",
                Some("test-credential")
            )
            .await
        );
    }
}

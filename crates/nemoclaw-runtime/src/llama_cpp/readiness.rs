// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

pub(super) fn client() -> Result<reqwest::Client, crate::Error> {
    crate::readiness::client("cannot initialize llama.cpp readiness transport")
}

pub(super) async fn matches(
    client: &reqwest::Client,
    endpoint: &str,
    model: &str,
    key: Option<&str>,
) -> bool {
    crate::readiness::matches(client, endpoint, "/health", model, key).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn readiness_uses_health_and_inventory_without_inference_requests() {
        let posts = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let observed = posts.clone();
        let server = crate::http_fixture::Fixture::start_tcp(move |r| {
            Some(match r.path.as_str() {
                "/health" => (200, b"{}".to_vec()),
                "/v1/models" => (200, br#"{"data":[{"id":"muse-glimmer"}]}"#.to_vec()),
                _ => {
                    observed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    (401, Vec::new())
                }
            })
        })
        .await;
        assert!(
            matches(
                &client().unwrap(),
                &server.endpoint,
                "muse-glimmer",
                Some("test-credential")
            )
            .await
        );
        assert_eq!(
            posts.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "startup readiness must not make inference requests"
        );
    }
    #[tokio::test]
    async fn readiness_requires_health_and_the_expected_model() {
        let server = crate::http_fixture::Fixture::start_tcp(|r| {
            let authorized = r.header("authorization") == Some("Bearer test-credential");
            Some(if !authorized {
                (401, Vec::new())
            } else if r.path == "/health" {
                (200, b"{}".to_vec())
            } else {
                (200, br#"{"data":[{"id":"muse-glimmer"}]}"#.to_vec())
            })
        })
        .await;
        let client = client().unwrap();
        assert!(!matches(&client, &server.endpoint, "muse-glimmer", None).await);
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
                "muse-glimmer",
                Some("test-credential")
            )
            .await
        );
    }
}

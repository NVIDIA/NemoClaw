// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Resolve immutable public Hugging Face snapshots without downloading weights.
mod retry;

use super::*;
use reqwest::{StatusCode, header::RETRY_AFTER};
use retry::FailedAttempt;
use serde::Deserialize;
use std::{fmt, time::SystemTime};
use tokio::time::Instant;

/// Why one model metadata request failed. It names the pinned model, the
/// request, and the failure, plus Hugging Face's request ID when that is safe
/// to print; never a response body, URL, or other upstream header.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MetadataDiagnostic {
    document: Document,
    repository: Option<String>,
    revision: Box<str>,
    failure: Failure,
    request_id: Option<String>,
    attempts: u8,
}
#[derive(Clone, Debug, PartialEq, Eq)]
enum Document {
    Inventory,
    /// A selected file, named only when its name is safe to print.
    File(Option<String>),
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Failure {
    Connect,
    /// No response arrived in time, while connecting or waiting for its status.
    Timeout,
    /// The response stopped arriving after its status.
    ReadTimeout,
    Redirect,
    Request,
    Status(reqwest::StatusCode),
    Partial,
    Oversized(usize),
    /// Resolution reached its overall limit while this request was unfinished.
    Deadline(Duration),
}
impl Failure {
    fn sending(error: &reqwest::Error) -> Self {
        if error.is_timeout() {
            Self::Timeout
        } else if error.is_connect() {
            Self::Connect
        } else if error.is_redirect() {
            Self::Redirect
        } else {
            Self::Request
        }
    }
    fn reading(error: &reqwest::Error) -> Self {
        if error.is_timeout() {
            Self::ReadTimeout
        } else {
            Self::Partial
        }
    }
    fn next_step(self) -> &'static str {
        match self {
            Self::Status(status) => match status.as_u16() {
                401 => {
                    "absence is not confirmed: Hugging Face returns 401 for a missing, private, or gated repository; check that the pinned repository exists, is public, and is not gated"
                }
                403 => "check that the pinned repository is public and not gated",
                404 => {
                    "absence is not confirmed; check that the pinned repository and commit exist"
                }
                429 => "Hugging Face is limiting requests; retry later",
                500..=599 => "Hugging Face had a server error; retry later",
                _ => "absence is not confirmed; check the pinned repository and revision",
            },
            Self::Connect | Self::Request | Self::Timeout => {
                "check network access to huggingface.co, then retry"
            }
            Self::ReadTimeout => "the response stalled; retry later",
            Self::Partial | Self::Deadline(_) => "retry later",
            Self::Redirect => "the runtime follows at most 10 HTTPS redirects",
            Self::Oversized(_) => "the runtime refuses larger model metadata",
        }
    }
}
impl fmt::Display for Document {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Inventory => f.write_str("model inventory"),
            Self::File(Some(name)) => write!(f, "model file {name}"),
            Self::File(None) => f.write_str("model file"),
        }
    }
}
impl fmt::Display for MetadataDiagnostic {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{} request for {} at revision {} ",
            self.document,
            self.repository
                .as_deref()
                .unwrap_or("the pinned repository"),
            self.revision
        )?;
        match self.failure {
            Failure::Connect => f.write_str("could not connect")?,
            Failure::Timeout => f.write_str("timed out before a response arrived")?,
            Failure::ReadTimeout => f.write_str("timed out while reading the response")?,
            Failure::Redirect => f.write_str("was redirected somewhere the runtime refuses")?,
            Failure::Request => f.write_str("failed before a response arrived")?,
            Failure::Status(status) => {
                write!(f, "returned HTTP {}", status.as_u16())?;
                if let Some(reason) = status.canonical_reason() {
                    write!(f, " {reason}")?;
                }
            }
            Failure::Partial => f.write_str("returned a partial response")?,
            Failure::Oversized(limit) => write!(f, "returned more than {limit} bytes")?,
            Failure::Deadline(limit) => write!(
                f,
                "was unfinished when resolution reached its {}-second limit",
                limit.as_secs()
            )?,
        }
        if let Some(request_id) = &self.request_id {
            write!(f, " (request ID {request_id})")?;
        }
        match self.attempts {
            0 => f.write_str(" before the first attempt")?,
            1 => f.write_str(" after 1 attempt")?,
            attempts => write!(f, " after {attempts} attempts")?,
        }
        write!(f, "; {}", self.failure.next_step())
    }
}
impl std::error::Error for MetadataDiagnostic {}

/// Upstream or configured text a diagnostic may print: 1 to 128 bytes of ASCII
/// letters, digits, and `._:=/-`. Anything else is left out, not escaped.
fn safe(text: &str) -> Option<String> {
    (!text.is_empty()
        && text.len() <= 128
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:=/-".contains(&byte)))
    .then(|| text.into())
}

/// The most time resolving one snapshot's metadata may take.
const RESOLUTION_LIMIT: Duration = Duration::from_secs(120);

#[derive(Deserialize)]
struct Info {
    sha: String,
    siblings: Vec<Entry>,
}
#[derive(Deserialize)]
struct Entry {
    rfilename: String,
    #[serde(rename = "blobId")]
    blob: String,
    size: u64,
    lfs: Option<Lfs>,
}
#[derive(Deserialize)]
struct Lfs {
    sha256: String,
    size: u64,
}

fn identity(repository: &str, revision: &str) -> Result<(), Error> {
    Manifest {
        repository: repository.into(),
        revision: revision.into(),
        files: vec![File {
            name: "placeholder".into(),
            size: 1,
            sha256: "0".repeat(64),
        }],
    }
    .validate()
}
impl Client {
    /// Download one pinned file through the snapshot transport. The caller
    /// bounds and verifies the streamed bytes before committing them.
    pub async fn download(
        &self,
        repository: &str,
        revision: &str,
        file: &str,
    ) -> Result<reqwest::Response, Error> {
        Manifest {
            repository: repository.into(),
            revision: revision.into(),
            files: vec![File {
                name: file.into(),
                size: 1,
                sha256: "0".repeat(64),
            }],
        }
        .validate()?;
        let mut url =
            reqwest::Url::parse(&self.base_url).map_err(|_| failure("invalid model origin"))?;
        url.path_segments_mut()
            .map_err(|_| failure("invalid model origin"))?
            .extend(repository.split('/'))
            .extend(["resolve", revision])
            .extend(file.split('/'));
        let response = self
            .http
            .get(url)
            .send()
            .await
            .map_err(|_| failure("model download failed"))?;
        if response.status() != reqwest::StatusCode::OK {
            return Err(failure("model download rejected"));
        }
        Ok(response)
    }
    async fn bounded(
        &self,
        url: reqwest::Url,
        limit: usize,
        document: Document,
        repository: &str,
        revision: &str,
        deadline: Instant,
    ) -> Result<Vec<u8>, MetadataDiagnostic> {
        retry::read(deadline, || self.read_metadata(url.clone(), limit))
            .await
            .map_err(|(error, attempts)| MetadataDiagnostic {
                document,
                repository: safe(repository),
                revision: revision.into(),
                failure: error.failure,
                request_id: error.request_id,
                attempts,
            })
    }

    async fn read_metadata(
        &self,
        url: reqwest::Url,
        limit: usize,
    ) -> Result<Vec<u8>, FailedAttempt> {
        let mut response = self
            .http
            .get(url)
            .send()
            .await
            .map_err(|error| FailedAttempt {
                failure: Failure::sending(&error),
                request_id: None,
                retry_after: retry::retryable_transport(&error).then_some(Duration::ZERO),
            })?;
        let request_id = response
            .headers()
            .get("x-request-id")
            .and_then(|value| value.to_str().ok())
            .and_then(safe);
        let status = response.status();
        if status != StatusCode::OK {
            let retry_after = retry::retryable_status(status).then(|| {
                response
                    .headers()
                    .get(RETRY_AFTER)
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| retry::retry_after(value, SystemTime::now()))
                    .unwrap_or_default()
            });
            return Err(FailedAttempt {
                failure: Failure::Status(status),
                request_id,
                retry_after,
            });
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|error| FailedAttempt {
            failure: Failure::reading(&error),
            request_id: request_id.clone(),
            retry_after: retry::retryable_transport(&error).then_some(Duration::ZERO),
        })? {
            if bytes.len() + chunk.len() > limit {
                return Err(FailedAttempt {
                    failure: Failure::Oversized(limit),
                    request_id,
                    retry_after: None,
                });
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }
    /// Read-only resolution. Mutable branches, incomplete inventories, unsafe paths,
    /// missing safetensors and incorrect Git/LFS identities all fail closed.
    pub async fn resolve(&self, repository: &str, revision: &str) -> Result<Manifest, Error> {
        identity(repository, revision)?;
        if revision.len() != 40 {
            return Err(failure("Hugging Face requires a commit revision"));
        }
        let deadline = Instant::now() + RESOLUTION_LIMIT;
        let mut url =
            reqwest::Url::parse(&self.base_url).map_err(|_| failure("invalid model origin"))?;
        url.path_segments_mut()
            .map_err(|_| failure("invalid model origin"))?
            .extend(["api", "models"])
            .extend(repository.split('/'))
            .extend(["revision", revision]);
        url.set_query(Some("blobs=true"));
        let body = self
            .bounded(
                url,
                4 << 20,
                Document::Inventory,
                repository,
                revision,
                deadline,
            )
            .await?;
        let info: Info =
            serde_json::from_slice(&body).map_err(|_| failure("incomplete model inventory"))?;
        if info.sha != revision || info.siblings.is_empty() || info.siblings.len() > 10000 {
            return Err(failure("model inventory differs from requested commit"));
        }
        // Validate every path, including entries not selected for this backend.
        let inventory = Manifest {
            repository: repository.into(),
            revision: revision.into(),
            files: info
                .siblings
                .iter()
                .map(|f| File {
                    name: f.rfilename.clone(),
                    size: f.size.max(1),
                    sha256: "0".repeat(64),
                })
                .collect(),
        };
        inventory.validate()?;
        let mut manifest = Manifest {
            repository: repository.into(),
            revision: revision.into(),
            files: Vec::new(),
        };
        for entry in info.siblings {
            let name = &entry.rfilename;
            // Native safetensors and tokenizer/config data only; never execute repo code.
            let selected = !name.contains('/')
                && (name.ends_with(".safetensors")
                    || name.ends_with(".json")
                    || name.ends_with(".txt")
                    || name.ends_with(".model")
                    || name.ends_with(".jinja")
                    || name.starts_with("LICENSE")
                    || name.starts_with("NOTICE"));
            if !selected {
                continue;
            }
            if entry.lfs.as_ref().is_some_and(|lfs| lfs.size != entry.size) {
                return Err(failure("model LFS size conflicts with inventory"));
            }
            if entry.size == 0 {
                continue;
            }
            let digest = if let Some(lfs) = entry.lfs {
                lfs.sha256
            } else {
                if entry.size > 32 << 20 {
                    return Err(failure("non-LFS model file exceeds metadata limit"));
                }
                let mut url = reqwest::Url::parse(&self.base_url)
                    .map_err(|_| failure("invalid model origin"))?;
                url.path_segments_mut()
                    .map_err(|_| failure("invalid model origin"))?
                    .extend(repository.split('/'))
                    .extend(["resolve", revision, name]);
                let bytes = self
                    .bounded(
                        url,
                        32 << 20,
                        Document::File(safe(name)),
                        repository,
                        revision,
                        deadline,
                    )
                    .await?;
                let mut git = sha1::Sha1::new();
                git.update(format!("blob {}\0", bytes.len()).as_bytes());
                git.update(&bytes);
                if bytes.len() as u64 != entry.size || hex(git.finalize()) != entry.blob {
                    return Err(failure("model metadata does not match its Git blob"));
                }
                hex(Sha256::digest(bytes))
            };
            manifest.files.push(File {
                name: entry.rfilename,
                size: entry.size,
                sha256: digest,
            });
        }
        manifest.files.sort_by(|a, b| a.name.cmp(&b.name));
        manifest.validate()?;
        if !manifest.files.iter().any(|f| f.name == "config.json")
            || !manifest
                .files
                .iter()
                .any(|f| f.name.ends_with(".safetensors"))
        {
            return Err(failure(
                "backend requires config.json and safetensors weights",
            ));
        }
        Ok(manifest)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn response(status: &str, bytes: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{bytes}",
            bytes.len()
        )
    }
    fn info() -> serde_json::Value {
        let mut git = sha1::Sha1::new();
        git.update(b"blob 2\0{}");
        json!({"sha":"a".repeat(40),"siblings":[
            {"rfilename":"model.safetensors","blobId":"b".repeat(40),"size":3,"lfs":{"sha256":hex(Sha256::digest(b"abc")),"size":3}},
            {"rfilename":"config.json","blobId":hex(git.finalize()),"size":2}
        ]})
    }
    #[tokio::test]
    async fn resolves_the_pinned_snapshot_after_a_temporary_inventory_error() {
        let (fixture, requests, task) = super::super::tests::server(vec![
            response("503 Service Unavailable", ""),
            response("200 OK", &info().to_string()),
            response("200 OK", "{}"),
        ])
        .await;
        let client = Client::at(&fixture.base_url).unwrap();
        let revision = "a".repeat(40);
        let result = client.resolve("another/model", &revision).await;
        task.abort();
        let manifest = result.expect("the next inventory request can resolve the pinned snapshot");
        assert_eq!(manifest.revision, revision);
        let requests = requests.lock().unwrap();
        assert_eq!(requests.len(), 3, "two inventory reads and one config read");
        assert_eq!(requests[0], requests[1], "retry the same pinned inventory");
    }
    #[tokio::test]
    async fn retries_a_partial_model_file_and_validates_the_complete_blob() {
        let (fixture, requests, task) = super::super::tests::server(vec![
            response("200 OK", &info().to_string()),
            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{".into(),
            response("200 OK", "{}"),
        ])
        .await;
        let client = Client::at(&fixture.base_url).unwrap();
        let result = client.resolve("another/model", &"a".repeat(40)).await;
        task.abort();
        let manifest = result.unwrap();
        let config = manifest
            .files
            .iter()
            .find(|file| file.name == "config.json")
            .unwrap();
        assert_eq!(config.sha256, hex(Sha256::digest(b"{}")));
        let requests = requests.lock().unwrap();
        assert_eq!(requests.len(), 3);
        assert_eq!(requests[1], requests[2], "retry only the partial blob");
    }
    #[tokio::test]
    async fn rejects_permanent_inventory_errors_and_malformed_json_after_one_request() {
        for first in [
            response("401 Unauthorized", ""),
            response("403 Forbidden", ""),
            response("404 Not Found", ""),
            response("501 Not Implemented", ""),
            response("200 OK", "{"),
        ] {
            let (fixture, requests, task) = super::super::tests::server(vec![
                first,
                response("200 OK", &info().to_string()),
                response("200 OK", "{}"),
            ])
            .await;
            let client = Client::at(&fixture.base_url).unwrap();
            let result = client.resolve("another/model", &"a".repeat(40)).await;
            task.abort();
            assert!(result.is_err());
            assert_eq!(requests.lock().unwrap().len(), 1);
        }
    }
    #[tokio::test]
    async fn weight_download_does_not_retry_a_temporary_error() {
        let (fixture, requests, task) = super::super::tests::server(vec![
            response("503 Service Unavailable", ""),
            response("200 OK", "abc"),
        ])
        .await;
        let client = Client::at(&fixture.base_url).unwrap();
        let result = client
            .download("another/model", &"a".repeat(40), "model.safetensors")
            .await;
        task.abort();
        assert!(result.is_err());
        assert_eq!(requests.lock().unwrap().len(), 1);
    }
    #[tokio::test]
    async fn selected_commit_resolves_without_weights_then_downloads_and_reuses_exact_snapshot() {
        let requests = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let seen = requests.clone();
        let server = crate::http_fixture::Fixture::start_tcp(move |request| {
            let body = if request.method == "GET" && request.path.starts_with("/api/") {
                info().to_string()
            } else if request.path.ends_with("/config.json") {
                "{}".into()
            } else if request.path.ends_with("/model.safetensors") {
                "abc".into()
            } else {
                return None;
            };
            seen.lock()
                .unwrap()
                .push(format!("{} {}", request.method, request.path));
            Some((200, body.into_bytes()))
        })
        .await;
        let client = Client {
            base_url: server.endpoint.clone(),
            http: reqwest::Client::new(),
        };
        let manifest = client
            .resolve("another/model", &"a".repeat(40))
            .await
            .unwrap();
        assert_eq!(manifest.repository, "another/model");
        assert_eq!(
            requests.lock().unwrap().len(),
            2,
            "resolution downloaded weights"
        );
        drop(server);
        let requests = requests.lock().unwrap();
        assert!(requests.iter().all(|r| r.contains(&"a".repeat(40))));
        assert!(requests[0].starts_with("GET /api/models/another/model/revision/"));
    }
    #[tokio::test]
    async fn a_zero_inventory_size_cannot_hide_a_nonempty_lfs_shard() {
        let mut inventory = info();
        let mut shard = inventory["siblings"][0].clone();
        shard["rfilename"] = json!("second.safetensors");
        shard["size"] = json!(0);
        inventory["siblings"].as_array_mut().unwrap().push(shard);
        let (client, _, task) = super::super::tests::server(vec![
            response("200 OK", &inventory.to_string()),
            response("200 OK", "{}"),
        ])
        .await;
        let error = client
            .resolve("another/model", &"a".repeat(40))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("LFS size conflicts"), "{error}");
        task.await.unwrap();
    }

    #[tokio::test]
    async fn invalid_or_partial_inventory_never_confirms_a_snapshot() {
        let original = info();
        let mut cases = Vec::new();
        let mut wrong = original.clone();
        wrong["sha"] = json!("b".repeat(40));
        cases.push(wrong);
        let mut wrong = original.clone();
        wrong["siblings"][0]["rfilename"] = json!("../outside");
        cases.push(wrong);
        let mut wrong = original.clone();
        wrong["siblings"][0]["lfs"]["size"] = json!(4);
        cases.push(wrong);
        let mut wrong = original.clone();
        let duplicate = wrong["siblings"][0].clone();
        wrong["siblings"].as_array_mut().unwrap().push(duplicate);
        cases.push(wrong);
        for wrong in cases {
            let (client, _, task) =
                super::super::tests::server(vec![response("200 OK", &wrong.to_string())]).await;
            assert!(
                client
                    .resolve("another/model", &"a".repeat(40))
                    .await
                    .is_err()
            );
            task.await.unwrap();
        }
        for status in ["401 Unauthorized", "403 Forbidden", "404 Not Found"] {
            let (client, _, task) =
                super::super::tests::server(vec![response(status, "secret")]).await;
            let error = client
                .resolve("another/model", &"a".repeat(40))
                .await
                .unwrap_err();
            assert!(!error.to_string().contains("secret"));
            task.await.unwrap();
        }
        let (client, _, task) = super::super::tests::server(vec![
            response("200 OK", &original.to_string()),
            response("200 OK", "xx"),
        ])
        .await;
        assert!(
            client
                .resolve("another/model", &"a".repeat(40))
                .await
                .is_err()
        );
        task.await.unwrap();
    }
    // Every upstream field a rejection can carry holds "secret".
    fn rejected(status: u16, request_id: &str) -> String {
        format!(
            "HTTP/1.1 {status} secret\r\nx-request-id: {request_id}\r\nRetry-After: 120\r\nset-cookie: session=secret\r\nwww-authenticate: Bearer secret\r\nContent-Length: 6\r\nConnection: close\r\n\r\nsecret"
        )
    }
    async fn resolution_error(client: &Client) -> String {
        client
            .resolve("another/model", &"a".repeat(40))
            .await
            .unwrap_err()
            .to_string()
    }
    fn assert_pinned_and_safe(message: &str) {
        assert!(
            message.contains("another/model") && message.contains(&"a".repeat(40)),
            "the diagnostic must name the pinned model: {message}"
        );
        assert!(
            !message.contains("secret") && !message.contains("X-Amz") && !message.contains('\n'),
            "the diagnostic must be one line without upstream text: {message}"
        );
    }
    #[tokio::test]
    async fn rejected_inventory_names_its_status_and_whether_a_retry_can_help() {
        for (status, reason, retry) in [
            (401, "Unauthorized", false),
            (403, "Forbidden", false),
            (404, "Not Found", false),
            (429, "Too Many Requests", true),
            (500, "Internal Server Error", true),
            (503, "Service Unavailable", true),
        ] {
            let (client, _, task) =
                super::super::tests::server(vec![rejected(status, "Root=1-674f-abc")]).await;
            let message = resolution_error(&client).await;
            task.await.unwrap();
            assert!(
                message.contains(&format!("HTTP {status} {reason}")),
                "{message}"
            );
            assert!(message.contains("inventory"), "{message}");
            assert!(message.contains("request ID Root=1-674f-abc"), "{message}");
            assert_eq!(message.contains("retry"), retry, "{message}");
            assert_pinned_and_safe(&message);
        }
    }
    #[tokio::test]
    async fn an_unsafe_or_oversized_request_id_is_left_out() {
        for request_id in ["Root=1 abc", "Root=1;abc", &"a".repeat(129)] {
            let (client, _, task) =
                super::super::tests::server(vec![rejected(503, request_id)]).await;
            let message = resolution_error(&client).await;
            task.await.unwrap();
            assert!(!message.contains("request ID"), "{message}");
            assert!(message.contains("HTTP 503"), "{message}");
        }
    }
    #[tokio::test]
    async fn metadata_transport_failures_name_their_stage() {
        use tokio::io::AsyncWriteExt;
        let closed = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = Client {
            base_url: format!("http://{}", closed.local_addr().unwrap()),
            http: reqwest::Client::new(),
        };
        drop(closed);
        let message = resolution_error(&client).await;
        assert!(message.contains("could not connect"), "{message}");
        assert!(message.contains("retry"), "{message}");
        assert_pinned_and_safe(&message);

        let silent = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = Client {
            base_url: format!("http://{}", silent.local_addr().unwrap()),
            http: reqwest::Client::builder()
                .read_timeout(Duration::from_millis(100))
                .build()
                .unwrap(),
        };
        let held = tokio::spawn(async move {
            let _connection = silent.accept().await.unwrap();
            std::future::pending::<()>().await
        });
        let message = resolution_error(&client).await;
        held.abort();
        assert!(
            message.contains("timed out before a response arrived"),
            "{message}"
        );
        assert_pinned_and_safe(&message);

        // The status and part of the body arrive, then the server stalls.
        let stalled = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = Client {
            base_url: format!("http://{}", stalled.local_addr().unwrap()),
            http: reqwest::Client::builder()
                .read_timeout(Duration::from_millis(100))
                .build()
                .unwrap(),
        };
        let held = tokio::spawn(async move {
            let mut held = Vec::new();
            loop {
                let mut connection = requested(&stalled).await;
                connection
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 64\r\n\r\n{\"sha\":")
                    .await
                    .unwrap();
                held.push(connection);
            }
        });
        let message = resolution_error(&client).await;
        held.abort();
        assert!(
            message.contains("timed out while reading the response"),
            "{message}"
        );
        assert_pinned_and_safe(&message);

        let (client, requests, task) = super::super::tests::server(vec![
            "HTTP/1.1 200 OK\r\nContent-Length: 64\r\nConnection: close\r\n\r\n{\"sha\":".into();
            3
        ])
        .await;
        let message = resolution_error(&client).await;
        task.abort();
        assert!(message.contains("partial response"), "{message}");
        assert!(message.contains("inventory"), "{message}");
        assert!(message.contains("after 3 attempts"), "{message}");
        assert_eq!(requests.lock().unwrap().len(), 3);
        assert_pinned_and_safe(&message);
    }
    /// Accept one connection and read its request head.
    async fn requested(listener: &tokio::net::TcpListener) -> tokio::net::TcpStream {
        use tokio::io::AsyncReadExt;
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            head.push(stream.read_u8().await.unwrap());
        }
        stream
    }
    #[tokio::test]
    async fn resolution_ended_by_its_deadline_names_the_unfinished_request() {
        use tokio::io::AsyncWriteExt;
        for (inventory_answered, unfinished) in [
            (false, "model inventory request"),
            (true, "model file config.json request"),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let client = Client {
                base_url: format!("http://{}", listener.local_addr().unwrap()),
                http: reqwest::Client::new(),
            };
            let server = tokio::spawn(async move {
                if inventory_answered {
                    let mut stream = requested(&listener).await;
                    let inventory = response("200 OK", &info().to_string());
                    stream.write_all(inventory.as_bytes()).await.unwrap();
                    stream.shutdown().await.unwrap();
                }
                // The deadline passes while this request waits for its answer.
                let _unanswered = requested(&listener).await;
                tokio::time::pause();
                tokio::time::advance(RESOLUTION_LIMIT).await;
                std::future::pending::<()>().await
            });
            let message = client
                .resolve("another/model", &"a".repeat(40))
                .await
                .unwrap_err()
                .to_string();
            server.abort();
            tokio::time::resume();
            assert!(message.contains(unfinished), "{message}");
            assert!(message.contains("limit"), "{message}");
            assert_pinned_and_safe(&message);
        }
    }
    #[tokio::test]
    async fn a_redirect_the_client_refuses_never_echoes_its_signed_location() {
        let (client, _, task) = super::super::tests::server(vec![
            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9/model?X-Amz-Signature=secret\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into(),
        ])
        .await;
        // The production client follows only HTTPS redirects.
        let client = Client::at(&client.base_url).unwrap();
        let message = resolution_error(&client).await;
        task.await.unwrap();
        assert!(message.contains("redirect"), "{message}");
        assert_pinned_and_safe(&message);
    }
    #[tokio::test]
    async fn a_rejected_model_file_is_named_only_when_its_name_is_safe() {
        let mut unsafe_name = info();
        unsafe_name["siblings"][1]["rfilename"] = json!("LICENSE\u{1b}[2J");
        for (inventory, file) in [(info(), Some("config.json")), (unsafe_name, None)] {
            let (client, _, task) = super::super::tests::server(vec![
                response("200 OK", &inventory.to_string()),
                rejected(503, "Root=1-abc"),
            ])
            .await;
            let message = resolution_error(&client).await;
            task.await.unwrap();
            assert!(message.contains("model file"), "{message}");
            assert!(!message.contains("inventory"), "{message}");
            assert!(!message.contains('\u{1b}'), "{message}");
            if let Some(file) = file {
                assert!(message.contains(file), "{message}");
            }
            assert!(message.contains("HTTP 503"), "{message}");
            assert_pinned_and_safe(&message);
        }
    }
    #[tokio::test]
    async fn metadata_over_its_limit_is_refused_and_the_limit_named() {
        let (client, _, task) =
            super::super::tests::server(vec![response("200 OK", "12345")]).await;
        let url = reqwest::Url::parse(&client.base_url).unwrap();
        let message = client
            .bounded(
                url,
                4,
                Document::Inventory,
                "another/model",
                &"a".repeat(40),
                Instant::now() + RESOLUTION_LIMIT,
            )
            .await
            .unwrap_err()
            .to_string();
        task.await.unwrap();
        assert!(message.contains("more than 4 bytes"), "{message}");
        assert_pinned_and_safe(&message);
    }
}

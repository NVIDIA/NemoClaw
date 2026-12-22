// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use super::*;

#[tokio::test]
async fn native_podman_read_rejects_failed_invalid_and_oversized_responses() {
    for (status, body) in [
        (403, b"secret-sentinel".to_vec()),
        (500, b"secret-sentinel".to_vec()),
        (200, b"{".to_vec()),
        (200, vec![b' '; 4 * 1024 * 1024 + 1]),
    ] {
        let server = crate::fixture::Fixture::engine(move |_| Some((status, body.clone()))).await;
        let engine = Engine::connect(&server.endpoint).unwrap();
        let error = engine.podman_json("info").await.unwrap_err();
        assert!(!error.to_string().contains("secret-sentinel"));
    }
}

#[cfg(windows)]
#[tokio::test]
async fn native_podman_read_waits_for_a_busy_named_pipe() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::windows::named_pipe::{ClientOptions, ServerOptions};
    let directory = tempfile::tempdir().unwrap();
    let name = format!(
        "nemoclaw-busy-{}",
        directory.path().file_name().unwrap().to_string_lossy()
    );
    let pipe = format!(r"\\.\pipe\{name}");
    let server = ServerOptions::new()
        .first_pipe_instance(true)
        .max_instances(1)
        .create(&pipe)
        .unwrap();
    let holder = ClientOptions::new().open(&pipe).unwrap();
    server.connect().await.unwrap();
    let engine = Engine::connect(&format!("npipe:////./pipe/{name}")).unwrap();
    let read = engine.podman_json("info");
    tokio::pin!(read);
    assert!(
        tokio::time::timeout(Duration::from_millis(100), &mut read)
            .await
            .is_err(),
        "a busy pipe must wait for a connection instead of failing the observation"
    );
    drop(holder);
    server.disconnect().unwrap();
    let reply = async move {
        server.connect().await.unwrap();
        let mut server = server;
        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") {
            request.push(server.read_u8().await.unwrap());
        }
        assert!(request.starts_with(b"GET /v4.0.0/libpod/info HTTP/1.1\r\n"));
        server.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 14\r\nConnection: close\r\n\r\n{\"ready\":true}").await.unwrap();
        server.flush().await.unwrap();
    };
    let (result, ()) =
        tokio::time::timeout(Duration::from_secs(2), async { tokio::join!(read, reply) })
            .await
            .unwrap();
    assert_eq!(result.unwrap()["ready"], true);
}

#[tokio::test]
async fn docker_transport_distinguishes_confirmed_absence_from_failed_observation() {
    for (status, body, absent) in [
        (404, r#"{"message":"missing"}"#, true),
        (403, r#"{"message":"secret-sentinel"}"#, false),
        (500, r#"{"message":"secret-sentinel"}"#, false),
        (200, "{", false),
    ] {
        let server =
            crate::fixture::Fixture::engine(move |_| Some((status, body.as_bytes().to_vec())))
                .await;
        let engine = Engine::connect(&server.endpoint).unwrap();
        let observed = engine.container("owned").await;
        if absent {
            assert!(observed.unwrap().is_none());
        } else {
            let error = observed.unwrap_err();
            assert!(!error.to_string().contains("secret-sentinel"));
        }
    }
}
/// A Unix socket is local only to a Unix client, and a named pipe only to a
/// Windows client. The test above reads an engine over the client's own one.
#[test]
fn a_local_engine_on_the_other_platforms_transport_names_the_client_it_needs() {
    let (foreign, requirement) = if cfg!(windows) {
        ("unix:///var/run/docker.sock", "requires a Unix client")
    } else {
        (
            "npipe:////./pipe/docker_engine",
            "requires a Windows client",
        )
    };
    let error = Engine::connect(foreign).err().expect("a foreign transport");
    assert!(error.to_string().contains(requirement), "{error}");
}
#[test]
fn archive_observation_requires_one_complete_regular_file_within_limit() {
    let good = archive(&[("status.json", b"ready".as_slice(), 0o600)]).unwrap();
    assert_eq!(read_archive(&good, 128).unwrap(), b"ready");
    assert!(read_archive(&good, 4).is_err());
    assert!(read_archive(&good[..514], 128).is_err());
    let duplicate = archive(&[
        ("first", b"ready".as_slice(), 0o600),
        ("second", b"unexpected".as_slice(), 0o600),
    ])
    .unwrap();
    assert!(read_archive(&duplicate, 128).is_err());
    assert!(read_archive(b"", 128).is_err());
}

/// A Unix socket the user may not open, as Docker's is to a user outside the
/// docker group, is a permission failure, not a broken transport.
#[cfg(unix)]
#[tokio::test]
async fn a_refused_unix_socket_is_reported_as_permission_denied() {
    use std::os::unix::fs::PermissionsExt;
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("docker.sock");
    let _listener = std::os::unix::net::UnixListener::bind(&path).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
    // Root opens the socket anyway, so the refusal can't be observed.
    if std::os::unix::net::UnixStream::connect(&path).is_ok() {
        return;
    }
    let endpoint = format!("unix://{}", path.display());
    let engine = Engine::connect(&endpoint).unwrap();
    let error = engine.info().await.unwrap_err().to_string();
    assert!(
        error.starts_with(&format!(
            "Cannot connect to engine {endpoint}: permission denied"
        )),
        "{error}"
    );
    assert!(
        error.contains("add your user to the docker group"),
        "{error}"
    );
    assert!(error.contains("new login shell"), "{error}");
    assert!(!error.contains("start Docker"), "{error}");
}

/// A socket file nothing listens on, as a stopped engine can leave, names the
/// engine and says to start it, not that access is missing.
#[cfg(unix)]
#[tokio::test]
async fn a_unix_socket_nothing_answers_on_says_to_start_the_engine() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("docker.sock");
    drop(std::os::unix::net::UnixListener::bind(&path).unwrap());
    let endpoint = format!("unix://{}", path.display());
    let engine = Engine::connect(&endpoint).unwrap();
    for error in [
        engine.info().await.unwrap_err(),
        engine.container("owned").await.unwrap_err(),
        engine.podman_json("info").await.unwrap_err(),
    ] {
        let error = error.to_string();
        assert!(
            error.starts_with(&format!("Cannot connect to engine {endpoint}: ")),
            "{error}"
        );
        assert!(
            error.contains("isn't running or isn't reachable"),
            "{error}"
        );
        assert!(
            error.contains("start Docker Desktop or the Docker service"),
            "{error}"
        );
        assert!(!error.contains("docker group"), "{error}");
    }
}

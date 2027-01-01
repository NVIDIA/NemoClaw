// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Cluster connections use only the kubeconfig and context named in the YAML.
#![cfg(unix)]

use crate::transport::Fixture;
use nemoclaw_sdk::kubernetes::{ClusterTarget, connect};
use std::sync::{Arc, Mutex};

/// A kubeconfig with two contexts whose user runs an exec credential plugin.
fn kubeconfig(directory: &std::path::Path, server: &str) -> std::path::PathBuf {
    let plugin = directory.join("credential-plugin");
    std::fs::write(
        &plugin,
        "#!/bin/sh\nprintf '%s' '{\"apiVersion\":\"client.authentication.k8s.io/v1\",\"kind\":\"ExecCredential\",\"status\":{\"token\":\"from-plugin\"}}'\n",
    )
    .unwrap();
    let path = directory.join("kubeconfig");
    std::fs::write(
        &path,
        format!(
            "apiVersion: v1\nkind: Config\ncurrent-context: other\n\
             clusters:\n- name: selected\n  cluster:\n    server: {server}\n- name: other\n  cluster:\n    server: http://127.0.0.1:9\n\
             users:\n- name: plugin\n  user:\n    exec:\n      apiVersion: client.authentication.k8s.io/v1\n      command: /bin/sh\n      args: [{}]\n      interactiveMode: Never\n\
             contexts:\n- name: selected\n  context:\n    cluster: selected\n    user: plugin\n- name: other\n  context:\n    cluster: other\n    user: plugin\n",
            serde_json::to_string(&plugin).unwrap()
        ),
    )
    .unwrap();
    path
}

#[tokio::test]
async fn the_authored_context_is_used_with_its_exec_plugin_credentials() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let record = seen.clone();
    let server = Fixture::start_tcp(move |request| {
        record.lock().unwrap().push((
            request.path.clone(),
            request.header("authorization").map(str::to_owned),
        ));
        Some((
            200,
            br#"{"kind":"Namespace","apiVersion":"v1","metadata":{"name":"agents","uid":"uid-1"}}"#
                .to_vec(),
        ))
    })
    .await;
    let directory = tempfile::tempdir().unwrap();
    let path = kubeconfig(directory.path(), &server.endpoint);
    let target = ClusterTarget {
        kubeconfig: path,
        context: "selected".into(),
    };
    let client = connect(&target).await.unwrap();
    let namespaces: kube::Api<k8s_openapi::api::core::v1::Namespace> = kube::Api::all(client);
    let namespace = namespaces.get("agents").await.unwrap();
    assert_eq!(namespace.metadata.uid.as_deref(), Some("uid-1"));
    let seen = seen.lock().unwrap();
    assert_eq!(seen[0].0, "/api/v1/namespaces/agents");
    assert_eq!(seen[0].1.as_deref(), Some("Bearer from-plugin"));
}

#[tokio::test]
async fn an_inherited_kubeconfig_is_ignored() {
    // Rerun this test in a child process whose environment selects another
    // kubeconfig that has the requested context; the authored file lacks it.
    const CHILD: &str = "NEMOCLAW_KUBECONFIG_TEST_AUTHORED";
    if let Some(authored) = std::env::var_os(CHILD) {
        let target = ClusterTarget {
            kubeconfig: authored.into(),
            context: "selected".into(),
        };
        assert!(connect(&target).await.is_err());
        return;
    }
    let directory = tempfile::tempdir().unwrap();
    let inherited = kubeconfig(directory.path(), "http://127.0.0.1:9");
    let authored = directory.path().join("authored");
    std::fs::write(
        &authored,
        "apiVersion: v1\nkind: Config\nclusters: []\nusers: []\ncontexts: []\n",
    )
    .unwrap();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "kubernetes_connection::an_inherited_kubeconfig_is_ignored",
        ])
        .env(CHILD, &authored)
        .env("KUBECONFIG", &inherited)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stdout)
    );
    assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
}

/// A context the kubeconfig lacks is named in the error, which doesn't read
/// as rejected credentials, and the kubeconfig's current context isn't used.
#[tokio::test]
async fn an_unknown_context_is_named_without_falling_back() {
    let directory = tempfile::tempdir().unwrap();
    let path = kubeconfig(directory.path(), "http://127.0.0.1:9");
    let target = ClusterTarget {
        kubeconfig: path,
        context: "missing".into(),
    };
    let error = connect(&target)
        .await
        .err()
        .expect("a context the kubeconfig lacks fails")
        .to_string();
    assert_eq!(error, "the kubeconfig has no context named missing");
}

/// A kubeconfig that can't be loaded doesn't read as rejected credentials,
/// and the error holds neither its path nor its contents.
#[tokio::test]
async fn an_unusable_kubeconfig_file_is_reported_without_its_path_or_contents() {
    let directory = tempfile::tempdir().unwrap();
    let missing = directory.path().join("missing");
    let invalid = directory.path().join("invalid");
    std::fs::write(&invalid, "users: secret-sentinel\n").unwrap();
    for (kubeconfig, expected) in [
        (missing, "cannot read the file that kubeconfig names"),
        (
            invalid,
            "the file that kubeconfig names is not a valid kubeconfig",
        ),
    ] {
        let target = ClusterTarget {
            kubeconfig,
            context: "selected".into(),
        };
        let error = connect(&target)
            .await
            .err()
            .expect("a kubeconfig that can't be loaded fails")
            .to_string();
        assert_eq!(error, expected);
    }
}

/// An exec credential plugin runs before anything contacts the cluster, so its
/// failure doesn't read as a transport failure, and the error holds nothing the
/// plugin printed.
#[tokio::test]
async fn a_failing_exec_plugin_is_reported_without_its_output() {
    let failed = "the kubeconfig's credential plugin failed";
    let unusable = "the kubeconfig's credential plugin returned no valid credential";
    for (script, expected) in [
        (
            "echo secret-sentinel; echo secret-sentinel >&2; exit 1",
            failed,
        ),
        ("echo secret-sentinel", unusable),
        (
            r#"echo '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential"}'"#,
            unusable,
        ),
    ] {
        let directory = tempfile::tempdir().unwrap();
        let kubeconfig = kubeconfig(directory.path(), "http://127.0.0.1:9");
        std::fs::write(directory.path().join("credential-plugin"), script).unwrap();
        assert_eq!(connection_error(kubeconfig).await, expected, "{script}");
    }
}

/// A plugin that isn't installed, or isn't on the `PATH` this process has, is
/// told apart from one that ran and failed.
#[tokio::test]
async fn an_exec_plugin_that_cannot_start_is_reported_without_its_command() {
    let directory = tempfile::tempdir().unwrap();
    let path = kubeconfig(directory.path(), "http://127.0.0.1:9");
    let missing = std::fs::read_to_string(&path)
        .unwrap()
        .replace("command: /bin/sh", "command: missing-secret-sentinel");
    std::fs::write(&path, missing).unwrap();
    assert_eq!(
        connection_error(path).await,
        "cannot run the kubeconfig's credential plugin"
    );
}

/// A token file or client certificate that can't be read is a credential
/// failure too.
#[tokio::test]
async fn an_unreadable_credential_file_is_an_authentication_failure() {
    for user in [
        "tokenFile: /missing/token",
        "client-certificate: /missing/cert\n    client-key: /missing/key",
    ] {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("kubeconfig");
        std::fs::write(
            &path,
            format!(
                "apiVersion: v1\nkind: Config\n\
                 clusters:\n- name: selected\n  cluster:\n    server: http://127.0.0.1:9\n\
                 users:\n- name: file\n  user:\n    {user}\n\
                 contexts:\n- name: selected\n  context:\n    cluster: selected\n    user: file\n"
            ),
        )
        .unwrap();
        assert_eq!(
            connection_error(path).await,
            "observation authentication failed",
            "{user}"
        );
    }
}

/// The message of the error that connecting to the `selected` context gives.
async fn connection_error(kubeconfig: std::path::PathBuf) -> String {
    connect(&ClusterTarget {
        kubeconfig,
        context: "selected".into(),
    })
    .await
    .err()
    .expect("connecting without a credential fails")
    .to_string()
}

#[tokio::test]
async fn dropping_the_forwarder_closes_an_established_stream() {
    use nemoclaw_sdk::kubernetes::connection::forward;
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio_util::task::AbortOnDropHandle;

    let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let target = upstream.local_addr().unwrap();
    let _echo = AbortOnDropHandle::new(tokio::spawn(async move {
        let (mut stream, _) = upstream.accept().await.unwrap();
        let (mut input, mut output) = stream.split();
        let _ = tokio::io::copy(&mut input, &mut output).await;
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local = listener.local_addr().unwrap();
    let forwarding = forward(listener, move || async move {
        tokio::net::TcpStream::connect(target).await
    });
    let mut stream = tokio::net::TcpStream::connect(local).await.unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        stream.write_all(b"before").await.unwrap();
        let mut echoed = [0; 6];
        stream.read_exact(&mut echoed).await.unwrap();
        assert_eq!(&echoed, b"before");
    })
    .await
    .expect("the test stream must be established before dropping the forwarder");

    drop(forwarding);
    tokio::task::yield_now().await;
    if stream.write_all(b"after").await.is_err() {
        return;
    }
    let mut byte = [0];
    let read = tokio::time::timeout(Duration::from_secs(2), stream.read(&mut byte)).await;
    assert!(
        matches!(read, Ok(Ok(0) | Err(_))),
        "dropping the forwarder must close existing streams; an accepted tunnel remains usable"
    );
}

#[tokio::test]
async fn dropping_the_forwarder_cancels_an_unfinished_dial() {
    use nemoclaw_sdk::kubernetes::connection::forward;
    use std::time::Duration;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local = listener.local_addr().unwrap();
    let started = Arc::new(tokio::sync::Notify::new());
    let dial_started = started.clone();
    let dropped = tokio_util::sync::CancellationToken::new();
    let dial_dropped = dropped.clone();
    let forwarding = forward(listener, move || {
        let started = dial_started.clone();
        let dropped = dial_dropped.clone();
        async move {
            let _guard = dropped.drop_guard();
            started.notify_one();
            std::future::pending::<std::io::Result<tokio::io::DuplexStream>>().await
        }
    });
    let _stream = tokio::net::TcpStream::connect(local).await.unwrap();
    tokio::time::timeout(Duration::from_secs(2), started.notified())
        .await
        .expect("the dial must start before the forwarder is dropped");
    drop(forwarding);
    tokio::time::timeout(Duration::from_secs(2), dropped.cancelled())
        .await
        .expect("dropping the forwarder must cancel unfinished dials");
}

/// A gateway reply can reach the forwarder in pieces, such as a gRPC response's
/// frames. Each piece must reach the client at once, not wait for the client's
/// delayed acknowledgment of the previous one (about 40 ms on Linux).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn forwarded_replies_arriving_in_pieces_reach_the_client_promptly() {
    use nemoclaw_sdk::kubernetes::connection::forward;
    use std::time::{Duration, Instant};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio_util::task::AbortOnDropHandle;

    let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let target = upstream.local_addr().unwrap();
    let _gateway = AbortOnDropHandle::new(tokio::spawn(async move {
        let (mut stream, _) = upstream.accept().await.unwrap();
        stream.set_nodelay(true).unwrap();
        let mut request = [0; 1];
        while stream.read_exact(&mut request).await.is_ok() {
            stream.write_all(b"head").await.unwrap();
            tokio::time::sleep(Duration::from_millis(1)).await;
            stream.write_all(b"body").await.unwrap();
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local = listener.local_addr().unwrap();
    let _forwarding = forward(listener, move || async move {
        let stream = tokio::net::TcpStream::connect(target).await?;
        stream.set_nodelay(true)?;
        Ok(stream)
    });
    let mut client = tokio::net::TcpStream::connect(local).await.unwrap();
    client.set_nodelay(true).unwrap();
    let mut round_trips = Vec::new();
    for _ in 0..21 {
        let started = Instant::now();
        client.write_all(b"?").await.unwrap();
        let mut reply = [0; 8];
        client.read_exact(&mut reply).await.unwrap();
        assert_eq!(&reply, b"headbody");
        round_trips.push(started.elapsed());
    }
    round_trips.sort();
    let median = round_trips[round_trips.len() / 2];
    assert!(
        median < Duration::from_millis(20),
        "forwarded replies waited {median:?} per round trip"
    );
}

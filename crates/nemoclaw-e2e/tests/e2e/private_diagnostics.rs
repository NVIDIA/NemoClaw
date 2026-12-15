// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use std::{future::Future, io, path::Path};

/// Save failure output privately before the existing destroy step removes it.
/// Each filter is this deployment's UID or sandbox namespace, never all containers.
pub(super) async fn collect<F, Fut>(
    directory: &Path,
    filters: &[String],
    mut execute: F,
) -> io::Result<()>
where
    F: FnMut(Vec<String>) -> Fut,
    Fut: Future<Output = io::Result<Vec<u8>>>,
{
    let invalid = || {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "private diagnostic binding is unconfirmed",
        )
    };
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(directory)?;
    if std::fs::symlink_metadata(directory)?
        .file_type()
        .is_symlink()
    {
        return Err(invalid());
    }
    let mut ids = std::collections::BTreeSet::new();
    for (index, filter) in filters.iter().enumerate() {
        let bytes = execute(
            [
                "container",
                "ls",
                "--all",
                "--no-trunc",
                "--quiet",
                "--filter",
                filter,
            ]
            .map(String::from)
            .into(),
        )
        .await?;
        write_private(
            &directory.join(format!("inventory-{index}.log")),
            &bytes[..bytes.len().min(2048)],
        )?;
        for id in std::str::from_utf8(&bytes).map_err(|_| invalid())?.lines() {
            if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(invalid());
            }
            ids.insert(id.to_owned());
        }
    }
    if ids.len() > 4 {
        return Err(invalid());
    }
    for id in ids {
        let mut contents = Vec::new();
        for (title, args) in [
            (
                "container state",
                vec!["container", "inspect", "--format", "{{json .State}}", &id],
            ),
            ("runtime logs", vec!["logs", "--tail", "64", &id]),
            (
                "runtime status",
                vec!["exec", &id, "sh", "-c", "cat /data/status.json"],
            ),
            (
                "Fabric host stderr",
                vec![
                    "exec",
                    &id,
                    "sh",
                    "-c",
                    r"find /sandbox/artifacts/.fabric/hosts -type f -name host.stderr.log -exec tail -c 1700 {} \;",
                ],
            ),
        ] {
            contents.extend_from_slice(format!("\n{title}\n").as_bytes());
            // A failed read remains useful evidence (for example, a stopped
            // container); no command output is ever printed to CI.
            let output = execute(args.into_iter().map(String::from).collect())
                .await
                .unwrap_or_default();
            contents.extend_from_slice(&output[output.len().saturating_sub(1700)..]);
        }
        write_private(&directory.join(format!("container-{id}.log")), &contents)?;
    }
    Ok(())
}

fn write_private(path: &Path, contents: &[u8]) -> io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    use std::io::Write;
    options.open(path)?.write_all(contents)
}

/// Bounded read of the local engine. The shell only combines stdout and stderr;
/// arguments remain separate, and it execs Docker so dropping the child kills it.
pub(super) async fn docker_output(args: Vec<String>) -> io::Result<Vec<u8>> {
    docker_output_with(Path::new("docker"), args).await
}

async fn docker_output_with(executable: &Path, args: Vec<String>) -> io::Result<Vec<u8>> {
    use std::{process::Stdio, time::Duration};
    use tokio::io::AsyncReadExt;
    let mut child = tokio::process::Command::new("sh")
        .args([
            "-c",
            r#"executable=$1; shift; exec "$executable" --host unix:///var/run/docker.sock "$@" 2>&1"#,
            "sh",
        ])
        .arg(executable)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let result = tokio::time::timeout(Duration::from_secs(5), async {
        let mut output = Vec::new();
        child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("missing diagnostic pipe"))?
            .take(65536)
            .read_to_end(&mut output)
            .await?;
        if output.len() == 65536 {
            let _ = child.start_kill();
        }
        let _ = child.wait().await?;
        Ok(output)
    })
    .await;
    result.map_err(|_| {
        io::Error::new(
            io::ErrorKind::TimedOut,
            "private Docker observation timed out",
        )
    })?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn captures_only_the_deployments_containers_to_bounded_private_files() {
        let directory = tempfile::tempdir().unwrap();
        let id = "a".repeat(64);
        let root = directory.path().join("diagnostics");
        collect(
            &root,
            &["label=nemoclaw.nvidia.com/uid=example".into()],
            |args| {
                let value = if args[0] == "container" {
                    id.as_bytes().to_vec()
                } else {
                    vec![b'x'; 20000]
                };
                std::future::ready(Ok(value))
            },
        )
        .await
        .unwrap();
        let path = root.join(format!("container-{id}.log"));
        let bytes =
            std::fs::read(&path).expect("failed container output must survive cleanup privately");
        assert!(
            bytes.len() <= 7000,
            "capture is bounded before encrypted retrieval"
        );
        assert!(
            bytes.windows(64).any(|w| w == [b'x'; 64]),
            "the actual diagnostic content is retained"
        );
        assert_eq!(
            std::fs::read_dir(&root).unwrap().count(),
            2,
            "only selected containers and their inventory have diagnostic files"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(path).unwrap().permissions().mode() & 0o077,
                0
            );
        }
    }
    #[tokio::test]
    async fn rejects_invalid_container_inventory_before_reading_any_output() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("diagnostics");
        assert!(
            collect(&root, &["label=owned".into()], |args| {
                assert_eq!(
                    args[0], "container",
                    "invalid inventory must not reach exec or logs"
                );
                std::future::ready(Ok(b"not-a-container".to_vec()))
            })
            .await
            .is_err()
        );
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 1);
    }

    #[tokio::test]
    async fn preserves_rejected_inventory_privately_for_investigation() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("diagnostics");
        let inventory = b"daemon observation unavailable\n";
        let result = collect(&root, &["label=owned".into()], |_| {
            std::future::ready(Ok(inventory.to_vec()))
        })
        .await;
        assert!(
            result.is_err(),
            "unconfirmed inventory must still fail closed"
        );
        assert_eq!(
            std::fs::read(root.join("inventory-0.log")).unwrap(),
            inventory
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(root.join("inventory-0.log"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o077,
                0
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn docker_transport_preserves_arguments_and_captures_both_streams() {
        use std::io::Write;
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("fake-docker");
        let mut writer = std::process::Command::new("sh")
            .args(["-c", "umask 077; cat > \"$1\"; chmod 700 \"$1\"", "sh"])
            .arg(&path)
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        writer
            .stdin
            .take()
            .unwrap()
            .write_all(b"#!/bin/sh\nprintf '%s\\n' \"$@\"\nprintf PRIVATE_ERROR >&2\n")
            .unwrap();
        assert!(writer.wait().unwrap().success());
        let result = docker_output_with(&path, vec!["logs".into(), "space value".into()])
            .await
            .unwrap();
        assert_eq!(
            String::from_utf8(result).unwrap(),
            "--host\nunix:///var/run/docker.sock\nlogs\nspace value\nPRIVATE_ERROR"
        );
    }
}

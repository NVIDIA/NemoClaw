// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use crate::Error;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{self, Read, Write},
    path::Path,
};
pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), Error> {
    WriteRole::State.write(path, bytes)
}

#[derive(Clone, Copy)]
pub enum WriteRole {
    State,
    IntentBackup,
    PrimaryIntent,
    OpenTofuConfig,
    ProviderConfig,
}

impl WriteRole {
    pub fn write(self, path: &Path, bytes: &[u8]) -> Result<(), Error> {
        atomic_write_with(path, self, |file| file.write_all(bytes), sync_directory)
    }
}

fn sync_directory(parent: &Path) -> io::Result<()> {
    #[cfg(unix)]
    File::open(parent)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = parent;
    Ok(())
}

fn write_error(error: &io::Error, fallback: &'static str) -> Error {
    if error.kind() == io::ErrorKind::StorageFull {
        Error::State("cannot save state: no space left on device")
    } else {
        Error::State(fallback)
    }
}

fn atomic_write_with(
    path: &Path,
    role: WriteRole,
    write: impl FnOnce(&mut File) -> io::Result<()>,
    sync: impl FnOnce(&Path) -> io::Result<()>,
) -> Result<(), Error> {
    let parent = path.parent().ok_or(Error::State("invalid state path"))?;
    let mut file = tempfile::NamedTempFile::new_in(parent)
        .map_err(|e| write_error(&e, "cannot create atomic state write"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.as_file()
            .set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|e| write_error(&e, "cannot protect state file"))?;
    }
    write(file.as_file_mut())
        .and_then(|()| file.as_file().sync_all())
        .map_err(|e| write_error(&e, "cannot write and sync state file"))?;
    file.persist(path)
        .map_err(|e| write_error(&e.error, "cannot commit state file"))?;
    sync(parent).map_err(|e| match e.kind() {
        io::ErrorKind::StorageFull => Error::State(match role {
            WriteRole::IntentBackup => {
                "intent backup replaced but cannot sync directory: no space left on device"
            }
            WriteRole::PrimaryIntent => {
                "primary intent replaced but cannot sync directory: no space left on device"
            }
            WriteRole::OpenTofuConfig => {
                "OpenTofu configuration replaced but cannot sync directory: no space left on device"
            }
            WriteRole::ProviderConfig => {
                "provider configuration replaced but cannot sync directory: no space left on device"
            }
            WriteRole::State => {
                "state file replaced but cannot sync state directory: no space left on device"
            }
        }),
        _ => Error::State("cannot sync state directory"),
    })?;
    Ok(())
}
pub fn json_bytes(value: &impl Serialize) -> Result<Vec<u8>, Error> {
    let mut bytes =
        serde_json::to_vec_pretty(value).map_err(|_| Error::State("cannot serialize state"))?;
    bytes.push(b'\n');
    Ok(bytes)
}
pub fn save_json(path: &Path, value: &impl Serialize) -> Result<(), Error> {
    atomic_write(path, &json_bytes(value)?)
}

pub fn hash_file(path: &Path) -> Result<String, Error> {
    let mut file =
        File::open(path).map_err(|_| Error::State("cannot open artifact for verification"))?;
    let mut hash = Sha256::new();
    let mut buffer = [0_u8; 65536];
    loop {
        let count = file
            .read(&mut buffer)
            .map_err(|_| Error::State("cannot read artifact for verification"))?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn full_state_storage_preserves_the_previous_file() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("intent.json");
        atomic_write(&path, b"previous").unwrap();

        let error = atomic_write_with(
            &path,
            WriteRole::PrimaryIntent,
            |file| {
                file.write_all(b"partial")?;
                Err(io::ErrorKind::StorageFull.into())
            },
            |_| panic!("should not sync on failed write"),
        )
        .unwrap_err();

        assert_eq!(std::fs::read(&path).unwrap(), b"previous");
        assert_eq!(directory.path().read_dir().unwrap().count(), 1);
        assert_eq!(
            error.to_string(),
            "cannot save state: no space left on device"
        );
    }

    #[test]
    fn other_write_failures_keep_the_generic_state_error() {
        let directory = tempfile::tempdir().unwrap();
        let error = atomic_write_with(
            &directory.path().join("intent.json"),
            WriteRole::State,
            |_| Err(io::ErrorKind::PermissionDenied.into()),
            sync_directory,
        )
        .unwrap_err();
        assert_eq!(error.to_string(), "cannot write and sync state file");
    }

    #[test]
    fn directory_sync_failure_identifies_the_visible_replacement() {
        let directory = tempfile::tempdir().unwrap();
        let primary = directory.path().join("intent.json");
        let backup = directory.path().join("intent.json.backup");
        let config = directory.path().join("main.tf.json");
        std::fs::write(&primary, b"previous").unwrap();
        std::fs::write(&backup, b"older").unwrap();
        let replace = |path: &Path, role, bytes: &[u8]| {
            atomic_write_with(
                path,
                role,
                |file| file.write_all(bytes),
                |parent| {
                    assert_eq!(parent, directory.path());
                    assert_eq!(std::fs::read(path).unwrap(), bytes);
                    Err(io::ErrorKind::StorageFull.into())
                },
            )
            .unwrap_err()
            .to_string()
        };

        let provider_error = replace(
            &directory.path().join("providers.tfrc"),
            WriteRole::ProviderConfig,
            b"mirror",
        );
        let config_error = replace(&config, WriteRole::OpenTofuConfig, b"generated");
        assert_eq!(std::fs::read(&primary).unwrap(), b"previous");
        assert_eq!(std::fs::read(&backup).unwrap(), b"older");
        let backup_error = replace(&backup, WriteRole::IntentBackup, b"previous");
        assert_eq!(std::fs::read(&backup).unwrap(), b"previous");
        assert_eq!(std::fs::read(&primary).unwrap(), b"previous");
        let primary_error = replace(&primary, WriteRole::PrimaryIntent, b"pending");
        assert_eq!(std::fs::read(&primary).unwrap(), b"pending");
        assert_eq!(std::fs::read(&backup).unwrap(), b"previous");

        for (error, role) in [
            (provider_error, "provider configuration"),
            (config_error, "OpenTofu configuration"),
            (backup_error, "intent backup"),
            (primary_error, "primary intent"),
        ] {
            assert_eq!(
                error,
                format!("{role} replaced but cannot sync directory: no space left on device")
            );
        }
    }

    #[test]
    fn atomic_writes_are_private_to_their_owner() {
        let directory = tempfile::tempdir().unwrap();
        for (name, existing) in [("new.json", false), ("replaced.json", true)] {
            let path = directory.path().join(name);
            if existing {
                std::fs::write(&path, b"{}").unwrap();
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
            }
            save_json(&path, &serde_json::json!({"private": true})).unwrap();
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o077, 0, "{name} is readable by others: {mode:o}");
        }
    }
}

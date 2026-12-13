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
    atomic_write_with(path, |file| file.write_all(bytes))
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
    write: impl FnOnce(&mut File) -> io::Result<()>,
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
    #[cfg(unix)]
    File::open(parent)
        .and_then(|directory| directory.sync_all())
        .map_err(|e| match e.kind() {
            io::ErrorKind::StorageFull => Error::State(
                "state file replaced but cannot sync state directory: no space left on device",
            ),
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

        let error = atomic_write_with(&path, |file| {
            file.write_all(b"partial")?;
            Err(io::ErrorKind::StorageFull.into())
        })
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
        let error = atomic_write_with(&directory.path().join("intent.json"), |_| {
            Err(io::ErrorKind::PermissionDenied.into())
        })
        .unwrap_err();
        assert_eq!(error.to_string(), "cannot write and sync state file");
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

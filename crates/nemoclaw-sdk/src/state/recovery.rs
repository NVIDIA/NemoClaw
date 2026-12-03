// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! A recovery snapshot: the state directory's files that a restore needs,
//! sealed with a key that only the operator holds.
//!
//! The deployment keeps the snapshot with its own objects, where anyone who
//! can create those objects could plant another one. A snapshot therefore
//! proves ownership only by authenticating: AES-256-GCM under a key derived
//! from the operator's recovery key and the deployment's UID, so a planted or
//! altered snapshot, or one from another deployment, fails to open.

use crate::Error;
use ring::{
    aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey},
    hkdf::{HKDF_SHA256, Salt},
    rand::{SecureRandom, SystemRandom},
};
use std::{
    collections::BTreeMap,
    io::{ErrorKind, Read, Write},
    path::Path,
};

/// The files a restore needs, by name in the state directory. The intent
/// record comes last, so that an interrupted restore leaves a directory that
/// is restored again rather than one that looks complete.
const FILES: [&str; 3] = ["terraform.tfstate", "helm-recovery.json", "intent.json"];
/// The files a snapshot must hold.
const REQUIRED: [&str; 2] = ["terraform.tfstate", "intent.json"];
const MAGIC: &[u8] = b"NCRS1";
/// A recovery key shorter than this is refused: it would be guessable.
pub(crate) const MINIMUM_KEY_LENGTH: usize = 32;
/// The largest snapshot NemoClaw reads, so a planted one can't exhaust memory.
pub(crate) const LIMIT: usize = 64 * 1024 * 1024;

/// The state directory's restore files, by name. Each is JSON text, which
/// the snapshot keeps as text so that it compresses well.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Snapshot(BTreeMap<String, String>);

impl Snapshot {
    /// The restore files in `state`; the intent record and the OpenTofu
    /// state are required.
    pub fn read(state: &Path) -> Result<Self, Error> {
        let mut files = BTreeMap::new();
        for name in FILES {
            match std::fs::read(state.join(name)) {
                Ok(bytes) => {
                    let text = String::from_utf8(bytes).map_err(|_| {
                        Error::State("the state directory holds a file that isn't text")
                    })?;
                    files.insert(name.to_owned(), text);
                }
                Err(error) if error.kind() == ErrorKind::NotFound && !REQUIRED.contains(&name) => {}
                Err(_) => {
                    return Err(Error::State(
                        "cannot read the state directory for its recovery snapshot",
                    ));
                }
            }
        }
        Ok(Self(files))
    }

    /// Write the files into `state`, private to their owner, the intent
    /// record last.
    pub fn write(&self, state: &Path) -> Result<(), Error> {
        for name in FILES {
            if let Some(text) = self.0.get(name) {
                crate::state::atomic_write(&state.join(name), text.as_bytes())?;
            }
        }
        Ok(())
    }

    /// Seal the snapshot for the deployment `uid` with the operator's `key`.
    pub fn seal(&self, key: &str, uid: &str) -> Result<Vec<u8>, Error> {
        let mut compressed =
            flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        compressed
            .write_all(&serde_json::to_vec(&self.0).expect("a map of strings"))
            .map_err(|_| Error::State("cannot compress the recovery snapshot"))?;
        let mut payload = compressed
            .finish()
            .map_err(|_| Error::State("cannot compress the recovery snapshot"))?;
        let mut nonce = [0_u8; NONCE_LEN];
        SystemRandom::new()
            .fill(&mut nonce)
            .map_err(|_| Error::State("cannot generate a recovery snapshot nonce"))?;
        cipher(key, uid)?
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(uid.as_bytes()),
                &mut payload,
            )
            .map_err(|_| Error::State("cannot seal the recovery snapshot"))?;
        Ok([MAGIC, &nonce, &payload].concat())
    }

    /// Open a snapshot that the deployment `uid`'s own operations sealed
    /// with `key`; anything else is refused.
    pub fn open(sealed: &[u8], key: &str, uid: &str) -> Result<Self, Error> {
        let refused = || {
            Error::Conflict(
                "the recovery snapshot doesn't authenticate with this deployment's recovery key, so it wasn't written by this deployment; refusing to restore from it",
            )
        };
        let rest = sealed.strip_prefix(MAGIC).ok_or_else(refused)?;
        if rest.len() < NONCE_LEN {
            return Err(refused());
        }
        let (nonce, ciphertext) = rest.split_at(NONCE_LEN);
        let mut payload = ciphertext.to_vec();
        let opened = cipher(key, uid)?
            .open_in_place(
                Nonce::try_assume_unique_for_key(nonce).map_err(|_| refused())?,
                Aad::from(uid.as_bytes()),
                &mut payload,
            )
            .map_err(|_| refused())?;
        let mut json = Vec::new();
        flate2::read::GzDecoder::new(&*opened)
            .take(LIMIT as u64)
            .read_to_end(&mut json)
            .map_err(|_| refused())?;
        let files: BTreeMap<String, String> =
            serde_json::from_slice(&json).map_err(|_| refused())?;
        if files.keys().any(|name| !FILES.contains(&name.as_str()))
            || REQUIRED.iter().any(|name| !files.contains_key(*name))
        {
            return Err(refused());
        }
        Ok(Self(files))
    }
}

/// AES-256-GCM under a key derived from the operator's `key` for `uid`.
fn cipher(key: &str, uid: &str) -> Result<LessSafeKey, Error> {
    if key.len() < MINIMUM_KEY_LENGTH {
        return Err(Error::Conflict(
            "the recovery key must be at least 32 characters long",
        ));
    }
    let mut derived = [0_u8; 32];
    Salt::new(HKDF_SHA256, b"nemoclaw-recovery-v1")
        .extract(key.as_bytes())
        .expand(&[uid.as_bytes()], &AES_256_GCM)
        .and_then(|okm| okm.fill(&mut derived))
        .map_err(|_| Error::State("cannot derive the recovery snapshot key"))?;
    Ok(LessSafeKey::new(
        UnboundKey::new(&AES_256_GCM, &derived)
            .map_err(|_| Error::State("cannot derive the recovery snapshot key"))?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "an operator's recovery key, long enough";
    const UID: &str = "8c0f4f2e-7d13-4f0e-9b65-3a1d2c4e5f60";

    fn snapshot() -> Snapshot {
        Snapshot(BTreeMap::from([
            ("intent.json".into(), "{\"version\":1}".into()),
            ("terraform.tfstate".into(), "{\"resources\":[]}".into()),
        ]))
    }

    #[test]
    fn a_sealed_snapshot_opens_with_its_key_and_uid() {
        let sealed = snapshot().seal(KEY, UID).unwrap();
        assert_eq!(Snapshot::open(&sealed, KEY, UID).unwrap(), snapshot());
    }

    #[test]
    fn another_key_another_deployment_or_altered_bytes_are_refused() {
        let sealed = snapshot().seal(KEY, UID).unwrap();
        let mut altered = sealed.clone();
        *altered.last_mut().unwrap() ^= 1;
        for (bytes, key, uid) in [
            (
                sealed.clone(),
                "another operator's recovery key, long enough",
                UID,
            ),
            (sealed.clone(), KEY, "11111111-2222-4333-8444-555555555555"),
            (altered, KEY, UID),
            (b"NCRS1 not a snapshot".to_vec(), KEY, UID),
        ] {
            assert!(Snapshot::open(&bytes, key, uid).is_err());
        }
    }

    #[test]
    fn a_snapshot_restores_the_files_it_read() {
        let (from, to) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        assert!(
            Snapshot::read(from.path()).is_err(),
            "the intent record and state are required"
        );
        for (name, text) in [
            ("intent.json", "{}"),
            ("terraform.tfstate", "{\"serial\":3}"),
        ] {
            std::fs::write(from.path().join(name), text).unwrap();
        }
        let sealed = Snapshot::read(from.path()).unwrap().seal(KEY, UID).unwrap();
        Snapshot::open(&sealed, KEY, UID)
            .unwrap()
            .write(to.path())
            .unwrap();
        for name in ["intent.json", "terraform.tfstate"] {
            assert_eq!(
                std::fs::read(to.path().join(name)).unwrap(),
                std::fs::read(from.path().join(name)).unwrap()
            );
        }
        assert!(!to.path().join("helm-recovery.json").exists());
    }

    #[test]
    fn a_short_recovery_key_is_refused() {
        assert!(snapshot().seal("short", UID).is_err());
    }
}

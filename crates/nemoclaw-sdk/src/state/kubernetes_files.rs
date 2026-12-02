// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! A managed Kubernetes deployment's copy of its own `kubernetes/` files in
//! its OpenTofu state.
//!
//! The providers keep the ownership receipt and the development issuer's keys
//! in `kubernetes/` while they work, so an interrupted operation keeps its
//! progress. The SDK keeps a copy in a `terraform_data` resource, marked
//! sensitive, so a state directory without the files can restore them from
//! the state. The gateway's client credentials stay out: the providers fetch
//! them from the cluster at each connection.

use crate::Error;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{
    collections::BTreeMap,
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

/// The copy's resource address in a managed Kubernetes deployment's graph.
pub(crate) const ADDRESS: &str = "terraform_data.kubernetes";
const DIRECTORY: &str = "kubernetes";
const RECEIPT: &str = "receipt.json";
const KEYS: &str = "auth";

/// The receipt and issuer keys, by path under `kubernetes/`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct KubernetesFiles(BTreeMap<String, Vec<u8>>);

impl KubernetesFiles {
    /// The files in `state`'s `kubernetes/` directory.
    pub fn read(state: &Path) -> Result<Self, Error> {
        let directory = state.join(DIRECTORY);
        let unreadable = || Error::State("cannot read the Kubernetes receipt or keys");
        let mut files = BTreeMap::new();
        match fs::read(directory.join(RECEIPT)) {
            Ok(bytes) => {
                files.insert(RECEIPT.to_owned(), bytes);
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(_) => return Err(unreadable()),
        }
        match fs::read_dir(directory.join(KEYS)) {
            Ok(entries) => {
                for entry in entries {
                    let entry = entry.map_err(|_| unreadable())?;
                    if !entry.file_type().map_err(|_| unreadable())?.is_file() {
                        continue;
                    }
                    let name = entry.file_name().into_string().map_err(|_| unreadable())?;
                    let bytes = fs::read(entry.path()).map_err(|_| unreadable())?;
                    files.insert(format!("{KEYS}/{name}"), bytes);
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(_) => return Err(unreadable()),
        }
        Ok(Self(files))
    }

    /// Write the copy into `state`'s `kubernetes/` directory when it has no
    /// receipt, or, with `replace`, in place of the receipt and keys it has.
    /// Without `replace`, a directory with a receipt is the providers' own and
    /// stays as it is. The client credentials always stay. Returns whether it
    /// wrote anything.
    pub fn restore(&self, state: &Path, replace: bool) -> Result<bool, Error> {
        let directory = state.join(DIRECTORY);
        if self.0.is_empty() {
            return Ok(false);
        }
        if directory
            .join(RECEIPT)
            .try_exists()
            .map_err(|_| Error::State("cannot inspect the Kubernetes receipt"))?
        {
            if !replace || Self::read(state)? == *self {
                return Ok(false);
            }
            let removed = |result: std::io::Result<()>| match result {
                Err(error) if error.kind() != ErrorKind::NotFound => Err(Error::State(
                    "cannot replace the Kubernetes receipt and keys",
                )),
                _ => Ok(()),
            };
            removed(fs::remove_file(directory.join(RECEIPT)))?;
            removed(fs::remove_dir_all(directory.join(KEYS)))?;
        }
        for (path, bytes) in &self.0 {
            let destination = destination(&directory, path)?;
            private_directory(destination.parent().unwrap_or(&directory))?;
            crate::state::atomic_write(&destination, bytes)?;
        }
        Ok(true)
    }

    /// Declare the resource that keeps this copy in `graph`, marked sensitive.
    pub fn declare(&self, graph: &mut serde_json::Value) {
        // Base64 holds no quote or template sequence, so the expression needs
        // no escaping.
        graph["resource"]["terraform_data"]["kubernetes"] =
            serde_json::json!({ "input": format!("${{sensitive(\"{}\")}}", self.encode()) });
    }

    /// The copy a state's resource keeps in its `input`.
    pub fn parse(input: &str) -> Result<Self, Error> {
        let unreadable = || {
            Error::State(
                "the Kubernetes receipt and keys in OpenTofu state are unreadable; retain state for recovery",
            )
        };
        let bytes = STANDARD.decode(input).map_err(|_| unreadable())?;
        let map: BTreeMap<String, String> =
            serde_json::from_slice(&bytes).map_err(|_| unreadable())?;
        let mut files = BTreeMap::new();
        for (path, content) in map {
            destination(Path::new(DIRECTORY), &path).map_err(|_| unreadable())?;
            files.insert(path, STANDARD.decode(content).map_err(|_| unreadable())?);
        }
        Ok(Self(files))
    }

    fn encode(&self) -> String {
        let map: BTreeMap<&String, String> = self
            .0
            .iter()
            .map(|(path, bytes)| (path, STANDARD.encode(bytes)))
            .collect();
        STANDARD.encode(serde_json::to_vec(&map).expect("a map of strings"))
    }
}

/// Where `path` goes under `directory`: the receipt, or a file directly
/// under `auth/`. The copy may come from a shared backend, so nothing else is
/// written.
fn destination(directory: &Path, path: &str) -> Result<PathBuf, Error> {
    let file =
        |name: &str| !name.is_empty() && name != "." && name != ".." && !name.contains(['/', '\\']);
    let allowed = path == RECEIPT || path.strip_prefix(&format!("{KEYS}/")).is_some_and(file);
    if !allowed {
        return Err(Error::State(
            "the Kubernetes copy in OpenTofu state names an unexpected file",
        ));
    }
    Ok(directory.join(path))
}

fn private_directory(directory: &Path) -> Result<(), Error> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(directory)
        .map_err(|_| Error::State("cannot create the Kubernetes state directory"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_copy_cannot_name_files_outside_the_receipt_and_keys() {
        for path in [
            "../intent.json",
            "auth/../x",
            "auth/",
            "client/tls.key",
            "auth/a/b",
        ] {
            let map = BTreeMap::from([(path, STANDARD.encode(b"x"))]);
            let input = STANDARD.encode(serde_json::to_vec(&map).unwrap());
            assert!(
                KubernetesFiles::parse(&input).is_err(),
                "{path} was accepted"
            );
        }
    }
}

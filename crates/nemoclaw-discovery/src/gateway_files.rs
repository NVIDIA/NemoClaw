// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Files that a deployment keeps in a managed Docker gateway's data volume,
//! such as its recovery snapshot. The gateway's storage initializer, which
//! generated its credentials, stays stopped with the volume mounted, and the
//! engine's archive API reads and writes through a stopped container.

use crate::engine::{Engine, Engines};
use nemoclaw_sdk::{Error, ObservationError};

/// The storage initializer's ID and where it mounts the data volume of the
/// managed gateway `gateway`; `None` when the gateway has no storage.
async fn data_volume(engine: &Engine, gateway: &str) -> Result<Option<(String, String)>, Error> {
    let Some(initializer) = engine.container(&format!("{gateway}-initialize")).await? else {
        return Ok(None);
    };
    let id = initializer
        .id
        .filter(|id| !id.is_empty())
        .ok_or(ObservationError::Incomplete)?;
    let volume = format!("{gateway}-data");
    match initializer.mounts.as_deref() {
        Some([mount])
            if mount.name.as_deref() == Some(volume.as_str())
                && mount.typ.as_ref().map(ToString::to_string).as_deref() == Some("volume") =>
        {
            let directory = mount
                .destination
                .clone()
                .filter(|directory| directory.starts_with('/'))
                .ok_or(ObservationError::Incomplete)?;
            Ok(Some((id, directory)))
        }
        _ => Err(Error::Conflict(
            "the managed gateway's storage initializer no longer mounts only its data volume",
        )),
    }
}

/// The file `name`, of at most `limit` bytes, in the data volume of the
/// managed gateway `gateway` on `endpoint`; `None` when the gateway has no
/// storage or its volume no such file.
pub async fn read_gateway_file(
    engines: &dyn Engines,
    endpoint: &str,
    gateway: &str,
    name: &str,
    limit: usize,
) -> Result<Option<Vec<u8>>, Error> {
    let engine = engines.engine(endpoint)?;
    let Some((id, directory)) = data_volume(&engine, gateway).await? else {
        return Ok(None);
    };
    engine
        .read_file(&id, &format!("{directory}/{name}"), limit)
        .await
}

/// Write `bytes` as the file `name`, readable only by its owner, in the data
/// volume of the managed gateway `gateway` on `endpoint`; `false` when the
/// gateway has no storage to hold it.
pub async fn write_gateway_file(
    engines: &dyn Engines,
    endpoint: &str,
    gateway: &str,
    name: &str,
    bytes: &[u8],
) -> Result<bool, Error> {
    let engine = engines.engine(endpoint)?;
    let Some((id, directory)) = data_volume(&engine, gateway).await? else {
        return Ok(false);
    };
    engine
        .write_files(&id, &directory, &[(name, bytes, 0o600)])
        .await?;
    Ok(true)
}

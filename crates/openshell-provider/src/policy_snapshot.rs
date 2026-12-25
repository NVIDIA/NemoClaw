// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Bounded, versioned storage for a sandbox's serialized `PolicyInput` inside
//! OpenShell's metadata annotations.
//!
//! Small plain JSON snapshots (`<= 8192` bytes) stay directly in
//! `nemoclaw.nvidia.com/policy-input-v1` for readability and compatibility with
//! existing deployments. Larger snapshots are gzip-compressed and base64url
//! encoded under the `v2:gzip+b64:` prefix, stored inline in the primary
//! annotation when they fit, or split across bounded
//! `nemoclaw.nvidia.com/policy-input-v1-part-<n>` annotations when the
//! compressed payload still exceeds one annotation value.
//!
//! Because OpenShell's `UpdateConfig` merges annotations and does not delete
//! omitted keys, shrinking from a multi-part snapshot clears unused part keys
//! to `""`. On readback, empty tombstones beyond the active part count are
//! ignored, while any missing, malformed, corrupt, or non-empty stale part
//! fails with [`ObservationError::Incomplete`].

use crate::agent;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use flate2::{Compression, GzBuilder, bufread::GzDecoder};
use nemoclaw_backend::ObservationError;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    io::{Cursor, Read, Write},
};

/// OpenShell `MAX_MAP_VALUE_LEN` for annotation values.
pub(crate) const MAX_ANNOTATION_VALUE_BYTES: usize = 8192;
/// OpenShell `MAX_METADATA_ANNOTATIONS_ENTRIES` per annotation map.
pub(crate) const MAX_ANNOTATION_ENTRIES: usize = 128;
/// Kubernetes `TotalAnnotationSizeLimitB` across all object annotations.
pub(crate) const KUBERNETES_MAX_ANNOTATIONS_BYTES: usize = 262_144;
/// Maximum number of multi-part annotations (`part-0` .. `part-15`).
///
/// With the primary header annotation, a snapshot uses at most 17 of OpenShell's
/// 128 annotation entries, leaving room for launch, authority, APF, OpenShell,
/// and Kubernetes metadata.
pub(crate) const MAX_PART_COUNT: usize = 16;
/// Maximum aggregate byte budget (`key.len() + value.len()`) for the policy
/// snapshot's own annotations, leaving headroom inside Kubernetes's 256 KiB
/// total annotation limit for `launch-v1`, gateway, APF, and cluster metadata.
pub(crate) const MAX_SNAPSHOT_AGGREGATE_BYTES: usize = 136 * 1024;
/// Maximum uncompressed `PolicyInput` JSON size accepted on encode and decode
/// (2× OpenShell's 256 KiB `MAX_AUTHORED_POLICY_SIZE`), bounding decompression.
pub(crate) const MAX_UNCOMPRESSED_BYTES: usize = 512 * 1024;

/// Prefix for multi-part policy snapshot annotation keys.
pub(crate) const PART_PREFIX: &str = "nemoclaw.nvidia.com/policy-input-v1-part-";
const V2_PREFIX: &str = "v2:";
const V2_INLINE_PREFIX: &str = "v2:gzip+b64:";
const V2_PARTS_PREFIX: &str = "v2:gzip+b64:parts:";

/// Fixed rejection reason when a policy snapshot cannot fit within OpenShell
/// and Kubernetes annotation limits.
pub(crate) const SNAPSHOT_TOO_LARGE: &str =
    "sandbox policy snapshot exceeds OpenShell annotation metadata limits";

pub(crate) fn part_key(index: usize) -> String {
    format!("{PART_PREFIX}{index}")
}

fn annotation_bytes(annotations: &HashMap<String, String>) -> usize {
    annotations.iter().map(|(k, v)| k.len() + v.len()).sum()
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn parse_part_index(suffix: &str) -> Option<usize> {
    if suffix.is_empty() {
        return None;
    }
    let index: usize = suffix.parse().ok()?;
    (index < MAX_PART_COUNT && index.to_string() == suffix).then_some(index)
}

fn gzip_deterministic(bytes: &[u8]) -> Result<Vec<u8>, String> {
    // Fixed mtime=0 and OS=255 (RFC 1952 unknown) make compressed output
    // identical across operating systems and repeated runs.
    let mut encoder = GzBuilder::new()
        .mtime(0)
        .operating_system(255)
        .write(Vec::new(), Compression::default());
    encoder
        .write_all(bytes)
        .map_err(|_| "failed to compress sandbox policy snapshot".to_owned())?;
    encoder
        .finish()
        .map_err(|_| "failed to finish sandbox policy snapshot compression".to_owned())
}

fn decode_v2(encoded: &str, expected_digest: &str) -> Result<String, ObservationError> {
    if encoded.is_empty() || !is_sha256_hex(expected_digest) {
        return Err(ObservationError::Incomplete);
    }
    let compressed = URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| ObservationError::Incomplete)?;
    let mut decoder = GzDecoder::new(Cursor::new(compressed.as_slice()));
    let mut raw = Vec::new();
    (&mut decoder)
        .take(MAX_UNCOMPRESSED_BYTES as u64 + 1)
        .read_to_end(&mut raw)
        .map_err(|_| ObservationError::Incomplete)?;
    if raw.len() > MAX_UNCOMPRESSED_BYTES {
        return Err(ObservationError::Incomplete);
    }
    // Reject trailing bytes after the single gzip member.
    if decoder.into_inner().position() as usize != compressed.len() {
        return Err(ObservationError::Incomplete);
    }
    if sha256_hex(&raw) != expected_digest {
        return Err(ObservationError::Incomplete);
    }
    String::from_utf8(raw).map_err(|_| ObservationError::Incomplete)
}

/// Encode a serialized `PolicyInput` into one or more bounded annotations.
pub(crate) fn pack_raw(raw: &str) -> Result<HashMap<String, String>, String> {
    if raw.len() > MAX_UNCOMPRESSED_BYTES {
        return Err(format!(
            "sandbox policy snapshot is {} bytes, exceeding the {MAX_UNCOMPRESSED_BYTES}-byte limit",
            raw.len()
        ));
    }
    if raw.len() <= MAX_ANNOTATION_VALUE_BYTES && !raw.starts_with(V2_PREFIX) {
        return Ok([(agent::POLICY.into(), raw.to_owned())].into());
    }
    let compressed = gzip_deterministic(raw.as_bytes())?;
    let encoded = URL_SAFE_NO_PAD.encode(&compressed);
    let digest = sha256_hex(raw.as_bytes());
    let inline = format!("{V2_INLINE_PREFIX}{digest}:{encoded}");
    if inline.len() <= MAX_ANNOTATION_VALUE_BYTES {
        return Ok([(agent::POLICY.into(), inline)].into());
    }
    let chunks: Vec<&[u8]> = encoded
        .as_bytes()
        .chunks(MAX_ANNOTATION_VALUE_BYTES)
        .collect();
    if chunks.len() > MAX_PART_COUNT {
        return Err(format!(
            "compressed sandbox policy snapshot needs {} annotation parts, exceeding the {MAX_PART_COUNT}-part limit",
            chunks.len()
        ));
    }
    let mut annotations = HashMap::with_capacity(chunks.len() + 1);
    annotations.insert(
        agent::POLICY.into(),
        format!("{V2_PARTS_PREFIX}{}:{digest}", chunks.len()),
    );
    for (index, chunk) in chunks.into_iter().enumerate() {
        let part = std::str::from_utf8(chunk)
            .map_err(|_| "base64 policy snapshot chunk is not UTF-8".to_owned())?;
        annotations.insert(part_key(index), part.to_owned());
    }
    let total = annotation_bytes(&annotations);
    if total > MAX_SNAPSHOT_AGGREGATE_BYTES {
        return Err(format!(
            "sandbox policy snapshot uses {total} annotation bytes, exceeding the {MAX_SNAPSHOT_AGGREGATE_BYTES}-byte limit"
        ));
    }
    Ok(annotations)
}

/// Validate during planning that `raw` fits within the policy snapshot bounds
/// and leaves room for the other known sandbox annotations.
pub(crate) fn validate_for_plan(raw: &str, other_annotation_bytes: usize) -> Result<(), String> {
    let packed = pack_raw(raw)?;
    let total = annotation_bytes(&packed).saturating_add(other_annotation_bytes);
    if total > KUBERNETES_MAX_ANNOTATIONS_BYTES {
        return Err(format!(
            "sandbox annotations use {total} bytes, exceeding the {KUBERNETES_MAX_ANNOTATIONS_BYTES}-byte aggregate limit"
        ));
    }
    Ok(())
}

/// Pack `raw` into a sandbox creation annotation map alongside `base`.
pub(crate) fn pack_for_create(
    raw: &str,
    base: HashMap<String, String>,
) -> Result<HashMap<String, String>, ObservationError> {
    let packed = pack_raw(raw).map_err(|_| ObservationError::SandboxConfigurationRejected {
        reason: SNAPSHOT_TOO_LARGE,
    })?;
    let mut merged = base;
    merged.extend(packed);
    if merged.len() > MAX_ANNOTATION_ENTRIES
        || annotation_bytes(&merged) > KUBERNETES_MAX_ANNOTATIONS_BYTES
    {
        return Err(ObservationError::SandboxConfigurationRejected {
            reason: SNAPSHOT_TOO_LARGE,
        });
    }
    Ok(merged)
}

/// Pack `raw` for an in-place `UpdateConfig` request, clearing any previously
/// populated `policy-input-v1-part-*` annotations that the new snapshot no
/// longer uses.
pub(crate) fn pack_for_update(
    raw: &str,
    existing: &HashMap<String, String>,
) -> Result<HashMap<String, String>, ObservationError> {
    let mut update = pack_raw(raw).map_err(|_| ObservationError::SandboxConfigurationRejected {
        reason: SNAPSHOT_TOO_LARGE,
    })?;
    // OpenShell's UpdateConfig merges annotations and cannot delete keys. Clear
    // any stale non-empty part values so old chunks cannot remain attached.
    for (key, value) in existing {
        if key.starts_with(PART_PREFIX) && !update.contains_key(key) && !value.is_empty() {
            update.insert(key.clone(), String::new());
        }
    }
    if update.len() > MAX_ANNOTATION_ENTRIES {
        return Err(ObservationError::SandboxConfigurationRejected {
            reason: SNAPSHOT_TOO_LARGE,
        });
    }
    let mut merged = existing.clone();
    merged.extend(update.clone());
    if merged.len() > MAX_ANNOTATION_ENTRIES
        || annotation_bytes(&merged) > KUBERNETES_MAX_ANNOTATIONS_BYTES
    {
        return Err(ObservationError::SandboxConfigurationRejected {
            reason: SNAPSHOT_TOO_LARGE,
        });
    }
    Ok(update)
}

/// Recover the complete `PolicyInput` JSON from sandbox metadata annotations.
///
/// Accepts legacy plain JSON in `nemoclaw.nvidia.com/policy-input-v1`, inline
/// `v2:gzip+b64:` snapshots, and multi-part `v2:gzip+b64:parts:` snapshots.
/// Rejects missing, corrupt, truncated, oversized, malformed-key, or stale
/// non-empty part annotations with [`ObservationError::Incomplete`].
pub(crate) fn unpack(annotations: &HashMap<String, String>) -> Result<String, ObservationError> {
    let mut non_empty_parts: BTreeMap<usize, &str> = BTreeMap::new();
    for (key, value) in annotations {
        if let Some(suffix) = key.strip_prefix(PART_PREFIX) {
            let index = parse_part_index(suffix).ok_or(ObservationError::Incomplete)?;
            if value.len() > MAX_ANNOTATION_VALUE_BYTES {
                return Err(ObservationError::Incomplete);
            }
            if !value.is_empty() {
                non_empty_parts.insert(index, value.as_str());
            }
        }
    }

    let header = annotations
        .get(agent::POLICY)
        .ok_or(ObservationError::Incomplete)?;
    if header.is_empty() || header.len() > MAX_ANNOTATION_VALUE_BYTES {
        return Err(ObservationError::Incomplete);
    }

    if let Some(rest) = header.strip_prefix(V2_PARTS_PREFIX) {
        let (count_str, digest) = rest.split_once(':').ok_or(ObservationError::Incomplete)?;
        if digest.contains(':') {
            return Err(ObservationError::Incomplete);
        }
        let count: usize = count_str
            .parse()
            .map_err(|_| ObservationError::Incomplete)?;
        if !(1..=MAX_PART_COUNT).contains(&count) || count.to_string() != count_str {
            return Err(ObservationError::Incomplete);
        }
        // Require exact contiguous 0..count parts and forbid any non-empty
        // stale part beyond count.
        if non_empty_parts.len() != count {
            return Err(ObservationError::Incomplete);
        }
        let mut total_bytes = agent::POLICY.len() + header.len();
        let mut encoded = String::new();
        for index in 0..count {
            let part = non_empty_parts
                .get(&index)
                .ok_or(ObservationError::Incomplete)?;
            total_bytes = total_bytes.saturating_add(part_key(index).len() + part.len());
            if total_bytes > MAX_SNAPSHOT_AGGREGATE_BYTES {
                return Err(ObservationError::Incomplete);
            }
            encoded.push_str(part);
        }
        decode_v2(&encoded, digest)
    } else if let Some(rest) = header.strip_prefix(V2_INLINE_PREFIX) {
        if !non_empty_parts.is_empty() {
            return Err(ObservationError::Incomplete);
        }
        let (digest, encoded) = rest.split_once(':').ok_or(ObservationError::Incomplete)?;
        if encoded.contains(':') {
            return Err(ObservationError::Incomplete);
        }
        decode_v2(encoded, digest)
    } else if header.starts_with(V2_PREFIX) {
        Err(ObservationError::Incomplete)
    } else {
        if !non_empty_parts.is_empty() {
            return Err(ObservationError::Incomplete);
        }
        Ok(header.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Deterministic high-entropy alphanumeric text that does not compress much,
    /// forcing multi-part encoding without needing huge JSON fixtures.
    fn incompressible_json(bytes: usize) -> String {
        let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
        let alphabet = b"abcdefghijklmnopqrstuvwxyz0123456789";
        let mut payload = String::with_capacity(bytes + 64);
        payload.push_str("{\"explicit\":null,\"managed\":[{\"name\":\"");
        while payload.len() < bytes {
            state = state
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            let idx = ((state >> 33) as usize) % alphabet.len();
            payload.push(alphabet[idx] as char);
        }
        payload.push_str("\",\"endpoints\":[],\"binaries\":[]}]}");
        payload
    }

    #[test]
    fn small_plain_json_stays_plain_and_round_trips() {
        let raw = r#"{"explicit":null,"managed":[]}"#;
        let packed = pack_raw(raw).unwrap();
        assert_eq!(packed.len(), 1);
        assert_eq!(packed[agent::POLICY], raw);
        assert_eq!(unpack(&packed).unwrap(), raw);
    }

    #[test]
    fn compressible_oversized_policy_fits_inline_v2_annotation() {
        let mut grants = Vec::new();
        for i in 0..45 {
            grants.push(format!(
                r#"{{"name":"preset-{i:02}","endpoints":[{{"host":"api-{i:02}.example.com","port":443,"protocol":"rest","rules":[{{"allow":{{"method":"GET","path":"/v1/items/{i:02}/**"}}}}]}}],"binaries":[{{"path":"/usr/bin/curl"}}]}}"#
            ));
        }
        let raw = format!(r#"{{"explicit":null,"managed":[{}]}}"#, grants.join(","));
        assert!(raw.len() > MAX_ANNOTATION_VALUE_BYTES);
        let packed = pack_raw(&raw).unwrap();
        assert_eq!(packed.len(), 1);
        assert!(packed[agent::POLICY].starts_with(V2_INLINE_PREFIX));
        assert!(packed[agent::POLICY].len() <= MAX_ANNOTATION_VALUE_BYTES);
        assert_eq!(unpack(&packed).unwrap(), raw);
        // Deterministic across repeated encodings.
        assert_eq!(pack_raw(&raw).unwrap(), packed);
    }

    #[test]
    fn large_incompressible_policy_uses_bounded_multi_part_annotations() {
        let raw = incompressible_json(20_000);
        let packed = pack_raw(&raw).unwrap();
        assert!(packed.len() > 1);
        assert!(packed.len() <= MAX_PART_COUNT + 1);
        assert!(packed[agent::POLICY].starts_with(V2_PARTS_PREFIX));
        assert!(
            packed
                .values()
                .all(|value| value.len() <= MAX_ANNOTATION_VALUE_BYTES)
        );
        assert!(annotation_bytes(&packed) <= MAX_SNAPSHOT_AGGREGATE_BYTES);
        assert_eq!(unpack(&packed).unwrap(), raw);
    }

    #[test]
    fn oversized_snapshots_are_rejected_clearly() {
        let too_large_raw = "a".repeat(MAX_UNCOMPRESSED_BYTES + 1);
        let err = pack_raw(&too_large_raw).unwrap_err();
        assert!(err.contains("exceeding"), "{err}");

        let too_many_parts = incompressible_json(220_000);
        let err = pack_raw(&too_many_parts).unwrap_err();
        assert!(err.contains("exceeding"), "{err}");
    }

    #[test]
    fn shrinking_update_clears_stale_parts_and_tombstones_unpack_cleanly() {
        let large = incompressible_json(30_000);
        let mut stored = pack_raw(&large).unwrap();
        assert!(
            stored.len() >= 4,
            "expected at least 3 parts: {}",
            stored.len()
        );

        // Shrink to fewer parts.
        let medium = incompressible_json(12_000);
        let medium_update = pack_for_update(&medium, &stored).unwrap();
        assert!(medium_update.values().any(String::is_empty));
        stored.extend(medium_update);
        assert_eq!(unpack(&stored).unwrap(), medium);

        // Shrink all the way down to plain JSON.
        let small = r#"{"explicit":null,"managed":[]}"#;
        let small_update = pack_for_update(small, &stored).unwrap();
        assert!(small_update.values().any(String::is_empty));
        stored.extend(small_update);
        assert_eq!(stored[agent::POLICY], small);
        assert!(
            stored
                .iter()
                .filter(|(k, _)| k.starts_with(PART_PREFIX))
                .all(|(_, v)| v.is_empty())
        );
        assert_eq!(unpack(&stored).unwrap(), small);
    }

    #[test]
    fn missing_corrupt_stale_or_trailing_garbage_snapshots_fail_unpack() {
        // Missing primary annotation.
        assert_eq!(unpack(&HashMap::new()), Err(ObservationError::Incomplete));

        // Unknown v2 header.
        let unknown_v2 = [(agent::POLICY.into(), "v2:zstd:abc".into())].into();
        assert_eq!(unpack(&unknown_v2), Err(ObservationError::Incomplete));

        // Non-empty stale part alongside plain JSON.
        let stale_with_plain = [
            (
                agent::POLICY.into(),
                r#"{"explicit":null,"managed":[]}"#.into(),
            ),
            (part_key(0), "stale".into()),
        ]
        .into();
        assert_eq!(unpack(&stale_with_plain), Err(ObservationError::Incomplete));

        // Malformed part key name.
        let bad_key = [
            (
                agent::POLICY.into(),
                r#"{"explicit":null,"managed":[]}"#.into(),
            ),
            (format!("{PART_PREFIX}00"), String::new()),
        ]
        .into();
        assert_eq!(unpack(&bad_key), Err(ObservationError::Incomplete));

        // Multi-part missing piece, corrupted piece, extra non-empty piece.
        let large = incompressible_json(20_000);
        let packed = pack_raw(&large).unwrap();
        let mut missing_part = packed.clone();
        missing_part.remove(&part_key(1)).unwrap();
        assert_eq!(unpack(&missing_part), Err(ObservationError::Incomplete));

        let mut empty_part = packed.clone();
        empty_part.insert(part_key(1), String::new());
        assert_eq!(unpack(&empty_part), Err(ObservationError::Incomplete));

        let mut corrupted_part = packed.clone();
        corrupted_part.insert(part_key(0), "AAAA".into());
        assert_eq!(unpack(&corrupted_part), Err(ObservationError::Incomplete));

        let mut extra_stale = packed.clone();
        extra_stale.insert(part_key(packed.len() - 1), "stale-piece".into());
        assert_eq!(unpack(&extra_stale), Err(ObservationError::Incomplete));

        // Trailing garbage bytes appended after a valid gzip stream.
        let raw = r#"{"explicit":null,"managed":[]}"#;
        let mut gzipped = gzip_deterministic(raw.as_bytes()).unwrap();
        gzipped.extend_from_slice(b"trailing");
        let digest = sha256_hex(raw.as_bytes());
        let with_trailing = [(
            agent::POLICY.into(),
            format!(
                "{V2_INLINE_PREFIX}{digest}:{}",
                URL_SAFE_NO_PAD.encode(&gzipped)
            ),
        )]
        .into();
        assert_eq!(unpack(&with_trailing), Err(ObservationError::Incomplete));

        // Decompression bomb exceeding MAX_UNCOMPRESSED_BYTES.
        let huge = "x".repeat(MAX_UNCOMPRESSED_BYTES + 1024);
        let compressed_huge = gzip_deterministic(huge.as_bytes()).unwrap();
        let huge_digest = sha256_hex(huge.as_bytes());
        let bomb = [(
            agent::POLICY.into(),
            format!(
                "{V2_INLINE_PREFIX}{huge_digest}:{}",
                URL_SAFE_NO_PAD.encode(&compressed_huge)
            ),
        )]
        .into();
        assert_eq!(unpack(&bomb), Err(ObservationError::Incomplete));
    }
}

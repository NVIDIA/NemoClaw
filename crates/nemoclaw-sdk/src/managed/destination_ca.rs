// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use crate::Error;
use base64::{Engine, engine::general_purpose::STANDARD};
use openshell_core::{
    driver_utils::read_regular_file_bounded,
    network_trust::MAX_NETWORK_SUPERVISOR_TRUST_BUNDLE_BYTES,
};
use std::path::Path;

/// Read a Docker gateway's additional destination CAs on the client.
///
/// # Errors
/// Reject unreadable files and anything except PEM certificates before
/// Docker's upload puts their contents in OpenTofu state.
pub fn read_destination_ca(path: &Path) -> Result<String, Error> {
    let unreadable = || {
        Error::Conflict(
            "target.docker.additionalCaBundle must name a readable regular file within OpenShell's bundle size limit",
        )
    };
    if !path.symlink_metadata().is_ok_and(|meta| meta.is_file()) {
        return Err(unreadable());
    }
    let bytes = read_regular_file_bounded(path, MAX_NETWORK_SUPERVISOR_TRUST_BUNDLE_BYTES as u64)
        .map_err(|_| unreadable())?;
    let invalid = || {
        Error::Conflict(
            "target.docker.additionalCaBundle must contain only PEM certificates usable as trust anchors",
        )
    };
    let pem = String::from_utf8(bytes).map_err(|_| invalid())?;
    // PEM iterators can skip unrelated text and other sections. Consume every
    // line and emit only the validated certificates into OpenTofu state.
    let mut output = String::new();
    let mut roots = rustls::RootCertStore::empty();
    let mut lines = pem
        .lines()
        .map(str::trim_ascii)
        .filter(|line| !line.is_empty());
    while let Some(line) = lines.next() {
        if line != "-----BEGIN CERTIFICATE-----" {
            return Err(invalid());
        }
        let mut body = String::new();
        loop {
            match lines.next().ok_or_else(invalid)? {
                "-----END CERTIFICATE-----" => break,
                line => body.push_str(line),
            }
        }
        let der = STANDARD.decode(body).map_err(|_| invalid())?;
        roots.add(der.as_slice().into()).map_err(|_| invalid())?;
        output.push_str("-----BEGIN CERTIFICATE-----\n");
        for chunk in der.chunks(48) {
            STANDARD.encode_string(chunk, &mut output);
            output.push('\n');
        }
        output.push_str("-----END CERTIFICATE-----\n");
    }
    if roots.is_empty() || output.len() > MAX_NETWORK_SUPERVISOR_TRUST_BUNDLE_BYTES {
        return Err(invalid());
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_each_new_bundle_and_never_uploads_mixed_material() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("roots.pem");
        let first = rcgen::generate_simple_self_signed(vec!["one.test".into()]).unwrap();
        let second = rcgen::generate_simple_self_signed(vec!["two.test".into()]).unwrap();
        let pem = first.cert.pem().replace("\r\n", "\n");
        let other = second.cert.pem().replace("\r\n", "\n");
        for bundle in [pem.clone(), format!("{pem}{other}"), other] {
            std::fs::write(&file, &bundle).unwrap();
            assert_eq!(read_destination_ca(&file).unwrap(), bundle);
        }
        std::fs::write(&file, format!("\r\n{}\r\n", pem.replace('\n', "\r\n"))).unwrap();
        assert_eq!(read_destination_ca(&file).unwrap(), pem);
        for invalid in [
            String::new(),
            format!("{pem}secret"),
            format!("secret\n{pem}"),
            pem.replace(
                "-----END CERTIFICATE-----",
                "-----END CERTIFICATE-----secret",
            ),
            format!("{pem}{}", first.signing_key.serialize_pem()),
            format!("{pem}-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n"),
            "x".repeat(MAX_NETWORK_SUPERVISOR_TRUST_BUNDLE_BYTES + 1),
        ] {
            std::fs::write(&file, invalid).unwrap();
            let error = read_destination_ca(&file).unwrap_err().to_string();
            assert!(error.contains("additionalCaBundle"), "{error}");
            assert!(
                !error.contains("secret") && !error.contains("-----"),
                "{error}"
            );
        }
        assert!(read_destination_ca(directory.path()).is_err());
        assert!(read_destination_ca(&directory.path().join("missing")).is_err());
    }
}

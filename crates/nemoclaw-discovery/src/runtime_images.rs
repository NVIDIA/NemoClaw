// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! The runtime images an engine holds for a managed model service.
use nemoclaw_backend::ObservationStatus;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// The label a NemoClaw runtime image sets to the backend it serves, such as
/// `vllm`; the SDK requires it of a managed service's image.
pub const RUNTIME_BACKEND_LABEL: &str = "org.nemoclaw.backend";

/// The images on `engine` whose backend label is `backend` and that carry
/// every label in `labels`, which onboarding offers for a managed service's
/// image; a plan never lists them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeImagesRequest {
    pub engine: String,
    pub backend: String,
    /// The labels the service's spec requires of its image, such as the
    /// bearer authentication labels.
    #[serde(default)]
    pub labels: BTreeMap<String, String>,
}

/// The images an engine holds for one backend, newest first, by the
/// `NAME@sha256:DIGEST` reference a service pins.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeImagesObservation {
    pub status: ObservationStatus,
    pub reason: Option<String>,
    pub references: Vec<String>,
}

/// List the images `endpoint` holds whose backend label is `backend` and that
/// carry every label in `labels`, newest first, by digest. This never pulls an
/// image or starts a container.
#[cfg(feature = "client")]
pub async fn observe_runtime_images(
    engines: &dyn crate::Engines,
    endpoint: &str,
    backend: &str,
    labels: &BTreeMap<String, String>,
) -> RuntimeImagesObservation {
    let work = async {
        engines
            .engine(endpoint)?
            .images_labeled(&format!("{RUNTIME_BACKEND_LABEL}={backend}"))
            .await
    };
    let (status, mut reason, mut images) =
        match tokio::time::timeout(std::time::Duration::from_secs(5), work).await {
            Ok(Ok(images)) => (ObservationStatus::Available, None, images),
            Ok(Err(error)) => (
                ObservationStatus::Unknown,
                Some(error.to_string()),
                Vec::new(),
            ),
            Err(_) => (
                ObservationStatus::Unknown,
                Some("image listing timed out".into()),
                Vec::new(),
            ),
        };
    images.sort_by_key(|image| std::cmp::Reverse(image.created));
    let mut missing_digest = false;
    let mut missing_labels = false;
    // The engine filters by label, but a reply that ignores the filter must
    // not offer another backend's image.
    let references: Vec<String> = images
        .into_iter()
        .filter(|image| {
            image.labels.get(RUNTIME_BACKEND_LABEL).map(String::as_str) == Some(backend)
        })
        // A plan rejects an image without the labels the service requires.
        .filter(|image| {
            let fits = labels
                .iter()
                .all(|(key, value)| image.labels.get(key) == Some(value));
            missing_labels |= !fits;
            fits
        })
        .filter_map(|image| {
            let reference = image
                .repo_digests
                .into_iter()
                .find(|reference| reference.contains("@sha256:"));
            missing_digest |= reference.is_none();
            reference
        })
        .collect();
    if references.is_empty() && missing_digest {
        reason = Some(format!(
            "Images for {backend} were found, but none has a repository digest. On Docker Desktop, enable the containerd image store and rebuild the image."
        ));
    } else if references.is_empty() && missing_labels {
        let required = labels
            .iter()
            .map(|(key, value)| format!("{key}={value}"))
            .collect::<Vec<_>>()
            .join(", ");
        reason = Some(format!(
            "Images for {backend} were found, but none has the labels this service requires: {required}. Rebuild the runtime image."
        ));
    }
    RuntimeImagesObservation {
        status,
        reason,
        references,
    }
}

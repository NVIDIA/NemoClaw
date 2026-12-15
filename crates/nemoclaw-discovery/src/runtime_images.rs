// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! The runtime images an engine holds for a managed model service.
use nemoclaw_backend::ObservationStatus;
use serde::{Deserialize, Serialize};

/// The label a NemoClaw runtime image sets to the backend it serves, such as
/// `vllm`; the SDK requires it of a managed service's image.
pub const RUNTIME_BACKEND_LABEL: &str = "org.nemoclaw.backend";

/// The images on `engine` whose backend label is `backend`, which onboarding
/// offers for a managed service's image; a plan never lists them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeImagesRequest {
    pub engine: String,
    pub backend: String,
}

/// The images an engine holds for one backend, newest first, by the
/// `NAME@sha256:DIGEST` reference a service pins.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeImagesObservation {
    pub status: ObservationStatus,
    pub reason: Option<String>,
    pub references: Vec<String>,
}

/// List the images `endpoint` holds whose backend label is `backend`,
/// newest first, by digest. This never pulls an image or starts a container.
#[cfg(feature = "client")]
pub async fn observe_runtime_images(
    engines: &dyn crate::Engines,
    endpoint: &str,
    backend: &str,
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
    // The engine filters by label, but a reply that ignores the filter must
    // not offer another backend's image.
    let references: Vec<String> = images
        .into_iter()
        .filter(|image| {
            image.labels.get(RUNTIME_BACKEND_LABEL).map(String::as_str) == Some(backend)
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
    }
    RuntimeImagesObservation {
        status,
        reason,
        references,
    }
}

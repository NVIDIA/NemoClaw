// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use super::report;
use crate::{CancellationToken, Error, snapshot};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
pub(crate) struct PreparedModel {
    pub model: PathBuf,
    pub environment: std::collections::BTreeMap<String, std::ffi::OsString>,
}
/// The environment every vLLM process starts with: offline model access, and
/// Hugging Face's and vLLM's caches on the retained model volume at /data.
/// A recipe's serving environment is applied over it.
pub(crate) fn serving_environment() -> std::collections::BTreeMap<String, std::ffi::OsString> {
    [
        ("HF_HUB_OFFLINE", "1"),
        ("TRANSFORMERS_OFFLINE", "1"),
        ("HF_HOME", "/data/huggingface"),
        ("VLLM_CACHE_ROOT", "/data/vllm-cache"),
        // vLLM keeps a single-GPU FlashInfer autotune cache in FlashInfer's
        // default root under $HOME, not VLLM_CACHE_ROOT, unless this is set.
        (
            "VLLM_FLASHINFER_AUTOTUNE_CACHE_DIR",
            "/data/vllm-cache/flashinfer-autotune",
        ),
        // FlashInfer's and Triton's compiled kernels also default to $HOME,
        // which a replaced container loses.
        ("FLASHINFER_WORKSPACE_BASE", "/data/vllm-cache"),
        ("TRITON_CACHE_DIR", "/data/vllm-cache/triton"),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v.into()))
    .collect()
}
pub(crate) async fn prepare(
    service: &crate::vllm::Service,
    root: &Path,
    cancel: &CancellationToken,
) -> Result<PreparedModel, Error> {
    use crate::vllm::recipes::huggingface as hf;
    if let Some(recipe) = &service.recipe {
        super::inline_recipe::PackagedRecipe(recipe).validate_files()?;
    }

    let model = snapshot::directory(root, &hf::directory(service))?;
    let manifest = match snapshot::ModelManifest::read(&model)? {
        Some(manifest) => {
            let expected = manifest.snapshot();
            hf::validate_manifest(service, &expected)?;
            expected
        }
        None => {
            report("downloading", "resolving selected immutable model", 0)?;
            tokio::select! {
                biased;
                () = cancel.cancelled() => return Err(Error::Cancelled),
                manifest = hf::resolve_manifest(service) => manifest?,
            }
        }
    };
    let verified = snapshot::ModelManifest::read(&model)?
        .is_some_and(|local| local.files.iter().all(|entry| entry.modified.is_some()));
    if verified {
        report("downloading", "verifying selected model snapshot", 0)?;
        snapshot::observe(&model, &manifest)?;
    } else {
        report(
            "downloading",
            "Hugging Face is downloading the selected model snapshot",
            0,
        )?;
        tokio::time::timeout(
            Duration::from_secs(8 * 3600),
            super::download::fetch(&model, &manifest, cancel),
        )
        .await
        .map_err(|_| Error::State("model download exceeded budget; partial data retained"))??;
        snapshot::record(&model, &manifest)?;
    }
    let mut environment = serving_environment();
    if let Some(recipe) = &service.recipe {
        report(
            "preparing",
            "running declared recipe preparation and verification",
            0,
        )?;
        let memory = crate::hardware::linux::memory()?;
        if memory.available
            < (recipe.resources.preparation_memory_gi_b + service.memory.host_reserve_gib as u64)
                * crate::hardware::GIB
        {
            return Err(Error::Conflict(
                "memory headroom changed before recipe preparation",
            ));
        }
        let root = root.join("prepared");
        let output = crate::vllm::recipes::preparation::prepare(
            &root,
            &model,
            service,
            &super::inline_recipe::PackagedRecipe(recipe),
            cancel,
        )
        .await?;
        for (key, value) in &recipe.serving.environment {
            environment.insert(key.clone(), value.into());
        }
        for (key, path) in &recipe.serving.prepared_environment {
            let directory = root.join(&output.key);
            environment.insert(
                key.clone(),
                if path == "." {
                    directory
                } else {
                    directory.join(path)
                }
                .into_os_string(),
            );
        }
    }
    Ok(PreparedModel { model, environment })
}

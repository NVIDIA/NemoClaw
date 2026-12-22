// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Which qualified NIM models this machine's GPU runs, for the Local NVIDIA
//! NIM provider choice.
use crate::express::Host;
use nemoclaw_authoring::{LocalNimHost, NIM_MODELS, NimModel};
use nemoclaw_runtime::{hardware::Capacity, nim::NimService};

/// The qualified NIM models `host` runs, each with the reason it can't when
/// it can't, by the same checks a NIM service makes before it starts. On a
/// machine with several GPUs, the service selects the first that runs the
/// most models, since a NIM service serves on one GPU.
pub(crate) fn assess(host: &Host) -> LocalNimHost {
    let capacity = match &host.capacity {
        Ok(capacity) => capacity,
        Err(reason) => return LocalNimHost::Unreadable(reason.clone()),
    };
    if capacity.gpus.is_empty() {
        return LocalNimHost::Unreadable("nvidia-smi shows no GPU".into());
    }
    // The most models one GPU runs, and that GPU's assessment.
    let mut best: Option<(usize, LocalNimHost)> = None;
    for gpu in &capacity.gpus {
        let mut selected = capacity.clone();
        selected.set_gpus(vec![gpu.clone()]);
        let models: Vec<_> = NIM_MODELS
            .iter()
            .map(|model| (model.name.to_owned(), unfit(model, &selected)))
            .collect();
        let fits = models.iter().filter(|(_, reason)| reason.is_none()).count();
        if best.as_ref().is_none_or(|(most, _)| fits > *most) {
            let gpu = (capacity.gpus.len() > 1).then(|| gpu.uuid.clone());
            best = Some((fits, LocalNimHost::Read { gpu, models }));
        }
    }
    best.expect("at least one GPU was checked").1
}

/// Why `capacity`, with one GPU selected, can't run `model`.
fn unfit(model: &NimModel, capacity: &Capacity) -> Option<String> {
    const GIB: u64 = nemoclaw_runtime::hardware::GIB;
    if capacity.architecture != "amd64" {
        return Some(format!(
            "needs an AMD64 machine, and this one is {}",
            capacity.architecture
        ));
    }
    let needed = nemoclaw_authoring::NIM_GPU_MEMORY_GIB;
    if let [gpu] = capacity.gpus.as_slice()
        && let Some(memory) = &gpu.memory
        && memory.total < needed * GIB
    {
        return Some(format!(
            "needs a GPU with {needed} GiB of GPU memory, and the {} has {} GiB",
            gpu.name,
            memory.total / GIB
        ));
    }
    let mut settings = model.service_settings();
    settings
        .as_object_mut()
        .expect("the service settings are an object")
        .remove("kind");
    let service: NimService =
        serde_json::from_value(settings).expect("each qualified model is a valid NIM service");
    service
        .check_memory(capacity, false)
        .err()
        .map(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use nemoclaw_runtime::hardware::{Capacity, GIB, Gpu, GpuMemory, firmware::FirmwareIdentity};

    const NANO: &str = "nvidia/nemotron-3-nano";
    const LLAMA: &str = "meta/llama-3.1-8b-instruct";

    fn gpu(index: u32, name: &str, compute: u32, memory: u64) -> Gpu {
        Gpu {
            pci_device_id: None,
            index,
            uuid: format!("GPU-{index}"),
            name: name.into(),
            driver_major: 595,
            compute_capability: compute,
            memory: Some(GpuMemory {
                total: memory,
                free: memory,
            }),
        }
    }

    fn host(architecture: &str, gpus: Vec<Gpu>) -> Host {
        let mut capacity = Capacity {
            firmware: FirmwareIdentity::Other,
            architecture: architecture.into(),
            total: 64 * GIB,
            available: 64 * GIB,
            free: 64 * GIB,
            disk_free: 400 * GIB,
            ..Default::default()
        };
        capacity.set_gpus(gpus);
        Host {
            firmware: FirmwareIdentity::Other,
            capacity: Ok(capacity),
        }
    }

    fn l40s(index: u32) -> Gpu {
        gpu(index, "NVIDIA L40S", 89, 46068 * 1024 * 1024)
    }

    fn reasons(host: &LocalNimHost) -> Vec<(String, Option<String>)> {
        match host {
            LocalNimHost::Read { models, .. } => models.clone(),
            other => panic!("the machine wasn't read: {other:?}"),
        }
    }

    #[test]
    fn an_l40s_runs_every_qualified_nim_model() {
        let assessed = assess(&host("amd64", vec![l40s(0)]));
        assert_eq!(
            reasons(&assessed),
            [(NANO.to_owned(), None), (LLAMA.to_owned(), None)]
        );
        assert_eq!(
            assessed,
            LocalNimHost::Read {
                gpu: None,
                models: reasons(&assessed)
            }
        );
    }

    #[test]
    fn a_gpu_with_too_little_memory_says_so_for_each_model() {
        let assessed = assess(&host(
            "amd64",
            vec![gpu(0, "NVIDIA GeForce RTX 4090", 89, 24 * GIB)],
        ));
        for (model, reason) in reasons(&assessed) {
            let reason = reason.unwrap_or_else(|| panic!("{model} fits a 24 GiB GPU"));
            assert!(reason.contains("GPU memory"), "{model}: {reason}");
        }
    }

    #[test]
    fn an_arm64_machine_runs_no_qualified_nim_model() {
        let assessed = assess(&host("arm64", vec![l40s(0)]));
        assert!(
            reasons(&assessed)
                .iter()
                .all(|(_, reason)| reason.is_some())
        );
    }

    #[test]
    fn a_machine_whose_gpus_couldnt_be_read_says_why() {
        let assessed = assess(&Host {
            firmware: FirmwareIdentity::Other,
            capacity: Err("nvidia-smi is not installed".into()),
        });
        assert_eq!(
            assessed,
            LocalNimHost::Unreadable("nvidia-smi is not installed".into())
        );
    }

    #[test]
    fn with_several_gpus_the_service_selects_one_that_runs_the_models() {
        let assessed = assess(&host(
            "amd64",
            vec![gpu(0, "NVIDIA T400", 75, 4 * GIB), l40s(1)],
        ));
        assert_eq!(
            assessed,
            LocalNimHost::Read {
                gpu: Some("GPU-1".into()),
                models: vec![(NANO.into(), None), (LLAMA.into(), None)],
            }
        );
    }
}

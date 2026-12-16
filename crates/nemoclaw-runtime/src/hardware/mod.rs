// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Memory-pressure policy informed by MiaAI Lab's AGPL-3.0-or-later memwatch.sh.
//! This implementation combines pressure samples and latches a trip.
//! Source revision and attribution: crates/nemoclaw-runtime/NOTICE.md.
//! Host observations and validated memory protection, independent of a recipe.
use crate::Error;
use std::{collections::BTreeMap, io::Read};
mod diagnostic;
pub mod firmware;
mod single_gpu;
pub use diagnostic::HardwareDiagnostic;
pub use diagnostic::{GpuLabel, architecture, at_least, on_gpu};
pub use single_gpu::SingleGpuMemory;
pub const GIB: u64 = 1 << 30;
/// Host measurements. The single-GPU fields describe the observed GPU only
/// when `gpus` holds exactly one; otherwise they keep their defaults.
#[derive(Clone, Debug, Default)]
pub struct Capacity {
    pub firmware: firmware::FirmwareIdentity,
    /// True only when the execution host reports the WSL2 kernel identity.
    pub wsl2: bool,
    pub architecture: String,
    pub gpu: String,
    pub driver_major: u32,
    /// Observed major times ten plus minor, independent of memory architecture.
    pub compute_capability: u32,
    /// Framebuffer counters; None means the device reports them as unsupported.
    pub gpu_memory: Option<GpuMemory>,
    /// CUDA total for the single visible GPU, observed inside the serving image.
    /// On WSL this includes shared memory that NVML framebuffer counters exclude.
    pub cuda_total: Option<u64>,
    pub total: u64,
    pub available: u64,
    pub free: u64,
    pub disk_free: u64,
    pub foreign_gpu_processes: usize,
    /// Every GPU the observation read, in `nvidia-smi` order.
    pub gpus: Vec<Gpu>,
}
impl Capacity {
    /// Preserve reported names; placeholders require independent platform and GPU identity.
    pub fn matches_gpu_name(&self, gpu: &Gpu, required: &str) -> bool {
        gpu.name == required
            || (required == "NVIDIA GB10"
                && self.firmware == firmware::FirmwareIdentity::DgxSpark
                && self.gpus.len() == 1
                && gpu
                    .name
                    .strip_prefix("NVIDIA JMJWOA-Generic-")
                    .is_some_and(|suffix| !suffix.is_empty())
                // This identifies GB10; higher capability alone does not establish its identity.
                && gpu.compute_capability == 121)
            || (required == "NVIDIA RTX Spark N1X"
                && self.architecture == "arm64"
                && self.wsl2
                && self.gpus.len() == 1
                && gpu.name == "NVIDIA JMJWOA-Generic-GPU"
                // N1X development identity documented in NVIDIA/NemoClaw#10076.
                // The generic name and compute capability alone also occur on other hardware.
                && gpu.pci_device_id == Some(0x2e2a_10de)
                && gpu.compute_capability == 121)
    }
    /// Managed inference serves a model on one GPU, so it refuses a host or
    /// container that shows any other number.
    pub fn require_one_gpu(&self) -> Result<(), Error> {
        if self.gpus.len() != 1 {
            return Err(Error::State(
                "managed inference requires exactly one observable GPU",
            ));
        }
        Ok(())
    }
    /// Record `gpus`, and fill the single-GPU fields when there's exactly one.
    pub fn set_gpus(&mut self, gpus: Vec<Gpu>) {
        let one = match gpus.as_slice() {
            [gpu] => Some(gpu),
            _ => None,
        };
        self.gpu = one.map(|gpu| gpu.name.clone()).unwrap_or_default();
        self.driver_major = one.map_or(0, |gpu| gpu.driver_major);
        self.compute_capability = one.map_or(0, |gpu| gpu.compute_capability);
        self.gpu_memory = one.and_then(|gpu| gpu.memory.clone());
        self.gpus = gpus;
    }
    /// The GPUs a service on this host uses, which the per-GPU checks cover:
    /// every observed GPU, because a container sees only the GPUs it selects
    /// and a capacity read observes only the listed ones. Refuses an
    /// observation without a GPU, so no check passes for want of one.
    pub fn selected_gpus(&self) -> Result<&[Gpu], Error> {
        if self.gpus.is_empty() {
            return Err(Error::State("GPU compute capability is unobservable"));
        }
        Ok(&self.gpus)
    }
}
/// One GPU as `nvidia-smi` reports it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Gpu {
    /// Combined PCI device (upper 16 bits) and vendor identity; None is unobservable.
    pub pci_device_id: Option<u32>,
    /// `nvidia-smi`'s index, which can change when the host restarts.
    pub index: u32,
    pub uuid: String,
    pub name: String,
    pub driver_major: u32,
    /// Major times ten plus minor.
    pub compute_capability: u32,
    /// Framebuffer counters; None means the device reports them as unsupported.
    pub memory: Option<GpuMemory>,
}

/// Classify the bounded kernel release read from the execution host.
pub fn is_wsl2_kernel(release: &str) -> bool {
    let release = release.strip_suffix('\n').unwrap_or(release);
    release.len() <= 256
        && release.as_bytes().first().is_some_and(u8::is_ascii_digit)
        && !release.chars().any(|c| c.is_whitespace() || c.is_control())
        && release.ends_with("-microsoft-standard-WSL2")
}

/// GPU framebuffer memory counters in bytes, independent of compute capability.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GpuMemory {
    pub total: u64,
    pub free: u64,
}
pub fn read_memory(reader: impl Read) -> Result<Capacity, Error> {
    let mut text = String::new();
    reader
        .take((1 << 20) + 1)
        .read_to_string(&mut text)
        .map_err(|_| Error::State("host memory observation failed"))?;
    if text.len() > 1 << 20 {
        return Err(Error::State("host memory observation exceeds limit"));
    }
    let mut values = BTreeMap::new();
    for line in text.lines() {
        let fields: Vec<_> = line.split_whitespace().collect();
        if fields
            .first()
            .is_some_and(|key| ["MemTotal:", "MemAvailable:", "MemFree:"].contains(key))
        {
            if fields.len() != 3 || fields[2] != "kB" {
                return Err(Error::State("incomplete host memory observation"));
            }
            let number = fields[1]
                .parse::<u64>()
                .map_err(|_| Error::State("invalid host memory observation"))?;
            if number > 1 << 40 || values.insert(fields[0], number * 1024).is_some() {
                return Err(Error::State("invalid host memory observation"));
            }
        }
    }
    if values.len() != 3 {
        return Err(Error::State("incomplete host memory observation"));
    }
    let result = Capacity {
        total: values["MemTotal:"],
        available: values["MemAvailable:"],
        free: values["MemFree:"],
        ..Default::default()
    };
    if result.total == 0 || result.available > result.total || result.free > result.total {
        return Err(Error::State("inconsistent host memory observation"));
    }
    Ok(result)
}

/// Byte thresholds interpreted by the hardware memory policy, not the supervisor.
#[derive(Clone, Debug)]
pub struct ProtectionPolicy {
    min_available: u64,
    min_free: u64,
    free_gate: u64,
    consecutive: u64,
}
impl ProtectionPolicy {
    pub fn new(
        min_available: u64,
        min_free: u64,
        free_gate: u64,
        consecutive: u64,
    ) -> Result<Self, Error> {
        if min_available == 0 || min_free == 0 || free_gate < min_available || consecutive == 0 {
            return Err(Error::Conflict("invalid memory protection thresholds"));
        }
        Ok(Self {
            min_available,
            min_free,
            free_gate,
            consecutive,
        })
    }
}
pub struct Watchdog {
    policy: ProtectionPolicy,
    low_samples: u64,
    tripped: bool,
}
impl Watchdog {
    pub fn from_policy(policy: ProtectionPolicy) -> Self {
        Self {
            policy,
            low_samples: 0,
            tripped: false,
        }
    }
    pub fn sample(&mut self, available: u64, free: u64) -> bool {
        let low = available < self.policy.min_available
            || (free < self.policy.min_free && available < self.policy.free_gate);
        self.low_samples = if low {
            self.low_samples.saturating_add(1)
        } else {
            0
        };
        self.tripped |= self.low_samples >= self.policy.consecutive;
        self.tripped
    }
}

#[cfg(target_os = "linux")]
pub mod linux;
pub mod nvidia;

#[cfg(test)]
mod tests;

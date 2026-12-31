// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use super::{HardwareProfile, MemoryArchitecture, Service};
use crate::config::ConfigError;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(untagged, deny_unknown_fields)]
/// Explicit execution hardware: a named profile or dedicated GPU requirements. Excludes an inline recipe.
pub enum ServiceHardware {
    /// NVIDIA GPUs with dedicated memory on Linux AMD64; each selected GPU must meet the requirements.
    Dedicated(DedicatedHardware),
    /// A named hardware contract with fixed compatibility requirements.
    #[serde(rename_all = "camelCase")]
    Profile {
        /// GPU family and memory architecture. Every profile requires observed compute capability and driver major 580 or newer. Unified-memory profiles budget host RAM; dedicated-memory profiles require GPU total/free counters.
        profile: HardwareProfile,
        /// Host CPU architecture: amd64 or arm64. Required for GPU profiles; system profiles fix arm64 and reject a conflicting value.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(default, with = "String")]
        architecture: Option<String>,
        /// Minimum dedicated memory of each selected GPU in bytes, from 4 GiB through 4 TiB. Required with gpuMemoryUtilization; forbidden for unified-memory profiles. Fixed budgets otherwise use observed capacity.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(default, with = "u64")]
        min_gpu_memory_bytes: Option<u64>,
    },
}

impl ServiceHardware {
    /// Check each selected GPU: selected GPUs may differ, as long as each one
    /// meets the requirements. Check host memory last, so a host outside the
    /// profile is refused for its GPU, not for having less memory.
    pub fn check_compatibility(
        &self,
        capacity: &crate::hardware::Capacity,
    ) -> Result<(), crate::Error> {
        use crate::hardware::{architecture, at_least};
        architecture(self.architecture()?, &capacity.architecture)?;
        for gpu in capacity.selected_gpus()? {
            crate::hardware::on_gpu(gpu, self.check_gpu(gpu, capacity))?;
        }
        if let Self::Profile { profile, .. } = self {
            at_least(
                "host total memory (bytes)",
                profile.min_host_memory_bytes(),
                capacity.total,
            )?;
        }
        Ok(())
    }

    fn check_gpu(
        &self,
        gpu: &crate::hardware::Gpu,
        capacity: &crate::hardware::Capacity,
    ) -> Result<(), crate::Error> {
        use crate::hardware::{GIB, HardwareDiagnostic, at_least};
        let (compute, driver, memory) = match self {
            Self::Dedicated(required) => (
                required.min_compute_capability,
                required.min_driver_major,
                Some(required.min_gpu_memory_bytes),
            ),
            Self::Profile {
                profile,
                min_gpu_memory_bytes,
                ..
            } => {
                if !profile.matches_gpu(&gpu.name)
                    && !capacity.matches_gpu_name(gpu, profile.gpu_family())
                {
                    return Err(crate::Error::Hardware(HardwareDiagnostic::Mismatch {
                        field: "hardware.profile",
                        required: profile.gpu_family(),
                        observed: "different GPU family",
                    }));
                }
                (
                    profile.compute_capability(),
                    580,
                    (profile.memory_architecture() == MemoryArchitecture::Dedicated)
                        .then_some(min_gpu_memory_bytes.unwrap_or(4 * GIB)),
                )
            }
        };
        at_least(
            "hardware.minComputeCapability",
            compute.into(),
            gpu.compute_capability.into(),
        )?;
        at_least(
            "hardware.minDriverMajor",
            driver.into(),
            gpu.driver_major.into(),
        )?;
        if let Some(required) = memory {
            let gpu = gpu
                .memory
                .as_ref()
                .ok_or(crate::Error::State("dedicated GPU memory is unobservable"))?;
            if gpu.free > gpu.total {
                return Err(crate::Error::State("GPU free memory exceeds total memory"));
            }
            at_least("hardware.minGpuMemoryBytes", required, gpu.total)?;
        }
        Ok(())
    }

    pub fn architecture(&self) -> Result<&str, ConfigError> {
        match self {
            Self::Dedicated(hardware) => Ok(&hardware.architecture),
            Self::Profile {
                profile,
                architecture,
                ..
            } => match (profile.architecture(), architecture.as_deref()) {
                (Some(required), None) => Ok(required),
                (Some(required), Some(actual)) if required == actual => Ok(required),
                (None, Some(actual @ ("amd64" | "arm64"))) => Ok(actual),
                _ => Err(ConfigError::new(
                    "hardware profile requires a compatible explicit host architecture",
                )),
            },
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Requirements each selected NVIDIA GPU with dedicated memory on Linux AMD64 must meet. Declaring requirements does not qualify a model or host.
pub struct DedicatedHardware {
    /// CPU architecture; this dedicated-memory contract requires amd64.
    pub architecture: String,
    /// Minimum NVIDIA compute capability, encoded as major times ten plus minor; 90 means 9.0.
    pub min_compute_capability: u32,
    /// Minimum total dedicated memory of each selected GPU in bytes. Host RAM is measured separately.
    pub min_gpu_memory_bytes: u64,
    /// Minimum installed NVIDIA driver major version.
    pub min_driver_major: u32,
}

impl Service {
    /// Select the launch contract without changing its authored representation.
    pub fn launch_mode(&self) -> Result<VllmLaunchMode<'_>, ConfigError> {
        match (&self.hardware, self.recipe.as_deref()) {
            (Some(hardware), None) => Ok(VllmLaunchMode::Native { hardware }),
            (None, Some(recipe)) => Ok(VllmLaunchMode::Recipe { recipe }),
            _ => Err(ConfigError::new(
                "declare exactly one of service.hardware or service.recipe",
            )),
        }
    }
    pub fn memory_architecture(&self) -> Result<MemoryArchitecture, ConfigError> {
        Ok(match self.launch_mode()? {
            VllmLaunchMode::Native {
                hardware: ServiceHardware::Dedicated(_),
            } => MemoryArchitecture::Dedicated,
            VllmLaunchMode::Native {
                hardware: ServiceHardware::Profile { profile, .. },
            } => profile.memory_architecture(),
            VllmLaunchMode::Recipe { recipe } => recipe.compatibility.memory_architecture()?,
        })
    }

    pub fn dedicated_hardware(&self) -> Option<DedicatedHardware> {
        match &self.hardware {
            Some(ServiceHardware::Dedicated(hardware)) => Some(hardware.clone()),
            Some(
                hardware @ ServiceHardware::Profile {
                    profile,
                    min_gpu_memory_bytes,
                    ..
                },
            ) if profile.memory_architecture() == MemoryArchitecture::Dedicated => {
                Some(DedicatedHardware {
                    architecture: hardware.architecture().ok()?.into(),
                    min_compute_capability: profile.compute_capability(),
                    min_gpu_memory_bytes: min_gpu_memory_bytes.unwrap_or(4 * (1 << 30)),
                    min_driver_major: 580,
                })
            }
            _ => None,
        }
    }

    pub fn architecture(&self) -> Result<&str, ConfigError> {
        match self.launch_mode()? {
            VllmLaunchMode::Native { hardware } => hardware.architecture(),
            VllmLaunchMode::Recipe { recipe } => Ok(&recipe.compatibility.architecture),
        }
    }
}

/// Mutually exclusive contracts for native serving and recipe preparation/serving.
#[derive(Clone, Copy, Debug)]
pub enum VllmLaunchMode<'a> {
    Native {
        hardware: &'a ServiceHardware,
    },
    Recipe {
        recipe: &'a super::recipes::inline::InlineRecipe,
    },
}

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

/// What's wrong with the NGC key file at `path` on this machine, which is
/// the NIM service's Docker host, by the checks the NIM container makes when
/// it reads the key: a regular file that UID 1000 in group 0 can read,
/// holding one printable key. Never says what the file holds. Whether NGC
/// accepts the key isn't checked here.
/// `check_owner` is false when the engine maps NIM's UID to another host
/// user, as rootless Docker does; then the file's owner isn't checked.
#[cfg(unix)]
pub(crate) fn ngc_key_problem(path: &std::path::Path, check_owner: bool) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    let shown = path.display();
    let metadata = match std::fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Some(format!(
                "{shown} doesn't exist. Save your NGC API key in a file on this machine and give its path."
            ));
        }
        // Docker reads the file as root to mount it, so one the onboarding
        // user can't look at may still be NIM's to read.
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => return None,
        Err(error) => return Some(format!("{shown} can't be checked: {error}.")),
    };
    if !metadata.is_file() {
        return Some(format!("{shown} isn't a file."));
    }
    let not_a_key = || {
        Some(format!(
            "{shown} doesn't hold an NGC API key: it should hold the key alone, on one line."
        ))
    };
    if metadata.len() > 4096 {
        return not_a_key();
    }
    // The file may be readable by NIM and not by whoever runs onboarding;
    // then only its permissions are checked.
    if let Ok(bytes) = std::fs::read(path) {
        let text = String::from_utf8(bytes).unwrap_or_default();
        let key = text
            .strip_suffix("\r\n")
            .or_else(|| text.strip_suffix('\n'))
            .unwrap_or(&text);
        if key.is_empty() || !key.bytes().all(|byte| (33..=126).contains(&byte)) {
            return not_a_key();
        }
    }
    if check_owner {
        return unreadable_by_nim(
            &shown.to_string(),
            metadata.uid(),
            metadata.gid(),
            metadata.mode(),
        );
    }
    None
}

/// How to let NIM, UID 1000 in group 0, read the key file `shown` with
/// this owner, group, and mode, if it can't.
#[cfg(unix)]
fn unreadable_by_nim(shown: &str, uid: u32, gid: u32, mode: u32) -> Option<String> {
    if nim_reads(uid, gid, mode) {
        return None;
    }
    Some(if uid == 1000 {
        format!(
            "NIM reads the key as UID 1000, which owns {shown} but can't read it. Run `chmod u+r {shown}`, then give the path again."
        )
    } else {
        format!(
            "NIM reads the key as UID 1000, which can't read {shown}. Run `sudo chown 1000 {shown}`, then give the path again."
        )
    })
}

/// Whether the Docker engine at `socket` runs rootless, which maps NIM's
/// UID 1000 to a subordinate host UID.
#[cfg(unix)]
pub(crate) fn rootless_engine(socket: &str) -> bool {
    socket.starts_with("/run/user/")
}

/// Whether the NIM container's user, UID 1000 in group 0, can read a file
/// with this owner, group, and mode.
#[cfg(unix)]
fn nim_reads(uid: u32, gid: u32, mode: u32) -> bool {
    let bits = if uid == 1000 {
        mode >> 6
    } else if gid == 0 {
        mode >> 3
    } else {
        mode
    };
    bits & 0o4 != 0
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
            ollama: None,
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
            ollama: None,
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

    #[cfg(unix)]
    mod ngc_key_file {
        use super::super::{ngc_key_problem, nim_reads, rootless_engine, unreadable_by_nim};
        use std::os::unix::fs::PermissionsExt;

        fn key_file(contents: &str, mode: u32) -> (tempfile::TempDir, std::path::PathBuf) {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("ngc-key");
            std::fs::write(&path, contents).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).unwrap();
            (dir, path)
        }

        #[test]
        fn a_key_file_nim_can_read_passes() {
            let (_dir, path) = key_file("nvapi-0123456789abcdef\n", 0o644);
            assert_eq!(ngc_key_problem(&path, true), None);
        }

        #[test]
        fn a_missing_key_file_is_named() {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("ngc-key");
            assert_eq!(
                ngc_key_problem(&path, true),
                Some(format!(
                    "{} doesn't exist. Save your NGC API key in a file on this machine and give its path.",
                    path.display()
                ))
            );
        }

        #[test]
        fn a_directory_is_not_a_key_file() {
            let dir = tempfile::tempdir().unwrap();
            assert_eq!(
                ngc_key_problem(dir.path(), true),
                Some(format!("{} isn't a file.", dir.path().display()))
            );
        }

        #[test]
        fn a_file_that_doesnt_hold_one_key_is_refused_without_showing_it() {
            for contents in ["", "\n", "two words\n", "key\nsecond line\n"] {
                let (_dir, path) = key_file(contents, 0o644);
                assert_eq!(
                    ngc_key_problem(&path, true),
                    Some(format!(
                        "{} doesn't hold an NGC API key: it should hold the key alone, on one line.",
                        path.display()
                    )),
                    "{contents:?}"
                );
            }
        }

        #[test]
        fn a_key_file_onboarding_cant_look_at_is_left_to_docker() {
            // Docker reads a bind mount's source as root, so a file under a
            // directory the onboarding user can't enter may still mount.
            let (dir, path) = key_file("nvapi-0123456789abcdef\n", 0o644);
            std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o000)).unwrap();
            let hidden = std::fs::metadata(&path).is_err();
            let problem = ngc_key_problem(&path, true);
            std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
            if hidden {
                assert_eq!(problem, None);
            }
        }

        #[test]
        fn a_key_file_nim_owns_but_cant_read_says_to_add_read_permission() {
            assert_eq!(
                unreadable_by_nim("/k/ngc-key", 1000, 1000, 0o200),
                Some(
                    "NIM reads the key as UID 1000, which owns /k/ngc-key but can't read it. Run `chmod u+r /k/ngc-key`, then give the path again."
                        .to_owned()
                )
            );
            assert_eq!(unreadable_by_nim("/k/ngc-key", 1000, 1000, 0o600), None);
        }

        #[test]
        fn with_rootless_docker_the_files_owner_isnt_checked() {
            // Rootless Docker maps NIM's UID 1000 to a subordinate UID, so
            // which host user reads the key isn't known here.
            let (_dir, path) = key_file("nvapi-0123456789abcdef\n", 0o600);
            assert_eq!(ngc_key_problem(&path, false), None);
            assert!(rootless_engine("/run/user/1000/docker.sock"));
            assert!(!rootless_engine("/var/run/docker.sock"));
        }

        #[test]
        fn nim_reads_the_key_as_uid_1000_in_group_0() {
            // Owner bits apply to UID 1000, group bits to group 0, and
            // other bits to everyone else.
            assert!(nim_reads(1000, 1000, 0o600));
            assert!(!nim_reads(1000, 0, 0o040));
            assert!(nim_reads(0, 0, 0o640));
            assert!(!nim_reads(0, 0, 0o600));
            assert!(!nim_reads(501, 20, 0o600));
            assert!(nim_reads(501, 20, 0o604));
            assert!(!nim_reads(1000, 1000, 0o044));
        }

        #[test]
        fn a_key_file_nim_cant_read_says_how_to_fix_it() {
            let (_dir, path) = key_file("nvapi-0123456789abcdef\n", 0o600);
            let owner = std::os::unix::fs::MetadataExt::uid(&std::fs::metadata(&path).unwrap());
            if owner == 1000 {
                return; // NIM's own UID can read it.
            }
            let shown = path.display();
            assert_eq!(
                ngc_key_problem(&path, true),
                Some(format!(
                    "NIM reads the key as UID 1000, which can't read {shown}. Run `sudo chown 1000 {shown}`, then give the path again."
                ))
            );
        }
    }
}

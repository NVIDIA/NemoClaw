// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use super::{HostObservation, HostObserver};
use crate::ObservationError;
use crate::{Error, docker::Engine};

/// Fixed, read-only collection on the SSH execution host. It needs only a
/// POSIX shell, `uname`, `stat`, `head`, `docker`, and `nvidia-smi`: no
/// interpreter and no user-supplied hooks. Its one optional argument names
/// the GPU to read. A marker line precedes each command's output, and the
/// provider parses and validates it.
const COLLECT: &str = r#"set -eu
gpu=${1-}
section() { printf '\n==nemoclaw:%s==\n' "$1"; }
smi() { nvidia-smi "$1" --format=csv,noheader,nounits ${gpu:+"--id=$gpu"}; }
section os; uname -s
section machine; uname -m
section kernel; head -c 258 /proc/sys/kernel/osrelease 2>/dev/null || :
section context; docker context inspect --format '{{.Endpoints.docker.Host}}'
section docker_host; printf '%s\n' "${DOCKER_HOST-}"
section info; docker info --format '{{json .}}'
root=$(docker info --format '{{.DockerRootDir}}')
case $root in /*) ;; *) exit 1 ;; esac
section disk; stat -f -c '%a %S' -- "$root"
section memory; head -c 65537 /proc/meminfo
for field in product_name product_family board_name; do
  section "$field"; head -c 258 "/sys/class/dmi/id/$field" 2>/dev/null || :
done
section model; head -c 258 /sys/firmware/devicetree/base/model 2>/dev/null || :
section gpu; smi --query-gpu=index,uuid,name,compute_cap,memory.total,memory.free,driver_version,pci.device_id
section processes; smi --query-compute-apps=pid
"#;

const MARKER: &str = "\n==nemoclaw:";
const SECTIONS: [&str; 14] = [
    "os",
    "machine",
    "kernel",
    "context",
    "docker_host",
    "info",
    "disk",
    "memory",
    "gpu",
    "product_name",
    "product_family",
    "board_name",
    "model",
    "processes",
];

/// Fixed, read-only collector for a Linux host with a local Docker daemon.
pub struct SshHost;
#[async_trait::async_trait]
impl HostObserver for SshHost {
    async fn observe(&self, engine: &Engine, gpu: Option<&str>) -> Result<HostObservation, Error> {
        if !engine.endpoint().starts_with("ssh://") {
            return Err(Error::Conflict(
                "SSH host observation requires an SSH engine",
            ));
        }
        {
            use std::{process::Stdio, time::Duration};
            let result = tokio::time::timeout(
                Duration::from_secs(60),
                crate::docker::ssh_command(engine.endpoint())
                    .arg(remote_command(gpu))
                    .stdin(Stdio::null())
                    .stderr(Stdio::null())
                    .output(),
            )
            .await
            .map_err(|_| ObservationError::Transport)?
            .map_err(|_| ObservationError::Transport)?;
            if !result.status.success() || result.stdout.len() > 128 * 1024 {
                return Err(ObservationError::Transport.into());
            }
            decode(&result.stdout)
        }
    }
}

/// The collector as the remote login shell receives it. OpenSSH joins its
/// arguments into one command line, so each word is quoted here.
fn remote_command(gpu: Option<&str>) -> String {
    let quote = |word: &str| format!("'{}'", word.replace('\'', "'\\''"));
    let mut command = format!("sh -c {}", quote(COLLECT));
    if let Some(gpu) = gpu {
        command = format!("{command} sh {}", quote(gpu));
    }
    command
}

/// Each known section exactly once, after nothing but the first marker.
fn sections(text: &str) -> Option<std::collections::BTreeMap<&str, &str>> {
    let mut parts = text.split(MARKER);
    if !parts.next()?.is_empty() {
        return None;
    }
    let mut found = std::collections::BTreeMap::new();
    for part in parts {
        let (name, content) = part.split_once("==\n")?;
        if !SECTIONS.contains(&name) || found.insert(name, content).is_some() {
            return None;
        }
    }
    Some(found)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Info {
    #[serde(rename = "ID")]
    id: String,
    #[serde(rename = "OSType")]
    os_type: String,
    architecture: String,
    docker_root_dir: String,
}

fn architecture(name: &str) -> Option<&'static str> {
    match name {
        "arm64" | "aarch64" => Some("arm64"),
        "amd64" | "x86_64" => Some("amd64"),
        _ => None,
    }
}

fn decode(bytes: &[u8]) -> Result<HostObservation, Error> {
    let incomplete = || Error::from(ObservationError::Incomplete);
    let unsupported =
        || Error::Conflict("remote inference requires a Linux ARM64 or AMD64 Docker host");
    let text = std::str::from_utf8(bytes).map_err(|_| incomplete())?;
    let found = sections(text).ok_or_else(incomplete)?;
    let get = |name: &str| found.get(name).copied().ok_or_else(incomplete);
    if get("os")?.trim() != "Linux" {
        return Err(unsupported());
    }
    let info: Info = serde_json::from_str(get("info")?).map_err(|_| incomplete())?;
    if info.id.is_empty() || !info.docker_root_dir.starts_with('/') {
        return Err(incomplete());
    }
    let Some(daemon_architecture) =
        architecture(&info.architecture).filter(|_| info.os_type == "linux")
    else {
        return Err(unsupported());
    };
    if architecture(get("machine")?.trim()) != Some(daemon_architecture) {
        return Err(Error::Conflict(
            "the SSH host's Docker daemon reports a different architecture than that host",
        ));
    }
    let local = |endpoint: &str| endpoint.starts_with("unix:///");
    let docker_host = get("docker_host")?.trim();
    if !local(get("context")?.trim()) || !(docker_host.is_empty() || local(docker_host)) {
        return Err(Error::Conflict(
            "the SSH host's Docker daemon must run on that host",
        ));
    }
    let mut disk = get("disk")?.split_whitespace().map(str::parse::<u64>);
    let disk_free = match (disk.next(), disk.next(), disk.next()) {
        (Some(Ok(free)), Some(Ok(block)), None) => {
            free.checked_mul(block).ok_or_else(incomplete)?
        }
        _ => return Err(incomplete()),
    };
    let memory = get("memory")?;
    if memory.len() > 65536 {
        return Err(incomplete());
    }
    let mut capacity = super::read_memory(memory.as_bytes())?;
    capacity.architecture = daemon_architecture.into();
    capacity.wsl2 = super::is_wsl2_kernel(get("kernel")?);
    super::nvidia::apply_observations(&mut capacity, get("gpu")?, get("processes")?)?;
    capacity.firmware = super::firmware::FirmwareIdentity::from_observations([
        get("product_name")?,
        get("product_family")?,
        get("board_name")?,
        get("model")?,
    ]);
    capacity.disk_free = disk_free;
    Ok(HostObservation {
        engine_id: info.id,
        capacity,
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn push(text: &mut String, name: &str, content: Option<String>) {
        if let Some(content) = content {
            text.push_str(&format!("{MARKER}{name}==\n{content}"));
        }
    }

    /// The collector's output for a host described by `value`. A field that
    /// is absent, or not a string, omits its section. The GPU's `gpu` (its
    /// name), `compute_capability`, `gpu_memory`, and `driver` form the one
    /// row of the `gpu` section, which is omitted when any of them is absent.
    fn output(value: &Value) -> Vec<u8> {
        let field = |name: &str| value.get(name).and_then(Value::as_str).map(str::to_owned);
        let machine = field("architecture");
        let mut info =
            json!({"OSType": "linux", "Architecture": machine, "DockerRootDir": "/var/lib/docker"});
        if let Some(daemon) = field("daemon") {
            info["ID"] = json!(daemon);
        }
        let mut text = String::new();
        push(&mut text, "os", Some("Linux\n".into()));
        push(
            &mut text,
            "kernel",
            Some(field("kernel").unwrap_or_default()),
        );
        push(
            &mut text,
            "machine",
            machine.map(|machine| format!("{machine}\n")),
        );
        push(
            &mut text,
            "context",
            Some("unix:///var/run/docker.sock\n".into()),
        );
        push(&mut text, "docker_host", Some("\n".into()));
        push(&mut text, "info", Some(format!("{info}\n")));
        let disk = value.get("disk_free").and_then(Value::as_u64);
        push(&mut text, "disk", disk.map(|free| format!("{free} 1\n")));
        push(&mut text, "memory", field("memory"));
        let gpu = match ["gpu", "compute_capability", "gpu_memory", "driver"].map(field) {
            [Some(name), Some(compute), Some(memory), Some(driver)] => Some(format!(
                "0, GPU-00000000-0000-0000-0000-000000000000, {name}, {}, {}, {driver}, {}\n",
                compute.trim(),
                memory.trim(),
                field("pci_device_id").unwrap_or_else(|| "N/A".into())
            )),
            _ => None,
        };
        push(&mut text, "gpu", gpu);
        for name in ["product_name", "product_family", "board_name", "model"] {
            push(&mut text, name, Some(field(name).unwrap_or_default()));
        }
        push(&mut text, "processes", field("processes"));
        text.into_bytes()
    }

    fn decode(value: &Value) -> Result<HostObservation, Error> {
        super::decode(&output(value))
    }

    fn spark() -> Value {
        json!({
            "daemon":"remote", "architecture":"aarch64",
            "memory":"MemTotal: 128000000 kB\nMemAvailable: 96000000 kB\nMemFree: 64000000 kB\n",
            "gpu":"NVIDIA GB10", "driver":"580.0", "processes":"", "disk_free":1000000000000_u64,
            "compute_capability":"12.1\n", "gpu_memory":"[N/A], [N/A]\n"
        })
    }

    #[test]
    fn remote_n1x_development_admission_requires_pci_and_wsl_observations() {
        let mut value = spark();
        value["gpu"] = json!("NVIDIA JMJWOA-Generic-GPU");
        value["driver"] = json!("616.99");
        value["kernel"] = json!("6.6.87.2-microsoft-standard-WSL2\n");
        value["pci_device_id"] = json!("0x2E2A10DE");
        let hardware: nemoclaw_runtime::vllm::ServiceHardware =
            serde_json::from_value(json!({"profile":"rtx-spark"})).unwrap();
        let capacity = decode(&value).unwrap().capacity;
        assert_eq!(capacity.gpus[0].pci_device_id, Some(0x2e2a_10de));
        hardware
            .check_compatibility(&capacity)
            .expect("remote evidence must reach admission");
        for (key, invalid) in [
            ("pci_device_id", "N/A"),
            ("pci_device_id", "0x2E2A1002"),
            ("kernel", ""),
            ("kernel", "6.6.87.2"),
            ("kernel", "6.6.87.2-microsoft-standard-WSL2 extra"),
        ] {
            let mut invalid_value = value.clone();
            invalid_value[key] = json!(invalid);
            assert!(
                hardware
                    .check_compatibility(&decode(&invalid_value).unwrap().capacity)
                    .is_err(),
                "{key}={invalid}"
            );
        }
    }

    #[test]
    fn unified_memory_requires_observed_compute_capability_independently_of_vram() {
        let mut value = spark();
        let observation = decode(&value).unwrap();
        assert_eq!(observation.capacity.architecture, "arm64");
        assert_eq!(observation.capacity.compute_capability, 121);
        assert!(observation.capacity.gpu_memory.is_none());
        value["gpu_memory"] = "1024, 512\n".into();
        let observation = decode(&value).unwrap();
        assert_eq!(
            observation.capacity.gpu_memory,
            Some(super::super::GpuMemory {
                total: super::super::GIB,
                free: super::super::GIB / 2,
            })
        );
        value["compute_capability"] = "12.0\n".into();
        let observation = decode(&value).unwrap();
        assert_eq!(observation.capacity.compute_capability, 120);
        for invalid in ["", "[N/A]", "12.10", "12", "12.1\n12.1", "unknown"] {
            value["compute_capability"] = invalid.into();
            assert!(decode(&value).is_err(), "{invalid}");
        }
        value.as_object_mut().unwrap().remove("compute_capability");
        assert!(decode(&value).is_err());
    }

    #[test]
    fn arm64_blackwell_requires_observed_hbm_instead_of_host_ram() {
        let mut value = json!({"daemon":"remote", "architecture":"aarch64", "memory":"MemTotal: 496000000 kB\nMemAvailable: 396000000 kB\nMemFree: 320000000 kB\n", "gpu":"NVIDIA GB300", "driver":"610.0", "processes":"", "disk_free":1000000000000_u64, "gpu_memory":"245760, 204800\n", "compute_capability":"10.3\n"});
        let capacity = decode(&value).unwrap().capacity;
        assert_eq!(capacity.gpu_memory.unwrap().total, 240 * super::super::GIB);
        value["gpu_memory"] = "[N/A], [N/A]\n".into();
        assert!(decode(&value).unwrap().capacity.gpu_memory.is_none());
        for missing in [Value::Null, json!("[N/A], [N/A], 10.3")] {
            value["gpu_memory"] = missing;
            assert!(decode(&value).is_err());
        }
    }

    #[test]
    fn amd64_measurements_require_dedicated_gpu_memory_and_compute_capability() {
        let mut value = json!({"daemon":"remote", "architecture":"x86_64", "memory":"MemTotal: 256000000 kB\nMemAvailable: 196000000 kB\nMemFree: 64000000 kB\n", "gpu":"NVIDIA H100", "driver":"580.0", "processes":"", "disk_free":1000000000000_u64, "compute_capability":"9.0\n"});
        assert!(decode(&value).is_err());
        value["gpu_memory"] = "98304, 90112\n".into();
        let capacity = decode(&value).unwrap().for_engine("remote").unwrap();
        assert_eq!(capacity.architecture, "amd64");
        assert_eq!(capacity.gpu_memory.unwrap().total, 96 * super::super::GIB);
        value["gpu_memory"] = "[N/A], [N/A], 9.0".into();
        assert!(decode(&value).is_err());
    }

    #[test]
    fn remote_measurements_require_complete_host_data_and_matching_daemon() {
        let value = spark();
        assert!(decode(&value).unwrap().for_engine("different").is_err());
        assert!(
            decode(&value)
                .unwrap()
                .for_engine("remote")
                .unwrap()
                .disk_free
                > 0
        );
        for field in [
            "daemon",
            "memory",
            "gpu",
            "driver",
            "disk_free",
            "processes",
            "compute_capability",
            "gpu_memory",
        ] {
            let mut incomplete = value.clone();
            incomplete.as_object_mut().unwrap().remove(field);
            assert!(decode(&incomplete).is_err(), "{field}");
        }
        assert!(super::decode(b"{").is_err());
    }

    #[test]
    fn collection_rejects_other_systems_remote_daemons_and_ambiguous_output() {
        let valid = String::from_utf8(output(&spark())).unwrap();
        assert!(super::decode(valid.as_bytes()).is_ok());
        for changed in [
            valid.replace("os==\nLinux", "os==\nDarwin"),
            valid.replace("machine==\naarch64", "machine==\nx86_64"),
            valid.replace("unix:///var/run/docker.sock", "tcp://10.0.0.8:2375"),
            valid.replace("docker_host==\n\n", "docker_host==\nssh://elsewhere\n"),
            valid.replace("/var/lib/docker", "relative"),
            format!(
                "{valid}{MARKER}gpu==\n0, GPU-1, NVIDIA GB10, 12.1, [N/A], [N/A], 580.0, N/A\n"
            ),
            format!("{valid}{MARKER}unexpected==\n"),
            format!("noise{valid}"),
        ] {
            assert!(super::decode(changed.as_bytes()).is_err(), "{changed}");
        }
    }

    /// Fake `docker` and `nvidia-smi` on PATH beside the real `uname`, `stat`,
    /// and `/proc/meminfo` of this Linux host. Every fake call is logged.
    #[cfg(target_os = "linux")]
    struct FakeHost {
        root: tempfile::TempDir,
    }
    #[cfg(target_os = "linux")]
    impl FakeHost {
        fn new(nvidia_smi: &str) -> Self {
            use std::fs;
            let root = tempfile::tempdir().unwrap();
            let bin = root.path().join("bin");
            let docker_root = root.path().join("docker-root");
            fs::create_dir(&bin).unwrap();
            fs::create_dir(&docker_root).unwrap();
            fs::create_dir_all(root.path().join("proc/sys/kernel")).unwrap();
            fs::write(root.path().join("proc/sys/kernel/osrelease"), "6.6.0\n").unwrap();
            let firmware = root.path().join("sys/class/dmi/id");
            fs::create_dir_all(&firmware).unwrap();
            for (name, value) in [
                ("product_name", "NVIDIA_DGX_Spark\n"),
                ("product_family", "DGX Spark\n"),
                ("board_name", "P4242\n"),
            ] {
                fs::write(firmware.join(name), value).unwrap();
            }
            let info = json!({"ID": "fixture", "OSType": "linux",
                "Architecture": std::env::consts::ARCH, "DockerRootDir": docker_root});
            let fakes = [
                (
                    "docker",
                    format!(
                        "case \"$1 $2\" in\n'context inspect') echo unix:///var/run/docker.sock ;;\n'info --format') if [ \"$3\" = '{{{{json .}}}}' ]; then echo '{info}'; else echo '{root}'; fi ;;\n*) exit 2 ;;\nesac\n",
                        root = docker_root.display()
                    ),
                ),
                ("nvidia-smi", nvidia_smi.into()),
            ];
            for (name, body) in fakes {
                crate::executable::write_executable(
                    &bin.join(name),
                    format!(
                        "#!/bin/sh\nprintf '%s\\n' \"{name} $*\" >> '{}'\n{body}",
                        root.path().join("calls").display()
                    ),
                );
            }
            Self { root }
        }
        /// Run a command line as the SSH host's login shell would.
        fn run(&self, command: &str) -> std::process::Output {
            // Read fixture firmware while keeping the collector's shell commands unchanged.
            let command = command
                .replace(
                    "/sys/class/",
                    &format!("{}/sys/class/", self.root.path().display()),
                )
                .replace(
                    "/sys/firmware/",
                    &format!("{}/sys/firmware/", self.root.path().display()),
                )
                .replace(
                    "/proc/sys/kernel/osrelease",
                    &format!("{}/proc/sys/kernel/osrelease", self.root.path().display()),
                );
            let bin = self.root.path().join("bin");
            let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
            std::fs::remove_file(self.root.path().join("calls")).ok();
            std::process::Command::new("sh")
                .args(["-c", &command])
                .env("PATH", path)
                .env_remove("DOCKER_HOST")
                .output()
                .unwrap()
        }
        fn calls(&self) -> String {
            std::fs::read_to_string(self.root.path().join("calls")).unwrap()
        }
    }

    /// Run the shipped script with fake `docker` and `nvidia-smi` on PATH, and
    /// the real `uname`, `stat`, and `/proc/meminfo` of this Linux host.
    #[cfg(target_os = "linux")]
    #[test]
    fn collector_script_queries_compute_and_memory_and_parses_on_linux() {
        let host = FakeHost::new(&crate::hardware::fake_nvidia_smi(&[
            "0, GPU-00000000-0000-0000-0000-000000000000, NVIDIA GB10, 12.1, [N/A], [N/A], 580.0, N/A",
        ]));
        let result = host.run(&remote_command(None));
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        let observation = super::decode(&result.stdout).unwrap();
        assert_eq!(observation.engine_id, "fixture");
        assert_eq!(observation.capacity.compute_capability, 121);
        assert!(observation.capacity.gpu_memory.is_none());
        assert!(observation.capacity.total > 0 && observation.capacity.disk_free > 0);
        let calls = host.calls();
        for query in [
            super::super::nvidia::GPU_QUERY,
            super::super::nvidia::PROCESS_QUERY,
        ] {
            assert!(
                calls.contains(&format!("nvidia-smi {query} --format=csv,noheader,nounits")),
                "{calls}"
            );
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn collector_script_reads_pci_and_kernel_facts_from_the_execution_host() {
        let host = FakeHost::new(&crate::hardware::fake_nvidia_smi(&[
            "0, GPU-development, NVIDIA JMJWOA-Generic-GPU, 12.1, [N/A], [N/A], 616.99, 0x2E2A10DE",
        ]));
        std::fs::write(
            host.root.path().join("proc/sys/kernel/osrelease"),
            "6.6.87.2-microsoft-standard-WSL2\n",
        )
        .unwrap();
        let result = host.run(&remote_command(None));
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        let capacity = super::decode(&result.stdout).unwrap().capacity;
        assert!(capacity.wsl2);
        assert_eq!(capacity.gpus[0].pci_device_id, Some(0x2e2a_10de));
        std::fs::write(host.root.path().join("proc/sys/kernel/osrelease"), "").unwrap();
        let result = host.run(&remote_command(None));
        assert!(result.status.success());
        assert!(!super::decode(&result.stdout).unwrap().capacity.wsl2);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn collector_script_reads_remote_firmware_for_a_placeholder_gpu() {
        let host = FakeHost::new(&crate::hardware::fake_nvidia_smi(&[
            "0, GPU-00000000-0000-0000-0000-000000000000, NVIDIA JMJWOA-Generic-GPU, 12.1, [N/A], [N/A], 580.142, N/A",
        ]));
        let result = host.run(&remote_command(Some("0")));
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        let capacity = super::decode(&result.stdout).unwrap().capacity;
        assert_eq!(
            capacity.firmware,
            super::super::firmware::FirmwareIdentity::DgxSpark
        );
        assert!(capacity.matches_gpu_name(&capacity.gpus[0], "NVIDIA GB10"));
    }

    /// A named GPU limits every `nvidia-smi` query to that GPU. Without one,
    /// the collector reads every GPU, and managed inference refuses two.
    #[cfg(target_os = "linux")]
    #[test]
    fn the_collector_reads_only_a_named_gpu_and_every_gpu_without_one() {
        let host = FakeHost::new(&crate::hardware::fake_nvidia_smi(
            &crate::hardware::TWO_GPUS,
        ));
        for (gpu, name, compute, total_mib) in [
            ("1", "NVIDIA L4", 89, 23034),
            (
                "GPU-00000000-0000-0000-0000-000000000000",
                "NVIDIA H100 80GB HBM3",
                90,
                81559,
            ),
        ] {
            let result = host.run(&remote_command(Some(gpu)));
            assert!(result.status.success(), "{gpu}");
            let capacity = super::decode(&result.stdout).unwrap().capacity;
            assert_eq!(capacity.gpu, name);
            assert_eq!(capacity.compute_capability, compute);
            assert_eq!(capacity.gpu_memory.unwrap().total, total_mib << 20);
            assert_eq!(capacity.gpus.len(), 1);
            let calls = host.calls();
            let queries: Vec<_> = calls
                .lines()
                .filter(|line| line.starts_with("nvidia-smi "))
                .collect();
            assert_eq!(queries.len(), 2, "{calls}");
            for query in queries {
                assert!(query.ends_with(&format!(" --id={gpu}")), "{query}");
            }
        }
        // A GPU the host doesn't have stops collection instead of reading every GPU.
        assert!(!host.run(&remote_command(Some("5"))).status.success());
        let result = host.run(&remote_command(None));
        assert!(result.status.success());
        let capacity = super::decode(&result.stdout).unwrap().capacity;
        let gpus: Vec<_> = capacity
            .gpus
            .iter()
            .map(|gpu| (gpu.index, gpu.uuid.as_str(), gpu.name.as_str()))
            .collect();
        assert_eq!(
            gpus,
            [
                (
                    0,
                    "GPU-00000000-0000-0000-0000-000000000000",
                    "NVIDIA H100 80GB HBM3"
                ),
                (1, "GPU-11111111-1111-1111-1111-111111111111", "NVIDIA L4"),
            ]
        );
        assert!(capacity.gpu.is_empty() && capacity.gpu_memory.is_none());
        let error = capacity.require_one_gpu().unwrap_err().to_string();
        assert!(error.contains("exactly one observable GPU"), "{error}");
        assert!(!host.calls().contains("--id"));
    }

    /// Eight GPUs: seven H200 NVL and, at index 3, a different GPU whose
    /// framebuffer counters read `[N/A]`. The collector reads them whole and
    /// one at a time.
    #[cfg(target_os = "linux")]
    #[test]
    fn the_collector_reads_eight_gpus_with_their_own_names_and_memory() {
        let rows: Vec<String> = (0..8)
            .map(|index| {
                let gpu = if index == 3 {
                    "NVIDIA GB10, 12.1, [N/A], [N/A]"
                } else {
                    "NVIDIA H200 NVL, 9.0, 143771, 143000"
                };
                format!(
                    "{index}, GPU-{index}0000000-0000-0000-0000-000000000000, {gpu}, 580.65, N/A"
                )
            })
            .collect();
        let host = FakeHost::new(&crate::hardware::fake_nvidia_smi(&rows));
        let result = host.run(&remote_command(None));
        assert!(result.status.success());
        let capacity = super::decode(&result.stdout).unwrap().capacity;
        assert_eq!(capacity.gpus.len(), 8);
        assert!(capacity.require_one_gpu().is_err());
        let other = &capacity.gpus[3];
        assert_eq!(
            (other.index, other.compute_capability, &other.memory),
            (3, 121, &None)
        );
        assert_eq!(other.name, "NVIDIA GB10");
        for gpu in capacity.gpus.iter().filter(|gpu| gpu.index != 3) {
            assert_eq!(gpu.name, "NVIDIA H200 NVL");
            assert_eq!(gpu.memory.as_ref().unwrap().total, 143771 << 20);
        }
        for id in ["7", "GPU-70000000-0000-0000-0000-000000000000"] {
            let result = host.run(&remote_command(Some(id)));
            assert!(result.status.success(), "{id}");
            let capacity = super::decode(&result.stdout).unwrap().capacity;
            capacity.require_one_gpu().unwrap();
            assert_eq!(capacity.gpus[0].index, 7);
            assert_eq!(capacity.gpu, "NVIDIA H200 NVL");
            assert_eq!(capacity.gpu_memory.unwrap().free, 143000 << 20);
        }
    }
}

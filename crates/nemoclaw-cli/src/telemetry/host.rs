// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! The record's host fields: `os`, `arch`, `hostContext`, `deploymentSource`,
//! `cloud`, and `hardware`. A value is sent as read (see [`as_read`]), except
//! where NemoClaw can tell more than the raw value says: an NVIDIA machine, an
//! RTX Spark GPU, Azure (whose firmware vendor a local Hyper-V VM shares), and
//! Oracle Cloud (named only by its asset tag). A firmware value holding a
//! control character is not read at all.

use super::record::{HostContext, as_read};
use nemoclaw_runtime::hardware::firmware::{self, FirmwareIdentity};
use std::path::{Path, PathBuf};

/// The marker a machine image sets to name the NVIDIA platform it belongs to.
/// One word, such as `brev`, on one line.
pub const DEPLOYMENT_SOURCE_MARKER: &str = "/etc/nemoclaw/deployment-source";

/// RTX Spark (N1X) GPU device IDs: the documented ones and the prototypes in
/// Classic's `bin/lib/n1x-pci-policy.json`.
const RTX_SPARK_PCI_DEVICES: [&str; 5] = ["0x2e02", "0x2e03", "0x2e06", "0x2e13", "0x2e2a"];

/// The host fields of one record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Host {
    pub os: String,
    pub arch: String,
    pub host_context: HostContext,
    pub deployment_source: String,
    pub cloud: String,
    pub hardware: String,
}

/// The host fields of this machine.
pub fn detect() -> Host {
    detect_in(Path::new("/"), std::env::consts::OS, std::env::consts::ARCH)
}

/// The host fields read under `root`, so tests can point it at a fixture tree.
fn detect_in(root: &Path, os: &str, arch: &str) -> Host {
    let probe = Probe(root);
    let linux = os == "linux";
    Host {
        os: as_read(os).unwrap_or_else(|| "unknown".into()),
        // `arm64`, as 5.x sent it, keeps the two versions comparable.
        arch: match arch {
            "aarch64" => "arm64".into(),
            arch => as_read(arch).unwrap_or_else(|| "unknown".into()),
        },
        host_context: if linux {
            probe.host_context()
        } else {
            HostContext::Native
        },
        deployment_source: probe.deployment_source(),
        cloud: if linux {
            probe.cloud()
        } else {
            "unknown".into()
        },
        hardware: match os {
            "linux" => probe.hardware(),
            "macos" => "mac".into(),
            _ => "unknown".into(),
        },
    }
}

struct Probe<'a>(&'a Path);

impl Probe<'_> {
    fn path(&self, absolute: &str) -> PathBuf {
        self.0.join(absolute.trim_start_matches('/'))
    }

    fn value(&self, absolute: &str) -> Option<String> {
        firmware::read_value(&self.path(absolute))
    }

    /// A value as read, or `None` when the file is missing, empty or unreadable.
    fn read(&self, absolute: &str) -> Option<String> {
        self.value(absolute).as_deref().and_then(as_read)
    }

    /// WSL kernels carry `microsoft` in their release string.
    fn host_context(&self) -> HostContext {
        match self.value("/proc/sys/kernel/osrelease") {
            Some(release) if release.to_ascii_lowercase().contains("microsoft") => HostContext::Wsl,
            Some(_) => HostContext::Native,
            None => HostContext::Unknown,
        }
    }

    /// The image marker as read; no marker is `none`.
    fn deployment_source(&self) -> String {
        self.read(DEPLOYMENT_SOURCE_MARKER)
            .unwrap_or_else(|| "none".into())
    }

    /// The DMI system vendor as read, with three clouds named: Google, Amazon,
    /// and Azure, which alone of the Microsoft vendors sets its chassis asset
    /// tag. Oracle Cloud is named by its asset tag.
    fn cloud(&self) -> String {
        let Some(vendor) = self.value("/sys/class/dmi/id/sys_vendor") else {
            return "unknown".into();
        };
        let tag = self
            .value("/sys/class/dmi/id/chassis_asset_tag")
            .unwrap_or_default();
        match vendor.as_str() {
            "Google" => "gcp".into(),
            "Amazon EC2" => "aws".into(),
            "Microsoft Corporation" if tag == "7783-7084-3265-9085-8269-3286-77" => "azure".into(),
            _ if tag == "OracleCloud.com" => "oracle".into(),
            vendor => as_read(vendor).unwrap_or_else(|| "unknown".into()),
        }
    }

    /// An NVIDIA machine by its firmware product strings, as Classic's
    /// `detectNvidiaPlatform` reads them; then an NVIDIA GPU on PCI; then the
    /// DMI product name as read.
    fn hardware(&self) -> String {
        match FirmwareIdentity::read(self.0) {
            FirmwareIdentity::DgxSpark => "dgx-spark".into(),
            FirmwareIdentity::DgxStation => "dgx-station".into(),
            FirmwareIdentity::Jetson => "jetson".into(),
            FirmwareIdentity::Conflict => "other".into(),
            _ => self
                .pci_gpu()
                .map(str::to_string)
                .or_else(|| self.read("/sys/class/dmi/id/product_name"))
                .unwrap_or_else(|| "unknown".into()),
        }
    }

    /// An NVIDIA display device: an RTX Spark GPU by its ID, else any NVIDIA GPU.
    fn pci_gpu(&self) -> Option<&'static str> {
        let devices = std::fs::read_dir(self.path("/sys/bus/pci/devices")).ok()?;
        let mut found = None;
        for entry in devices.take(256).flatten() {
            let field = |name: &str| firmware::read_value(&entry.path().join(name));
            let display = field("class").is_some_and(|class| class.starts_with("0x03"));
            if field("vendor").as_deref() != Some("0x10de") || !display {
                continue;
            }
            if field("device").is_some_and(|id| RTX_SPARK_PCI_DEVICES.contains(&id.as_str())) {
                return Some("rtx-spark");
            }
            found = Some("nvidia-gpu");
        }
        found
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fixture root holding `files` at their absolute paths.
    fn fixture(files: &[(&str, &str)]) -> tempfile::TempDir {
        let root = tempfile::tempdir().unwrap();
        for (path, contents) in files {
            let path = root.path().join(path.trim_start_matches('/'));
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, contents).unwrap();
        }
        root
    }

    fn linux(files: &[(&str, &str)]) -> Host {
        detect_in(fixture(files).path(), "linux", "aarch64")
    }

    const PRODUCT: &str = "/sys/class/dmi/id/product_name";
    const VENDOR: &str = "/sys/class/dmi/id/sys_vendor";

    #[test]
    fn os_and_arch_are_sent_as_the_platform_names_them() {
        let root = fixture(&[]);
        for os in ["linux", "macos", "windows", "freebsd"] {
            assert_eq!(detect_in(root.path(), os, "x86_64").os, os);
        }
        for (arch, sent) in [
            ("x86_64", "x86_64"),
            ("aarch64", "arm64"),
            ("riscv64", "riscv64"),
        ] {
            assert_eq!(detect_in(root.path(), "linux", arch).arch, sent);
        }
    }

    #[test]
    fn host_context_reads_the_kernel_release() {
        let release = "/proc/sys/kernel/osrelease";
        assert_eq!(
            linux(&[(release, "6.6.87.2-microsoft-standard-WSL2\n")]).host_context,
            HostContext::Wsl
        );
        assert_eq!(
            linux(&[(release, "6.8.0-1015-nvidia\n")]).host_context,
            HostContext::Native
        );
        assert_eq!(linux(&[]).host_context, HostContext::Unknown);
        assert_eq!(
            linux(&[(release, "6.8\u{1b}[0m")]).host_context,
            HostContext::Unknown
        );
        let mac = detect_in(fixture(&[]).path(), "macos", "aarch64");
        assert_eq!(mac.host_context, HostContext::Native);
    }

    #[test]
    fn the_deployment_source_marker_is_sent_as_read() {
        for (marker, sent) in [
            (Some("brev\n"), "brev"),
            (Some("colossus\n"), "colossus"),
            (Some("Lepton\n"), "lepton"),
            (None, "none"),
            (Some(""), "none"),
            (Some("  \n"), "none"),
        ] {
            let files: Vec<_> = marker
                .map(|text| (DEPLOYMENT_SOURCE_MARKER, text))
                .into_iter()
                .collect();
            assert_eq!(linux(&files).deployment_source, sent, "{marker:?}");
        }
        let long = linux(&[(DEPLOYMENT_SOURCE_MARKER, &"b".repeat(200))]);
        assert_eq!(long.deployment_source, "b".repeat(128));
    }

    #[test]
    fn the_cloud_is_named_or_its_vendor_sent_as_read() {
        let tag = "/sys/class/dmi/id/chassis_asset_tag";
        for (files, sent) in [
            (vec![(VENDOR, "Google\n")], "gcp"),
            (vec![(VENDOR, "Amazon EC2\n")], "aws"),
            (
                vec![
                    (VENDOR, "Microsoft Corporation\n"),
                    (tag, "7783-7084-3265-9085-8269-3286-77\n"),
                ],
                "azure",
            ),
            (
                vec![(VENDOR, "Microsoft Corporation\n")],
                "microsoft corporation",
            ),
            (
                vec![(VENDOR, "QEMU\n"), (tag, "OracleCloud.com\n")],
                "oracle",
            ),
            (vec![(VENDOR, "DigitalOcean\n")], "digitalocean"),
            (vec![(VENDOR, "Dell Inc.\n")], "dell inc."),
            (vec![], "unknown"),
        ] {
            assert_eq!(linux(&files).cloud, sent, "{files:?}");
        }
        assert_eq!(
            detect_in(fixture(&[]).path(), "macos", "aarch64").cloud,
            "unknown"
        );
    }

    #[test]
    fn nvidia_hardware_is_named_and_other_products_sent_as_read() {
        let gpu = |device: &'static str| -> Vec<(&'static str, &'static str)> {
            vec![
                ("/sys/bus/pci/devices/gpu0/vendor", "0x10de\n"),
                ("/sys/bus/pci/devices/gpu0/class", "0x030200\n"),
                ("/sys/bus/pci/devices/gpu0/device", device),
                (PRODUCT, "PowerEdge R760xa\n"),
            ]
        };
        for (files, sent) in [
            (vec![(PRODUCT, "NVIDIA DGX Spark\n")], "dgx-spark"),
            (vec![(PRODUCT, "NVIDIA DGX Station GB300\n")], "dgx-station"),
            (vec![(PRODUCT, "P3830\n")], "dgx-station"),
            (
                vec![(
                    "/sys/firmware/devicetree/base/model",
                    "NVIDIA Jetson AGX Orin Developer Kit\0",
                )],
                "jetson",
            ),
            (gpu("0x2e06\n"), "rtx-spark"),
            (gpu("0x2330\n"), "nvidia-gpu"),
            (vec![(PRODUCT, "PowerEdge R760xa\n")], "poweredge r760xa"),
            (
                vec![
                    (PRODUCT, "NVIDIA DGX Spark\n"),
                    ("/sys/class/dmi/id/board_name", "Jetson\n"),
                ],
                "other",
            ),
            (vec![], "unknown"),
        ] {
            assert_eq!(linux(&files).hardware, sent, "{files:?}");
        }
        let root = fixture(&[]);
        assert_eq!(detect_in(root.path(), "macos", "aarch64").hardware, "mac");
        assert_eq!(
            detect_in(root.path(), "windows", "x86_64").hardware,
            "unknown"
        );
    }

    #[test]
    fn a_firmware_value_with_control_characters_is_not_read() {
        let odd = "/home/alice/\u{7}weird value";
        let host = linux(&[
            (PRODUCT, odd),
            (VENDOR, odd),
            (DEPLOYMENT_SOURCE_MARKER, odd),
            ("/proc/sys/kernel/osrelease", odd),
        ]);
        assert_eq!(
            host,
            Host {
                os: "linux".into(),
                arch: "arm64".into(),
                host_context: HostContext::Unknown,
                deployment_source: "none".into(),
                cloud: "unknown".into(),
                hardware: "unknown".into(),
            }
        );
    }
}

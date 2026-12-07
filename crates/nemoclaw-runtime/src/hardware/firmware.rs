// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Firmware product classification shared by hardware admission and telemetry.
//! Adapted from Classic's firmware classifier through v1 telemetry at
//! 1a0d41765dfa1c680d5f37e6100864b76766c3ec; collection also runs on SSH hosts.

use std::{io::Read, path::Path};

/// Firmware files read on the execution host, including inside runtime containers.
pub const PATHS: [&str; 4] = [
    "/sys/class/dmi/id/product_name",
    "/sys/class/dmi/id/product_family",
    "/sys/class/dmi/id/board_name",
    "/sys/firmware/devicetree/base/model",
];

/// Conflicting recognized products never qualify a host for admission.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum FirmwareIdentity {
    #[default]
    Unknown,
    Other,
    Conflict,
    DgxSpark,
    DgxStation,
    Jetson,
}

impl FirmwareIdentity {
    /// Decode the four bounded reads collected on an SSH execution host.
    pub fn from_observations(values: [&str; 4]) -> Self {
        let products: Vec<_> = PATHS
            .into_iter()
            .zip(values)
            .filter_map(|(path, value)| parse_value(Path::new(path), value.as_bytes().to_vec()))
            .collect();
        Self::classify(products.iter().map(String::as_str))
    }

    pub fn read(root: &Path) -> Self {
        let products: Vec<_> = PATHS
            .iter()
            .filter_map(|path| read_value(&root.join(path.trim_start_matches('/'))))
            .collect();
        Self::classify(products.iter().map(String::as_str))
    }

    /// Classify bounded product values; unknown strings do not override a match.
    fn classify<'a>(products: impl IntoIterator<Item = &'a str>) -> Self {
        let mut found = Self::Unknown;
        for product in products {
            let class = product_class(product);
            if class == Self::Other {
                if found == Self::Unknown {
                    found = Self::Other;
                }
            } else if matches!(found, Self::Unknown | Self::Other) {
                found = class;
            } else if found != class {
                return Self::Conflict;
            }
        }
        found
    }
}

/// A short UTF-8 value without controls. Devicetree ends in NUL, DMI in newline.
/// Also used for telemetry markers and PCI sysfs fields.
pub fn read_value(path: &Path) -> Option<String> {
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| file.take(258).read_to_end(&mut bytes))
        .ok()?;
    parse_value(path, bytes)
}

fn parse_value(path: &Path, mut bytes: Vec<u8>) -> Option<String> {
    let devicetree = path
        .components()
        .any(|part| part.as_os_str() == "devicetree");
    if bytes.last() == Some(if devicetree { &0 } else { &b'\n' }) {
        bytes.pop();
    }
    let text = String::from_utf8(bytes).ok()?;
    if text.len() > 256 || text.chars().any(char::is_control) {
        return None;
    }
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_string())
}

fn product_class(product: &str) -> FirmwareIdentity {
    let has = |pattern: &str| {
        regex::Regex::new(&format!("(?i){pattern}")).is_ok_and(|regex| regex.is_match(product))
    };
    let gap = r"[\t\n\x0B\x0C\r _-]+";
    if has(&format!("DGX{gap}Spark")) {
        FirmwareIdentity::DgxSpark
    } else if has(&format!(
        "Station{gap}(DGX{gap})?GB300|GB300{gap}(DGX{gap})?Station"
    )) || has(r"(^|[^A-Za-z0-9])P3830($|[^A-Za-z0-9])")
        || has(&format!("DGX{gap}Station"))
    {
        FirmwareIdentity::DgxStation
    } else if has("Jetson|Tegra|Thor|Orin|Xavier") {
        FirmwareIdentity::Jetson
    } else {
        FirmwareIdentity::Other
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_and_remote_firmware_reads_agree_and_reject_conflicts_or_invalid_values() {
        let oversized = format!("NVIDIA_DGX_Spark{}", " ".repeat(256));
        for (values, expected) in [
            (["", "", "", ""], FirmwareIdentity::Unknown),
            (
                ["NVIDIA_DGX_Spark\n", "DGX Spark\n", "P4242\n", ""],
                FirmwareIdentity::DgxSpark,
            ),
            (["", "DGX-Spark\n", "", ""], FirmwareIdentity::DgxSpark),
            (
                ["", "", "", "NVIDIA DGX Spark\0"],
                FirmwareIdentity::DgxSpark,
            ),
            (
                ["DGX Spark\n", "", "P3830\n", ""],
                FirmwareIdentity::Conflict,
            ),
            (
                ["DGX Spark\n", "", "", "Jetson\0"],
                FirmwareIdentity::Conflict,
            ),
            (["DGX Station\n", "", "", ""], FirmwareIdentity::DgxStation),
            (["PowerEdge R760xa\n", "", "", ""], FirmwareIdentity::Other),
            ([oversized.as_str(), "", "", ""], FirmwareIdentity::Unknown),
            (
                ["NVIDIA_DGX_Spark\0", "", "", ""],
                FirmwareIdentity::Unknown,
            ),
            (
                ["NVIDIA_DGX_Spark\n\n", "", "", ""],
                FirmwareIdentity::Unknown,
            ),
            (
                ["NVIDIA_DGX_Spark\u{7}", "", "", ""],
                FirmwareIdentity::Unknown,
            ),
        ] {
            let root = tempfile::tempdir().unwrap();
            for (path, value) in PATHS.into_iter().zip(values) {
                if !value.is_empty() {
                    let path = root.path().join(path.trim_start_matches('/'));
                    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                    std::fs::write(path, value).unwrap();
                }
            }
            assert_eq!(FirmwareIdentity::read(root.path()), expected, "{values:?}");
            assert_eq!(
                FirmwareIdentity::from_observations(values),
                expected,
                "{values:?}"
            );
        }
    }
}

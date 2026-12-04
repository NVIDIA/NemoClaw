// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Fresh inputs for the Docker live tests: deployment UUIDs, unused
//! loopback ports and private subnets, and owned gateway documents.

/// Read Docker observations without deleting objects. Failed reads stay unknown.
pub fn docker_lines(command: &mut std::process::Command) -> Option<Vec<String>> {
    let output = command
        .stderr(std::process::Stdio::inherit())
        .output()
        .ok()?;
    output.status.success().then(|| {
        String::from_utf8_lossy(&output.stdout)
            .lines()
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
            .collect()
    })
}

/// Labels a deployment's Docker objects with its UID.
pub const UID_LABEL: &str = "nemoclaw.nvidia.com/uid";

/// OpenShell's Docker driver labels each sandbox's containers and volumes
/// with its `sandbox_label`, which NemoClaw sets to the gateway's name.
pub const SANDBOX_NAMESPACE_LABEL: &str = "openshell.ai/sandbox-namespace";

/// Object kinds in removal order, with their listing and forced removal:
/// Docker refuses to remove a volume or network that a container still uses.
pub const KINDS: [(&str, &[&str], &[&str]); 3] = [
    (
        "container",
        &["container", "ls", "--all", "--quiet", "--filter"],
        &["container", "rm", "--force"],
    ),
    (
        "volume",
        &["volume", "ls", "--quiet", "--filter"],
        &["volume", "rm"],
    ),
    (
        "network",
        &["network", "ls", "--quiet", "--filter"],
        &["network", "rm"],
    ),
];

/// Remove what each filter selects, running containers included, and name
/// what remains or cannot be listed.
pub fn remove_forced(docker: impl Fn() -> std::process::Command, filters: &[&str]) -> Vec<String> {
    let list = |args: &[&str], filter: &str| docker_lines(docker().args(args).arg(filter));
    for (_, ls, rm) in KINDS {
        for filter in filters {
            for id in list(ls, filter).unwrap_or_default() {
                let _ = docker()
                    .args(rm)
                    .arg(&id)
                    .stdout(std::process::Stdio::null())
                    .status();
            }
        }
    }
    let mut problems = Vec::new();
    for (kind, ls, _) in KINDS {
        for filter in filters {
            match list(ls, filter) {
                Some(ids) => problems.extend(
                    ids.into_iter()
                        .map(|id| format!("{kind} {id} remains after removal")),
                ),
                None => problems.push(format!("cannot list {kind}s with {filter}")),
            }
        }
    }
    problems
}

/// Remove one completed test deployment's retained objects without forcing containers.
pub fn remove_retained(
    docker: impl Fn() -> std::process::Command,
    uid: &str,
) -> Result<(), String> {
    let filter = format!("label={UID_LABEL}={uid}");
    for kind in ["container", "volume", "network"] {
        let mut list = docker();
        list.args([kind, "ls", "--quiet"]);
        if kind == "container" {
            list.arg("--all");
        }
        list.args(["--filter", &filter]);
        let ids = docker_lines(&mut list).ok_or_else(|| format!("cannot list {kind}s"))?;
        for id in ids {
            let removed = docker()
                .args([kind, "rm", &id])
                .status()
                .map_err(|error| error.to_string())?;
            if !removed.success() {
                return Err(format!("cannot remove {kind} {id}"));
            }
        }
    }
    Ok(())
}

/// A random version 4 UUID, as deployment metadata requires.
pub fn uuid() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| "cannot generate a deployment UUID")?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = crate::hex(&bytes);
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    ))
}

/// The first `172.30.N.0/24` from 200 up that neither Docker nor this run uses.
pub fn free_subnet(used: &[String], taken: &[String]) -> Result<String, String> {
    let occupied: Vec<ipnet::IpNet> = used
        .iter()
        .chain(taken)
        .map(|subnet| {
            subnet
                .parse()
                .map_err(|_| format!("invalid Docker subnet: {subnet}"))
        })
        .collect::<Result<_, _>>()?;
    (200..=254)
        .map(|third| {
            format!("172.30.{third}.0/24")
                .parse::<ipnet::IpNet>()
                .unwrap()
        })
        .find(|subnet| {
            !occupied
                .iter()
                .any(|network| network.contains(subnet) || subnet.contains(network))
        })
        .map(|subnet| subnet.to_string())
        .ok_or_else(|| "no free 172.30.200-254.0/24 subnet for a test gateway".into())
}

/// An unused loopback port. Another process could take it before the gateway
/// binds; the gateway then fails to start rather than sharing the port.
pub fn free_port() -> Result<u16, String> {
    std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|listener| listener.local_addr())
        .map(|address| address.port())
        .map_err(|_| "cannot find a free loopback port".into())
}

/// An HCL E2E case's template bound to one run: each placeholder, a value the
/// checked-in case holds, replaced everywhere by this run's value.
pub fn bind_case(template: &str, values: &[(&str, &str)]) -> Result<String, String> {
    values
        .iter()
        .try_fold(template.to_owned(), |bound, (placeholder, value)| {
            bound
                .contains(placeholder)
                .then(|| bound.replace(placeholder, value))
                .ok_or_else(|| format!("the case template has no {placeholder}"))
        })
}

pub struct GatewayInputs<'a> {
    pub name: &'a str,
    pub uid: &'a str,
    pub port: u16,
    pub subnet: &'a str,
    pub image: &'a str,
    pub harness: &'a str,
    /// Native harness settings, when the test needs them.
    pub settings: Option<&'a serde_json::Map<String, serde_json::Value>>,
}

/// A managed Docker gateway deployment with external inference and no
/// services, as the gateway live tests require. Nothing requests inference.
pub fn gateway_document(inputs: &GatewayInputs<'_>) -> String {
    let GatewayInputs {
        name,
        uid,
        port,
        subnet,
        image,
        harness,
        settings,
    } = inputs;
    // JSON is a YAML flow mapping, so serializing cannot produce malformed YAML.
    let settings = settings
        .map(|settings| {
            format!(
                "\n        settings: {}",
                serde_json::Value::Object(settings.clone())
            )
        })
        .unwrap_or_default();
    format!(
        "apiVersion: nemoclaw.nvidia.com/v1alpha1
kind: NemoClawConfig
metadata:
  name: {name}
  uid: {uid}
spec:
  gateway:
    management: managed
    target:
      docker:
        engine: unix:///var/run/docker.sock
        port: {port}
        networkCIDR: {subnet}
  inferenceProviders:
    hosted:
      provider: openai
      endpoint: https://inference.example.test/v1
  sandboxes:
    assistant:
      image:
        ref: {image}
      network:
        tier: isolated
      harness:
        kind: {harness}{settings}
      agent:
        name: main
        inference:
          routes:
            - name: primary
              providerRef: hosted
              overrides:
                model: fixture-model
"
    )
}

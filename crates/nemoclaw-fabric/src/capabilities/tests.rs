// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use super::{ImageMetadata, Support, assess_image_platform};
use crate::catalog::{FabricAdapter, FabricCatalog};
use serde_json::json;

fn catalog() -> FabricCatalog {
    FabricCatalog {
        schema_version: 2,
        fabric_revision: FabricCatalog::bundled().fabric_revision,
        source_sha256: "b".repeat(64),
        targets: Vec::new(),
        adapters: vec![FabricAdapter {
            provenance: json!([{"source":"explicit_local","path":"/image/fixture.fabric-adapter.json","root":"/image"}]),
            descriptor: json!({"contract_version":"fabric.adapter/v1alpha2","adapter_id":"org.fixture.new-adapter","adapter_kind":"python","runner":{"module":"never_imported"},
            "settings_schema":{"type":"object","required":["mode"],"properties":{"mode":{"enum":["simple","advanced"]},"budget":{"type":"integer","minimum":1,"maximum":8}},"if":{"properties":{"mode":{"const":"advanced"}}},"then":{"required":["budget"]}},
            "model_schema":{"type":"object","properties":{"provider":{"const":"openai"},"model":{"pattern":"^fixture-"}},"required":["provider","model"]},
            "config":{"accepts":["models"]}}),
        }],
        runtime_files: Default::default(),
        runtime: None,
    }
}
fn config() -> serde_json::Value {
    json!({"schema_version":"fabric.agent/v1alpha1","metadata":{"name":"agent"},"harness":{"adapter_id":"org.fixture.new-adapter","settings":{"mode":"advanced","budget":4}},"runtime":{},"models":{"default":{"provider":"openai","model":"fixture-model"}}})
}

/// An image without the selected harness can never run it, so the image is
/// unsupported for the configuration rather than unverified.
#[test]
fn an_image_without_the_selected_adapter_is_unsupported_on_the_adapter_id() {
    use super::{FabricRequirements, Support, assess_fabric};
    let mut configuration = config();
    configuration["harness"]["adapter_id"] = "org.fixture.absent-adapter".into();
    let report = assess_fabric(
        &catalog(),
        &FabricRequirements {
            configuration,
            filesystem_read: None,
            provenance: Default::default(),
        },
    );
    assert_eq!(report.status, Support::Unsupported);
    assert!(
        report
            .checks
            .iter()
            .any(|check| check.status == Support::Unsupported
                && check.reason.starts_with("harness.adapter_id:")),
        "{:?}",
        report.checks
    );
}

#[test]
fn a_different_fabric_revision_is_left_to_fabric() {
    // The image's own Fabric reports an incompatible runtime when the agent
    // starts; NemoClaw doesn't compare revisions.
    use super::{FabricRequirements, Support, assess_fabric};
    let mut catalog = catalog();
    catalog.fabric_revision = "0".repeat(40);
    let report = assess_fabric(
        &catalog,
        &FabricRequirements {
            configuration: config(),
            filesystem_read: None,
            provenance: Default::default(),
        },
    );
    assert_eq!(report.status, Support::Supported, "{report:?}");
    assert!(
        report
            .checks
            .iter()
            .all(|check| check.requirement != "fabric_contract")
    );
}

#[test]
fn explicit_filesystem_policy_must_allow_the_image_runtime_directory() {
    use super::{CapabilityCheck, FabricRequirements, Support, assess_fabric};
    let mut catalog = catalog();
    catalog
        .runtime_files
        .insert("org.fixture.new-adapter".into(), vec!["/opt/hermes".into()]);
    let grants = |grants: Vec<&str>| FabricRequirements {
        configuration: config(),
        filesystem_read: Some(grants.into_iter().map(str::to_owned).collect()),
        provenance: Default::default(),
    };
    let report = assess_fabric(
        &catalog,
        &grants(vec!["/usr", "/opt/fabric", "/opt/nemoclaw"]),
    );
    assert_eq!(report.status, Support::Unsupported);
    assert!(report.checks.contains(&CapabilityCheck {
        requirement: "deployment_filesystem_grant".into(),
        status: Support::Unsupported,
        reason: "explicit filesystem policy must grant read access to /opt/hermes".into(),
    }));
    assert_eq!(
        assess_fabric(&catalog, &grants(vec!["/opt/hermes/web"])).status,
        Support::Unsupported
    );
    assert_eq!(
        assess_fabric(&catalog, &grants(vec!["/usr", "/opt"])).status,
        Support::Supported
    );
    let without_policy = FabricRequirements {
        configuration: config(),
        filesystem_read: None,
        provenance: Default::default(),
    };
    assert_eq!(
        assess_fabric(&catalog, &without_policy).status,
        Support::Supported
    );
}

/// Images run Fabric's own `fabric-agent-ctl`, which reports interface
/// mismatches itself, so compatibility needs no bridge record.
#[test]
fn image_compatibility_needs_no_bridge_record() {
    use super::{FabricRequirements, ImageMetadata, Support, assess_image};
    let reference = format!("fixture@sha256:{}", "a".repeat(64));
    let image = ImageMetadata {
        repo_digests: vec![reference.clone()],
        ..Default::default()
    };
    let request = FabricRequirements {
        configuration: config(),
        filesystem_read: None,
        provenance: Default::default(),
    };
    let catalog = catalog();
    assert_eq!(
        assess_image(Some(&catalog), &request, &image, &reference, None, None).status,
        Support::Supported
    );
}

#[test]
fn relocated_image_runtime_read_requirements_replace_client_layout_assumptions() {
    use super::{FabricRequirements, Support, assess_fabric};
    let mut catalog = catalog();
    let mut runtime: serde_json::Value =
        serde_json::from_str(include_str!("../../../../image/fabric/runtime.json")).unwrap();
    runtime["required_paths"] = json!(["/srv/runtime"]);
    runtime["binaries"] = json!({"org.fixture.new-adapter":["/srv/runtime/python3.99"]});
    catalog.runtime = Some(serde_json::from_value(runtime).unwrap());
    for (paths, expected) in [
        (
            vec!["/usr", "/opt/fabric", "/opt/nemoclaw"],
            Support::Unsupported,
        ),
        (vec!["/srv/runtime-other"], Support::Unsupported),
        (vec!["/srv/runtime/../other"], Support::Unsupported),
        (vec!["/srv"], Support::Supported),
        (vec!["/srv/runtime"], Support::Supported),
    ] {
        let report = assess_fabric(
            &catalog,
            &FabricRequirements {
                configuration: config(),
                filesystem_read: Some(paths.into_iter().map(String::from).collect()),
                provenance: Default::default(),
            },
        );
        assert_eq!(report.status, expected, "{:?}", report.checks);
    }
}

#[test]
fn explicit_filesystem_grants_reject_nul_in_required_paths_and_grants() {
    use super::{FabricRequirements, Support, assess_fabric};
    for (path, grant) in [
        ("/opt/hermes\0private", "/opt"),
        ("/opt\0private/hermes", "/opt\0private"),
    ] {
        let mut catalog = catalog();
        catalog
            .runtime_files
            .insert("org.fixture.new-adapter".into(), vec![path.into()]);
        let report = assess_fabric(
            &catalog,
            &FabricRequirements {
                configuration: config(),
                filesystem_read: Some(vec![grant.into()]),
                provenance: Default::default(),
            },
        );
        assert_eq!(report.status, Support::Unsupported, "{path:?} in {grant:?}");
        assert!(report.checks.iter().any(|check| {
            check.requirement == "deployment_filesystem_grant"
                && check.status == Support::Unsupported
        }));
    }
}

/// Fabric decides whether an adapter accepts a configuration, and planning asks
/// it: a setting that its settings schema refuses fails the plan, naming the field.
#[test]
fn planning_reports_settings_the_adapters_schema_refuses() {
    use super::{FabricRequirements, Support, assess_fabric};
    let mut configuration = config();
    // The adapter's settings schema allows a budget of at most 8.
    configuration["harness"]["settings"]["budget"] = 9.into();
    let report = assess_fabric(
        &catalog(),
        &FabricRequirements {
            configuration,
            filesystem_read: None,
            provenance: Default::default(),
        },
    );
    assert_eq!(report.status, Support::Unsupported, "{:?}", report.checks);
    assert!(
        report
            .checks
            .iter()
            .any(|check| check.status == Support::Unsupported
                && check.reason.starts_with("harness.settings.budget:")),
        "{:?}",
        report.checks
    );
}

/// The interface checks of a report: the rejected setting paths, in order.
fn rejected_interfaces(
    catalog: &FabricCatalog,
    adapter_id: &str,
    interfaces: serde_json::Value,
) -> Vec<String> {
    use super::{FabricRequirements, Support, assess_fabric};
    let mut configuration = config();
    configuration["harness"]["adapter_id"] = adapter_id.into();
    configuration["models"]["default"]["api_key_env"] = "FIXTURE_API_KEY".into();
    configuration["harness"]["settings"] = json!({ "interfaces": interfaces });
    if adapter_id == "org.fixture.new-adapter" {
        // The fixture's settings schema requires a mode.
        configuration["harness"]["settings"]["mode"] = "simple".into();
    }
    let report = assess_fabric(
        catalog,
        &FabricRequirements {
            configuration,
            filesystem_read: None,
            provenance: Default::default(),
        },
    );
    let rejected: Vec<String> = report
        .checks
        .iter()
        .filter(|check| check.status == Support::Unsupported)
        .map(|check| {
            assert_eq!(check.requirement, "fabric_configuration", "{check:?}");
            check
                .reason
                .split_once(':')
                .map(|(path, _)| path.to_owned())
                .unwrap_or_default()
        })
        .collect();
    assert_eq!(
        report.status == Support::Unsupported,
        !rejected.is_empty(),
        "{:?}",
        report.checks
    );
    rejected
}

/// The fixture adapter with an interface declaration like a P0 adapter's:
/// `dashboard`, taking `enabled` and `port`.
fn catalog_with_interfaces() -> FabricCatalog {
    let mut catalog = catalog();
    catalog.adapters[0].descriptor["settings_schema"]["properties"]["interfaces"] = json!({
        "type": "object",
        "additionalProperties": false,
        "properties": {"dashboard": {
            "type": "object",
            "additionalProperties": false,
            "required": ["port"],
            "properties": {
                "enabled": {"type": "boolean"},
                "port": {"type": "integer", "minimum": 1, "maximum": 65535}
            }
        }}
    });
    catalog
}

/// Planning rejects an interface or interface field that the image's adapter
/// doesn't declare, naming the setting, so the plan fails before apply.
#[test]
fn planning_rejects_interfaces_and_fields_the_adapter_does_not_declare() {
    let catalog = catalog_with_interfaces();
    let adapter = "org.fixture.new-adapter";
    assert!(
        rejected_interfaces(&catalog, adapter, json!({"dashboard": {"port": 9119}})).is_empty()
    );
    assert!(
        rejected_interfaces(
            &catalog,
            adapter,
            json!({"dashboard": {"enabled": false, "port": 9119}})
        )
        .is_empty()
    );
    assert_eq!(
        rejected_interfaces(&catalog, adapter, json!({"terminal": {}})),
        ["harness.settings.interfaces.terminal"]
    );
    // Fabric stops at the first refused setting, so each is tried alone.
    assert_eq!(
        rejected_interfaces(
            &catalog,
            adapter,
            json!({"dashboard": {"port": 9119, "public_origins": ["https://a.example"]}})
        ),
        ["harness.settings.interfaces.dashboard.public_origins"]
    );
    assert_eq!(
        rejected_interfaces(&catalog, adapter, json!({"api": {"port": 8642}})),
        ["harness.settings.interfaces.api"]
    );
}

/// Planning checks each interface against its own schema in the image's
/// descriptor: a missing required field, a wrong type or an out-of-range value
/// fails the plan, naming the field.
#[test]
fn planning_rejects_interface_values_their_schema_refuses() {
    let catalog = catalog_with_interfaces();
    let adapter = "org.fixture.new-adapter";
    let port = "harness.settings.interfaces.dashboard.port";
    for (interfaces, rejected) in [
        (json!({"dashboard": {}}), port),
        (json!({"dashboard": {"enabled": true}}), port),
        (json!({"dashboard": {"port": "9119"}}), port),
        (json!({"dashboard": {"port": 0}}), port),
        (json!({"dashboard": {"port": 65536}}), port),
        (
            json!({"dashboard": {"port": 9119, "enabled": "yes"}}),
            "harness.settings.interfaces.dashboard.enabled",
        ),
        (
            json!({"dashboard": true}),
            "harness.settings.interfaces.dashboard",
        ),
    ] {
        assert_eq!(
            rejected_interfaces(&catalog, adapter, interfaces.clone()),
            [rejected],
            "{interfaces}"
        );
    }
}

/// Settings that satisfy an interface's schema pass, including an interface,
/// such as a terminal, whose schema requires no field.
#[test]
fn interface_settings_their_schema_accepts_pass() {
    let mut catalog = catalog_with_interfaces();
    catalog.adapters[0].descriptor["settings_schema"]["properties"]["interfaces"]["properties"]["terminal"] = json!({
        "type": "object",
        "additionalProperties": false,
        "properties": {"enabled": {"type": "boolean"}}
    });
    let adapter = "org.fixture.new-adapter";
    for interfaces in [
        json!({"dashboard": {"port": 9119}}),
        json!({"dashboard": {"port": 1, "enabled": false}}),
        json!({"terminal": {}}),
        json!({"terminal": {"enabled": true}, "dashboard": {"port": 65535}}),
    ] {
        assert!(
            rejected_interfaces(&catalog, adapter, interfaces.clone()).is_empty(),
            "{interfaces}"
        );
    }
}

/// A rejected value is never echoed: the reason names the field only.
#[test]
fn a_rejected_interface_value_is_not_echoed() {
    use super::{FabricRequirements, assess_fabric};
    let mut configuration = config();
    configuration["harness"]["settings"] =
        json!({"interfaces": {"dashboard": {"port": "\u{1b}[31mPRIVATE"}}});
    configuration["harness"]["settings"]["mode"] = "simple".into();
    let report = assess_fabric(
        &catalog_with_interfaces(),
        &FabricRequirements {
            configuration,
            filesystem_read: None,
            provenance: Default::default(),
        },
    );
    let reasons: Vec<&str> = report
        .checks
        .iter()
        .map(|check| check.reason.as_str())
        .collect();
    assert!(
        reasons
            .iter()
            .any(|reason| reason.starts_with("harness.settings.interfaces.dashboard.port:")),
        "{reasons:?}"
    );
    assert!(
        reasons
            .iter()
            .all(|reason| !reason.contains("PRIVATE") && !reason.contains('\u{1b}')),
        "{reasons:?}"
    );
}

/// Conditions across settings, such as OpenClaw's port_range with a dashboard
/// port inside it, are Fabric's rules, and planning applies them.
#[test]
fn planning_applies_fabric_conditions_across_settings() {
    use super::{FabricRequirements, Support, assess_fabric};
    let mut configuration = config();
    configuration["harness"]["adapter_id"] = "nvidia.fabric.openclaw".into();
    configuration["harness"]["settings"] = json!({
        "port_range": {"start": 18789, "end": 18899},
        "interfaces": {"dashboard": {"port": 18789}}
    });
    let report = assess_fabric(
        &FabricCatalog::bundled(),
        &FabricRequirements {
            configuration,
            filesystem_read: None,
            provenance: Default::default(),
        },
    );
    assert_eq!(report.status, Support::Unsupported, "{:?}", report.checks);
}

/// A name that isn't safe to print is reported without echoing it.
#[test]
fn an_unsupported_interface_name_is_never_echoed_unsafely() {
    let rejected = rejected_interfaces(
        &catalog_with_interfaces(),
        "org.fixture.new-adapter",
        json!({"\u{1b}[31mPRIVATE": {}}),
    );
    assert_eq!(rejected, ["harness.settings.interfaces"]);
}

/// The bundled OpenClaw, Hermes, and Pi adapters accept only the interfaces they declare.
#[test]
fn the_bundled_adapters_accept_their_p0_interfaces_only() {
    let catalog = FabricCatalog::bundled();
    let openclaw = "nvidia.fabric.openclaw";
    let hermes = "nvidia.fabric.hermes";
    assert!(
        rejected_interfaces(
            &catalog,
            openclaw,
            json!({"dashboard": {"enabled": true, "port": 18789}})
        )
        .is_empty()
    );
    assert_eq!(
        rejected_interfaces(&catalog, openclaw, json!({"api": {"port": 8642}})),
        ["harness.settings.interfaces.api"]
    );
    assert!(
        rejected_interfaces(
            &catalog,
            hermes,
            json!({"api": {"port": 8642}, "dashboard": {"enabled": true, "port": 9119}})
        )
        .is_empty()
    );
    assert_eq!(
        rejected_interfaces(
            &catalog,
            hermes,
            json!({"dashboard": {"port": 9119, "public_origins": ["https://h.example"]}})
        ),
        ["harness.settings.interfaces.dashboard.public_origins"]
    );
    // Pi's terminal interface runs only without its embedded SDK session, so
    // the adapter refuses it until `sdk.enabled` is false.
    assert_eq!(
        rejected_interfaces(&catalog, "nvidia.fabric.pi", json!({"terminal": {}})),
        ["harness.settings.sdk"]
    );
    assert_eq!(
        rejected_interfaces(&catalog, "nvidia.fabric.pi", json!({"api": {}})),
        ["harness.settings.interfaces.api"]
    );
    // Each HTTP interface needs its exact port, within the adapter's range.
    for (adapter, interfaces, rejected) in [
        (
            hermes,
            json!({"api": {}}),
            "harness.settings.interfaces.api.port",
        ),
        (
            hermes,
            json!({"dashboard": {"enabled": true}}),
            "harness.settings.interfaces.dashboard.port",
        ),
        (
            openclaw,
            json!({"dashboard": {}}),
            "harness.settings.interfaces.dashboard.port",
        ),
        (
            openclaw,
            json!({"dashboard": {"port": 65426}}),
            "harness.settings.interfaces.dashboard.port",
        ),
        (
            hermes,
            json!({"api": {"port": "8642"}}),
            "harness.settings.interfaces.api.port",
        ),
    ] {
        assert_eq!(
            rejected_interfaces(&catalog, adapter, interfaces.clone()),
            [rejected],
            "{adapter} {interfaces}"
        );
    }
}

#[test]
fn engine_platform_comparison_normalizes_aliases_and_preserves_unknowns() {
    let image = ImageMetadata {
        architecture: Some("arm64".into()),
        operating_system: Some("linux".into()),
        ..Default::default()
    };
    assert_eq!(
        assess_image_platform(&image, Some("aarch64"), Some("linux")).status,
        Support::Supported
    );
    assert_eq!(
        assess_image_platform(&image, Some("x86_64"), Some("linux")).status,
        Support::Unsupported
    );
    assert_eq!(
        assess_image_platform(&image, None, Some("linux")).status,
        Support::Unknown
    );
}

#[test]
fn image_digest_evidence_distinguishes_matching_substituted_and_unrecorded_images() {
    use super::assess_image_digest;
    let image = ImageMetadata {
        repo_digests: vec![format!("registry/agent@sha256:{}", "a".repeat(64))],
        ..Default::default()
    };
    assert_eq!(
        assess_image_digest(&image, &format!("mirror/agent@sha256:{}", "a".repeat(64))).status,
        Support::Supported
    );
    assert_eq!(
        assess_image_digest(&image, &format!("registry/agent@sha256:{}", "b".repeat(64))).status,
        Support::Unsupported
    );
    assert_eq!(
        assess_image_digest(
            &ImageMetadata::default(),
            &format!("agent@sha256:{}", "a".repeat(64))
        )
        .status,
        Support::Unknown
    );
}

#[test]
fn a_proven_platform_mismatch_is_unsupported_even_when_the_catalog_is_unknown() {
    use super::{FabricRequirements, assess_image};
    let image = ImageMetadata {
        architecture: Some("amd64".into()),
        operating_system: Some("linux".into()),
        ..Default::default()
    };
    let request = FabricRequirements::default();
    let report = assess_image(
        None,
        &request,
        &image,
        "fixture",
        Some("aarch64"),
        Some("linux"),
    );
    assert_eq!(report.status, Support::Unsupported);
}

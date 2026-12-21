// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Compile disposable service compute into standard Docker provider resources.
use crate::config::ComputeDriver;
use crate::services::literal;
use crate::{Error, backend::Row, compile::Target, config::ImagePullPolicy, managed::Spec};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
mod nim;

pub(crate) const VERSION: &str = "4.7.0";
fn process(target: &Target) -> bool {
    (target.kind == crate::managed::GATEWAY_KIND
        && spec(target).is_ok_and(|spec| spec.compute_driver == ComputeDriver::Docker))
        || matches!(
            target.kind.as_str(),
            "inference_service" | "ollama_service" | "ollama_proxy" | "container_service"
        )
}
pub(crate) fn address(logical: &str) -> String {
    for kind in [
        "inference_storage",
        "ollama_service_storage",
        "container_storage",
    ] {
        if let Some(name) =
            logical.strip_prefix(&format!("{}.", crate::compile::resource_type(kind)))
            && !name.ends_with("_auth")
        {
            return format!("docker_volume.{kind}_{name}");
        }
    }
    for kind in [
        "inference_service",
        "ollama_service",
        "ollama_proxy",
        "managed_gateway",
        "container_service",
    ] {
        if let Some(name) =
            logical.strip_prefix(&format!("{}.", crate::compile::resource_type(kind)))
        {
            return format!("docker_container.{kind}_{name}");
        }
    }
    logical.into()
}
pub(crate) fn is_disposable(address: &str) -> bool {
    [
        "docker_container.",
        "docker_image.",
        "docker_network.",
        "docker_volume.",
    ]
    .iter()
    .any(|prefix| address.starts_with(prefix))
}
pub(crate) fn digest(engine: &str, name: &str) -> String {
    Sha256::digest(format!("{engine}\0{name}").as_bytes())[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}
fn spec(target: &Target) -> Result<Spec, Error> {
    Spec::from_values(&target.kind, &target.values)
}
fn image(target: &Target) -> Result<Target, Error> {
    let (engine, name, platform) = if target.kind == "ollama_proxy" {
        let spec = crate::services::installers::ollama::proxy::row_spec(&target.values)?;
        (
            target
                .values
                .get("engine")
                .ok_or(Error::State("missing proxy engine"))?
                .clone(),
            spec.image,
            None,
        )
    } else {
        let spec = spec(target)?;
        let platform = spec
            .process
            .as_ref()
            // An image-owned application runs on the engine's own platform.
            .filter(|process| !process.architecture.is_empty())
            .map(|process| format!("linux/{}", process.architecture));
        (spec.engine().to_owned(), spec.image().to_owned(), platform)
    };
    let policy =
        ImagePullPolicy::from_row(&target.values)?.unwrap_or(ImagePullPolicy::IfNotPresent);
    let (kind, prefix) = match policy {
        ImagePullPolicy::Always => {
            return Err(Error::State(
                "Docker-managed services do not support imagePullPolicy Always",
            ));
        }
        ImagePullPolicy::Never => ("docker_image_data", "data.docker_image"),
        ImagePullPolicy::IfNotPresent => ("docker_image", "docker_image"),
    };
    let mut values = Row::from([
        ("engine".into(), engine.clone()),
        ("name".into(), name.clone()),
    ]);
    if let Some(platform) = platform {
        values.insert("platform".into(), platform);
    }
    Ok(Target {
        kind: kind.into(),
        address: format!("{prefix}.image_{}", digest(&engine, &name)),
        values,
    })
}
fn network(target: &Target) -> Result<Option<Target>, Error> {
    if matches!(target.kind.as_str(), "ollama_proxy" | "managed_gateway") {
        return Ok(None);
    }
    let spec = spec(target)?;
    if !spec
        .process
        .as_ref()
        .is_some_and(|process| process.create_network)
    {
        return Ok(None);
    }
    let name = spec.network();
    Ok(Some(Target {
        kind: "docker_network".into(),
        address: format!("docker_network.network_{}", digest(spec.engine(), &name)),
        values: Row::from([
            ("engine".into(), spec.engine().into()),
            ("name".into(), name),
            ("cidr".into(), spec.network_cidr().into()),
            ("owner".into(), spec.owner.clone()),
        ]),
    }))
}
pub(crate) fn targets(raw: &[Target]) -> Result<Vec<Target>, Error> {
    let mut result = raw.to_vec();
    for target in &mut result {
        if address(&target.address).starts_with("docker_volume.") {
            let retained = crate::services::resource_behavior(&target.kind).retained_storage;
            let storage = crate::managed::Storage::from_row(&target.values)?;
            target.address = address(&target.address);
            target.kind = "docker_volume".into();
            target.values = Row::from([
                ("engine".into(), storage.engine),
                ("name".into(), storage.name),
                ("owner".into(), storage.owner),
            ]);
            if !retained {
                target
                    .values
                    .insert("generation".into(), storage.generation);
                target.values.insert("disposable".into(), "true".into());
            }
        }
    }
    let mut ancillary: BTreeMap<String, Target> = BTreeMap::new();
    let mut platforms = BTreeMap::new();
    for target in result.iter_mut().filter(|target| process(target)) {
        let image = image(target)?;
        if let Some(platform) = image.values.get("platform") {
            let key = (image.values["engine"].clone(), image.values["name"].clone());
            if platforms
                .insert(key, platform.clone())
                .is_some_and(|prior| prior != *platform)
            {
                return Err(Error::State("conflicting image target platforms"));
            }
        }
        if !ancillary
            .get(&image.address)
            .is_some_and(|prior| prior.values.contains_key("platform"))
        {
            ancillary.insert(image.address.clone(), image);
        }
        if let Some(network) = network(target)? {
            if ancillary
                .get(&network.address)
                .is_some_and(|prior| prior != &network)
            {
                return Err(Error::State("conflicting service network configuration"));
            }
            ancillary.insert(network.address.clone(), network);
        }
        target.address = address(&target.address);
    }
    result.extend(ancillary.into_values());
    result.extend(nim::targets(raw)?);
    Ok(result)
}
fn rewrite(value: &mut Value, old: &str, new: &str) {
    match value {
        Value::Array(values) => values.iter_mut().for_each(|value| rewrite(value, old, new)),
        Value::Object(values) => {
            for (key, value) in values {
                // Resource references, not arbitrary application strings.
                if matches!(key.as_str(), "depends_on" | "replace_triggered_by") {
                    if let Some(references) = value.as_array_mut() {
                        for reference in references {
                            if reference.as_str() == Some(old) {
                                *reference = json!(new);
                            }
                        }
                    }
                } else {
                    rewrite(value, old, new);
                }
            }
        }
        _ => {}
    }
}
fn container(target: &Target) -> Result<Value, Error> {
    if target.kind == "ollama_proxy" {
        let spec = crate::services::installers::ollama::proxy::row_spec(&target.values)?;
        let environment = format!(
            "NEMOCLAW_OLLAMA_PROXY={}",
            serde_json::to_string(&spec.settings)
                .map_err(|_| Error::State("invalid proxy settings"))?
        );
        return Ok(
            json!({"name":spec.name,"labels":[{"label":crate::managed::OWNER_LABEL,"value":spec.owner}],"entrypoint":["/usr/local/bin/nemoclaw-ollama-proxy"],"command":[],"env":[environment],"network_mode":"host","mounts":[{"type":"volume","source":spec.volume(),"target":"/data"}],"capabilities":[{"drop":["ALL"]}],"security_opts":["no-new-privileges"],"restart":"no","memory":256,"memory_swap":256,"must_run":true,"wait":false,"remove_volumes":false,"destroy_grace_seconds":1}),
        );
    }
    let spec = spec(target)?;
    if target.kind == crate::managed::GATEWAY_KIND {
        let launch = spec.container("/NEMOCLAW_GATEWAY_DATA")?;
        let port = spec
            .gateway
            .local()
            .ok_or(Error::State("gateway requires a local engine"))?
            .port;
        // The engine socket is a host-path bind rather than a mount: Docker
        // Desktop rewrites a socket mount's source unless it is the first
        // mount, and the provider orders mounts by its own set hash.
        return Ok(
            json!({"name":spec.name,"user":"0:0","labels":[{"label":crate::managed::OWNER_LABEL,"value":spec.owner}],"entrypoint":launch.entrypoint,"command":launch.cmd,"env":launch.env,"networks_advanced":[{"name":spec.network(),"ipv4_address":spec.gateway_address()?}],"ports":[{"internal":port,"external":port,"ip":"127.0.0.1","protocol":"tcp"}],"mounts":[{"type":"volume","source":spec.volume(),"target":"/NEMOCLAW_GATEWAY_DATA"}],"volumes":[{"host_path":crate::config::engine_socket(spec.gateway.engine()).ok_or(Error::State("gateway requires a local engine"))?,"container_path":"/var/run/docker.sock"}],"capabilities":[{"drop":["ALL"]}],"security_opts":["no-new-privileges"],"restart":"unless-stopped","log_driver":"json-file","log_opts":{"max-size":"32m","max-file":"3"},"must_run":true,"wait":false,"remove_volumes":false,"destroy_grace_seconds":60}),
        );
    }
    let process = spec
        .process
        .as_ref()
        .ok_or(Error::State("missing runtime process"))?;
    let launch = spec.container("/data")?;
    let mut attrs = json!({"name":spec.name,"labels":[{"label":crate::managed::OWNER_LABEL,"value":spec.owner}],"entrypoint":launch.entrypoint,"command":launch.cmd,"env":launch.env,"network_mode":spec.network(),"mounts":[{"type":"volume","source":spec.volume(),"target":process.mount_target}],"capabilities":[{"drop":["ALL"]}],"security_opts":if process.host_ipc {json!(["no-new-privileges","label=disable"])} else {json!(["no-new-privileges"])},"restart":"no","memory":process.memory_bytes/(1<<20),"memory_swap":process.memory_bytes/(1<<20),"shm_size":process.shared_memory_bytes/(1<<20),"ipc_mode":if process.host_ipc {"host"} else {"private"},"ulimit":[{"name":"memlock","soft":-1,"hard":-1},{"name":"stack","soft":67108864,"hard":67108864}],"ports":[{"internal":process.port,"external":process.port,"ip":process.bind_address,"protocol":"tcp"}],"log_driver":"json-file","log_opts":{"max-size":"32m","max-file":"3"},"must_run":true,"wait":false,"remove_volumes":false,"destroy_grace_seconds":60});
    if let Some(image) = &process.image_owned {
        let attrs_map = attrs.as_object_mut().unwrap();
        attrs_map.remove("entrypoint");
        if image.command.is_none() {
            attrs_map.remove("command");
        }
        attrs_map.remove("ulimit");
        if process.port == 0 || process.bind_address.is_empty() {
            attrs_map.remove("ports");
        }
        if !image.ulimits.is_empty() {
            attrs["ulimit"] = json!(
                image
                    .ulimits
                    .iter()
                    .map(|(name, value)| json!({"name":name,"soft":value,"hard":value}))
                    .collect::<Vec<_>>()
            );
        }
        if !image.files.is_empty() {
            attrs["upload"] = json!(image.files.iter().map(|(path, content)|
                json!({"file":path,"content":content,"permissions":"0444","owner":"0","group":"0"})).collect::<Vec<_>>());
        }
        attrs["user"] = json!(launch.user);
        attrs["labels"] = json!(
            spec.labels()?
                .into_iter()
                .collect::<BTreeMap<_, _>>()
                .into_iter()
                .map(|(label, value)| json!({"label":label,"value":value}))
                .collect::<Vec<_>>()
        );
        attrs["destroy_grace_seconds"] = json!(15);
    }
    if target.kind == "inference_service"
        && match nemoclaw_runtime::RuntimeSpec::decode(spec.runtime_configuration()?)? {
            nemoclaw_runtime::RuntimeSpec::Vllm(service) => service.authentication.is_some(),
            nemoclaw_runtime::RuntimeSpec::LlamaCpp(service) => service.authentication.is_some(),
            nemoclaw_runtime::RuntimeSpec::Nim(service) => service.authentication.is_some(),
            _ => false,
        }
    {
        attrs["mounts"].as_array_mut().unwrap().push(
            json!({"type":"volume","source":format!("{}-auth",spec.name),"target":"/credentials"}),
        );
    }
    match &process.gpus {
        crate::managed::Gpus::None => {}
        crate::managed::Gpus::All => attrs["gpus"] = json!("all"),
        crate::managed::Gpus::Devices(devices) => {
            attrs["gpus"] = json!(format!("device={}", devices.join(",")));
        }
    }
    // The Docker provider replaces the container when `cpus` changes.
    if let Some(limit) = process.cpu_limit_millis {
        attrs["cpus"] = json!(cpus(limit));
    }
    // The Docker provider updates memory in place, but a change must restart
    // the container: Docker applies a lower limit to the running server and
    // the kernel OOM-kills it, and Ollama and NemoClaw's supervisor size from
    // the limit only at start. A label change forces the replacement.
    push_label(
        &mut attrs,
        "nemoclaw.nvidia.com/memory-limit-gib",
        process.memory_bytes / nemoclaw_runtime::hardware::GIB,
    );
    Ok(attrs)
}
/// Runtime contract settings with the number of GPUs the service selects,
/// which the contract's `requirements.gpu_count` reports to other placements.
fn with_gpu_count(mut settings: Value, target: &Target) -> Result<Value, Error> {
    if let Some(crate::managed::Gpus::Devices(devices)) =
        spec(target)?.process.map(|process| process.gpus)
    {
        settings["gpu_count"] = json!(devices.len());
    }
    Ok(settings)
}
/// A CPU limit in millicores as the decimal CPU count `docker --cpus` takes.
fn cpus(millis: u32) -> String {
    match (millis / 1000, millis % 1000) {
        (whole, 0) => whole.to_string(),
        (whole, fraction) => format!("{whole}.{fraction:03}")
            .trim_end_matches('0')
            .to_owned(),
    }
}
fn push_label(attrs: &mut Value, label: &str, value: impl ToString) {
    attrs["labels"]
        .as_array_mut()
        .expect("container attributes start with an owner label")
        .push(json!({"label": label, "value": value.to_string()}));
}
pub(crate) fn configure(
    graph: &mut Value,
    raw: &[Target],
    additional_ca_bundle: Option<&crate::config::FileRef>,
) -> Result<(), Error> {
    let mut providers = BTreeMap::new();
    for target in targets(raw)?.iter().filter(|target| {
        matches!(
            target.kind.as_str(),
            "docker_network" | "docker_image" | "docker_image_data" | "docker_volume"
        )
    }) {
        let engine = &target.values["engine"];
        let alias = format!("engine_{}", digest(engine, ""));
        providers.insert(alias.clone(), engine.clone());
        let mut attrs = match target.kind.as_str() {
            "docker_volume" => {
                let mut volume = json!({"name":target.values["name"],"driver":"local","labels":[{"label":crate::managed::OWNER_LABEL,"value":target.values["owner"]}],"lifecycle":{"prevent_destroy":true}});
                if target.values.get("disposable").is_some_and(|v| v == "true") {
                    volume["labels"].as_array_mut().unwrap().push(json!({
                        "label":crate::managed::GENERATION_LABEL,
                        "value":target.values["generation"]
                    }));
                    volume.as_object_mut().unwrap().remove("lifecycle");
                }
                volume
            }
            "docker_network" => {
                let mut network = json!({"name":target.values["name"],"labels":[{"label":crate::managed::OWNER_LABEL,"value":target.values["owner"]}],"driver":"bridge","ipam_config":[{"subnet":target.values["cidr"],"gateway":crate::config::bridge_address(&target.values["cidr"])?}]});
                if target
                    .values
                    .get("private_backend")
                    .is_some_and(|v| v == "true")
                {
                    network["options"] =
                        json!({"com.docker.network.bridge.gateway_mode_ipv4":"nat"});
                }
                network
            }
            "docker_image" => json!({"name":target.values["name"],"keep_locally":true}),
            _ => json!({"name":target.values["name"]}),
        };
        if target.kind == "docker_image"
            && let Some(platform) = target.values.get("platform")
        {
            attrs["platform"] = json!(platform);
        }
        literal(&mut attrs);
        attrs["provider"] = json!(format!("docker.{alias}"));
        let (section, address) = if let Some(address) = target.address.strip_prefix("data.") {
            ("data", address)
        } else {
            ("resource", target.address.as_str())
        };
        let (kind, name) = address
            .split_once('.')
            .ok_or(Error::State("invalid Docker resource address"))?;
        graph[section][kind][name] = attrs;
    }
    for target in raw
        .iter()
        .filter(|target| address(&target.address).starts_with("docker_volume."))
    {
        let (kind, name) = target.address.split_once('.').unwrap();
        graph["resource"][kind]
            .as_object_mut()
            .unwrap()
            .remove(name);
        if graph["resource"][kind].as_object().unwrap().is_empty() {
            graph["resource"].as_object_mut().unwrap().remove(kind);
        }
        rewrite(graph, &target.address, &address(&target.address));
    }
    for target in raw.iter().filter(|target| process(target)) {
        let (kind, name) = target
            .address
            .split_once('.')
            .ok_or(Error::State("invalid service address"))?;
        let old = graph["resource"][kind]
            .as_object_mut()
            .and_then(|resources| resources.remove(name))
            .ok_or(Error::State("missing service resource"))?;
        let mut attrs = container(target)?;
        literal(&mut attrs);
        // Runtime contracts come from typed settings that OpenTofu checks,
        // not from opaque compiled strings.
        use crate::services::installers::{ollama, vllm};
        let contract = match target.kind.as_str() {
            vllm::SERVICE_KIND
                if matches!(
                    nemoclaw_runtime::RuntimeSpec::decode(spec(target)?.runtime_configuration()?)?,
                    nemoclaw_runtime::RuntimeSpec::Nim(_)
                ) =>
            {
                use crate::services::installers::nim;
                Some((
                    nim::RUNTIME_DATA_SOURCE,
                    "NEMOCLAW_RUNTIME_SPEC",
                    with_gpu_count(
                        crate::hcl_schema::to_hcl(
                            &nim::runtime_fields()
                                .map_err(|_| Error::State("NIM runtime has no OpenTofu schema"))?,
                            &serde_json::to_value(nim::configured_service(&spec(target)?)?)
                                .map_err(|_| Error::State("cannot encode NIM runtime"))?,
                        ),
                        target,
                    )?,
                ))
            }
            vllm::SERVICE_KIND
                if matches!(
                    nemoclaw_runtime::RuntimeSpec::decode(spec(target)?.runtime_configuration()?)?,
                    nemoclaw_runtime::RuntimeSpec::LlamaCpp(_)
                ) =>
            {
                Some((
                    crate::services::installers::llama_cpp::RUNTIME_DATA_SOURCE,
                    "NEMOCLAW_RUNTIME_SPEC",
                    with_gpu_count(
                        crate::hcl_schema::to_hcl(
                            &crate::services::installers::llama_cpp::runtime_fields().map_err(
                                |_| Error::State("llama.cpp runtime has no OpenTofu schema"),
                            )?,
                            &serde_json::to_value(
                                crate::services::installers::llama_cpp::configured_service(&spec(
                                    target,
                                )?)?,
                            )
                            .map_err(|_| Error::State("cannot encode llama.cpp runtime"))?,
                        ),
                        target,
                    )?,
                ))
            }
            vllm::SERVICE_KIND => Some((
                vllm::RUNTIME_DATA_SOURCE,
                "NEMOCLAW_RUNTIME_SPEC",
                with_gpu_count(
                    crate::hcl_schema::to_hcl(
                        &vllm::runtime_fields().map_err(|_| {
                            Error::State("the vLLM runtime contract has no OpenTofu schema")
                        })?,
                        &serde_json::to_value(vllm::configured_service(&spec(target)?)?)
                            .map_err(|_| Error::State("cannot encode runtime settings"))?,
                    ),
                    target,
                )?,
            )),
            ollama::SERVICE_KIND => Some((
                ollama::RUNTIME_DATA_SOURCE,
                "NEMOCLAW_RUNTIME_SPEC",
                with_gpu_count(
                    crate::hcl_schema::to_hcl(
                        &ollama::runtime_fields().map_err(|_| {
                            Error::State("the Ollama runtime contract has no OpenTofu schema")
                        })?,
                        &serde_json::to_value(ollama::configured_service(&spec(target)?)?)
                            .map_err(|_| Error::State("cannot encode runtime settings"))?,
                    ),
                    target,
                )?,
            )),
            ollama::proxy::PROXY => {
                let proxy = ollama::proxy::row_spec(&target.values)?;
                Some((
                    ollama::proxy::RUNTIME_DATA_SOURCE,
                    "NEMOCLAW_OLLAMA_PROXY",
                    json!({
                        "bind_address": proxy.bind_address,
                        "upstream": proxy.settings.upstream,
                        "model": proxy.settings.model,
                        "digest": proxy.settings.digest,
                    }),
                ))
            }
            _ => None,
        };
        if let Some((source, variable, mut settings)) = contract {
            let logical = address(&target.address)
                .split_once('.')
                .ok_or(Error::State("invalid service address"))?
                .1
                .to_owned();
            literal(&mut settings);
            let source = crate::compile::data_source_type(source);
            graph["data"][&source][&logical] = settings;
            attrs["env"] = json!([format!("{variable}=${{data.{source}.{logical}.spec}}")]);
        }
        if target.kind == crate::managed::GATEWAY_KIND {
            // The launch comes from typed settings and the storage's data path.
            let gateway = spec(target)?;
            let source =
                crate::compile::data_source_type(crate::managed::GATEWAY_RUNTIME_DATA_SOURCE);
            let logical = address(&target.address)
                .split_once('.')
                .ok_or(Error::State("invalid gateway address"))?
                .1
                .to_owned();
            let mut settings = json!({"name": gateway.name, "endpoint": gateway.endpoint()});
            if let Some(config) = &gateway.gateway.config {
                settings["config"] = json!(
                    serde_json::to_string(config)
                        .map_err(|_| { Error::State("cannot encode gateway config") })?
                );
            }
            if let Some(telemetry) = gateway.telemetry {
                settings["openshell_telemetry"] = json!(telemetry.to_string());
            }
            let apf = gateway.managed_apf();
            if let Some(apf) = apf {
                settings["apf_endpoint"] = json!(apf.endpoint);
                if let Some(tls) = &apf.tls {
                    settings["apf_ca_env"] = json!(tls.ca.env);
                }
            }
            if let Some(ca) = additional_ca_bundle {
                settings["additional_ca_bundle_env"] = json!(ca.env);
            }
            literal(&mut settings);
            settings["data_path"] = json!("${openshell_gateway_storage.runtime.data_path}");
            if additional_ca_bundle.is_some() {
                // Keep the same state directory through CA addition and removal.
                // Mount its contents at the shorter XDG path so the driver
                // socket fits. Only the supervisor's staged certificates need
                // the same absolute source path on the Docker host.
                let home = "${openshell_gateway_storage.runtime.mountpoint}";
                settings["mountpoint"] = json!(home);
                attrs["mounts"].as_array_mut().unwrap().push(json!({
                    "type": "volume", "source": gateway.volume(), "target": home,
                    "volume_options": [{"subpath": "state"}]
                }));
                let staged = format!("{home}/openshell/network-supervisor");
                attrs["volumes"].as_array_mut().unwrap().push(json!({
                    "host_path": staged, "container_path": staged,
                }));
            }
            graph["data"][&source][&logical] = settings;
            for attribute in ["entrypoint", "command", "env"] {
                attrs[attribute] = json!(format!("${{data.{source}.{logical}.{attribute}}}"));
            }
            // Docker replaces the gateway when an upload changes, including
            // new certificates at the same client path, and keeps storage.
            let mut upload = vec![json!({
                "file": "${openshell_gateway_storage.runtime.data_path}/gateway.toml",
                "content": format!("${{data.{source}.{logical}.config_file}}"),
            })];
            if apf.is_some_and(|apf| apf.tls.is_some()) {
                upload.push(json!({
                    "file": format!(
                        "${{openshell_gateway_storage.runtime.data_path}}/{}",
                        crate::managed::APF_CA_FILE
                    ),
                    "content": format!("${{data.{source}.{logical}.apf_ca}}"),
                }));
            }
            if additional_ca_bundle.is_some() {
                upload.push(json!({
                    "file": crate::managed::DESTINATION_CA_FILE,
                    "content": format!("${{data.{source}.{logical}.additional_ca_bundle}}"),
                    "permissions": "0444",
                }));
            }
            attrs["upload"] = json!(upload);
            fn storage_path(value: &mut Value) {
                match value {
                    Value::String(text) => {
                        *text = text.replace(
                            "/NEMOCLAW_GATEWAY_DATA",
                            "${openshell_gateway_storage.runtime.data_path}",
                        )
                    }
                    Value::Array(items) => items.iter_mut().for_each(storage_path),
                    Value::Object(items) => items.values_mut().for_each(storage_path),
                    _ => {}
                }
            }
            storage_path(&mut attrs);
        }
        if matches!(
            target.kind.as_str(),
            "inference_service" | "ollama_service" | "container_service"
        ) {
            let cache_kind = if target.kind == "inference_service" {
                "inference_storage"
            } else if target.kind == "ollama_service" {
                "ollama_service_storage"
            } else {
                "container_storage"
            };
            let name = target.address.split_once('.').unwrap().1;
            attrs["mounts"][0]["source"] =
                json!(format!("${{docker_volume.{cache_kind}_{name}.name}}"));
        }
        let image = image(target)?;
        if target.kind == crate::managed::GATEWAY_KIND {
            graph["resource"]["openshell_gateway_storage"]["runtime"]["depends_on"] =
                json!([image.address]);
        }
        let attribute = if image.kind == "docker_image_data" {
            "id"
        } else {
            "image_id"
        };
        attrs["image"] = json!(format!("${{{}.{attribute}}}", image.address));
        attrs["provider"] = json!(format!(
            "docker.engine_{}",
            digest(&image.values["engine"], "")
        ));
        let mut dependencies = old["depends_on"].as_array().cloned().unwrap_or_default();
        if let Some(network) = network(target)? {
            dependencies.push(json!(network.address));
        }
        attrs["depends_on"] = json!(dependencies);
        if let Some(preconditions) = old.get("lifecycle").and_then(|l| l.get("precondition")) {
            attrs["lifecycle"] = json!({"precondition":preconditions});
        }
        let physical = address(&target.address);
        graph["resource"]["docker_container"][physical.split_once('.').unwrap().1] = attrs;
        rewrite(graph, &target.address, &physical);
        if graph["resource"][kind]
            .as_object()
            .is_some_and(|resources| resources.is_empty())
        {
            graph["resource"].as_object_mut().unwrap().remove(kind);
        }
    }
    if !providers.is_empty() {
        graph["terraform"]["required_providers"]["docker"] = json!({"source":"registry.opentofu.org/kreuzwerker/docker","version":format!("= {VERSION}")});
        graph["provider"]["docker"] = json!(
            providers
                .into_iter()
                .map(|(alias, host)| {
                    let mut value = json!({"alias":alias,"host":host});
                    literal(&mut value);
                    value
                })
                .collect::<Vec<_>>()
        );
    }
    nim::configure(graph, raw)?;
    runtime_image_checks(graph, raw)?;
    Ok(())
}

fn runtime_image_checks(graph: &mut Value, raw: &[Target]) -> Result<(), Error> {
    let mut gates = Vec::new();
    for target in raw
        .iter()
        .filter(|target| matches!(target.kind.as_str(), "inference_service" | "ollama_service"))
    {
        let image = image(target)?;
        let container = address(&target.address);
        let name = container
            .split_once('.')
            .ok_or(Error::State("invalid service address"))?
            .1;
        let present = format!("runtime_image_present_{name}");
        let acquired = format!("runtime_image_acquired_{name}");
        let service = spec(target)?;
        let process = service
            .process
            .as_ref()
            .ok_or(Error::State("missing runtime process"))?;
        let mut config = json!({
            "engine": service.engine(),
            "image": service.image(),
            "architecture": process.architecture,
            "labels": process.image_labels,
            "allow_missing": image.kind == "docker_image",
        });
        literal(&mut config);
        graph["data"]["host_image"][&present] = config.clone();
        let present_address = format!("data.host_image.{present}");
        let attribute = if image.kind == "docker_image_data" {
            "id"
        } else {
            "image_id"
        };
        config["image_id"] = json!(format!("${{{}.{attribute}}}", image.address));
        config["allow_missing"] = json!(false);
        graph["data"]["host_image"][&acquired] = config;
        if image.kind == "docker_image" {
            let name = image.address.split_once('.').unwrap().1;
            add_dependencies(
                &mut graph["resource"]["docker_image"][name],
                &[json!(present_address)],
            );
        }
        gates.push(json!(format!("data.host_image.{acquired}")));
    }
    if !gates.is_empty()
        && let Some(resources) = graph["resource"].as_object_mut()
    {
        // Image acquisition may precede compatibility. Every other mutation,
        // including retained storage, waits for every runtime image to pass.
        for (kind, instances) in resources {
            if kind != "docker_image" {
                for attrs in instances
                    .as_object_mut()
                    .ok_or(Error::State("invalid resource graph"))?
                    .values_mut()
                {
                    add_dependencies(attrs, &gates);
                }
            }
        }
    }
    Ok(())
}
pub(crate) fn add_dependencies(attrs: &mut Value, dependencies: &[Value]) {
    let mut all = attrs["depends_on"].as_array().cloned().unwrap_or_default();
    for dependency in dependencies {
        if !all.contains(dependency) {
            all.push(dependency.clone());
        }
    }
    attrs["depends_on"] = json!(all);
}

/// Have every Docker provider authenticate to the listed registries with the
/// logins of the machine running OpenTofu. The provider reads its Docker
/// configuration file; the graph holds only addresses.
pub(crate) fn authenticate(graph: &mut Value, registries: &[crate::config::Registry]) {
    if registries.is_empty() {
        return;
    }
    let auth = json!(
        registries
            .iter()
            .map(|registry| match &registry.config_file {
                Some(file) => json!({"address": registry.address, "config_file": file}),
                None => json!({"address": registry.address}),
            })
            .collect::<Vec<_>>()
    );
    if let Some(providers) = graph["provider"]["docker"].as_array_mut() {
        for provider in providers {
            provider["registry_auth"] = auth.clone();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        compile::{Generations, runtime_graph},
        config::Document,
    };
    #[test]
    fn model_caches_use_native_volume_recovery_with_explicit_retention() {
        let document =
            Document::parse(include_bytes!("../tests/fixtures/config/spark.yaml").as_slice())
                .unwrap();
        let generations = crate::state::Record::new(document.clone())
            .unwrap()
            .generations;
        let graph = crate::compile::compile_runtime(&document, &generations, "0.1.0").unwrap();
        let cache = &graph["resource"]["docker_volume"]["inference_storage_inference_qwen"];
        assert!(cache["name"].as_str().unwrap().ends_with("-data"));
        assert_eq!(cache["lifecycle"]["prevent_destroy"], true);
        assert!(graph["resource"]["vllm_credential_storage"].is_null());
        let mounts =
            &graph["resource"]["docker_container"]["inference_service_inference_qwen"]["mounts"];
        assert_eq!(
            mounts[0]["source"],
            "${docker_volume.inference_storage_inference_qwen.name}"
        );
        assert!(is_disposable(
            "docker_volume.inference_storage_inference_qwen"
        ));
    }
    #[test]
    fn host_ipc_declares_the_security_option_docker_adds() {
        // Docker adds `label=disable` to a container that shares the host's IPC
        // namespace. Declaring it keeps a running service from planning a
        // replacement on every later apply.
        for (host_ipc, expected) in [
            (true, json!(["no-new-privileges", "label=disable"])),
            (false, json!(["no-new-privileges"])),
        ] {
            let mut value: Value =
                serde_saphyr::from_str(include_str!("../tests/fixtures/config/spark.yaml"))
                    .unwrap();
            if host_ipc {
                value["spec"]["services"]["qwen"]["container"] = json!({"ipc": "host"});
            }
            let document = Document::parse(value.to_string().as_bytes()).unwrap();
            let generations = crate::state::Record::new(document.clone())
                .unwrap()
                .generations;
            let graph = crate::compile::compile_runtime(&document, &generations, "0.1.0").unwrap();
            let container =
                &graph["resource"]["docker_container"]["inference_service_inference_qwen"];
            assert_eq!(
                container["ipc_mode"],
                if host_ipc { "host" } else { "private" }
            );
            assert_eq!(container["security_opts"], expected, "host_ipc={host_ipc}");
        }
    }

    #[test]
    fn authenticated_service_separates_cache_and_credential_mounts() {
        let mut value: Value =
            serde_saphyr::from_str(include_str!("../tests/fixtures/config/spark.yaml")).unwrap();
        value["spec"]["services"]["qwen"]["authentication"] = json!("bearer");
        let document = Document::parse(value.to_string().as_bytes()).unwrap();
        let generations = crate::state::Record::new(document.clone())
            .unwrap()
            .generations;
        let graph = crate::compile::compile_runtime(&document, &generations, "0.1.0").unwrap();
        let mounts =
            graph["resource"]["docker_container"]["inference_service_inference_qwen"]["mounts"]
                .as_array()
                .unwrap();
        assert_eq!(mounts.len(), 2);
        assert_eq!(mounts[0]["target"], "/data");
        assert_eq!(mounts[1]["target"], "/credentials");
        assert_ne!(mounts[0]["source"], mounts[1]["source"]);
        let auth = &graph["resource"]["vllm_credential_storage"]["inference_qwen_auth"];
        assert!(auth["name"].as_str().unwrap().ends_with("-auth"));
        assert_eq!(auth["lifecycle"]["prevent_destroy"], true);
    }
    #[test]
    fn docker_gateway_uses_retained_storage_outputs_and_native_compute() {
        let document =
            Document::parse(include_bytes!("../tests/fixtures/config/spark.yaml").as_slice())
                .unwrap();
        let generations = crate::state::Record::new(document.clone())
            .unwrap()
            .generations;
        let graph = crate::compile::compile_runtime(&document, &generations, "0.1.0").unwrap();
        let gateway = &graph["resource"]["docker_container"]["managed_gateway_runtime"];
        let storage = Spec::from_values(
            crate::managed::GATEWAY_STORAGE_KIND,
            &graph["resource"]["openshell_gateway_storage"]["runtime"]
                .as_object()
                .unwrap()
                .iter()
                .filter_map(|(name, value)| Some((name.clone(), value.as_str()?.to_owned())))
                .collect(),
        )
        .unwrap();
        let endpoint = document.spec.gateway.endpoint().unwrap();
        let gateway_port = url::Url::parse(&endpoint).unwrap().port().unwrap();
        let launch = "data.openshell_docker_gateway_runtime.managed_gateway_runtime";
        for attribute in ["entrypoint", "command", "env"] {
            assert_eq!(gateway[attribute], format!("${{{launch}.{attribute}}}"));
        }
        // Each new container receives the configuration file; a change to it
        // replaces the container and keeps the storage.
        assert_eq!(
            gateway["upload"],
            json!([{
                "file": "${openshell_gateway_storage.runtime.data_path}/gateway.toml",
                "content": format!("${{{launch}.config_file}}"),
            }])
        );
        assert_eq!(
            graph["data"]["openshell_docker_gateway_runtime"]["managed_gateway_runtime"],
            json!({
                "name": gateway["name"],
                "endpoint": endpoint,
                "data_path": "${openshell_gateway_storage.runtime.data_path}",
                "openshell_telemetry": crate::managed::gateway_telemetry_enabled().to_string(),
            })
        );
        assert!(gateway.get("network_mode").is_none());
        assert_eq!(
            gateway["networks_advanced"],
            json!([{"name":storage.network(),"ipv4_address":storage.gateway_address().unwrap()}])
        );
        assert_eq!(
            gateway["ports"],
            json!([{"internal":gateway_port,"external":gateway_port,"ip":"127.0.0.1","protocol":"tcp"}])
        );
        assert_eq!(gateway["user"], "0:0");
        assert_eq!(
            gateway["mounts"][0]["target"],
            "${openshell_gateway_storage.runtime.data_path}"
        );
        // The engine socket is a host-path bind, not a mount: Docker Desktop
        // rewrites a socket mount's source unless it is the first mount,
        // which then reads back as drift.
        assert_eq!(gateway["mounts"].as_array().unwrap().len(), 1);
        assert_eq!(
            gateway["volumes"],
            json!([{"host_path":"/var/run/docker.sock","container_path":"/var/run/docker.sock"}])
        );
        assert_eq!(gateway["wait"], false);
        // The engine brings the gateway back after it or the host restarts;
        // an explicit stop keeps it stopped.
        assert_eq!(gateway["restart"], "unless-stopped");
        assert_eq!(
            gateway["depends_on"],
            json!([
                "openshell_gateway_storage.runtime",
                "data.host_image.runtime_image_acquired_inference_service_inference_qwen"
            ])
        );
        let gate = json!("data.host_image.runtime_image_acquired_inference_service_inference_qwen");
        for (kind, resources) in graph["resource"].as_object().unwrap() {
            if kind != "docker_image" {
                for resource in resources.as_object().unwrap().values() {
                    assert!(
                        resource["depends_on"].as_array().unwrap().contains(&gate),
                        "{kind}"
                    );
                }
            }
        }
        assert!(graph["resource"]["openshell_podman_gateway"].is_null());
        assert_eq!(storage.layout, 1);
        assert!(
            graph["resource"]["docker_network"].is_null(),
            "gateway bridge remains durable"
        );
        let mut changed = document.clone();
        changed
            .spec
            .gateway
            .as_managed_mut()
            .unwrap()
            .target
            .local_mut()
            .unwrap()
            .port = 17682;
        let updated = crate::compile::compile_runtime(&changed, &generations, "0.1.0").unwrap();
        assert_eq!(
            updated["resource"]["openshell_gateway_storage"],
            graph["resource"]["openshell_gateway_storage"]
        );
    }
    #[test]
    fn podman_gateway_keeps_its_native_lifecycle_and_image_policy() {
        let source =
            Document::parse(include_bytes!("../tests/fixtures/config/spark.yaml").as_slice())
                .unwrap();
        let mut document =
            Document::parse(include_bytes!("../tests/fixtures/config/local.yaml").as_slice())
                .unwrap();
        document.spec.gateway = source.spec.gateway;
        let gateway = document.spec.gateway.as_managed_mut().unwrap();
        let mut local = gateway.local().unwrap().clone();
        local.image_pull_policy = Some(ImagePullPolicy::Always);
        gateway.target = crate::config::ManagedTarget::Podman(local);
        let generations = crate::state::Record::new(document.clone())
            .unwrap()
            .generations;
        let graph = crate::compile::compile_runtime(&document, &generations, "0.1.0").unwrap();
        assert!(graph["resource"]["docker_container"].is_null());
        assert_eq!(
            graph["data"]["openshell_gateway"]["current"]["depends_on"],
            json!(["openshell_podman_gateway.runtime"])
        );
        assert_eq!(
            graph["resource"]["openshell_podman_gateway"]["runtime"]["image_pull_policy"],
            "Always"
        );
        let storage = Spec::from_values(
            crate::managed::GATEWAY_STORAGE_KIND,
            &graph["resource"]["openshell_gateway_storage"]["runtime"]
                .as_object()
                .unwrap()
                .iter()
                .filter_map(|(name, value)| Some((name.clone(), value.as_str()?.to_owned())))
                .collect(),
        )
        .unwrap();
        assert_eq!(storage.layout, 0);
    }
    #[test]
    fn delegated_compute_uses_provider_identity_and_preserves_retained_storage() {
        let document =
            Document::parse(include_bytes!("../tests/fixtures/config/spark.yaml").as_slice())
                .unwrap();
        let generations: Generations = [
            "workspace",
            "provider",
            "sandbox",
            "managed_gateway",
            "inference_service",
        ]
        .map(|kind| (kind.into(), "b".repeat(32)))
        .into();
        let (mut graph, mut raw) = runtime_graph(&document, &generations, "0.1.0").unwrap();
        for target in raw
            .iter_mut()
            .filter(|target| target.kind == "inference_service")
        {
            target
                .values
                .insert("image_pull_policy".into(), "Never".into());
        }
        // Capacity gating is removed by the compiler activation; it is not a
        // Docker-provider responsibility.
        graph.as_object_mut().unwrap().remove("data");
        for service in graph["resource"]["nemoclaw_inference_service"]
            .as_object_mut()
            .unwrap()
            .values_mut()
        {
            service.as_object_mut().unwrap().remove("lifecycle");
        }
        configure(&mut graph, &raw, None).unwrap();
        let container = &graph["resource"]["docker_container"]["inference_service_inference_qwen"];
        assert_eq!(container["gpus"], "all");
        assert_eq!(container["must_run"], true);
        assert!(
            container["image"]
                .as_str()
                .unwrap()
                .starts_with("${data.docker_image.")
        );
        assert_eq!(
            container["labels"],
            json!([
                { "label": crate::managed::OWNER_LABEL, "value": document.metadata.uid },
                { "label": "nemoclaw.nvidia.com/memory-limit-gib", "value": "104" }
            ])
        );
        assert!(container.get("lifecycle").is_none());
        assert_eq!(
            graph["resource"]["docker_volume"]["inference_storage_inference_qwen"]["lifecycle"]["prevent_destroy"],
            true
        );
        let compiled = targets(&raw).unwrap();
        assert!(compiled.iter().any(|target| target.address
            == "docker_container.inference_service_inference_qwen"
            && target.kind == "inference_service"));
        assert!(
            compiled
                .iter()
                .any(|target| target.kind == "docker_image_data")
        );
        assert!(is_disposable(
            "docker_container.inference_service_inference_qwen"
        ));
        assert!(!is_disposable("vllm_credential_storage.inference_qwen"));
    }
    #[test]
    fn omitted_image_policy_uses_provider_acquisition_and_never_only_reads_local_images() {
        let document =
            Document::parse(include_bytes!("../tests/fixtures/config/spark.yaml").as_slice())
                .unwrap();
        let generations: Generations = [
            "workspace",
            "provider",
            "sandbox",
            "managed_gateway",
            "inference_service",
        ]
        .map(|kind| (kind.into(), "b".repeat(32)))
        .into();
        let (_, raw) = runtime_graph(&document, &generations, "0.1.0").unwrap();
        let mut service = raw
            .into_iter()
            .find(|target| target.kind == "inference_service")
            .unwrap();
        service.values.remove("image_pull_policy");
        assert_eq!(image(&service).unwrap().kind, "docker_image");
        service
            .values
            .insert("image_pull_policy".into(), "Never".into());
        assert_eq!(image(&service).unwrap().kind, "docker_image_data");
    }
    #[test]
    fn shared_image_rejects_incompatible_target_architectures() {
        let document = Document::parse(
            include_bytes!("../../../examples/platforms/docker/vllm/dgx-spark/two-models.yaml")
                .as_slice(),
        )
        .unwrap();
        let generations: Generations = [
            "workspace",
            "provider",
            "sandbox",
            "managed_gateway",
            "inference_service",
        ]
        .map(|kind| (kind.into(), "b".repeat(32)))
        .into();
        let (_, mut raw) = runtime_graph(&document, &generations, "0.1.0").unwrap();
        let service = raw
            .iter_mut()
            .find(|target| target.kind == "inference_service")
            .unwrap();
        let mut spec = spec(service).unwrap();
        spec.process.as_mut().unwrap().architecture = "amd64".into();
        service
            .values
            .insert("spec".into(), serde_json::to_string(&spec).unwrap());
        assert!(matches!(
            targets(&raw),
            Err(Error::State("conflicting image target platforms"))
        ));
    }
    #[test]
    fn remote_network_and_pulled_images_are_shared_by_engine_and_digest() {
        let document = Document::parse(
            include_bytes!("../../../examples/platforms/docker/vllm/dgx-spark/two-models.yaml")
                .as_slice(),
        )
        .unwrap();
        let generations: Generations = [
            "workspace",
            "provider",
            "sandbox",
            "managed_gateway",
            "inference_service",
        ]
        .map(|kind| (kind.into(), "b".repeat(32)))
        .into();
        let (mut graph, mut raw) = runtime_graph(&document, &generations, "0.1.0").unwrap();
        raw.retain(|target| target.kind != crate::managed::GATEWAY_KIND);
        for target in raw
            .iter_mut()
            .filter(|target| target.kind == "inference_service")
        {
            target
                .values
                .insert("image_pull_policy".into(), "IfNotPresent".into());
            let mut spec = spec(target).unwrap();
            let process = spec.process.as_mut().unwrap();
            process.engine = "ssh://gpu-box".into();
            process.create_network = true;
            target
                .values
                .insert("spec".into(), serde_json::to_string(&spec).unwrap());
        }
        let compiled = targets(&raw).unwrap();
        assert_eq!(
            compiled
                .iter()
                .filter(|target| target.kind == "docker_network")
                .count(),
            1
        );
        assert_eq!(
            compiled
                .iter()
                .filter(|target| target.kind == "docker_image")
                .count(),
            1
        );
        configure(&mut graph, &raw, None).unwrap();
        let image = graph["resource"]["docker_image"]
            .as_object()
            .unwrap()
            .values()
            .next()
            .unwrap();
        assert_eq!(image["keep_locally"], true);
        assert_eq!(image["platform"], "linux/arm64");
        let network = graph["resource"]["docker_network"]
            .as_object()
            .unwrap()
            .values()
            .next()
            .unwrap();
        assert!(network.get("lifecycle").is_none());
        assert_eq!(
            network["labels"],
            json!([{ "label":crate::managed::OWNER_LABEL,"value":document.metadata.uid }])
        );
        for container in graph["resource"]["docker_container"]
            .as_object()
            .unwrap()
            .values()
        {
            assert!(container["image"].as_str().unwrap().ends_with(".image_id}"));
            assert!(
                container["depends_on"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|value| value.as_str().unwrap().starts_with("docker_network."))
            );
        }
    }
    // One GPU or a list compiles to `gpus = "device=ID[,ID...]"`, which the
    // Docker provider sends as one request for those IDs, as `docker run --gpus`
    // does. The native request names the same IDs, in order, and capability.
    #[test]
    fn gpu_devices_reach_docker_as_one_device_request_in_order() {
        const UUID: &str = "GPU-79b44e99-d10d-a381-8cd6-5ccb073eaea3";
        let document =
            Document::parse(include_bytes!("../tests/fixtures/config/spark.yaml").as_slice())
                .unwrap();
        let generations = crate::state::Record::new(document.clone())
            .unwrap()
            .generations;
        let (_, mut raw) = runtime_graph(&document, &generations, "0.1.0").unwrap();
        let service = raw
            .iter_mut()
            .find(|target| target.kind == "inference_service")
            .unwrap();
        for devices in [vec!["1"], vec![UUID, "0"], vec!["2", "0", "1"]] {
            let devices: Vec<String> = devices.into_iter().map(str::to_owned).collect();
            let mut spec = spec(service).unwrap();
            spec.process.as_mut().unwrap().gpus = crate::managed::Gpus::Devices(devices.clone());
            let host = spec.container("/data").unwrap().host_config.unwrap();
            let requests = host.device_requests.unwrap();
            assert_eq!(requests.len(), 1, "{devices:?}");
            assert_eq!(requests[0].driver.as_deref(), Some(""), "{devices:?}");
            assert_eq!(requests[0].device_ids, Some(devices.clone()), "{devices:?}");
            assert_eq!(requests[0].count, None, "{devices:?}");
            assert_eq!(
                requests[0].capabilities,
                Some(vec![vec!["gpu".to_owned()]]),
                "{devices:?}"
            );
            service
                .values
                .insert("spec".into(), serde_json::to_string(&spec).unwrap());
            let attrs = container(service).unwrap();
            assert_eq!(attrs["gpus"], format!("device={}", devices.join(",")));
            assert!(attrs.get("device_requests").is_none(), "{attrs}");
        }
    }
}

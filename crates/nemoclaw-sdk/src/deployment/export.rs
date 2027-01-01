// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use super::*;

/// Refuse `bindings` unless they bind exactly the resources in `targets`,
/// settled, with the typed settings the targets declare.
pub(super) fn bindings_match(
    targets: &[Target],
    bindings: &BTreeMap<String, StateBinding>,
) -> Result<(), Error> {
    if bindings.values().any(|binding| !binding.deposed.is_empty()) {
        return Err(Error::Conflict(
            "replacement cleanup is unfinished; apply again before exporting",
        ));
    }
    let targets: Vec<_> = targets
        .iter()
        .filter(|target| !target.address.starts_with("data."))
        .collect();
    if bindings.len() != targets.len() {
        return Err(Error::Conflict(
            "export requires all declared resource bindings",
        ));
    }
    for target in &targets {
        let binding = bindings.get(&target.address).ok_or(Error::Conflict(
            "export requires established resource identity",
        ))?;
        if !plan::disposable(&target.address)
            && (target.values.contains_key("spec")
                // Gateways, their storage, and Kubernetes resources are typed.
                || target.values.contains_key("compute_driver")
                || crate::services::resource_behavior(&target.kind).retained_storage)
            && binding.differs(&target.values)
        {
            return Err(Error::Conflict(
                "resource state differs from intent; nothing exported",
            ));
        }
    }
    Ok(())
}

impl Deployment {
    pub async fn export(&self, cancel: &CancellationToken) -> Result<Document, Error> {
        Box::pin(self.export_inner(cancel)).await
    }

    // Refresh an opaque state copy with provider configuration only. OpenTofu's
    // refresh-only mode reads the existing resources without planning mutations;
    // omitting data sources avoids running deployment readiness during export.
    pub(super) async fn export_observations(
        &self,
        bundle: &Bundle,
        store: &Store,
        record: &Record,
        cancel: &CancellationToken,
    ) -> Result<BTreeMap<String, Value>, Error> {
        let compiled = compile::deployment_graph(
            &record.document,
            &record.generations,
            &bundle.manifest.version,
        )?;
        let graph = compiled.graph;
        let targets: Vec<_> = compiled
            .objects
            .into_iter()
            .chain(compiled.runtime)
            .collect();
        let temporary = tempfile::Builder::new()
            .prefix(".export-")
            .tempdir_in(&store.directory)
            .map_err(|_| Error::State("cannot create export observation directory"))?;
        let stage = Store::open(temporary.path())?;
        fs::copy(
            store.directory.join("terraform.tfstate"),
            stage.directory.join("terraform.tfstate"),
        )
        .map_err(|_| Error::State("export requires readable deployment state"))?;
        self.initialize(bundle, &stage, &observation_configuration(&graph), cancel)
            .await?;
        let schema_environment = crate::state::schema_environment(&stage.directory);
        let bindings = stage.bindings(&bundle.tofu(), cancel).await?;
        bindings_match(&targets, &bindings)?;
        let targets: Vec<_> = targets
            .iter()
            .filter(|target| !target.address.starts_with("data."))
            .collect();
        let environment = self.provider_environment(&record.document, &stage.directory, true)?;
        crate::process::run(
            &stage.directory,
            &bundle.tofu(),
            &[
                "plan",
                "-refresh-only",
                "-input=false",
                "-no-color",
                "-out=export.plan",
            ],
            &environment,
            cancel,
        )
        .await?;
        let bytes = crate::process::run(
            &stage.directory,
            &bundle.tofu(),
            &["show", "-json", "export.plan"],
            &schema_environment,
            cancel,
        )
        .await?;
        let plan: Value = serde_json::from_slice(&bytes)
            .map_err(|_| Error::State("invalid OpenTofu export observation"))?;
        if plan["format_version"]
            .as_str()
            .and_then(|version| version.split('.').next())
            != Some("1")
        {
            return Err(Error::State(
                "unsupported OpenTofu export observation version",
            ));
        }
        // The public plan's prior_state is the state after provider refresh,
        // before configuration planning. With a provider-only configuration,
        // planned_values excludes orphan resources even in refresh-only mode.
        let mut observations = crate::state::parse_resources(&plan["prior_state"]["values"])?;
        observations.retain(|address, _| !address.starts_with("data."));
        if observations.len() != bindings.len() {
            return Err(Error::Conflict(
                "resource is confirmed absent; no configuration exported",
            ));
        }
        for (address, binding) in bindings {
            if observations
                .get(&address)
                .and_then(|row| row.get("id"))
                .and_then(Value::as_str)
                != Some(binding.id.as_str())
            {
                return Err(crate::ObservationError::BindingMismatch.into());
            }
        }
        for target in targets {
            validate_projection(target, &observations[&target.address])?;
        }
        Ok(observations)
    }

    async fn export_inner(&self, cancel: &CancellationToken) -> Result<Document, Error> {
        let (bundle, store) = self.open()?;
        let record = store.load()?.ok_or(Error::Conflict(
            "no saved deployment configuration; apply a configuration before exporting",
        ))?;
        if record.pending() {
            return Err(Error::Conflict(
                "cannot export while apply is unfinished; run apply again with the same configuration and state directory",
            ));
        }
        if record.destroying() {
            return Err(Error::Conflict(
                "cannot export while destroy is unfinished; run destroy again with the same state directory",
            ));
        }
        if record.destroyed() {
            return Err(Error::Conflict(
                "cannot export a destroyed deployment; apply its configuration again using the same state directory before exporting",
            ));
        }

        (self.progress)(Progress::Exporting);
        let observations = self
            .export_observations(&bundle, &store, &record, cancel)
            .await?;
        if cancel.is_cancelled() {
            return Err(Error::Cancelled);
        }
        exported(record.document, &record.generations, &observations)
    }
}

/// The saved document, once the observed OpenShell objects agree with what it
/// compiles to. Observations are the refreshed state's attributes by address.
/// The graph's provider configuration and the variables it reads, without
/// resources or data sources.
fn observation_configuration(graph: &Value) -> Value {
    let mut configuration = json!({"terraform":graph["terraform"], "provider":graph["provider"]});
    if let Some(variables) = graph.get("variable") {
        configuration["variable"] = variables.clone();
    }
    configuration
}

pub(super) fn exported(
    mut document: Document,
    generations: &compile::Generations,
    observations: &BTreeMap<String, Value>,
) -> Result<Document, Error> {
    consistent_provider_credentials(&document, generations, observations)?;
    for target in compile::targets(&document, generations)? {
        // An agent configuration is derived from the document; OpenTofu
        // holds it only to replace the agent's sandbox.
        if target.address.starts_with("data.")
            || plan::disposable(&target.address)
            || target.kind == compile::AGENT_CONFIGURATION
        {
            continue;
        }
        let mut observation = observations
            .get(&target.address)
            .cloned()
            .ok_or(Error::State("incomplete provider export observation"))?;
        // Typed OpenShell inputs return to the JSON their rows carry.
        for input in nemoclaw_openshell::structured_inputs(&target.kind) {
            if let Some(object) = observation.as_object_mut()
                && let Some(value) = object.remove(input.attribute)
            {
                let encoded = input
                    .row_value(value)
                    .map_err(|_| Error::State("invalid provider export observation"))?;
                object.insert(input.field.into(), json!(encoded.unwrap_or_default()));
            }
        }
        let observed: Row = serde_json::from_value(observation)
            .map_err(|_| Error::State("invalid provider export observation"))?;
        let mut expected = target.values;
        expected.insert("id".into(), observed["id"].clone());
        match target.kind.as_str() {
            "inference" => export_provider(&mut document, &expected, &observed)?,
            "api" => export_api(&expected, &observed)?,
            "sandbox" => export_sandbox(&expected, &observed)?,
            _ => {}
        }
    }
    document.validate()?;
    Ok(document)
}

fn validate_projection(target: &Target, observed: &Value) -> Result<(), Error> {
    if target.address.starts_with("docker_container.") {
        let name = match target.values.get("name") {
            Some(name) => name.clone(),
            None => {
                serde_json::from_str::<crate::managed::Spec>(&target.values["spec"])
                    .map_err(|_| Error::State("invalid runtime intent"))?
                    .name
            }
        };
        if observed["name"]
            .as_str()
            .map(|name| name.trim_start_matches('/'))
            != Some(name.as_str())
        {
            return Err(crate::ObservationError::BindingMismatch.into());
        }
    }
    if plan::disposable(&target.address) {
        return Ok(());
    }
    // Providers validate observations against their prior bindings. Export also
    // requires that the observed identity still belongs to this document.
    for field in ["name", "workspace", "owner", "generation"] {
        if let Some(expected) = target.values.get(field)
            && observed[field].as_str() != Some(expected)
        {
            return Err(crate::ObservationError::BindingMismatch.into());
        }
    }
    // Authored configuration cannot be exported as unchanged intent when the
    // provider reports drift. Compare JSON semantically, without harness dispatch.
    let inputs = nemoclaw_openshell::structured_inputs(&target.kind);
    for (field, expected) in &target.values {
        if field.ends_with("_json") {
            // Typed OpenShell inputs return to the JSON their rows carry; the
            // authored JSON takes the same path, which omits absent values.
            let (expected, observed) = match inputs.iter().find(|input| input.field == field) {
                Some(input) => {
                    let invalid = |_| Error::State("invalid authored export configuration");
                    let expected = input
                        .row_value(input.configuration(expected).map_err(invalid)?)
                        .map_err(invalid)?
                        .unwrap_or_default();
                    let observed = input
                        .row_value(observed[input.attribute].clone())
                        .map_err(|_| Error::State("invalid observed export configuration"))?
                        .unwrap_or_default();
                    (expected, observed)
                }
                // Other typed inputs, such as an OIDC profile's settings, are
                // observed as JSON text under their attribute name.
                None => (
                    expected.clone(),
                    observed
                        .get(field)
                        .or_else(|| {
                            field
                                .strip_suffix("_json")
                                .and_then(|name| observed.get(name))
                        })
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                ),
            };
            // An omitted optional input is empty on both sides.
            if expected.is_empty() && observed.is_empty() {
                continue;
            }
            let expected: Value = serde_json::from_str(&expected)
                .map_err(|_| Error::State("invalid authored export configuration"))?;
            let actual: Value = serde_json::from_str(&observed)
                .map_err(|_| Error::State("invalid observed export configuration"))?;
            if actual != expected {
                return Err(Error::Conflict(
                    "resource configuration drift requires inspection",
                ));
            }
        }
    }
    Ok(())
}

fn consistent_provider_credentials(
    document: &Document,
    generations: &compile::Generations,
    observations: &BTreeMap<String, Value>,
) -> Result<(), Error> {
    let selected = document.selected_providers()?;
    let mut credentials = BTreeMap::new();
    for target in compile::targets(document, generations)?
        .into_iter()
        .filter(|target| target.kind == "inference")
    {
        let Some(provider) = selected
            .iter()
            .find(|provider| provider.key == target.values["name"])
        else {
            continue;
        };
        let reference = observations
            .get(&target.address)
            .and_then(|row| row["credential_env"].as_str())
            .ok_or(Error::State("incomplete provider credential observation"))?;
        if credentials
            .insert(provider.path.clone(), reference)
            .is_some_and(|previous| previous != reference)
        {
            return Err(Error::Conflict(
                "registrations for one inference definition disagree on the credential reference; no YAML exported",
            ));
        }
    }
    Ok(())
}

/// API credentials come from selected integrations:
/// export keeps their authored definitions unchanged, and refuses when the
/// deployed resource drifted from them. Projection validation already
/// compared the typed inputs that rows carry as JSON.
fn export_api(expected: &Row, observed: &Row) -> Result<(), Error> {
    if expected
        .iter()
        .filter(|(key, _)| !key.ends_with("_json"))
        .any(|(key, value)| observed.get(key) != Some(value))
    {
        return Err(Error::Conflict("API credential drift requires inspection"));
    }
    Ok(())
}

fn export_provider(document: &mut Document, expected: &Row, observed: &Row) -> Result<(), Error> {
    if observed.get("api") != expected.get("api")
        || observed["endpoint"] != expected["endpoint"]
        || observed["credential_env"].is_empty() != expected["credential_env"].is_empty()
    {
        return Err(Error::Conflict(
            "native provider profile binding drift requires inspection",
        ));
    }
    if expected
        .get("credential_source")
        .filter(|s| !s.is_empty())
        .is_some()
    {
        if expected.get("credential_source") != observed.get("credential_source")
            || expected.get("endpoint") != observed.get("endpoint")
        {
            return Err(Error::Conflict(
                "managed inference credential or endpoint drift",
            ));
        }
        return Ok(());
    }
    let provider = document
        .selected_providers()?
        .into_iter()
        .find(|provider| provider.key == expected["name"])
        .ok_or(Error::Conflict("observed provider is not selected"))?;
    let provider = provider.definition;
    let managed = matches!(
        provider.target()?,
        crate::config::InferenceTarget::Service { .. }
    );
    if managed
        && (observed["endpoint"] != document.provider_connection(provider)?.endpoint
            || !observed["credential_env"].is_empty())
    {
        return Err(Error::Conflict("managed inference registration drifted"));
    }
    let provider = document.selected_provider_mut(&expected["name"])?;
    provider.credential = (!observed["credential_env"].is_empty()).then(|| SecretRef {
        env: observed["credential_env"].clone(),
    });
    Ok(())
}

/// A JSON input as its provider records it: typed OpenShell inputs omit
/// absent values. `None` for an empty or invalid input.
fn recorded(kind: &str, field: &str, encoded: &str) -> Option<Value> {
    if encoded.is_empty() {
        return None;
    }
    let encoded = match nemoclaw_openshell::structured_inputs(kind)
        .into_iter()
        .find(|input| input.field == field)
    {
        Some(input) => input.row_value(input.configuration(encoded).ok()?).ok()??,
        None => encoded.to_owned(),
    };
    serde_json::from_str(&encoded).ok()
}

fn export_sandbox(expected: &Row, observed: &Row) -> Result<(), Error> {
    let value = |row: &Row, key: &str| row.get(key).map(String::as_str).unwrap_or("").to_owned();
    // JSON inputs compare as the provider records them.
    let json = |row: &Row, key: &str| recorded("sandbox", key, &value(row, key));
    // CPU, memory, and GPU count compare as rows carry them; an omitted
    // declaration or observation is empty, so a live limit the document
    // never declared is drift, as is a declared one the sandbox lost.
    if value(observed, "image") != value(expected, "image")
        || ["cpu", "memory", "gpu_count"]
            .iter()
            .any(|key| value(observed, key) != value(expected, key))
        || ["policy_json", "provider_names_json"]
            .iter()
            .any(|key| json(observed, key) != json(expected, key))
    {
        return Err(Error::Conflict(
            "sandbox configuration drift requires inspection",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Observations that echo what `document` compiles to, as providers
    /// report a deployment applied from it.
    fn echoed(document: &Document, generations: &compile::Generations) -> BTreeMap<String, Value> {
        compile::targets(document, generations)
            .unwrap()
            .into_iter()
            .filter(|target| !target.address.starts_with("data."))
            .map(|target| {
                let mut row = json!(target.values);
                row["id"] = json!(format!("{}-id", target.address));
                (target.address, row)
            })
            .collect()
    }

    /// A generation for every kind `document` records.
    fn generations(document: &Document) -> compile::Generations {
        Record::new(document.clone()).unwrap().generations
    }

    /// Every example's saved document exports unchanged when the providers
    /// report what it compiled to, and a drifted sandbox or provider stops the
    /// export.
    #[test]
    fn each_example_exports_its_applied_document_and_stops_on_drift() {
        let mut exported_examples = 0;
        for (name, mut document) in super::super::tests::example_documents() {
            document.defaults();
            let generations = generations(&document);
            let observations = echoed(&document, &generations);
            assert_eq!(
                exported(document.clone(), &generations, &observations)
                    .unwrap_or_else(|error| panic!("{name}: {error}")),
                document,
                "{name}"
            );
            for (kind, field, value) in [
                ("sandbox", "image", "drifted@sha256:0"),
                ("provider", "endpoint", "https://drifted.example/v1"),
            ] {
                let Some(address) = compile::targets(&document, &generations)
                    .unwrap()
                    .into_iter()
                    .find(|target| target.kind == kind && target.values.contains_key(field))
                    .map(|target| target.address)
                else {
                    continue;
                };
                let mut drifted = observations.clone();
                drifted.get_mut(&address).unwrap()[field] = json!(value);
                assert!(
                    exported(document.clone(), &generations, &drifted).is_err(),
                    "{name}: {kind}.{field} drift was exported"
                );
            }
            // Disposable Docker objects are reconciled on apply and need no
            // observation here; export_observations requires their bindings.
            let mut missing = observations.clone();
            missing.retain(|address, _| plan::disposable(address));
            missing.extend(
                observations
                    .iter()
                    .filter(|(address, _)| !plan::disposable(address))
                    .skip(1)
                    .map(|(address, row)| (address.clone(), row.clone())),
            );
            assert!(
                exported(document.clone(), &generations, &missing).is_err(),
                "{name}: a missing observation was exported"
            );
            exported_examples += 1;
        }
        assert!(exported_examples > 20, "examples were not found");
    }

    /// A sandbox's live CPU, memory, and GPU count are part of its
    /// configuration: export refuses when they differ from what the document
    /// declares, whether the document omits them or declares other values,
    /// and accepts them when they agree.
    #[test]
    fn export_refuses_sandbox_cpu_memory_and_gpu_drift() {
        let mut document =
            Document::parse(include_bytes!("../../tests/fixtures/config/local.yaml").as_slice())
                .unwrap();
        let generations = generations(&document);
        let observations = echoed(&document, &generations);
        let address = compile::targets(&document, &generations)
            .unwrap()
            .into_iter()
            .find(|target| target.kind == "sandbox")
            .unwrap()
            .address;
        // The document declares none of them; the live sandbox reports all.
        for (field, value) in [
            ("cpu", json!("2")),
            ("memory", json!("4Gi")),
            ("gpu_count", json!(2)),
        ] {
            let mut drifted = observations.clone();
            drifted.get_mut(&address).unwrap()[field] = value;
            assert!(
                exported(document.clone(), &generations, &drifted).is_err(),
                "undeclared {field} drift was exported"
            );
        }
        // The document declares them; the live sandbox reports other values,
        // or none. State carries the GPU count as a typed number, where the
        // echoed row carries its string form.
        let sandbox = document.spec.sandboxes.get_mut("assistant").unwrap();
        sandbox.cpu = Some("1500m".into());
        sandbox.memory = Some("4Gi".into());
        sandbox.gpus = Some(1);
        let generations = self::generations(&document);
        let mut observations = echoed(&document, &generations);
        observations.get_mut(&address).unwrap()["gpu_count"] = json!(1);
        assert_eq!(
            exported(document.clone(), &generations, &observations).unwrap(),
            document
        );
        for (field, value) in [
            ("cpu", Some(json!("2"))),
            ("cpu", None),
            ("memory", Some(json!("8Gi"))),
            ("memory", None),
            ("gpu_count", Some(json!(2))),
            ("gpu_count", None),
        ] {
            let mut drifted = observations.clone();
            match value {
                Some(value) => drifted.get_mut(&address).unwrap()[field] = value,
                None => {
                    drifted
                        .get_mut(&address)
                        .unwrap()
                        .as_object_mut()
                        .unwrap()
                        .remove(field);
                }
            }
            assert!(
                exported(document.clone(), &generations, &drifted).is_err(),
                "declared {field} drift was exported"
            );
        }
    }

    /// Export refreshes with only the graph's provider configuration. Each
    /// variable that configuration reads, such as the Helm provider's
    /// kubeconfig path, must be declared in it, or OpenTofu stops before
    /// observing any resource.
    #[test]
    fn export_configuration_declares_every_variable_its_providers_read() {
        let (document, generations) = crate::deployment::tests::kubernetes_context();
        let (graph, _) = compile::compiled_runtime(&document, &generations, "0.0.0").unwrap();
        let configuration = observation_configuration(&graph);
        assert_eq!(configuration["terraform"], graph["terraform"]);
        assert_eq!(configuration["provider"], graph["provider"]);
        assert!(configuration.get("resource").is_none());
        assert!(configuration.get("data").is_none());
        let providers = configuration["provider"].to_string();
        let read: BTreeSet<&str> = providers
            .split("${var.")
            .skip(1)
            .map(|rest| rest.split('}').next().unwrap())
            .collect();
        assert!(
            read.contains(crate::kubernetes::gateway::KUBECONFIG_VARIABLE),
            "{providers}"
        );
        for variable in read {
            assert!(
                configuration["variable"].get(variable).is_some(),
                "export reads undeclared variable {variable}"
            );
        }
    }

    #[test]
    fn export_requires_shared_definition_registrations_to_agree_on_credentials() {
        let mut document =
            Document::parse(include_bytes!("../../tests/fixtures/config/local.yaml").as_slice())
                .unwrap();
        let mut second = document.spec.sandboxes["assistant"].clone();
        second.image.ref_ = format!("fixture/second@sha256:{}", "b".repeat(64));
        document.spec.sandboxes.insert("second".into(), second);
        let generations = ["workspace", "provider", "sandbox"]
            .map(|kind| (kind.into(), "a".repeat(32)))
            .into();
        let mut observations: BTreeMap<String, Value> = compile::targets(&document, &generations)
            .unwrap()
            .into_iter()
            .filter(|target| target.kind == "inference")
            .map(|target| (target.address, json!({"credential_env":"SAME_KEY"})))
            .collect();
        assert_eq!(observations.len(), 2);
        consistent_provider_credentials(&document, &generations, &observations).unwrap();
        observations.values_mut().next().unwrap()["credential_env"] = json!("OTHER_KEY");
        assert!(consistent_provider_credentials(&document, &generations, &observations).is_err());
    }

    #[test]
    fn export_rejects_configuration_and_intent_identity_drift_from_provider_observations() {
        let target = Target {
            address: "fabric_agent.agent".into(),
            kind: "agent".into(),
            values: Row::from([
                ("owner".into(), "deployment".into()),
                ("generation".into(), "generation".into()),
                ("name".into(), "agent".into()),
                (
                    "models_json".into(),
                    r#"{"default":{"model":"wanted"}}"#.into(),
                ),
                // An omitted section is empty in the row and the observation.
                ("tools_json".into(), String::new()),
            ]),
        };
        let observed = serde_json::to_value(&target.values).unwrap();
        validate_projection(&target, &observed).unwrap();
        for (key, value) in [
            ("owner", "foreign"),
            ("generation", "foreign"),
            ("models_json", r#"{"default":{"model":"changed"}}"#),
            ("tools_json", r#"{"enabled":["bash"]}"#),
        ] {
            let mut changed = observed.clone();
            changed[key] = json!(value);
            assert!(validate_projection(&target, &changed).is_err(), "{key}");
        }
        let mut reformatted = observed;
        reformatted["models_json"] = json!(r#"{ "default": { "model": "wanted" } }"#);
        validate_projection(&target, &reformatted).unwrap();
    }

    #[test]
    fn export_rejects_container_namespace_drift_from_provider_observations() {
        let target = Target {
            address: "docker_container.ollama_proxy_model".into(),
            kind: "ollama_proxy".into(),
            values: Row::from([("name".into(), "expected-proxy".into())]),
        };
        validate_projection(&target, &json!({"name":"expected-proxy"})).unwrap();
        assert!(validate_projection(&target, &json!({"name":"renamed-proxy"})).is_err());
    }

    #[tokio::test]
    async fn export_reports_recovery_for_each_saved_operation_state_without_changing_files() {
        let bundle = tempfile::tempdir().unwrap();
        let mut manifest = crate::bundle::Manifest {
            version: "0.1.0".into(),
            rust: "fixture".into(),
            opentofu: compile::OPENTOFU_VERSION.into(),
            files: BTreeMap::new(),
        };
        for name in crate::bundle::required_files(&manifest.version).unwrap() {
            let path = bundle.path().join(&name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, b"not an executable").unwrap();
            manifest
                .files
                .insert(name, crate::bundle::hash_file(&path).unwrap());
        }
        save_json(&bundle.path().join("manifest.json"), &manifest).unwrap();
        let document =
            Document::parse(include_bytes!("../../tests/fixtures/config/local.yaml").as_slice())
                .unwrap();
        for (flags, expected) in [
            (
                None,
                "no saved deployment configuration; apply a configuration before exporting",
            ),
            (
                Some((true, false, false)),
                "cannot export while apply is unfinished; run apply again with the same configuration and state directory",
            ),
            (
                Some((false, true, false)),
                "cannot export while destroy is unfinished; run destroy again with the same state directory",
            ),
            (
                Some((false, false, true)),
                "cannot export a destroyed deployment; apply its configuration again using the same state directory before exporting",
            ),
        ] {
            let state = tempfile::tempdir().unwrap();
            let intent = state.path().join("intent.json");
            if let Some((pending, destroying, destroyed)) = flags {
                let mut record = Record::new(document.clone()).unwrap();
                if pending {
                    let target = compile::targets(&document, &record.generations)
                        .unwrap()
                        .remove(0);
                    record.begin_apply(&document, [(target.address, target.values)].into());
                }
                if destroying {
                    record.begin_destroy();
                }
                if destroyed {
                    record.finish_destroy();
                }
                Store::open(state.path()).unwrap().save(&record).unwrap();
            }
            let before = fs::read(&intent).ok();
            let resource_state = state.path().join("terraform.tfstate");
            fs::write(&resource_state, br#"{"version":4,"resources":[]}"#).unwrap();
            let before_resources = fs::read(&resource_state).unwrap();
            let deployment = Deployment::new(state.path(), bundle.path());
            let error = deployment
                .export(&CancellationToken::new())
                .await
                .unwrap_err();
            assert_eq!(error.to_string(), expected, "{flags:?}");
            assert_eq!(fs::read(&intent).ok(), before);
            assert_eq!(fs::read(&resource_state).unwrap(), before_resources);
        }
    }

    fn provider_row(document: &Document) -> Row {
        let record = Record::new(document.clone()).unwrap();
        compile::targets(document, &record.generations)
            .unwrap()
            .into_iter()
            .find(|target| target.kind == "inference")
            .unwrap()
            .values
    }

    /// What the provider reports for `target`: its values, with each typed
    /// input under its attribute.
    fn observation(target: &Target) -> Value {
        let inputs = nemoclaw_openshell::structured_inputs(&target.kind);
        let mut observed = json!({"id": "observed"});
        for (field, value) in &target.values {
            match inputs.iter().find(|input| input.field == field) {
                Some(input) => {
                    observed[input.attribute] = serde_json::from_str(value).unwrap();
                }
                None => observed[field] = json!(value),
            }
        }
        observed
    }

    #[test]
    fn export_rejects_an_api_registration_that_drifted() {
        // Search APIs whose rules admit only their search requests.
        for (provider, endpoint, auth_style, rules) in [
            (
                "tavily",
                "https://api.tavily.com",
                "bearer",
                json!([{"allow":{"method":"POST","path":"/search"}}]),
            ),
            (
                "brave",
                "https://api.search.brave.com",
                "header",
                json!([{"allow":{"method":"GET","path":"/res/v1/web/search"}}]),
            ),
        ] {
            for scope in ["deployment", "sandbox", "agent"] {
                let mut document = Document::parse(
                    include_str!("../../tests/fixtures/config/local.yaml").as_bytes(),
                )
                .unwrap();
                let mut search = json!({"kind":"api", "endpoints":[endpoint],
                    "credential":{"env":"SEARCH_KEY"}, "sandboxEnv":"SEARCH_KEY",
                    "authStyle":auth_style, "rules":rules});
                if auth_style == "header" {
                    search["headerName"] = json!("X-Subscription-Token");
                }
                let definitions = serde_json::from_value(json!({ "search": search })).unwrap();
                let sandbox = document.spec.sandboxes.get_mut("assistant").unwrap();
                sandbox.agent.integration_refs = vec!["search".into()];
                match scope {
                    "deployment" => document.spec.integrations = definitions,
                    "sandbox" => sandbox.integrations = definitions,
                    _ => {
                        sandbox.agent.integration_refs.clear();
                        sandbox.agent.integrations = definitions;
                    }
                }
                let record = Record::new(document.clone()).unwrap();
                let target = compile::targets(&document, &record.generations)
                    .unwrap()
                    .into_iter()
                    .find(|target| target.kind == "api")
                    .unwrap();
                // Typed inputs are compared as the JSON rows carry.
                let observed = observation(&target);
                validate_projection(&target, &observed).unwrap();
                for (attribute, replacement) in [
                    ("endpoints", json!(["https://search.example.com"])),
                    (
                        "rest",
                        json!({"rules":[{"allow":{"method":"GET","path":"/**"}}]}),
                    ),
                ] {
                    let mut drifted = observed.clone();
                    drifted[attribute] = replacement;
                    assert!(
                        validate_projection(&target, &drifted).is_err(),
                        "{provider}/{scope}/{attribute}"
                    );
                }
                // The other inputs are compared as rows carry them.
                let mut expected = target.values.clone();
                expected.insert("id".into(), "observed".into());
                export_api(&expected, &expected).unwrap();
                for field in [
                    "credential_env",
                    "sandbox_env",
                    "auth_style",
                    "name",
                    "workspace",
                    "owner",
                    "generation",
                ] {
                    for replacement in [Some("foreign"), None] {
                        let mut drifted = expected.clone();
                        if let Some(value) = replacement {
                            drifted.insert(field.into(), value.into());
                        } else {
                            drifted.remove(field);
                        }
                        assert!(
                            export_api(&expected, &drifted).is_err(),
                            "{provider}/{scope}/{field}/{replacement:?}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn export_preserves_external_provider_references() {
        let mut document =
            Document::parse(include_str!("../../tests/fixtures/config/local.yaml").as_bytes())
                .unwrap();
        let provider = document.spec.inference_providers.get_mut("local").unwrap();
        provider.endpoint = "https://models.example/v1".into();
        provider.credential = Some(SecretRef {
            env: "OLD_KEY".into(),
        });
        let expected = provider_row(&document);
        for (field, value) in [
            ("endpoint", "https://changed.example/v1"),
            ("credential_env", ""),
        ] {
            let mut drift = expected.clone();
            drift.insert(field.into(), value.into());
            let original = document.clone();
            assert!(export_provider(&mut document, &expected, &drift).is_err());
            assert_eq!(document, original);
        }
        let mut observed = expected.clone();
        observed.insert("credential_env".into(), "NEW_INFERENCE_KEY".into());
        export_provider(&mut document, &expected, &observed).unwrap();
        assert_eq!(
            document.spec.inference_providers["local"].endpoint,
            "https://models.example/v1"
        );
        assert_eq!(
            document.spec.inference_providers["local"]
                .credential
                .as_ref()
                .unwrap()
                .env,
            "NEW_INFERENCE_KEY"
        );
        document.validate().unwrap();
    }

    #[test]
    fn export_rejects_managed_registration_drift_without_rewriting_intent() {
        let document =
            Document::parse(include_str!("../../tests/fixtures/config/spark.yaml").as_bytes())
                .unwrap();
        let expected = provider_row(&document);
        for (field, value) in [
            ("endpoint", "https://foreign.example/v1"),
            ("credential_env", "FOREIGN_KEY"),
            ("api", "anthropic-messages"),
        ] {
            let mut observed = expected.clone();
            observed.insert(field.into(), value.into());
            let mut exported = document.clone();
            assert!(
                export_provider(&mut exported, &expected, &observed).is_err(),
                "{field}"
            );
            assert_eq!(exported, document);
        }
        let mut exported = document.clone();
        export_provider(&mut exported, &expected, &expected).unwrap();
        assert_eq!(exported, document);
    }
    #[test]
    fn export_updates_only_the_observed_provider_definition() {
        let mut value: serde_json::Value = serde_json::to_value(
            Document::parse(include_str!("../../tests/fixtures/config/local.yaml").as_bytes())
                .unwrap(),
        )
        .unwrap();
        value["spec"]["inferenceProviders"]["hosted"] = serde_json::json!({"provider":"openai","endpoint":"https://hosted.example/v1","credential":{"env":"OLD_KEY"}});
        let inference = &mut value["spec"]["sandboxes"]["assistant"]["agent"]["inference"];
        inference["default"] = serde_json::json!("primary");
        inference["routes"].as_array_mut().unwrap().push(serde_json::json!({"name":"smart","providerRef":"hosted","overrides":{"model":"smart"}}));
        let mut document = Document::parse(value.to_string().as_bytes()).unwrap();
        let original = document.spec.inference_providers["local"].clone();
        let record = Record::new(document.clone()).unwrap();
        let expected = compile::targets(&document, &record.generations)
            .unwrap()
            .into_iter()
            .find(|target| {
                target.kind == "inference"
                    && target.values["endpoint"] == "https://hosted.example/v1"
            })
            .unwrap()
            .values;
        let mut observed = expected.clone();
        observed.insert("credential_env".into(), "NEW_KEY".into());
        export_provider(&mut document, &expected, &observed).unwrap();
        assert_eq!(document.spec.inference_providers["local"], original);
        assert_eq!(
            document.spec.inference_providers["hosted"]
                .credential
                .as_ref()
                .unwrap()
                .env,
            "NEW_KEY"
        );
    }
}

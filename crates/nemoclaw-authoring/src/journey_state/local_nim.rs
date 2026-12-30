// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! The local NVIDIA NIM provider choice: a qualified NIM service on this
//! machine's GPU, and the agent settings it was qualified with.

use super::decision_record::{LeftLocalNim, ReplacedByNim};
use super::*;
use crate::local_nim::NimModel;

/// The service and provider name a local NIM choice writes.
const SERVICE: &str = "local-nim";
/// The only harness the local NIM models were qualified with.
const QUALIFIED_HARNESS: &str = "nvidia.fabric.openclaw";

/// The qualified NIM models the provider question may offer for `values`:
/// those `host` runs, for the harness they were qualified with.
pub(super) fn offered_nim_models(
    values: &Value,
    host: &crate::local_nim::LocalNimHost,
) -> Vec<&'static NimModel> {
    if harness_kind(values) != Some(QUALIFIED_HARNESS) || gateway_blocks_nim(values).is_some() {
        return Vec::new();
    }
    host.models()
}

/// Why `values`' gateway can't run the NIM this choice writes, which runs
/// beside a managed gateway on this machine's Docker engine. `None` while
/// the gateway allows it or is still unchosen.
pub(super) fn gateway_blocks_nim(values: &Value) -> Option<&'static str> {
    let management = values
        .pointer("/spec/gateway/management")
        .and_then(Value::as_str);
    let target = super::paths::gateway_target(values);
    let engine = values
        .pointer("/spec/gateway/target/docker/engine")
        .and_then(Value::as_str);
    (management.is_some_and(|management| management != "managed")
        || target.is_some_and(|target| target != "docker")
        || engine.is_some_and(|engine| nemoclaw_sdk::config::engine_socket(engine).is_none()))
    .then_some(
        "Local NVIDIA NIM runs only beside a managed gateway on this machine's local Docker engine.",
    )
}

/// Whether `values` already run a NIM service, which the provider choice
/// doesn't add a second of: each needs a GPU of its own.
pub(super) fn runs_nim(values: &Value) -> bool {
    values
        .pointer("/spec/services")
        .and_then(Value::as_object)
        .is_some_and(|services| {
            services
                .values()
                .any(|service| service.get("kind").and_then(Value::as_str) == Some("nim"))
        })
}

/// What the provider question says when the template already runs a NIM.
pub(super) const RUNS_NIM: &str =
    "The template already runs a NIM service; edit the template to serve another route from it.";

/// Why the provider question doesn't offer local NIM, or some of its models,
/// for `values` on `host`.
pub(super) fn local_nim_note(
    values: &Value,
    host: &crate::local_nim::LocalNimHost,
) -> Option<String> {
    if harness_kind(values) != Some(QUALIFIED_HARNESS) {
        return (*host != crate::local_nim::LocalNimHost::Unread)
            .then(|| "Local NVIDIA NIM is qualified with OpenClaw only.".to_owned());
    }
    if let Some(reason) = gateway_blocks_nim(values) {
        return Some(reason.to_owned());
    }
    host.note()
}

impl JourneyState {
    /// Whether the selected route's NIM is the one the provider choice
    /// wrote, rather than one the template came with.
    pub(super) fn chose_local_nim(&self) -> bool {
        self.decisions.before_local_nim.is_some()
            && self.route_nim().map(|(route, _, _)| route) == self.decisions.local_nim_route
    }

    pub(super) fn offered_nim_models(&self) -> Vec<&'static NimModel> {
        offered_nim_models(&self.authored.values, &self.local_nim)
    }

    /// Replace the selected route's hosted provider with a NIM service for
    /// `model`, keeping what it replaces so another provider choice restores it.
    pub(super) fn put_local_nim(&mut self, model: &NimModel) -> Result<(), Diagnostics> {
        let (route_index, hosted) = self.route_provider().ok_or_else(|| {
            diagnostic("journey", "Local NIM replaces the route's hosted provider.")
        })?;
        if self.decisions.before_local_nim.is_some() {
            return Err(diagnostic(
                "journey",
                "Local NIM already serves another route; one local NIM serves one route.",
            ));
        }
        if runs_nim(&self.authored.values) {
            return Err(diagnostic("journey", RUNS_NIM));
        }
        if self
            .authored
            .values
            .pointer(&format!("/spec/services/{SERVICE}"))
            .is_some()
            || (hosted != SERVICE
                && self
                    .authored
                    .values
                    .pointer(&format!("/spec/inferenceProviders/{SERVICE}"))
                    .is_some())
        {
            return Err(diagnostic(
                "journey",
                "The template already names a local-nim service or provider.",
            ));
        }
        let routes = routes_path(&self.authored.values)
            .ok_or_else(|| diagnostic("journey", "Inference routes are unavailable."))?;
        let route = format!("{routes}/{route_index}");
        // The sandbox's own agent, and the harness settings it reads, which
        // a reference may place in a shared harness.
        let agent = agent_path(&self.authored.values)
            .ok_or_else(|| diagnostic("journey", "The sandbox has no agent."))?;
        let settings = settings_path(&self.authored.values)
            .ok_or_else(|| diagnostic("journey", "The sandbox has no harness."))?;
        let hosted_path = format!("/spec/inferenceProviders/{}", escape_pointer(&hosted));
        let shared = self
            .routes_for_provider(&hosted)
            .into_iter()
            .any(|other| other != route_index);
        let before = self.authored.values.clone();
        let replaced = [
            (hosted_path.clone(), false),
            (format!("/spec/inferenceProviders/{SERVICE}"), true),
            (format!("/spec/services/{SERVICE}"), true),
            (format!("{route}/providerRef"), true),
            (format!("{route}/overrides"), true),
            (format!("{agent}/tools"), false),
            (format!("{agent}/skills"), false),
            (format!("{settings}/tools"), false),
        ];
        let uid = before
            .pointer("/metadata/uid")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let mut service = model.service_settings();
        // Choosing local NIM again keeps what the user gave it before.
        if let Some(left) = &self.decisions.left_local_nim {
            if let Some(credential) = &left.ngc_credential {
                service["ngcCredential"] = credential.clone();
            }
            if left.model == model.name
                && let Some(image) = &left.image
            {
                service["image"] = image.clone();
            }
        }
        // The gateway's default network is 172.30.N.0/24 from the same digest.
        service["backendNetworkCIDR"] = Value::String(format!(
            "172.31.{}.0/24",
            <sha2::Sha256 as sha2::Digest>::digest(uid.to_ascii_lowercase().as_bytes())[0]
        ));
        if let Some(gpu) = self.local_nim.gpu() {
            service["container"] = serde_json::json!({"gpuDevices": [gpu]});
        }
        let values = &mut self.authored;
        values.put_sdk_field(&format!("/spec/services/{SERVICE}"), Some(service))?;
        if !shared {
            values.put_sdk_field(&hosted_path, None)?;
        }
        values.put_sdk_field(
            &format!("/spec/inferenceProviders/{SERVICE}"),
            Some(serde_json::json!({"provider": "openai", "serviceRef": SERVICE})),
        )?;
        values.put_sdk_field(
            &format!("{route}/providerRef"),
            Some(Value::String(SERVICE.into())),
        )?;
        values.put_sdk_field(
            &format!("{route}/overrides"),
            Some(serde_json::json!({
                "model": model.name,
                // The output limit and sampling the models were qualified with.
                "maxTokens": 2048,
                "temperature": 0,
            })),
        )?;
        // A file assistant qualified without the full tool inventory.
        values.put_sdk_field(
            &format!("{agent}/tools"),
            Some(serde_json::json!({"enabled": ["read", "write"]})),
        )?;
        values.put_sdk_field(
            &format!("{agent}/skills"),
            Some(serde_json::json!({"bundled": {"enabled": false}})),
        )?;
        values.put_sdk_field(
            &format!("{settings}/tools"),
            Some(serde_json::json!({"toolSearch": false, "codeMode": false})),
        )?;
        self.decisions.selected_presets.remove(&route_index);
        self.decisions.local_nim_route = Some(route_index);
        self.decisions.before_local_nim = Some(
            replaced
                .into_iter()
                .map(|(path, nim_only)| ReplacedByNim {
                    before: before.pointer(&path).cloned(),
                    written: self.authored.values.pointer(&path).cloned(),
                    path,
                    nim_only,
                })
                .collect(),
        );
        self.reopen_changed(&before, INFERENCE_PRESET);
        self.decide_qualified_settings()?;
        self.decisions
            .reopen(&format!("{route}/overrides/model"), INFERENCE_PRESET);
        self.decisions.forget_model_settings(route_index);
        Ok(())
    }

    /// Leave the chosen local NIM before the sandbox switches to `harness`,
    /// unless it's the harness the NIM models were qualified with.
    pub(super) fn keep_local_nim_for(&mut self, harness: Option<&str>) -> Result<(), Diagnostics> {
        if self.decisions.before_local_nim.is_some() && harness != Some(QUALIFIED_HARNESS) {
            let route = self.decisions.local_nim_route;
            self.leave_local_nim()?;
            // The user didn't pick the provider NIM replaced, so ask again,
            // offering the route again if it was already finished.
            if let Some(route) = route {
                self.decisions.accepted_presets.remove(&route);
                self.position.completed_routes.remove(&route);
            }
        }
        Ok(())
    }

    /// Restore what the local NIM choice replaced.
    pub(super) fn leave_local_nim(&mut self) -> Result<(), Diagnostics> {
        let Some(replaced) = self.decisions.before_local_nim.take() else {
            return Err(diagnostic(
                "journey",
                "This local NIM service came with the template; edit the template to replace it.",
            ));
        };
        let route = self.decisions.local_nim_route.take();
        for decided in std::mem::take(&mut self.decisions.local_nim_decided) {
            self.decisions.accepted.remove(&decided);
        }
        let service = format!("/spec/services/{SERVICE}");
        if let Some(chosen) = self.authored.values.pointer(&service) {
            self.decisions.left_local_nim = Some(LeftLocalNim {
                model: chosen
                    .pointer("/model/name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                ngc_credential: chosen.get("ngcCredential").cloned(),
                image: chosen.get("image").cloned(),
            });
        }
        let before = self.authored.values.clone();
        for replaced in replaced {
            let current = before.pointer(&replaced.path).cloned();
            if replaced.nim_only || current == replaced.written {
                self.authored
                    .put_sdk_field(&replaced.path, replaced.before)?;
            }
        }
        // Drop the settings object left empty without the NIM's tool settings.
        if let Some(settings) = settings_path(&self.authored.values)
            && self
                .authored
                .values
                .pointer(&settings)
                .and_then(Value::as_object)
                .is_some_and(Map::is_empty)
        {
            self.authored.put_sdk_field(&settings, None)?;
        }
        if self
            .authored
            .values
            .pointer("/spec/services")
            .and_then(Value::as_object)
            .is_some_and(Map::is_empty)
        {
            self.authored.put_sdk_field("/spec/services", None)?;
        }
        self.reopen_changed(&before, INFERENCE_PRESET);
        // Another route may have made the restored provider a managed service,
        // whose model is decided, so join it after reopening what changed.
        if let Some(route) = route {
            self.join_managed_service(route)?;
        }
        Ok(())
    }

    /// Serve `model` from the selected route's NIM service, which keeps its
    /// NGC credential file and network but needs an image built for `model`.
    pub(super) fn put_nim_model(&mut self, model: &NimModel) -> Result<(), Diagnostics> {
        let (_, _, service) = self
            .route_nim()
            .ok_or_else(|| diagnostic("journey", "The route doesn't use a local NIM."))?;
        let path = format!("/spec/services/{}", escape_pointer(&service));
        let previous = self
            .authored
            .values
            .pointer(&path)
            .cloned()
            .unwrap_or_default();
        if previous.pointer("/model/name").and_then(Value::as_str) == Some(model.name) {
            return Ok(());
        }
        let mut settings = model.service_settings();
        for kept in [
            "ngcCredential",
            "backendNetworkCIDR",
            "container",
            "updatePolicy",
            "imagePullPolicy",
        ] {
            if let Some(value) = previous.get(kept) {
                settings[kept] = value.clone();
            }
        }
        self.authored.put_sdk_field(&path, Some(settings))?;
        self.decide_qualified_settings()?;
        let image = format!("{path}/image");
        self.decisions.reopen(&image, &format!("{path}/model/name"));
        self.decisions.defaulted.remove(&image);
        Ok(())
    }

    /// Serve `model` from a template's NIM service, keeping the template's
    /// other settings. The image is asked again, since it serves one model.
    pub(super) fn put_template_nim_model(&mut self, model: &NimModel) -> Result<(), Diagnostics> {
        let (_, _, service) = self
            .route_nim()
            .ok_or_else(|| diagnostic("journey", "The route doesn't use a local NIM."))?;
        let path = format!("/spec/services/{}", escape_pointer(&service));
        let image = format!("{path}/image");
        self.authored.put_sdk_field(
            &format!("{path}/model"),
            Some(model.service_settings()["model"].clone()),
        )?;
        self.authored.put_sdk_field(&image, None)?;
        self.decisions.reopen(&image, &format!("{path}/model/name"));
        self.decisions.defaulted.remove(&image);
        Ok(())
    }

    /// Decide the NIM service's qualified settings and the route's output
    /// limit, so only the image and NGC credential file are asked.
    fn decide_qualified_settings(&mut self) -> Result<(), Diagnostics> {
        let Some((route, _, service)) = self.route_nim() else {
            return Ok(());
        };
        for decided in std::mem::take(&mut self.decisions.local_nim_decided) {
            self.decisions.accepted.remove(&decided);
        }
        let prefix = format!("/spec/services/{}/", escape_pointer(&service));
        let asked = [
            format!("{prefix}image"),
            format!("{prefix}ngcCredential/file"),
        ];
        let max_tokens = format!(
            "{}/{route}/overrides/maxTokens",
            routes_path(&self.authored.values).unwrap_or_default()
        );
        let routes = routes_path(&self.authored.values);
        for field in crate::deployment::deployment_questions_for_values(
            &self.authored.values,
            routes.as_deref(),
        )? {
            let path = field.path;
            if ((path.starts_with(&prefix) && !asked.contains(&path)) || path == max_tokens)
                && self.decisions.accepted.insert(path.clone())
            {
                self.decisions.local_nim_decided.insert(path);
            }
        }
        Ok(())
    }

    /// Reopen each accepted field whose value differs from `before`.
    fn reopen_changed(&mut self, before: &Value, cause: &str) {
        for field in self.decisions.accepted.clone() {
            if field.starts_with('/')
                && before.pointer(&field) != self.authored.values.pointer(&field)
            {
                self.decisions.reopen(&field, cause);
                self.decisions.omitted.remove(&field);
            }
        }
    }
}

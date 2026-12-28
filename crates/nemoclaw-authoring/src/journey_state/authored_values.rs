// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Primitive writes to sparse desired state. Compound journey decisions remain
//! transitions on JourneyState.

use super::*;

/// Sparse desired-state values and authoring-only memory for inactive branches.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct AuthoredValues {
    pub(super) values: Value,
    pub(super) inactive_settings: BTreeMap<String, Value>,
    pub(super) generated_gateway_engine: bool,
    /// The port a managed gateway on a local engine takes when its target
    /// names none, because this machine already uses the default.
    pub(super) gateway_port: Option<u16>,
}

impl AuthoredValues {
    pub(super) fn new(values: Value) -> Self {
        Self {
            values,
            inactive_settings: BTreeMap::new(),
            generated_gateway_engine: false,
            gateway_port: None,
        }
    }
}

impl AuthoredValues {
    pub(super) fn put_name(&mut self, value: Value) -> Result<(), Diagnostics> {
        let root = self
            .values
            .as_object_mut()
            .ok_or_else(|| diagnostic("journey", "The document root must be an object."))?;
        let metadata = root
            .entry("metadata")
            .or_insert_with(|| Value::Object(Map::new()));
        metadata
            .as_object_mut()
            .ok_or_else(|| diagnostic("journey", "Metadata must be an object."))?
            .insert("name".into(), value);
        Ok(())
    }

    /// Generate the deployment identity when the base omits it. A supplied
    /// identity is kept so editing an existing deployment preserves it.
    pub(super) fn ensure_uid(&mut self) -> Result<(), Diagnostics> {
        let root = self
            .values
            .as_object_mut()
            .ok_or_else(|| diagnostic("journey", "The document root must be an object."))?;
        let metadata = root
            .entry("metadata")
            .or_insert_with(|| Value::Object(Map::new()))
            .as_object_mut()
            .ok_or_else(|| diagnostic("journey", "Metadata must be an object."))?;
        if !metadata.contains_key("uid") {
            metadata.insert("uid".into(), Value::String(new_deployment_uid()?));
        }
        Ok(())
    }

    pub(super) fn put_harness(
        &mut self,
        position: &JourneyPosition,
        value: Value,
        starting_values: &BTreeMap<String, Vec<(String, Value)>>,
    ) -> Result<(), Diagnostics> {
        let next = value
            .as_str()
            .ok_or_else(|| diagnostic("journey", "Harness must be a string."))?
            .to_owned();
        let previous = harness_kind(&self.values).map(str::to_owned);
        if previous.as_deref() != Some(&next)
            && let Some(old) = &previous
            && let Some(settings) =
                settings_path(&self.values).and_then(|path| self.values.pointer(&path))
        {
            self.inactive_settings.insert(old.clone(), settings.clone());
        }
        let sandbox = sandbox_path(&self.values)
            .ok_or_else(|| diagnostic("journey", "The v1 journey requires one sandbox object."))?;
        let inline = format!("{sandbox}/harness");
        let owner_path = harness_path(&self.values)
            .or_else(|| {
                position
                    .selected_forms
                    .get(&sandbox)
                    .filter(|form| *form == "harness")
                    .map(|_| inline.clone())
            })
            .ok_or_else(|| diagnostic("journey", "Harness is unavailable."))?;
        let harness = if owner_path == inline {
            self.values
                .pointer_mut(&sandbox)
                .and_then(Value::as_object_mut)
                .ok_or_else(|| {
                    diagnostic("journey", "The v1 journey requires one sandbox object.")
                })?
                .entry("harness")
                .or_insert_with(|| Value::Object(Map::new()))
        } else {
            self.values
                .pointer_mut(&owner_path)
                .ok_or_else(|| diagnostic("journey", "Referenced harness is unavailable."))?
        };
        let harness = harness
            .as_object_mut()
            .ok_or_else(|| diagnostic("journey", "Harness must be an object."))?;
        if previous.as_deref() != Some(&next) {
            harness.remove("settings");
            if let Some(settings) = self.inactive_settings.get(&next) {
                harness.insert("settings".into(), settings.clone());
            }
        }
        harness.insert("kind".into(), Value::String(next.clone()));
        if previous.as_deref() != Some(&next) {
            // The previous harness's starting values leave with it unless the
            // person changed them.
            for (path, value) in previous
                .and_then(|previous| starting_values.get(&previous))
                .into_iter()
                .flatten()
            {
                if self.values.pointer(path) == Some(value) {
                    self.remove_pruning_empty(path);
                }
            }
        }
        // The chosen harness's starting values fill what is unset.
        for (path, value) in starting_values.get(&next).into_iter().flatten() {
            if self.values.pointer(path).is_none() {
                self.put_sdk_field(path, Some(value.clone()))?;
            }
        }
        Ok(())
    }

    /// Remove the value at `pointer` and any object it leaves empty.
    fn remove_pruning_empty(&mut self, pointer: &str) {
        let mut path = pointer;
        while let Some((parent, property)) = path.rsplit_once('/') {
            let property = property.replace("~1", "/").replace("~0", "~");
            let Some(object) = self
                .values
                .pointer_mut(parent)
                .and_then(Value::as_object_mut)
            else {
                return;
            };
            object.remove(&property);
            if !object.is_empty() || parent.is_empty() {
                return;
            }
            path = parent;
        }
    }

    pub(super) fn put_setting(
        &mut self,
        pointer: &str,
        value: Option<Value>,
    ) -> Result<(), Diagnostics> {
        let harness = self
            .values
            .pointer_mut(
                &harness_path(&self.values)
                    .ok_or_else(|| diagnostic("journey", "Harness is unavailable."))?,
            )
            .and_then(Value::as_object_mut)
            .ok_or_else(|| diagnostic("journey", "Harness must be an object."))?;
        let settings = harness
            .entry("settings")
            .or_insert_with(|| Value::Object(Map::new()));
        crate::settings::put(settings, pointer, value)
    }

    pub(super) fn put_native_field(
        &mut self,
        owner: NativeSettingOwner,
        path: &str,
        value: Option<Value>,
    ) -> Result<(), Diagnostics> {
        let root = match owner {
            NativeSettingOwner::Workflow => agent_path(&self.values)
                .ok_or_else(|| diagnostic("journey", "Agent is unavailable."))?,
            NativeSettingOwner::Model(route) => format!(
                "{}/{}",
                routes_path(&self.values)
                    .ok_or_else(|| diagnostic("journey", "Inference routes are unavailable."))?,
                route
            ),
        };
        let owner_object = self
            .values
            .pointer_mut(&root)
            .and_then(Value::as_object_mut)
            .ok_or_else(|| diagnostic("journey", "The native setting owner is unavailable."))?;
        let omitted = value.is_none();
        // Containers an omission leaves empty, innermost first, are removed so
        // an omitted setting does not author `settings: {}`.
        let containers: &[&str] = if owner == NativeSettingOwner::Workflow {
            &["workflow"]
        } else {
            &["overrides", "settings"]
        };
        let settings = if owner == NativeSettingOwner::Workflow {
            owner_object
                .entry("workflow")
                .or_insert_with(|| Value::Object(Map::new()))
        } else {
            owner_object
                .entry("overrides")
                .or_insert_with(|| Value::Object(Map::new()))
                .as_object_mut()
                .ok_or_else(|| diagnostic("journey", "Route overrides must be an object."))?
                .entry("settings")
                .or_insert_with(|| Value::Object(Map::new()))
        };
        crate::settings::put(settings, path, value)?;
        if omitted {
            prune_empty(owner_object, containers);
        }
        Ok(())
    }

    pub(super) fn put_sdk_field(
        &mut self,
        pointer: &str,
        value: Option<Value>,
    ) -> Result<(), Diagnostics> {
        let (parent, property) = pointer
            .rsplit_once('/')
            .ok_or_else(|| diagnostic("journey", "Invalid SDK field path."))?;
        let property = property.replace("~1", "/").replace("~0", "~");
        if value.is_none() && self.values.pointer(parent).is_none() {
            return Ok(());
        }
        let mut current = &mut self.values;
        for segment in parent.split('/').skip(1) {
            let key = segment.replace("~1", "/").replace("~0", "~");
            current = match current {
                Value::Array(items) => {
                    let index = key
                        .parse::<usize>()
                        .map_err(|_| diagnostic("journey", "Invalid SDK array index."))?;
                    items
                        .get_mut(index)
                        .ok_or_else(|| diagnostic("journey", "SDK array index is unavailable."))?
                }
                Value::Object(object) => object
                    .entry(key)
                    .or_insert_with(|| Value::Object(Map::new())),
                _ => {
                    return Err(diagnostic(
                        "journey",
                        "The SDK field's parent is not an object.",
                    ));
                }
            };
        }
        let object = current
            .as_object_mut()
            .ok_or_else(|| diagnostic("journey", "The SDK field's parent is not an object."))?;
        if let Some(value) = value {
            object.insert(property, value);
        } else {
            object.remove(&property);
        }
        Ok(())
    }

    /// Remove sibling fields that the SDK schema defined before a write but no
    /// longer defines, such as fields of the previous gateway form. A sibling
    /// both forms define with different schemas, such as the gateway's
    /// target, loses its own fields the same way.
    pub(super) fn remove_inactive_siblings(&mut self, pointer: &str, before: &Value) {
        let Some((parent, _)) = pointer.rsplit_once('/') else {
            return;
        };
        self.remove_inactive_fields(parent, Some(pointer), before, 0);
    }

    fn remove_inactive_fields(
        &mut self,
        parent: &str,
        written: Option<&str>,
        before: &Value,
        depth: usize,
    ) {
        if depth >= 16 {
            return;
        }
        let Some(fields) = self.values.pointer(parent).and_then(Value::as_object) else {
            return;
        };
        let mut inactive = Vec::new();
        let mut changed = Vec::new();
        for (key, value) in fields {
            let field = format!("{parent}/{}", escape_pointer(key));
            if Some(field.as_str()) == written {
                continue;
            }
            let Some((was, _)) = sdk_field_schema_for(before, &field) else {
                continue;
            };
            match sdk_field_schema_for(&self.values, &field) {
                None => inactive.push(key.clone()),
                Some((now, _)) if now != was && value.is_object() => changed.push(field),
                Some(_) => {}
            }
        }
        if let Some(fields) = self
            .values
            .pointer_mut(parent)
            .and_then(Value::as_object_mut)
        {
            for key in inactive {
                fields.remove(&key);
            }
        }
        for field in changed {
            self.remove_inactive_fields(&field, None, before, depth + 1);
        }
    }

    /// Target a managed gateway at the local engine that answered for the
    /// chosen target. Without one, a generated engine is withdrawn rather
    /// than left pointing at another target's engine.
    pub(super) fn sync_gateway_engine_for_target(
        &mut self,
        answered_engines: &[DiscoveryRequest],
    ) -> Result<(), Diagnostics> {
        if self
            .values
            .pointer("/spec/gateway/management")
            .and_then(Value::as_str)
            != Some("managed")
        {
            return Ok(());
        }
        let Some((target, path)) = gateway_engine(&self.values) else {
            // A cluster target has no engine to generate.
            self.generated_gateway_engine = false;
            return Ok(());
        };
        if self.values.pointer(&path).is_some() && !self.generated_gateway_engine {
            return Ok(());
        }
        let engine = answered_engines
            .iter()
            .find(|request| request.compute_driver.as_str() == target)
            .map(|request| Value::String(request.engine.clone()));
        if engine.is_none() && !self.generated_gateway_engine {
            return Ok(());
        }
        self.generated_gateway_engine = engine.is_some();
        self.put_sdk_field(&path, engine)
    }
}

impl AuthoredValues {
    /// Give a managed gateway's target [`Self::gateway_port`] when the
    /// target takes a port and names none, so a runtime chosen later keeps it.
    pub(super) fn sync_gateway_port(&mut self) -> Result<(), Diagnostics> {
        let Some(port) = self.gateway_port else {
            return Ok(());
        };
        if self
            .values
            .pointer("/spec/gateway/management")
            .and_then(Value::as_str)
            != Some("managed")
        {
            return Ok(());
        }
        let Some(target) = gateway_target(&self.values) else {
            return Ok(());
        };
        let path = format!("{GATEWAY_TARGET}/{}/port", escape_pointer(target));
        if sdk_field_schema_for(&self.values, &path).is_none()
            || self.values.pointer(&path).is_some()
        {
            return Ok(());
        }
        self.put_sdk_field(&path, Some(Value::from(port)))
    }
}

/// Remove the empty objects `object/keys[0]/keys[1]/…` leaves, innermost
/// first, including empty objects nested within the innermost.
fn prune_empty(object: &mut Map<String, Value>, keys: &[&str]) {
    fn empty_tree(value: &mut Value) -> bool {
        let Some(object) = value.as_object_mut() else {
            return false;
        };
        object.retain(|_, child| !empty_tree(child));
        object.is_empty()
    }
    let Some((first, rest)) = keys.split_first() else {
        return;
    };
    let Some(child) = object.get_mut(*first) else {
        return;
    };
    if let Some(inner) = child.as_object_mut() {
        if rest.is_empty() {
            inner.retain(|_, value| !empty_tree(value));
        } else {
            prune_empty(inner, rest);
        }
        if inner.is_empty() {
            object.remove(*first);
        }
    }
}

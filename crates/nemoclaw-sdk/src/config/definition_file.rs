// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Agent definition files: a NemoClawAgent file that holds an agent's Fabric
//! sections, which the agent's `definitionFile` names. See
//! internal-docs/design/configuration-concerns.md.

use super::{
    Agent, AgentDefinition, AgentDocument, AgentSections, ConfigError, Diagnostic, Document,
    FabricSection, MAX_DOCUMENT_BYTES, validation::Errors,
};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, io::Read, path::Path};

/// The kind of an agent definition file.
pub const AGENT_KIND: &str = "NemoClawAgent";

/// The Fabric sections an agent definition file holds, in Fabric's names.
pub const SECTIONS: [&str; 5] = ["instructions", "tools", "skills", "mcp", "workflow"];

const UNREAD: &str = "definitionFile must be read with the document that names it: plan, apply, or compile the document's file";

impl Agent {
    /// The agent's Fabric sections by name: those its definition file held
    /// when the document was read, or those it sets inline.
    ///
    /// # Errors
    /// Returns an error for a definition file that was never read.
    pub fn fabric_sections(
        &self,
    ) -> Result<[(&'static str, Option<&FabricSection>); 5], ConfigError> {
        let sections = match (&self.definition_file, &self.definition) {
            (None, _) => [
                &self.instructions,
                &self.tools,
                &self.skills,
                &self.mcp,
                &self.workflow,
            ],
            (Some(_), Some(definition)) => definition.sections.each(),
            (Some(_), None) => return Err(ConfigError::new(UNREAD)),
        };
        Ok(std::array::from_fn(|index| {
            (SECTIONS[index], sections[index].as_ref())
        }))
    }

    /// The agent's Fabric section `name`, as [`Agent::fabric_sections`] finds
    /// it; none for a definition file that was never read.
    pub fn fabric_section(&self, name: &str) -> Option<&FabricSection> {
        self.fabric_sections()
            .ok()?
            .into_iter()
            .find_map(|(section, value)| (section == name).then_some(value))
            .flatten()
    }

    /// Whether the agent sets any Fabric section inline.
    fn sets_sections(&self) -> bool {
        [
            &self.instructions,
            &self.tools,
            &self.skills,
            &self.mcp,
            &self.workflow,
        ]
        .iter()
        .any(|section| section.is_some())
    }
}

impl AgentSections {
    fn each(&self) -> [&Option<FabricSection>; 5] {
        [
            &self.instructions,
            &self.tools,
            &self.skills,
            &self.mcp,
            &self.workflow,
        ]
    }
}

impl Document {
    /// The first agent that names a definition file, as the JSON pointer of
    /// its `definitionFile`.
    pub(super) fn definition_file_pointer(&self) -> Option<String> {
        self.sandboxes()
            .find(|sandbox| sandbox.agent.definition_file.is_some())
            .map(|sandbox| format!("/spec/sandboxes/{}/agent/definitionFile", sandbox.name))
    }

    /// Read the definition file each agent names, relative to `directory`, and
    /// keep the sections it holds beside the agent. Agents that name one file
    /// each keep their own copy.
    pub(super) fn read_definition_files(&mut self, directory: &Path) -> Result<(), ConfigError> {
        let mut errors = Errors::default();
        let mut read = BTreeMap::<String, Option<AgentDefinition>>::new();
        for (name, sandbox) in &mut self.spec.sandboxes {
            let Some(file) = &sandbox.agent.definition_file else {
                continue;
            };
            let pointer = format!("/spec/sandboxes/{name}/agent/definitionFile");
            // A file several agents name is read, and any error reported, once.
            let definition = match read.get(&file.path) {
                Some(definition) => definition.clone(),
                None => {
                    let definition =
                        errors.check(&pointer, definition(directory, &file.path, &pointer));
                    read.insert(file.path.clone(), definition.clone());
                    definition
                }
            };
            let Some(definition) = definition else {
                continue;
            };
            if file
                .digest
                .as_ref()
                .is_some_and(|pinned| *pinned != definition.digest)
            {
                errors.push(ConfigError::at(
                    format!("{pointer}/digest"),
                    "the definition file's SHA-256 digest differs from digest; to change the agent's definition, update digest as well",
                ));
                continue;
            }
            sandbox.agent.definition = Some(definition);
        }
        errors.finish()
    }

    /// Check that each agent's definition file was read, and that what was
    /// read is that file: its path, and the digest the document pins.
    pub(super) fn validate_definition_files(&self) -> Result<(), ConfigError> {
        let mut errors = Errors::default();
        for sandbox in self.sandboxes() {
            let agent = &sandbox.agent;
            let pointer = format!("/spec/sandboxes/{}/agent", sandbox.name);
            match (&agent.definition_file, &agent.definition) {
                (Some(file), Some(definition)) => {
                    let consistent = definition.path == file.path
                        && file
                            .digest
                            .as_ref()
                            .is_none_or(|pinned| *pinned == definition.digest);
                    if !consistent {
                        errors.push(ConfigError::at(
                            format!("{pointer}/definitionFile"),
                            "the sections read for definitionFile came from another file or digest",
                        ));
                    }
                    // The schema refuses inline sections beside the file;
                    // documents built in code reach here without it.
                    if agent.sets_sections() {
                        errors.push(ConfigError::at(
                            format!("{pointer}/definitionFile"),
                            INLINE_SECTIONS,
                        ));
                    }
                }
                (Some(_), None) => {
                    errors.push(ConfigError::at(format!("{pointer}/definitionFile"), UNREAD));
                }
                (None, Some(_)) => errors.push(ConfigError::at(
                    pointer,
                    "an agent without definitionFile holds no definition file's sections",
                )),
                (None, None) => {}
            }
        }
        errors.finish()
    }

    /// The definition file sections each agent holds, by sandbox name.
    pub(crate) fn agent_definitions(&self) -> BTreeMap<String, AgentDefinition> {
        self.sandboxes()
            .filter_map(|sandbox| {
                Some((sandbox.name.to_owned(), sandbox.agent.definition.clone()?))
            })
            .collect()
    }

    /// Give each agent that names a definition file the sections in
    /// `definitions`, by sandbox name, as the saved intent keeps them.
    pub fn hold_agent_definitions(&mut self, definitions: &BTreeMap<String, AgentDefinition>) {
        for (name, sandbox) in &mut self.spec.sandboxes {
            if sandbox.agent.definition_file.is_some() {
                sandbox.agent.definition = definitions.get(name).cloned();
            }
        }
    }

    /// This document with each agent's definition file sections written
    /// inline, as export writes the applied document: it names no files.
    pub fn with_inline_definitions(mut self) -> Self {
        for sandbox in self.spec.sandboxes.values_mut() {
            let agent = &mut sandbox.agent;
            if agent.definition_file.take().is_none() {
                continue;
            }
            if let Some(definition) = agent.definition.take() {
                let AgentSections {
                    instructions,
                    tools,
                    skills,
                    mcp,
                    workflow,
                } = definition.sections;
                (
                    agent.instructions,
                    agent.tools,
                    agent.skills,
                    agent.mcp,
                    agent.workflow,
                ) = (instructions, tools, skills, mcp, workflow);
            }
        }
        self
    }
}

pub(super) const INLINE_SECTIONS: &str = "an agent with definitionFile sets none of instructions, tools, skills, mcp, and workflow inline; they come from the file";

/// The sections in the definition file at `path`, relative to `directory`.
/// Errors about the file itself name it and their line in it; others are
/// about the `definitionFile` at `pointer`.
fn definition(directory: &Path, path: &str, pointer: &str) -> Result<AgentDefinition, ConfigError> {
    let not_found = || {
        ConfigError::at(
            format!("{pointer}/path"),
            "definitionFile.path names no readable file",
        )
    };
    let mut bytes = Vec::new();
    std::fs::File::open(directory.join(path))
        .map_err(|_| not_found())?
        .take(MAX_DOCUMENT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| not_found())?;
    let in_file = |error: ConfigError| in_file(error, path);
    if bytes.len() as u64 > MAX_DOCUMENT_BYTES {
        return Err(in_file(ConfigError::new("definition file exceeds 1 MiB")));
    }
    let digest = format!("sha256:{}", super::hex(&Sha256::digest(&bytes)));
    let document = AgentDocument::parse(bytes.as_slice()).map_err(in_file)?;
    Ok(AgentDefinition {
        path: path.to_owned(),
        digest,
        sections: document.spec,
    })
}

impl AgentDocument {
    /// Read and validate a `NemoClawAgent` file's text under the deployment
    /// document's YAML restrictions and the agent definition schema.
    ///
    /// # Errors
    /// Returns an error for unreadable, oversized, malformed, or invalid input,
    /// located in the text.
    pub fn parse(input: impl Read) -> Result<Self, ConfigError> {
        let (text, tree) = super::read_yaml(input, "a NemoClawAgent definition")?;
        super::schema::validate_agent_input(&tree, &text)?;
        serde_json::from_value(tree).map_err(|_| {
            ConfigError::new("definition file contains an unknown field or invalid field type")
        })
    }
}

/// `error`'s diagnostics, each placed in the definition file at `path`.
fn in_file(error: ConfigError, path: &str) -> ConfigError {
    ConfigError::collect(error.into_diagnostics().into_iter().map(|diagnostic| {
        ConfigError::from(Diagnostic {
            file: Some(path.to_owned()),
            pointer: None,
            key: None,
            ..diagnostic
        })
    }))
    .expect("a configuration error has a diagnostic")
}

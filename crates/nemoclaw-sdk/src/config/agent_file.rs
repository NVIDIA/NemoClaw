// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Agent files: a NemoClawAgent file that holds an agent's Fabric
//! sections, which the agent's `file` names. See
//! internal-docs/design/configuration-concerns.md.

use super::{
    Agent, AgentDocument, AgentSections, ConfigError, Diagnostic, Document, FabricSection,
    MAX_DOCUMENT_BYTES, ResolvedAgentFile, validation::Errors,
};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, io::Read, path::Path};

/// The kind of an agent file.
pub const AGENT_KIND: &str = "NemoClawAgent";

/// The Fabric sections an agent file holds, in Fabric's names.
pub const SECTIONS: [&str; 5] = ["instructions", "tools", "skills", "mcp", "workflow"];

const UNREAD: &str = "agent.file must be read with the document that names it: plan, apply, or compile the document's file";

impl Agent {
    /// The agent's Fabric sections by name: those its agent file held
    /// when the document was read, or those it sets inline.
    ///
    /// # Errors
    /// Returns an error for an agent file that was never read.
    pub fn fabric_sections(
        &self,
    ) -> Result<[(&'static str, Option<&FabricSection>); 5], ConfigError> {
        let sections = match (&self.file, &self.resolved_file) {
            (None, _) => [
                &self.instructions,
                &self.tools,
                &self.skills,
                &self.mcp,
                &self.workflow,
            ],
            (Some(_), Some(resolved)) => resolved.sections.each(),
            (Some(_), None) => return Err(ConfigError::new(UNREAD)),
        };
        Ok(std::array::from_fn(|index| {
            (SECTIONS[index], sections[index].as_ref())
        }))
    }

    /// The agent's Fabric section `name`, as [`Agent::fabric_sections`] finds
    /// it; none for an agent file that was never read.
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
    /// The first agent that names an agent file, as the JSON pointer of
    /// its `file`.
    pub(super) fn agent_file_pointer(&self) -> Option<String> {
        self.sandboxes()
            .find(|sandbox| sandbox.agent.file.is_some())
            .map(|sandbox| format!("/spec/sandboxes/{}/agent/file", sandbox.name))
    }

    /// Read the agent file each agent names, relative to `directory`, and
    /// keep the sections it holds beside the agent. Agents that name one file
    /// each keep their own copy.
    pub(super) fn read_agent_files(&mut self, directory: &Path) -> Result<(), ConfigError> {
        let mut errors = Errors::default();
        let mut read = BTreeMap::<String, Option<ResolvedAgentFile>>::new();
        for (name, sandbox) in &mut self.spec.sandboxes {
            let Some(file) = &sandbox.agent.file else {
                continue;
            };
            let pointer = format!("/spec/sandboxes/{name}/agent/file");
            // A file several agents name is read, and any error reported, once.
            let resolved = match read.get(&file.path) {
                Some(resolved) => resolved.clone(),
                None => {
                    let resolved = errors.check(&pointer, resolve(directory, &file.path, &pointer));
                    read.insert(file.path.clone(), resolved.clone());
                    resolved
                }
            };
            let Some(resolved) = resolved else {
                continue;
            };
            if file
                .digest
                .as_ref()
                .is_some_and(|pinned| *pinned != resolved.digest)
            {
                errors.push(ConfigError::at(
                    format!("{pointer}/digest"),
                    "the agent file's SHA-256 digest differs from digest; to change the file, update digest as well",
                ));
                continue;
            }
            sandbox.agent.resolved_file = Some(resolved);
        }
        errors.finish()
    }

    /// Check each file's path and pin, and that the deployment still fits
    /// in one document when export writes the sections inline.
    pub(super) fn validate_agent_files(&self) -> Result<(), ConfigError> {
        let mut errors = Errors::default();
        let mut has_files = false;
        for sandbox in self.sandboxes() {
            let agent = &sandbox.agent;
            let pointer = format!("/spec/sandboxes/{}/agent", sandbox.name);
            match (&agent.file, &agent.resolved_file) {
                (Some(file), Some(resolved)) => {
                    has_files = true;
                    let consistent = resolved.path == file.path
                        && file
                            .digest
                            .as_ref()
                            .is_none_or(|pinned| *pinned == resolved.digest);
                    if !consistent {
                        errors.push(ConfigError::at(
                            format!("{pointer}/file"),
                            "the sections read for agent.file came from another file or digest",
                        ));
                    }
                    // The schema refuses inline sections beside the file;
                    // documents built in code reach here without it.
                    if agent.sets_sections() {
                        errors.push(ConfigError::at(format!("{pointer}/file"), INLINE_SECTIONS));
                    }
                }
                (Some(_), None) => {
                    errors.push(ConfigError::at(format!("{pointer}/file"), UNREAD));
                }
                (None, Some(_)) => errors.push(ConfigError::at(
                    pointer,
                    "an agent without agent.file holds no agent file's sections",
                )),
                (None, None) => {}
            }
        }
        errors.finish()?;
        if has_files {
            self.clone()
                .with_inline_agent_files()
                .validate_export_size()?;
        }
        Ok(())
    }

    /// The agent file sections each agent holds, by sandbox name.
    pub(crate) fn resolved_agent_files(&self) -> BTreeMap<String, ResolvedAgentFile> {
        self.sandboxes()
            .filter_map(|sandbox| {
                Some((
                    sandbox.name.to_owned(),
                    sandbox.agent.resolved_file.clone()?,
                ))
            })
            .collect()
    }

    /// Give each agent that names an agent file the sections in
    /// `files`, by sandbox name, as the saved intent keeps them.
    pub fn hold_agent_files(&mut self, files: &BTreeMap<String, ResolvedAgentFile>) {
        for (name, sandbox) in &mut self.spec.sandboxes {
            if sandbox.agent.file.is_some() {
                sandbox.agent.resolved_file = files.get(name).cloned();
            }
        }
    }

    /// This document with each agent's file sections written
    /// inline, as export writes the applied document: it names no files.
    pub fn with_inline_agent_files(mut self) -> Self {
        for sandbox in self.spec.sandboxes.values_mut() {
            let agent = &mut sandbox.agent;
            if agent.file.take().is_none() {
                continue;
            }
            if let Some(resolved) = agent.resolved_file.take() {
                let AgentSections {
                    instructions,
                    tools,
                    skills,
                    mcp,
                    workflow,
                } = resolved.sections;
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

pub(super) const INLINE_SECTIONS: &str = "an agent that names agent.file sets none of instructions, tools, skills, mcp, and workflow inline; they come from the file";

/// The sections in the agent file at `path`, relative to `directory`.
/// Errors about the file itself name it and their line in it; others are
/// about the `file` at `pointer`.
fn resolve(directory: &Path, path: &str, pointer: &str) -> Result<ResolvedAgentFile, ConfigError> {
    let not_found = || {
        ConfigError::at(
            format!("{pointer}/path"),
            "agent.file.path names no readable file",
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
        return Err(in_file(ConfigError::new("agent file exceeds 1 MiB")));
    }
    let digest = format!("sha256:{}", super::hex(&Sha256::digest(&bytes)));
    let document = AgentDocument::parse(bytes.as_slice()).map_err(in_file)?;
    Ok(ResolvedAgentFile {
        path: path.to_owned(),
        digest,
        sections: document.spec,
    })
}

impl AgentDocument {
    /// Read a `NemoClawAgent` file under the deployment's YAML restrictions.
    /// Check its schema and Fabric's public section types without applying
    /// defaults or interpreting adapter settings.
    ///
    /// # Errors
    /// Returns an error for unreadable, oversized, malformed, or invalid input,
    /// located in the text.
    pub fn parse(input: impl Read) -> Result<Self, ConfigError> {
        let (text, tree) = super::read_yaml(input, "a NemoClawAgent file")?;
        super::schema::validate_agent_input(&tree, &text)?;
        serde_json::from_value(tree).map_err(|_| {
            ConfigError::new("agent file contains an unknown field or invalid field type")
        })
    }
}

/// `error`'s diagnostics, each placed in the agent file at `path`.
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

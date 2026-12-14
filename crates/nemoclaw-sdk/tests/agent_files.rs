// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! A v1alpha2 agent that takes its Fabric sections from an agent file,
//! and every file the reader refuses, as internal-docs/design/configuration-concerns.md
//! lists them.
use nemoclaw_sdk::{
    compile::{Generations, targets},
    config::{AgentDocument, ConfigError, Document, MAX_DOCUMENT_BYTES},
    fabric_config,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::Path;

const AGENT_FILE: &str = "# The researcher's agent file.
apiVersion: nemoclaw.nvidia.com/v1alpha2
kind: NemoClawAgent
spec:
  tools:
    enabled: [read]
  instructions:
    system:
      mode: replace
      content: Research each question and cite every source.
";

/// The deployment, with `agent` as the researcher's agent fields after its
/// name and inference.
fn deployment(version: &str, agent: &str) -> String {
    format!(
        "apiVersion: nemoclaw.nvidia.com/{version}
kind: NemoClawConfig
metadata:
  name: research
  uid: 87d485ad-fba7-4197-9eaa-aa97cc97446b
spec:
  gateway:
    management: external
    target:
      docker: {{}}
    endpoint: http://127.0.0.1:17671
  inferenceProviders:
    local:
      provider: openai
      endpoint: http://172.20.0.1:11436/v1
  sandboxes:
    researcher:
      image:
        ref: nc-multi-models@sha256:3ab70ded67440e838a37d6c9f0e3b08b95e2acf416c6076f8817bac190525cf0
      harness:
        kind: nvidia.fabric.openclaw
      agent:
        name: researcher
        inference:
          routes:
          - name: primary
            providerRef: local
            overrides:
              model: qwen3.5:0.8b
{agent}"
    )
}

const NAMES_FILE: &str = "        file:\n          path: agents/researcher.yaml\n";

/// A directory holding a deployment and its agent files.
struct Directory(tempfile::TempDir);

impl Directory {
    fn new(contents: &str) -> Self {
        let directory = Self(tempfile::tempdir().unwrap());
        directory.write("agents/researcher.yaml", contents.as_bytes());
        directory
    }

    fn write(&self, name: &str, bytes: &[u8]) {
        let path = self.0.path().join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }

    fn parse(&self, document: &str) -> Result<Document, ConfigError> {
        Document::parse_in(document.as_bytes(), self.0.path())
    }
}

fn generations() -> Generations {
    ["workspace", "provider", "sandbox"]
        .map(|key| (key.into(), "a".repeat(32)))
        .into()
}

/// The Fabric configuration and the compiled resource rows of the researcher.
fn compiled(document: &Document) -> (Value, Vec<nemoclaw_sdk::compile::Target>) {
    (
        fabric_config::for_sandbox(document, document.sandbox("researcher").unwrap()).unwrap(),
        targets(document, &generations()).unwrap(),
    )
}

fn sha256(bytes: &[u8]) -> String {
    let digest: String = Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("sha256:{digest}")
}

/// The one error `result` holds, as the CLI prints it.
fn rejection(result: Result<Document, ConfigError>) -> String {
    let error = result.expect_err("the document is refused");
    let [_] = error.diagnostics() else {
        panic!("expected one diagnostic: {error}");
    };
    error.to_string()
}

#[test]
fn an_agent_takes_its_fabric_sections_from_its_agent_file() {
    let directory = Directory::new(AGENT_FILE);
    let from_file = directory
        .parse(&deployment("v1alpha2", NAMES_FILE))
        .unwrap();
    let inline = Document::parse(
        deployment(
            "v1alpha2",
            "        tools:
          enabled: [read]
        instructions:
          system:
            mode: replace
            content: Research each question and cite every source.
",
        )
        .as_bytes(),
    )
    .unwrap();
    let (configuration, rows) = compiled(&from_file);
    assert_eq!(configuration["tools"]["enabled"][0], "read");
    assert_eq!(
        configuration["instructions"]["system"]["content"],
        "Research each question and cite every source."
    );
    // The file only moves the sections: the sandbox compiles as if they were
    // inline.
    assert_eq!((configuration, rows), compiled(&inline));
    let resolved = from_file.spec.sandboxes["researcher"]
        .agent
        .resolved_file
        .as_ref()
        .unwrap();
    assert_eq!(resolved.path, "agents/researcher.yaml");
    assert_eq!(resolved.digest, sha256(AGENT_FILE.as_bytes()));
}

#[test]
fn a_pinned_digest_takes_only_the_file_it_names() {
    let directory = Directory::new(AGENT_FILE);
    let pinned = |digest: &str| {
        deployment(
            "v1alpha2",
            &format!("{NAMES_FILE}          digest: {digest}\n"),
        )
    };
    directory
        .parse(&pinned(&sha256(AGENT_FILE.as_bytes())))
        .unwrap();
    let edited = AGENT_FILE.replace("read]", "read, write]");
    directory.write("agents/researcher.yaml", edited.as_bytes());
    let text = pinned(&sha256(AGENT_FILE.as_bytes()));
    let refusal = rejection(directory.parse(&text));
    assert!(
        refusal.starts_with("spec.sandboxes.researcher.agent.file.digest (line 32, column 19): the agent file's SHA-256 digest differs from digest"),
        "{refusal}"
    );
    directory
        .parse(&pinned(&sha256(edited.as_bytes())))
        .unwrap();
}

fn shared_deployment() -> String {
    let mut text = deployment("v1alpha2", NAMES_FILE);
    let researcher = text.split_once("    researcher:\n").unwrap().1.to_owned();
    text.push_str(&format!(
        "    reviewer:\n{}",
        researcher.replace("name: researcher", "name: reviewer")
    ));
    text
}

#[test]
fn agents_that_name_one_file_each_take_its_sections() {
    let directory = Directory::new(AGENT_FILE);
    let document = directory.parse(&shared_deployment()).unwrap();
    let sections = |sandbox: &str| {
        fabric_config::for_sandbox(&document, document.sandbox(sandbox).unwrap()).unwrap()["tools"]
            .clone()
    };
    assert_eq!(sections("researcher"), sections("reviewer"));
    assert_eq!(sections("reviewer")["enabled"][0], "read");
}

#[test]
fn the_export_limit_counts_each_copy_of_a_shared_agent_file() {
    // The prompt fits once, but not twice with the rest of the deployment.
    let prompt = "x".repeat(MAX_DOCUMENT_BYTES as usize / 2);
    let directory = Directory::new(&AGENT_FILE.replace("Research", &prompt));
    let mut document = directory
        .parse(&deployment("v1alpha2", NAMES_FILE))
        .unwrap();
    let Err(error) = directory.parse(&shared_deployment()) else {
        panic!("accepted a deployment whose inline export exceeds 1 MiB");
    };
    assert!(error.to_string().contains("1 MiB"), "{error}");

    // SDK callers can also attach a second copy after parsing.
    let mut reviewer = document.spec.sandboxes["researcher"].clone();
    reviewer.agent.name = "reviewer".into();
    document.spec.sandboxes.insert("reviewer".into(), reviewer);
    assert!(document.validate().is_err());
}

#[test]
fn a_comment_only_edit_leaves_the_compiled_agent_unchanged() {
    let directory = Directory::new(AGENT_FILE);
    let text = deployment("v1alpha2", NAMES_FILE);
    let before = directory.parse(&text).unwrap();
    directory.write(
        "agents/researcher.yaml",
        format!("{AGENT_FILE}# Reviewed by the research team.\n").as_bytes(),
    );
    let after = directory.parse(&text).unwrap();
    assert_eq!(compiled(&before), compiled(&after));
    assert_eq!(before.digest(), after.digest());
    let digest = |document: &Document| {
        document.spec.sandboxes["researcher"]
            .agent
            .resolved_file
            .as_ref()
            .unwrap()
            .digest
            .clone()
    };
    assert_ne!(digest(&before), digest(&after));
    // A changed section is a changed deployment.
    directory.write(
        "agents/researcher.yaml",
        AGENT_FILE.replace("[read]", "[read, write]").as_bytes(),
    );
    let changed = directory.parse(&text).unwrap();
    assert_ne!(compiled(&before).0, compiled(&changed).0);
    assert_ne!(before.digest(), changed.digest());
}

#[test]
fn inlined_sections_need_no_file_and_compile_to_the_same_agent() {
    let directory = Directory::new(AGENT_FILE);
    let document = directory
        .parse(&deployment("v1alpha2", NAMES_FILE))
        .unwrap();
    let inlined = document.clone().with_inline_agent_files();
    let agent = &inlined.spec.sandboxes["researcher"].agent;
    assert!(agent.file.is_none() && agent.resolved_file.is_none());
    assert_eq!(agent.tools.as_ref().unwrap()["enabled"][0], "read");
    // The inlined text, which export writes, reads without the file.
    let reread = Document::parse(inlined.yaml().unwrap().as_bytes()).unwrap();
    assert_eq!(compiled(&reread), compiled(&document));
}

#[test]
fn only_a_document_read_from_a_file_can_name_an_agent_file() {
    let refusal = rejection(Document::parse(
        deployment("v1alpha2", NAMES_FILE).as_bytes(),
    ));
    assert!(
        refusal.starts_with(
            "spec.sandboxes.researcher.agent.file (line 31, column 11): agent.file.path is relative to the document's directory, and this document was read without one"
        ),
        "{refusal}"
    );
}

#[test]
fn the_deployment_refuses_agent_files_it_cannot_take() {
    let directory = Directory::new(AGENT_FILE);
    for (agent, expected) in [
        (
            "        file:\n          path: /etc/agents/researcher.yaml\n".to_owned(),
            "spec.sandboxes.researcher.agent.file.path (line 31, column 17): agent.file.path must be relative to the deployment document's directory",
        ),
        (
            "        file:\n          path: C:\\agents\\researcher.yaml\n".to_owned(),
            "spec.sandboxes.researcher.agent.file.path (line 31, column 17): agent.file.path must be relative",
        ),
        (
            format!("{NAMES_FILE}        tools:\n          enabled: [read]\n"),
            "spec.sandboxes.researcher.agent (line 23, column 9): an agent that names agent.file sets none of instructions, tools, skills, mcp, and workflow inline",
        ),
        (
            "        file:\n          path: agents/missing.yaml\n".to_owned(),
            "spec.sandboxes.researcher.agent.file.path (line 31, column 17): agent.file.path names no readable file",
        ),
        (
            format!("{NAMES_FILE}          digest: sha256:ABC\n"),
            "spec.sandboxes.researcher.agent.file.digest (line 32, column 19): agent.file.digest must be sha256: followed by the 64 lowercase hexadecimal digits",
        ),
        (
            format!(
                "{NAMES_FILE}          digest: {}\n",
                sha256(b"another file")
            ),
            "spec.sandboxes.researcher.agent.file.digest (line 32, column 19): the agent file's SHA-256 digest differs from digest",
        ),
    ] {
        let refusal = rejection(directory.parse(&deployment("v1alpha2", &agent)));
        assert!(refusal.starts_with(expected), "{expected}\n{refusal}");
    }
    let refusal = rejection(directory.parse(&deployment("v1alpha1", NAMES_FILE)));
    assert!(
        refusal.starts_with("spec.sandboxes.researcher.agent.file (line 31, column 11): agent.file requires apiVersion nemoclaw.nvidia.com/v1alpha2"),
        "{refusal}"
    );
}

#[test]
fn an_agent_file_is_refused_with_its_name_and_line() {
    let cases = [
        (
            AGENT_FILE.replace(
                "kind: NemoClawAgent\n",
                "kind: NemoClawAgent\nmetadata:\n  name: researcher\n",
            ),
            "agents/researcher.yaml: document root (line 4, column 1): unknown field",
        ),
        (
            AGENT_FILE.replace("spec:\n", "spec:\n  name: researcher\n"),
            "agents/researcher.yaml: spec (line 5, column 3): unknown field",
        ),
        (
            AGENT_FILE.replace(
                "spec:\n",
                "spec:\n  inference:\n    routes: [{name: primary, providerRef: local}]\n",
            ),
            "agents/researcher.yaml: spec (line 5, column 3): unknown field",
        ),
        (
            AGENT_FILE.replace("spec:\n", "spec:\n  auth:\n    method: api-key\n"),
            "agents/researcher.yaml: spec (line 5, column 3): unknown field",
        ),
        (
            AGENT_FILE.replace("kind: NemoClawAgent", "kind: NemoClawConfig"),
            "agents/researcher.yaml: kind (line 3, column 7): must be \"NemoClawAgent\"",
        ),
        (
            AGENT_FILE.replace("v1alpha2", "v1alpha1"),
            "agents/researcher.yaml: apiVersion (line 2, column 13): must be \"nemoclaw.nvidia.com/v1alpha2\"",
        ),
        (
            AGENT_FILE.replace(
                "tools:\n    enabled: [read]",
                "tools: &tools\n    enabled: [read]",
            ),
            "agents/researcher.yaml: YAML resource limit exceeded; anchors, aliases, and merge keys are disabled",
        ),
        (
            AGENT_FILE.replace("enabled: [read]", "enabled: [!!str read]"),
            "agents/researcher.yaml: explicit YAML tags are not allowed at line 6, column 15",
        ),
        (
            format!("{AGENT_FILE}---\n{AGENT_FILE}"),
            "agents/researcher.yaml: multiple YAML documents are not allowed",
        ),
        (
            "# Nothing yet.\n".to_owned(),
            "agents/researcher.yaml: empty document; provide a NemoClawAgent file",
        ),
        (
            format!("{AGENT_FILE}# {}\n", "x".repeat(1 << 20)),
            "agents/researcher.yaml: agent file exceeds 1 MiB",
        ),
    ];
    for (contents, expected) in cases {
        let directory = Directory::new(&contents);
        let refusal = rejection(directory.parse(&deployment("v1alpha2", NAMES_FILE)));
        assert!(refusal.starts_with(expected), "{expected}\n{refusal}");
    }
}

#[test]
fn fabric_type_errors_keep_the_agent_file_field_and_position() {
    let directory = Directory::new(&AGENT_FILE.replace("[read]", "read"));
    let error = directory
        .parse(&shared_deployment())
        .and_then(|document| targets(&document, &generations()))
        .unwrap_err();
    let [diagnostic] = error.diagnostics() else {
        panic!("expected one error for the shared agent file: {error}");
    };
    assert_eq!(
        diagnostic.file.as_deref(),
        Some("agents/researcher.yaml"),
        "{error}"
    );
    assert_eq!(diagnostic.path.as_deref(), Some("spec.tools.enabled"));
    assert_eq!((diagnostic.line, diagnostic.column), (Some(6), Some(14)));
    assert!(
        error
            .to_string()
            .starts_with("agents/researcher.yaml: spec.tools.enabled (line 6, column 14):"),
        "{error}"
    );
}

#[test]
fn fabric_diagnostics_locate_nested_values_without_printing_them_or_map_keys() {
    for (line, field, rejected) in [
        ("  tools: {enabled: [read, 42]}", "tools.enabled[1]", "42"),
        (
            "  instructions: {system: {mode: PRIVATE_MODE, content: text}}",
            "instructions.system.mode",
            "PRIVATE_MODE",
        ),
        (
            "  skills: {paths: PRIVATE_PATH}",
            "skills.paths",
            "PRIVATE_PATH",
        ),
        (
            "  mcp: {servers: {PRIVATE/name~1: {transport: stdio, url: 42, exposure: harness_native}}}",
            "mcp.servers.[entry].url",
            "42",
        ),
        // A server name stays private even when another section declares
        // a field with that name.
        (
            "  mcp: {servers: {enabled: {transport: stdio, url: 42, exposure: harness_native}}}",
            "mcp.servers.[entry].url",
            "42",
        ),
        ("  workflow: {target_id: 42}", "workflow.target_id", "42"),
    ] {
        let source = format!(
            "apiVersion: nemoclaw.nvidia.com/v1alpha2\nkind: NemoClawAgent\nspec:\n{line}\n"
        );
        let error = AgentDocument::parse(source.as_bytes()).unwrap_err();
        let [diagnostic] = error.diagnostics() else {
            panic!("{error}");
        };
        assert_eq!(diagnostic.path, Some(format!("spec.{field}")), "{error}");
        assert_eq!(diagnostic.line, Some(4));
        assert_eq!(diagnostic.column, Some(line.find(rejected).unwrap() + 1));
        assert!(!error.to_string().contains("PRIVATE"), "{error}");
    }
}

#[test]
fn checking_fabric_types_preserves_nulls_and_adapter_extensions() {
    let file = AGENT_FILE.replace("enabled: [read]", "enabled: null\n    extra: {setting: 1}");
    let directory = Directory::new(&file);
    let document = directory
        .parse(&deployment("v1alpha2", NAMES_FILE))
        .unwrap();
    assert_eq!(
        compiled(&document).0["tools"],
        serde_json::json!({"enabled": null, "extra": {"setting": 1}})
    );
}

#[test]
fn diagnostics_report_the_file_apart_from_its_place_in_it() {
    let directory = Directory::new(&AGENT_FILE.replace("spec:\n", "spec:\n  name: researcher\n"));
    let error = directory
        .parse(&deployment("v1alpha2", NAMES_FILE))
        .unwrap_err();
    let [diagnostic] = error.diagnostics() else {
        panic!("{error}");
    };
    assert_eq!(diagnostic.file.as_deref(), Some("agents/researcher.yaml"));
    assert_eq!(diagnostic.path.as_deref(), Some("spec"));
    assert_eq!((diagnostic.line, diagnostic.column), (Some(5), Some(3)));
    let json = serde_json::to_value(diagnostic).unwrap();
    assert_eq!(json["file"], "agents/researcher.yaml");
}

#[test]
fn an_agent_file_can_live_outside_the_document_directory() {
    let directory = Directory::new(AGENT_FILE);
    directory.write("shared/researcher.yaml", AGENT_FILE.as_bytes());
    let nested = directory.0.path().join("deployments");
    std::fs::create_dir(&nested).unwrap();
    let text = deployment(
        "v1alpha2",
        "        file:\n          path: ../shared/researcher.yaml\n",
    );
    let document = Document::parse_in(text.as_bytes(), &nested).unwrap();
    assert_eq!(
        compiled(&document),
        compiled(
            &directory
                .parse(&deployment("v1alpha2", NAMES_FILE))
                .unwrap()
        )
    );
    assert!(Path::new(&nested).is_dir());
}

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Runs each scenario in `tests/integration/hcl/tests` under `tofu test`. A
//! scenario is a test file whose runs name the modules they apply:
//! `./cases/<name>`, a document in the crate's `cases`, shared with the live
//! E2E suites; `./examples/<path>`, a NemoClaw document `examples/<path>.yaml`;
//! or `./examples/<path>`, an authored HCL directory or explicit `.tf` file. The
//! runner compiles each document with the SDK against the fixtures into that
//! module path of a work copy of the integration root, beside a copy of
//! `harness/main.tf`, and copies each authored HCL input there with the
//! bundle's NVIDIA provider versions pinned. It then runs each test file with
//! fixtures reset and checks what teardown leaves, which no run block sees.
//!
//! A scenario whose documents `nemoclaw compile` writes also runs against the
//! HCL projects rendered from its graphs, in a second work copy; each run is
//! dealt to a shard on its own. `rendered` checks that each project
//! configures what its graph configures.

mod fixtures;
mod rendered;

use fixtures::Fixtures;
use nemoclaw_sdk::{compile, config::Document};
use nemoclaw_test_fixtures::Bundle;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

/// The shared NemoClaw documents.
const CASES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/cases");
/// The integration `tofu test` root.
const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/integration/hcl");
/// The live E2E test files, which name their documents by file name.
const LIVE_TESTS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/e2e/hcl/tests");
const EXAMPLES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../examples");
const GENERATIONS: [&str; 10] = [
    "workspace",
    "provider",
    "sandbox",
    "managed_gateway",
    "kubernetes_gateway",
    "kubernetes_storage",
    "inference_service",
    "ollama",
    "ollama_service",
    "ollama_proxy",
];

struct Scenario {
    name: String,
    environment: BTreeMap<String, String>,
    credentials: BTreeMap<String, String>,
    expected_bearer: Option<String>,
    /// Whether a document it applies has a managed gateway on the fixture
    /// engine, which test files name by the fixed Unix socket's Docker alias.
    engine_socket: bool,
}

/// What a prepared module needs from the scenarios that apply it.
struct Prepared {
    credentials: Vec<String>,
    image_metadata: Vec<String>,
    gateway_tls: BTreeMap<String, String>,
    gateway_credential: Option<String>,
    engine_socket: bool,
    /// A document `nemoclaw compile` writes, with the graph the scenario
    /// applies and the providers it required before test adaptation.
    rendered: Option<(Document, Value, Value)>,
}

/// Scenarios are dealt across shards by estimated time, so each test stays
/// within the integration per-test budget; nextest runs the shards one at a
/// time on a runner, because they share the fixed engine socket.
const SHARDS: usize = 8;

/// A scenario's estimated time in milliseconds: the gateway delays its test
/// file declares, which a faster runner doesn't shorten, plus its OpenTofu
/// work, which took 1-6 s for each scenario on linux_arm64.
fn estimate(text: &str) -> u64 {
    const WORK_MS: u64 = 4_000;
    let delays: u64 = text
        .lines()
        .filter_map(|line| {
            let (key, value) = line.split_once('=')?;
            if !key.trim().ends_with("_delay_ms") {
                return None;
            }
            value.trim().parse::<u64>().ok()
        })
        .sum();
    WORK_MS + delays
}

/// The shard that runs each scenario, given their estimates: the longest
/// first, each to the shard with the least estimated time so far, and equal
/// estimates in name order.
fn deal(estimates: &[u64]) -> Vec<usize> {
    let mut order: Vec<usize> = (0..estimates.len()).collect();
    order.sort_by_key(|&index| std::cmp::Reverse(estimates[index]));
    let mut totals = [0; SHARDS];
    let mut shards = vec![0; estimates.len()];
    for index in order {
        // The first of the least-loaded shards.
        let shard = (0..SHARDS).min_by_key(|&shard| totals[shard]).unwrap();
        totals[shard] += estimates[index];
        shards[index] = shard;
    }
    shards
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a verified NEMOCLAW_TEST_BUNDLE"]
async fn scenarios_in_shard_1() {
    run_shard(0).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a verified NEMOCLAW_TEST_BUNDLE"]
async fn scenarios_in_shard_2() {
    run_shard(1).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a verified NEMOCLAW_TEST_BUNDLE"]
async fn scenarios_in_shard_3() {
    run_shard(2).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a verified NEMOCLAW_TEST_BUNDLE"]
async fn scenarios_in_shard_4() {
    run_shard(3).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a verified NEMOCLAW_TEST_BUNDLE"]
async fn scenarios_in_shard_5() {
    run_shard(4).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a verified NEMOCLAW_TEST_BUNDLE"]
async fn scenarios_in_shard_6() {
    run_shard(5).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a verified NEMOCLAW_TEST_BUNDLE"]
async fn scenarios_in_shard_7() {
    run_shard(6).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a verified NEMOCLAW_TEST_BUNDLE"]
async fn scenarios_in_shard_8() {
    run_shard(7).await;
}

/// Every live E2E test file names a document in `cases`, and every
/// integration test file applies at least one document or authored example
/// that exists, so a renamed or removed input fails with the unit tests,
/// before a bundle is built.
#[test]
fn every_scenario_test_names_its_inputs() {
    let manual = Path::new(LIVE_TESTS).parent().unwrap().join("manual");
    let mut missing: Vec<String> = [Path::new(LIVE_TESTS), manual.as_path()]
        .into_iter()
        .flat_map(|directory| fs::read_dir(directory).unwrap())
        .filter_map(|entry| {
            let name = entry.unwrap().file_name().to_string_lossy().into_owned();
            let scenario = name.strip_suffix(".tftest.hcl")?.to_owned();
            let case = Path::new(CASES).join(format!("{scenario}.yaml"));
            (!case.is_file()).then(|| format!("e2e/hcl/tests/{name}"))
        })
        .collect();
    for (name, text) in test_files() {
        let modules = references(&text);
        if modules.is_empty() {
            missing.push(format!("hcl/tests/{name}.tftest.hcl applies nothing"));
        }
        for module in modules {
            if input(&module).is_none() {
                missing.push(format!("hcl/tests/{name}.tftest.hcl: {module}"));
            }
        }
    }
    assert!(missing.is_empty(), "missing scenario inputs: {missing:?}");
}

/// A scenario that waits out a long gateway delay, such as a sandbox deletion
/// slower than a request's usual deadline, shares its shard with no other, so
/// the delay can't push that shard over the per-test budget.
#[test]
fn a_scenario_with_a_long_gateway_delay_runs_in_a_shard_of_its_own() {
    let slow = estimate("  variables {\n    sandbox_delete_delay_ms = 31000\n  }\n");
    let mut estimates = vec![estimate("run \"deploy\" {}\n"); 19];
    estimates.insert(16, slow);
    let shards = deal(&estimates);
    for shard in 0..SHARDS {
        assert!(shards.contains(&shard), "shard {shard} runs no scenario");
    }
    assert_eq!(
        shards.iter().filter(|&&shard| shard == shards[16]).count(),
        1,
        "the slow scenario shares shard {} with others: {shards:?}",
        shards[16]
    );
}

/// Whether every module a test file applies is a document that
/// `nemoclaw compile` writes, so the scenario also runs against its HCL.
fn renders(text: &str) -> bool {
    let modules = references(text);
    !modules.is_empty()
        && modules.iter().all(|module| match input(module) {
            Some(Input::Document(path)) => Document::parse(fs::read(path).unwrap().as_slice())
                .is_ok_and(|document| nemoclaw_sdk::project::check(&document).is_ok()),
            _ => false,
        })
}

/// Each run of the test files: its index, and whether it applies the HCL
/// projects rendered from its documents instead of their graphs.
fn runs(tests: &[(String, String)]) -> Vec<(usize, bool)> {
    tests
        .iter()
        .enumerate()
        .flat_map(|(index, (_, text))| {
            std::iter::once((index, false)).chain(renders(text).then_some((index, true)))
        })
        .collect()
}

/// Each integration test file's name and text, sorted by name.
fn test_files() -> Vec<(String, String)> {
    let mut tests: Vec<(String, String)> = fs::read_dir(Path::new(ROOT).join("tests"))
        .unwrap()
        .filter_map(|entry| {
            let path = entry.unwrap().path();
            let name = path
                .file_name()?
                .to_str()?
                .strip_suffix(".tftest.hcl")?
                .to_owned();
            Some((name, fs::read_to_string(&path).unwrap()))
        })
        .collect();
    tests.sort();
    tests
}

/// The quoted values assigned to `key` at the start of HCL lines.
fn quoted<'a>(text: &'a str, key: &'a str) -> impl Iterator<Item = &'a str> {
    text.lines().filter_map(move |line| {
        let value = line
            .trim()
            .strip_prefix(key)?
            .trim_start()
            .strip_prefix('=')?;
        value.trim_start().strip_prefix('"')?.split('"').next()
    })
}

/// The deployment modules a test file's runs apply, as work-directory paths
/// such as `cases/NAME` or `examples/PATH`; helper modules are not listed.
fn references(text: &str) -> Vec<String> {
    let mut modules: Vec<String> = quoted(text, "source")
        .filter_map(|source| source.strip_prefix("./"))
        .filter(|source| source.starts_with("cases/") || source.starts_with("examples/"))
        .map(str::to_owned)
        .collect();
    modules.sort();
    modules.dedup();
    modules
}

/// The environment variables a test file names as an authored example's
/// `credential_env`, for which the runner supplies fixture credentials.
fn credential_environment(text: &str) -> Vec<String> {
    quoted(text, "credential_env").map(str::to_owned).collect()
}

fn fixture_credential(name: &str) -> String {
    format!("fixture-credential-{}", name.to_lowercase())
}

/// Where a module's input is: a NemoClaw document, or authored HCL.
enum Input {
    Document(PathBuf),
    Authored(PathBuf),
}

fn input(module: &str) -> Option<Input> {
    if let Some(name) = module.strip_prefix("cases/") {
        let path = Path::new(CASES).join(format!("{name}.yaml"));
        return path.is_file().then_some(Input::Document(path));
    }
    let path = Path::new(EXAMPLES).join(module.strip_prefix("examples/")?);
    if path.extension().is_some_and(|extension| extension == "tf") && path.is_file() {
        return Some(Input::Authored(path));
    }
    let document = path.with_extension("yaml");
    if document.is_file() {
        Some(Input::Document(document))
    } else if path.join("main.tf").is_file() || path.join("versions.tf").is_file() {
        Some(Input::Authored(path))
    } else {
        None
    }
}

/// Write `module` into `work`: a document compiled beside the harness, or an
/// authored example with the bundle's NVIDIA provider versions pinned, which
/// OpenTofu requires to select a development bundle's pre-release providers.
fn prepare(
    module: &str,
    work: &Path,
    fixtures: &Fixtures,
    fixture_image: &str,
    version: &str,
) -> Prepared {
    let target = work.join(module);
    let source = match input(module).unwrap_or_else(|| panic!("{module} has no input")) {
        Input::Authored(path) => {
            let mut image_metadata = Vec::new();
            if path.is_file() {
                fs::create_dir_all(&target).unwrap();
                fs::copy(&path, target.join("main.tf")).unwrap();
                fs::copy(
                    Path::new(EXAMPLES).join("../versions.json"),
                    target.join("versions.json"),
                )
                .unwrap();
            } else {
                copy(&path, &target);
            }
            for entry in fs::read_dir(&target).unwrap().flatten() {
                if entry
                    .path()
                    .extension()
                    .is_some_and(|extension| extension == "tf")
                {
                    let text = fs::read_to_string(entry.path()).unwrap();
                    image_metadata.extend(quoted(&text, "metadata_env").map(str::to_owned));
                    fs::write(entry.path(), pin_versions(&text, version)).unwrap();
                }
            }
            return Prepared {
                credentials: Vec::new(),
                image_metadata,
                gateway_tls: BTreeMap::new(),
                gateway_credential: None,
                engine_socket: false,
                rendered: None,
            };
        }
        Input::Document(path) => fs::read(&path).unwrap(),
    };
    let mut document = Document::parse(source.as_slice()).unwrap();
    // A sandbox described by image metadata runs the fixture image.
    let mut image_metadata = Vec::new();
    for sandbox in document.spec.sandboxes.values_mut() {
        if let Some(variable) = &sandbox.image.metadata {
            image_metadata.push(variable.env.clone());
            sandbox.image.ref_ = fixture_image.to_owned();
        }
    }
    let gateway_tls = fixtures.gateway_tls_environment(&document);
    let gateway_credential = document
        .spec
        .gateway
        .credential()
        .map(|secret| secret.env.clone());
    let credentials = document
        .credential_names()
        .into_iter()
        .filter(|credential| {
            !image_metadata.iter().any(|variable| variable == credential)
                && !gateway_tls.contains_key(*credential)
        })
        .map(str::to_owned)
        .collect();
    let engine_socket = document
        .spec
        .gateway
        .as_managed()
        .is_some_and(|managed| !managed.engine().is_empty());
    fixtures.redirect(&mut document);
    let generations: compile::Generations =
        GENERATIONS.map(|kind| (kind.into(), "a".repeat(32))).into();
    let mut graph = compile::compile(&document, &generations, version).unwrap();
    let requirements = graph["terraform"]["required_providers"].clone();
    fixtures.redirect_publication_probes(&mut graph);
    for_tofu_test(&mut graph);
    let rendered = nemoclaw_sdk::project::check(&document)
        .is_ok()
        .then(|| (document.clone(), graph.clone(), requirements));
    fs::create_dir_all(&target).unwrap();
    fs::write(target.join("nemoclaw.tf.json"), graph.to_string()).unwrap();
    fs::write(target.join("nemoclaw.yaml"), &source).unwrap();
    // The harness names the shared modules relative to the integration root.
    let depth = module.split('/').count();
    let harness = fs::read_to_string(Path::new(ROOT).join("harness/main.tf"))
        .unwrap()
        .replace(
            "\"../../modules/",
            &format!("\"{}modules/", "../".repeat(depth)),
        );
    fs::write(target.join("harness.tf"), harness).unwrap();
    Prepared {
        credentials,
        image_metadata,
        gateway_tls,
        gateway_credential,
        engine_socket,
        rendered,
    }
}

/// Add `version` to each NVIDIA provider requirement in `text`.
fn pin_versions(text: &str, version: &str) -> String {
    const SOURCE: &str = "source = \"nvidia.github.io/nemoclaw/";
    let mut pinned = String::new();
    let mut rest = text;
    while let Some(start) = rest.find(SOURCE) {
        let after = start + SOURCE.len();
        let end = after + rest[after..].find('"').unwrap() + 1;
        pinned.push_str(&rest[..end]);
        pinned.push_str(&format!(", version = \"{version}\""));
        rest = &rest[end..];
    }
    pinned.push_str(rest);
    pinned
}

async fn run_shard(shard: usize) {
    let bundle = Bundle::from_env();
    let root = Path::new(ROOT).to_path_buf();
    let tests = test_files();
    let runs = runs(&tests);
    assert!(runs.len() >= SHARDS, "every shard needs a scenario");
    let shards = deal(
        &runs
            .iter()
            .map(|(index, _)| estimate(&tests[*index].1))
            .collect::<Vec<_>>(),
    );

    let fixtures = Fixtures::start().await;
    let directory = tempfile::tempdir().unwrap();
    let work = directory.path().join("integration");
    copy(&root, &work);
    let manifest: Value =
        serde_json::from_slice(&fs::read(bundle.root().join("manifest.json")).unwrap()).unwrap();
    let version = manifest["Version"].as_str().unwrap();
    // Without an engine to inspect, image metadata names the fixture image's bundle.
    let (fixture_image, metadata) = nemoclaw_e2e::image_runtime::metadata_bundle(directory.path());
    // OpenTofu loads every test file, so every module they name is prepared,
    // once, although this shard runs only its own scenarios.
    let mut prepared: BTreeMap<String, Prepared> = BTreeMap::new();
    let scenarios: Vec<Scenario> = tests
        .into_iter()
        .map(|(name, text)| {
            let mut scenario = Scenario {
                name,
                environment: BTreeMap::new(),
                credentials: BTreeMap::new(),
                expected_bearer: None,
                engine_socket: false,
            };
            for module in references(&text) {
                let prepared = prepared
                    .entry(module.clone())
                    .or_insert_with(|| prepare(&module, &work, &fixtures, &fixture_image, version));
                scenario.engine_socket |= prepared.engine_socket;
                for credential in &prepared.credentials {
                    scenario
                        .credentials
                        .insert(credential.clone(), fixture_credential(credential));
                }
                for variable in &prepared.image_metadata {
                    scenario
                        .environment
                        .insert(variable.clone(), metadata.display().to_string());
                }
                for (variable, path) in &prepared.gateway_tls {
                    scenario.environment.insert(variable.clone(), path.clone());
                }
                if let Some(credential) = &prepared.gateway_credential {
                    let bearer = format!("Bearer {}", fixture_credential(credential));
                    if let Some(existing) = &scenario.expected_bearer {
                        assert_eq!(
                            existing, &bearer,
                            "scenario {} references external gateways with different bearer variables",
                            scenario.name
                        );
                    }
                    scenario.expected_bearer = Some(bearer);
                }
            }
            // An authored example reads the credentials its test file names.
            for credential in credential_environment(&text) {
                scenario
                    .credentials
                    .insert(credential.clone(), fixture_credential(&credential));
            }
            scenario.environment.extend(scenario.credentials.clone());
            scenario
        })
        .collect();

    let mirror = directory.path().join("fixture-provider");
    let platform = mirror
        .join("nvidia.github.io/nemoclaw/fixture/1.0.0")
        .join(bundle.root().file_name().unwrap());
    fs::create_dir_all(&platform).unwrap();
    fs::copy(
        nemoclaw_test_fixtures::fixture_executable("nemoclaw-fixture-control"),
        platform.join(nemoclaw_test_fixtures::executable(
            "terraform-provider-fixture",
        )),
    )
    .unwrap();
    let configuration = directory.path().join("providers.tfrc");
    fs::write(
        &configuration,
        format!(
            "provider_installation {{\n  filesystem_mirror {{\n    path = {mirror:?}\n    include = [\"nvidia.github.io/nemoclaw/fixture\"]\n  }}\n  filesystem_mirror {{\n    path = {:?}\n  }}\n}}\n",
            bundle.root().join("providers"),
        ),
    )
    .unwrap();
    let diagnostics = directory.path().join("diagnostics");
    let mut base: BTreeMap<String, String> = [
        ("PATH", std::env::var("PATH").unwrap_or_default()),
        ("HOME", directory.path().display().to_string()),
        ("TF_CLI_CONFIG_FILE", configuration.display().to_string()),
        ("TF_IN_AUTOMATION", "1".into()),
        ("TF_VAR_fixture_image", fixture_image),
        ("CHECKPOINT_DISABLE", "1".into()),
        ("NEMOCLAW_FIXTURE_CONTROL", fixtures.control.clone()),
        (
            nemoclaw_backend::DIAGNOSTICS_ENV,
            diagnostics.display().to_string(),
        ),
    ]
    .map(|(name, value)| (name.to_owned(), value))
    .into();
    add_platform_environment(&mut base);
    // Coverage-instrumented providers write their profiles where the caller asks.
    if let Ok(profile) = std::env::var("LLVM_PROFILE_FILE") {
        base.insert("LLVM_PROFILE_FILE".into(), profile);
    }
    // The second work copy holds each rendered document's HCL instead of its
    // graph, beside the same harness, fixtures, and other modules.
    let hcl_work = directory.path().join("integration-hcl");
    copy(&work, &hcl_work);
    render_projects(&bundle, &prepared, &hcl_work).await;
    for root in [&work, &hcl_work] {
        if std::env::var_os("NEMOCLAW_TEST_TERRAFORM").is_some() {
            allow_terraform(root, manifest["OpenTofu"].as_str().unwrap());
        }
        let (initialized, output) =
            tofu(&bundle, root, &base, ["init", "-input=false", "-no-color"]).await;
        assert!(initialized, "tofu init failed:\n{output}");
    }

    // CI names a directory to summarize and upload; otherwise evidence stays in
    // the work directory.
    let evidence_root = std::env::var_os("NEMOCLAW_INTEGRATION_EVIDENCE")
        .map(PathBuf::from)
        .unwrap_or_else(|| directory.path().join("evidence"));
    let mut failed = Vec::new();
    // OpenTofu loads every test file, so every scenario is compiled; this shard runs its own.
    for (index, hcl) in runs
        .iter()
        .zip(&shards)
        .filter(|(_, dealt)| **dealt == shard)
        .map(|((index, hcl), _)| (*index, *hcl))
    {
        let scenario = &scenarios[index];
        let (root, name) = if hcl {
            (&hcl_work, format!("{} (HCL)", scenario.name))
        } else {
            (&work, scenario.name.clone())
        };
        // The skip shows in the output and the CI summary, not only as an absence.
        if cfg!(not(unix)) && scenario.engine_socket {
            println!(
                "scenario {name}: skipped; its Docker alias follows from the Unix fixture engine socket"
            );
            record(&name, "skipped on this platform");
            continue;
        }
        // Under Terraform, only the scenarios that apply the hand-written
        // examples run; the others stay with OpenTofu.
        if std::env::var_os("NEMOCLAW_TEST_TERRAFORM").is_some()
            && !TERRAFORM_SCENARIOS.contains(&scenario.name.as_str())
        {
            record(&name, "not run under Terraform");
            continue;
        }
        fixtures.reset(
            scenario.credentials.clone(),
            scenario.expected_bearer.clone(),
        );
        let mut environment = base.clone();
        environment.extend(scenario.environment.clone());
        // OpenTofu matches the filter against its own platform path, which
        // uses backslashes on Windows.
        let filter = format!(
            "-filter={}",
            Path::new("tests")
                .join(format!("{}.tftest.hcl", scenario.name))
                .display()
        );
        let started = std::time::Instant::now();
        let (succeeded, output) =
            tofu(&bundle, root, &environment, ["test", "-no-color", &filter]).await;
        let problem = check(succeeded, &output, &scenario.credentials, &diagnostics)
            .or_else(|| fixtures.teardown_problem());
        let result = format!(
            "{} in {:.1} s",
            if problem.is_none() {
                "passed"
            } else {
                "failed"
            },
            started.elapsed().as_secs_f64()
        );
        println!("scenario {name}: {result}");
        record(&name, &result);
        if let Some(problem) = problem {
            let evidence = evidence_root.join(if hcl {
                format!("{}-hcl", scenario.name)
            } else {
                scenario.name.clone()
            });
            fs::create_dir_all(&evidence).unwrap();
            let observations = fixtures.shared.observations().to_string();
            for (file, text) in [("tofu.txt", output), ("observations.json", observations)] {
                fs::write(evidence.join(file), fixtures.shared.redact(text)).unwrap();
            }
            eprintln!(
                "{name}: {problem}\n{}",
                fs::read_to_string(evidence.join("tofu.txt")).unwrap()
            );
            failed.push(name);
        }
    }
    if !failed.is_empty() {
        let kept = directory.keep();
        panic!(
            "failed scenarios: {failed:?}; evidence in {}, work directory in {}",
            evidence_root.display(),
            kept.display()
        );
    }
}

/// Replace each rendered document's graph in `root` with its HCL project, as
/// `nemoclaw compile` renders it from the graph the scenario applies.
async fn render_projects(bundle: &Bundle, prepared: &BTreeMap<String, Prepared>, root: &Path) {
    let rendered: Vec<(&String, &(Document, Value, Value))> = prepared
        .iter()
        .filter_map(|(module, prepared)| Some((module, prepared.rendered.as_ref()?)))
        .collect();
    if rendered.is_empty() {
        return;
    }
    let sdk_bundle = nemoclaw_sdk::bundle::Bundle::open(bundle.root()).unwrap();
    let cancel = nemoclaw_sdk::CancellationToken::new();
    let mut requirements = serde_json::Map::new();
    for (_, (_, _, required)) in &rendered {
        requirements.extend(required.as_object().unwrap().clone());
    }
    let requirements = json!({"terraform": {"required_providers": requirements}});
    let schemas = nemoclaw_sdk::project::schemas(&sdk_bundle, &requirements, &cancel)
        .await
        .unwrap();
    for (module, (document, graph, _)) in rendered {
        let mut project = nemoclaw_sdk::project::render(document, graph, &schemas)
            .unwrap_or_else(|error| panic!("{module}: {error}"));
        nemoclaw_sdk::project::format(&sdk_bundle, &mut project, &cancel)
            .await
            .unwrap_or_else(|error| panic!("{module}: {error}"));
        let target = root.join(module);
        fs::remove_file(target.join("nemoclaw.tf.json")).unwrap();
        for (name, text) in project.files {
            fs::write(target.join(name), text).unwrap();
        }
    }
}

/// Append a scenario's result to the evidence directory CI names, from which
/// it summarizes every shard's results.
fn record(scenario: &str, result: &str) {
    use std::io::Write as _;
    if let Some(root) = std::env::var_os("NEMOCLAW_INTEGRATION_EVIDENCE") {
        fs::create_dir_all(&root).unwrap();
        fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(Path::new(&root).join("results.tsv"))
            .and_then(|mut file| writeln!(file, "{scenario}\t{result}"))
            .unwrap();
    }
}

/// Windows programs, OpenTofu's provider plugins among them, need these to
/// find system libraries, temporary directories, and executables.
fn add_platform_environment(environment: &mut BTreeMap<String, String>) {
    if cfg!(windows) {
        for name in [
            "SystemRoot",
            "SystemDrive",
            "windir",
            "ComSpec",
            "PATHEXT",
            "TEMP",
            "TMP",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
        ] {
            if let Ok(value) = std::env::var(name) {
                environment.insert(name.into(), value);
            }
        }
    }
}

/// Run the test engine, the bundle's OpenTofu unless `NEMOCLAW_TEST_TERRAFORM`
/// names Terraform, in `directory` with only `environment`.
async fn tofu<const N: usize>(
    bundle: &Bundle,
    directory: &Path,
    environment: &BTreeMap<String, String>,
    args: [&str; N],
) -> (bool, String) {
    let mut command = tokio::process::Command::new(bundle.test_engine());
    command
        .args(args)
        .current_dir(directory)
        .env_clear()
        .envs(environment)
        .kill_on_drop(true);
    let result = tokio::time::timeout(Duration::from_secs(120), command.output())
        .await
        .expect("tofu exceeded 120 s")
        .unwrap();
    let output = format!(
        "{}{}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
    (result.status.success(), output)
}

/// The scenarios that also run under Terraform: the hand-written examples.
const TERRAFORM_SCENARIOS: [&str; 2] = ["travel", "travel-team"];

/// The only reasons a teardown may refuse: storage and credentials that
/// NemoClaw retains until an explicit destroy.
const RETAINED_REFUSALS: [&str; 2] = [
    "persistent storage deletion is forbidden",
    "proxy deletion requires explicit destroy",
];

/// Whether every error in `output` is a `Destroy incomplete` that gives one of
/// the retained-storage refusals as its reason, and there is at least one.
fn only_retained_refusals(output: &str) -> bool {
    let lines: Vec<&str> = output.lines().map(str::trim).collect();
    let mut refusals = 0;
    for (index, line) in lines.iter().enumerate() {
        if !line.starts_with("Error: ") {
            continue;
        }
        let reason = lines[index + 1..].iter().find(|line| !line.is_empty());
        if *line != "Error: Destroy incomplete"
            || !reason.is_some_and(|reason| RETAINED_REFUSALS.contains(reason))
        {
            return false;
        }
        refusals += 1;
    }
    refusals > 0
}

/// What failed in a scenario's `tofu test` output: a run, teardown outside
/// storage NemoClaw retains, or a fixture credential in output or diagnostics.
/// `succeeded` is the engine's exit status.
fn check(
    succeeded: bool,
    output: &str,
    credentials: &BTreeMap<String, String>,
    diagnostics: &Path,
) -> Option<String> {
    let passed = |summary: &str| {
        output
            .split(summary)
            .nth(1)
            .and_then(|summary| summary.split(" passed, 0 failed.").next())
            .and_then(|count| count.parse::<usize>().ok())
            .is_some_and(|count| count > 0)
    };
    if passed("Success! ") {
        // OpenTofu reports success even when teardown leaves retained storage,
        // so its exit status isn't read; teardown may only fail on that storage.
        if !output
            .lines()
            .filter(|line| line.starts_with("Error: "))
            .all(|line| line == "Error: Destroy incomplete")
        {
            return Some("teardown failed outside retained storage".into());
        }
    } else if passed("Failure! ") && !succeeded {
        // Terraform reports every run as passed but the engine as failed when
        // teardown leaves retained storage; that refusal is the only failure
        // allowed, and it needs positive evidence in the output.
        if !only_retained_refusals(output) {
            return Some("teardown failed outside retained storage".into());
        }
    } else {
        return Some("a run failed".into());
    }
    let files = walk(diagnostics);
    credentials
        .values()
        .any(|value| {
            output.contains(value)
                || files
                    .iter()
                    .any(|file| fs::read_to_string(file).unwrap_or_default().contains(value))
        })
        .then(|| "a fixture credential leaked".into())
}

/// `tofu test` removes what it applied. Deletion follows the harness's
/// `var.permit_destroy`, which a scenario's last run sets as the SDK's teardown
/// graph does, and the fixture provider is declared beside the SDK's providers.
fn for_tofu_test(graph: &mut Value) {
    for resource in graph["resource"]
        .as_object_mut()
        .unwrap()
        .values_mut()
        .flat_map(|resources| resources.as_object_mut().unwrap().values_mut())
    {
        if let Some(lifecycle) = resource.get_mut("lifecycle").and_then(Value::as_object_mut) {
            lifecycle.remove("prevent_destroy");
        }
    }
    for provider in ["openshell", "fabric"] {
        let configuration = &mut graph["provider"][provider];
        if configuration.is_array() {
            configuration[0]["destroy"] = json!("${var.permit_destroy}");
        } else {
            configuration["destroy"] = json!("${var.permit_destroy}");
        }
    }
    graph["terraform"]["required_providers"]["fixture"] =
        json!({"source": "nvidia.github.io/nemoclaw/fixture", "version": "= 1.0.0"});
}

/// Replace the exact OpenTofu pin, `= PIN`, that the harness and compiled
/// graphs require with a Terraform minimum, in each `.tf` and `.tf.json` file
/// under `root`, because the two engines number their releases separately. An
/// authored constraint, such as the examples' `~> 1.12`, is left as written,
/// so an example that needs a newer Terraform fails.
fn allow_terraform(root: &Path, pin: &str) {
    const MINIMUM: &str = ">= 1.12";
    let pinned = format!("= {pin}");
    for path in walk(root) {
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        if !(name.ends_with(".tf") || name.ends_with(".tf.json")) {
            continue;
        }
        let text = fs::read_to_string(&path).unwrap();
        if !text.contains(&pinned) {
            continue;
        }
        let rewritten = if name.ends_with(".tf.json") {
            let mut graph: Value = serde_json::from_str(&text).unwrap();
            if let Some(version) = graph.pointer_mut("/terraform/required_version")
                && version.as_str() == Some(pinned.as_str())
            {
                *version = json!(MINIMUM);
            }
            graph.to_string()
        } else {
            let mut rewritten = text
                .lines()
                .map(|line| {
                    let value = line
                        .trim_start()
                        .strip_prefix("required_version")
                        .and_then(|rest| rest.trim_start().strip_prefix('='))
                        .map(|rest| rest.trim().trim_matches('"'));
                    if value == Some(pinned.as_str()) {
                        let indent = &line[..line.len() - line.trim_start().len()];
                        format!("{indent}required_version = \"{MINIMUM}\"")
                    } else {
                        line.to_owned()
                    }
                })
                .collect::<Vec<_>>()
                .join("\n");
            rewritten.push('\n');
            rewritten
        };
        fs::write(&path, rewritten).unwrap();
    }
}

fn copy(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).into_iter().flatten().flatten() {
        if entry.path().is_dir() {
            copy(&entry.path(), &to.join(entry.file_name()));
        } else {
            fs::copy(entry.path(), to.join(entry.file_name())).unwrap();
        }
    }
}

fn walk(directory: &Path) -> Vec<PathBuf> {
    fs::read_dir(directory)
        .into_iter()
        .flatten()
        .flatten()
        .flat_map(|entry| {
            if entry.path().is_dir() {
                walk(&entry.path())
            } else {
                vec![entry.path()]
            }
        })
        .collect()
}

#[cfg(test)]
mod terraform_checks {
    use super::*;

    const REFUSAL: &str = "Error: Destroy incomplete\n\npersistent storage deletion is forbidden\n";

    fn verdict(succeeded: bool, output: &str) -> Option<String> {
        check(
            succeeded,
            output,
            &BTreeMap::new(),
            Path::new("/nonexistent"),
        )
    }

    #[test]
    fn terraform_failure_is_accepted_only_for_the_retained_storage_refusal() {
        let failed = "Failure! 4 passed, 0 failed.\n";
        assert_eq!(verdict(false, &format!("{failed}{REFUSAL}")), None);
        assert!(verdict(false, failed).is_some(), "a bare failure");
        let other = "Error: Destroy incomplete\n\nobservation authentication failed\n";
        assert!(verdict(false, &format!("{failed}{REFUSAL}{other}")).is_some());
        assert!(verdict(false, "Failure! 3 passed, 1 failed.\n").is_some());
    }

    #[test]
    fn opentofu_success_keeps_its_checks() {
        assert_eq!(verdict(true, "Success! 4 passed, 0 failed.\n"), None);
        assert!(verdict(true, "Failure! 4 passed, 0 failed.\n").is_some());
        assert_eq!(
            verdict(false, &format!("Success! 4 passed, 0 failed.\n{REFUSAL}")),
            None
        );
        assert!(verdict(true, "Success! 4 passed, 0 failed.\nError: other\n").is_some());
    }

    #[test]
    fn only_the_opentofu_pin_becomes_a_terraform_minimum() {
        let directory = tempfile::tempdir().unwrap();
        let harness = directory.path().join("harness.tf");
        let example = directory.path().join("example.tf");
        let graph = directory.path().join("graph.tf.json");
        fs::write(
            &harness,
            "terraform {\n  required_version = \"= 1.13.10\"\n}\n",
        )
        .unwrap();
        fs::write(
            &example,
            "terraform {\n  required_version = \"~> 1.13\"\n}\n",
        )
        .unwrap();
        fs::write(&graph, r#"{"terraform":{"required_version":"= 1.13.10"}}"#).unwrap();
        allow_terraform(directory.path(), "1.13.10");
        assert!(fs::read_to_string(harness).unwrap().contains("\">= 1.12\""));
        assert!(fs::read_to_string(example).unwrap().contains("\"~> 1.13\""));
        assert!(fs::read_to_string(graph).unwrap().contains(">= 1.12"));
    }

    #[tokio::test]
    async fn external_gateway_scenarios_exercise_tls_mtls_and_bearer_authentication() {
        use nemoclaw_backend::{Backend, ObservationError, Secrets};
        use openshell_provider::OpenShell;
        use std::sync::Arc;

        struct MapSecrets(BTreeMap<String, String>);
        impl Secrets for MapSecrets {
            fn resolve(&self, key: &str) -> Result<String, ObservationError> {
                self.0
                    .get(key)
                    .cloned()
                    .ok_or(ObservationError::Authentication)
            }
        }

        let gateways = fixtures::GatewayListeners::start().await;
        let path = Path::new(EXAMPLES).join("platforms/kubernetes/external-gateway.yaml");
        let mut mtls_doc = Document::parse(fs::read(&path).unwrap().as_slice()).unwrap();
        let tls_env = gateways.tls_environment(&mtls_doc);
        assert_eq!(tls_env.len(), 3, "mTLS example provides CA, cert, and key");
        gateways.redirect_external(&mut mtls_doc);
        assert!(
            mtls_doc
                .spec
                .gateway
                .endpoint()
                .is_some_and(|endpoint| endpoint.starts_with("https://")),
            "external gateway with TLS must redirect to an https:// listener"
        );
        assert!(mtls_doc.spec.gateway.credential().is_some());
        assert!(mtls_doc.spec.gateway.tls().is_some());

        let token_env = mtls_doc.spec.gateway.credential().unwrap().env.clone();
        let token = fixture_credential(&token_env);
        gateways.reset(Some(format!("Bearer {token}")));

        let mut env = tls_env.clone();
        env.insert(token_env.clone(), token.clone());
        let valid = OpenShell::connect(
            &mtls_doc.spec.gateway.connection(),
            Arc::new(MapSecrets(env.clone())),
        )
        .unwrap();
        let desired = [
            ("name".into(), "workspace".into()),
            ("owner".into(), "owner".into()),
            ("generation".into(), "generation".into()),
        ]
        .into();
        let established = valid.ensure("workspace", &desired).await;
        assert!(
            established.error().is_none(),
            "valid mTLS + bearer request should succeed: {:?}",
            established.error()
        );

        // Wrong bearer token must be rejected by the fixture gateway.
        let mut bad_token_env = env.clone();
        bad_token_env.insert(token_env.clone(), "wrong-bearer".into());
        let bad_bearer = OpenShell::connect(
            &mtls_doc.spec.gateway.connection(),
            Arc::new(MapSecrets(bad_token_env)),
        )
        .unwrap();
        let rejected = bad_bearer.ensure("workspace", &desired).await;
        assert!(
            matches!(rejected.error(), Some(ObservationError::Authentication)),
            "wrong bearer must fail authentication: {:?}",
            rejected.error()
        );

        // Dropping client cert/key against the mTLS listener must fail TLS.
        let mut no_client_cert = mtls_doc.spec.gateway.connection();
        if let Some(tls) = no_client_cert.tls.as_mut() {
            tls.identity = None;
        }
        let unauthed_mtls =
            OpenShell::connect(&no_client_cert, Arc::new(MapSecrets(env.clone()))).unwrap();
        let mtls_rejected = unauthed_mtls.ensure("workspace", &desired).await;
        assert!(
            mtls_rejected.error().is_some(),
            "mTLS listener must reject a client without a client certificate"
        );

        // Server-TLS-only external gateway (CA only, no client cert) must dial
        // the server-TLS listener and succeed without a client certificate.
        let mut ca_only_value: Value =
            serde_json::to_value(Document::parse(fs::read(&path).unwrap().as_slice()).unwrap())
                .unwrap();
        let tls_obj = ca_only_value["spec"]["gateway"]["tls"]
            .as_object_mut()
            .unwrap();
        tls_obj.remove("certificate");
        tls_obj.remove("key");
        let mut ca_only_doc =
            Document::parse(serde_json::to_vec(&ca_only_value).unwrap().as_slice()).unwrap();
        let ca_only_tls_env = gateways.tls_environment(&ca_only_doc);
        assert_eq!(ca_only_tls_env.len(), 1);
        gateways.redirect_external(&mut ca_only_doc);
        assert_ne!(
            ca_only_doc.spec.gateway.endpoint(),
            mtls_doc.spec.gateway.endpoint(),
            "CA-only external gateway must use the server-TLS listener, not the mTLS listener"
        );
        let mut ca_only_env = ca_only_tls_env;
        ca_only_env.insert(token_env, token);
        let ca_only_client = OpenShell::connect(
            &ca_only_doc.spec.gateway.connection(),
            Arc::new(MapSecrets(ca_only_env)),
        )
        .unwrap();
        let ca_only_result = ca_only_client.ensure("workspace", &desired).await;
        assert!(
            ca_only_result.error().is_none(),
            "CA-only TLS + valid bearer request should succeed: {:?}",
            ca_only_result.error()
        );
    }

    #[test]
    fn external_gateway_ha_manifests_parse_as_valid_yaml() {
        let dir = Path::new(EXAMPLES).join("platforms/kubernetes/external-gateway");
        let parse = |name: &str| -> Value {
            let text = fs::read_to_string(dir.join(name))
                .unwrap_or_else(|error| panic!("cannot read {name}: {error}"));
            serde_saphyr::from_str(&text)
                .unwrap_or_else(|error| panic!("{name} is not valid YAML: {error}"))
        };

        let values = parse("values.yaml.example");
        assert_eq!(values["replicaCount"], json!(2));
        assert_eq!(values["workload"]["kind"], json!("deployment"));
        assert_eq!(
            values["server"]["externalDbSecret"],
            json!("openshell-postgres")
        );
        assert_eq!(values["service"]["type"], json!("ClusterIP"));
        assert_eq!(values["certManager"]["enabled"], json!(true));
        assert_eq!(values["grpcRoute"]["enabled"], json!(true));
        assert_eq!(
            values["grpcRoute"]["backendTLSPolicy"]["enabled"],
            json!(true)
        );

        let openshift = parse("values-openshift.yaml.example");
        assert_eq!(openshift["grpcRoute"]["enabled"], json!(false));
        assert_eq!(openshift["openshiftRoute"]["enabled"], json!(true));
        assert!(openshift["podSecurityContext"]["fsGroup"].is_null());
        assert!(openshift["securityContext"]["runAsUser"].is_null());

        let pdb = parse("poddisruptionbudget.yaml.example");
        assert_eq!(pdb["kind"], json!("PodDisruptionBudget"));
        assert_eq!(pdb["spec"]["minAvailable"], json!(1));
        assert_eq!(
            pdb["spec"]["selector"]["matchLabels"]["app.kubernetes.io/name"],
            json!("openshell")
        );

        let monitor = parse("podmonitor.yaml.example");
        assert_eq!(monitor["kind"], json!("PodMonitor"));
        assert_eq!(
            monitor["spec"]["podMetricsEndpoints"][0]["port"],
            json!("metrics")
        );
        assert_eq!(
            monitor["spec"]["podMetricsEndpoints"][0]["path"],
            json!("/metrics")
        );
    }
}

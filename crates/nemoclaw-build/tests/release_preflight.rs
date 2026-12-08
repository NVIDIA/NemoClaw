// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! A release checks its final version pins before it signs or packages
//! anything, and stages only the images that check covered.

use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Command, Output},
};

const CANDIDATE: &str = "1111111111111111111111111111111111111111";
const SOURCE: &str = "2222222222222222222222222222222222222222";
const CONTROLLER: &str = "3333333333333333333333333333333333333333";
const TAG: &str = "v0.1.0-rc.3";
const VERSIONS: &str = include_str!("../../../versions.json");
/// The preflight's steps after it lists the selected images.
const JOIN: &str = "Join each selected image's platforms without pushing";
const PINS: &str = "Require the final release's version pins";

/// Prints the index buildx would push for an image's two CI platforms, and
/// refuses to push anything.
const DOCKER: &str = r#"#!/bin/sh
echo "$*" >> "$FIXTURE/docker.log"
case "$1" in
  login) exec cat > /dev/null ;;
  logout) exit 0 ;;
esac
test "$1 $2 $3 $4" = "buildx imagetools create --dry-run" || exit 2
image=${5#"$CI_PACKAGE:"}
image=${image%-"$SOURCE"-arm64}
test "$6" = "$CI_PACKAGE:$image-$SOURCE-amd64" || exit 2
cat "$FIXTURE/$image.index.json" || exit 2
echo
"#;

const GIT: &str = r#"#!/bin/sh
test "$1 $2" = "show $CANDIDATE_REVISION:versions.json" || exit 2
exec cat "$FIXTURE/versions.json"
"#;

/// Records the PROTOC each command sees, and runs the build tool under test.
const CARGO: &str = r#"#!/bin/sh
echo "${PROTOC-unset} $*" >> "$FIXTURE/cargo.log"
test "$*" = "ci tools" && exit "$CI_TOOLS"
while [ "$1" != -- ]; do shift; done
shift
exec "$CONTROLLER_BIN" "$@"
"#;

fn workflow() -> Value {
    serde_saphyr::from_str(include_str!("../../../.github/workflows/release.yml")).unwrap()
}

fn digest(bytes: &[u8]) -> String {
    use sha2::Digest;
    format!(
        "sha256:{}",
        nemoclaw_build::hex(&sha2::Sha256::digest(bytes))
    )
}

/// A release candidate whose CI package holds the Hermes agent's platforms and
/// an Ollama proxy, and whose vLLM image is built at the tag. `serve` may
/// change what the registry returns.
struct Release {
    root: tempfile::TempDir,
    registry: String,
    hermes: String,
    proxy: String,
}

impl Release {
    fn new(serve: impl FnOnce(&mut BTreeMap<String, String>)) -> Self {
        let (metadata, hermes) = super::release_pins::hermes_image();
        let bundle: Value = serde_json::from_slice(&metadata).unwrap();
        let mut blobs: BTreeMap<String, String> = bundle["blobs"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(digest, raw)| (digest.clone(), raw.as_str().unwrap().to_owned()))
            .collect();
        // Only staging pushes the joined index.
        let index = blobs.remove(&hermes).unwrap();
        serve(&mut blobs);
        let (registry, _) = super::registry_metadata::registry(blobs);
        let proxy = json!({"schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.index.v1+json", "manifests": []})
        .to_string();
        let root = tempfile::tempdir().unwrap();
        let fixture = root.path().join("fixture");
        let bin = root.path().join("bin");
        fs::create_dir(&fixture).unwrap();
        fs::create_dir(&bin).unwrap();
        fs::write(fixture.join("hermes.index.json"), &index).unwrap();
        fs::write(fixture.join("ollama-proxy.index.json"), &proxy).unwrap();
        fs::write(fixture.join("versions.json"), VERSIONS).unwrap();
        let mut tools = vec![("docker", DOCKER), ("git", GIT), ("cargo", CARGO)];
        // The Ubuntu runner has sha256sum; macOS has shasum instead.
        if !["/usr/bin/sha256sum", "/bin/sha256sum"]
            .iter()
            .any(|path| Path::new(path).exists())
        {
            tools.push((
                "sha256sum",
                "#!/bin/sh\nexec /usr/bin/shasum -a 256 \"$@\"\n",
            ));
        }
        for (name, script) in tools {
            let path = bin.join(name);
            fs::write(&path, script).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
        }
        Release {
            root,
            registry,
            hermes,
            proxy: digest(proxy.as_bytes()),
        }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.root.path().join(name)
    }

    /// Run `step` of `job` as GitHub would, with this release's inputs and `env`.
    fn run(&self, job: &str, step: &str, env: &[(&str, &str)]) -> Output {
        let workflow = workflow();
        let script = workflow["jobs"][job]["steps"]
            .as_array()
            .unwrap_or_else(|| panic!("release.yml has no {job} job"))
            .iter()
            .find(|candidate| candidate["name"] == step)
            .unwrap_or_else(|| panic!("{job} has no step {step:?}"))["run"]
            .as_str()
            .unwrap()
            .to_owned();
        Command::new("/bin/bash")
            .args(["-euo", "pipefail", "-c", &script])
            .env_clear()
            .env(
                "PATH",
                format!("{}:/usr/bin:/bin", self.path("bin").display()),
            )
            .env("FIXTURE", self.path("fixture"))
            .env("RUNNER_TEMP", self.root.path())
            .env("GITHUB_OUTPUT", self.path("output"))
            .env("GITHUB_STEP_SUMMARY", self.path("summary.md"))
            .env("GITHUB_ACTOR", "releaser")
            .env("GH_TOKEN", "token")
            .env(
                "CI_PACKAGE",
                format!("{}/nvidia/nemoclaw/v1-ci", self.registry),
            )
            .env("RELEASE_NAMESPACE", "ghcr.io/nvidia/nemoclaw/v1")
            .env("CONTROLLER_BIN", env!("CARGO_BIN_EXE_nemoclaw-build"))
            .env("CI_TOOLS", "0")
            // A caller's compiler must not stand in for the pinned one.
            .env("PROTOC", "/caller/protoc")
            .env("NAMES", "hermes ollama-proxy vllm")
            .env("AGENTS", "hermes")
            .env("CANDIDATE_REVISION", CANDIDATE)
            .env("SOURCE", SOURCE)
            .env("CONTROLLER", CONTROLLER)
            .env("TAG", TAG)
            .envs(env.iter().copied())
            .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
            .output()
            .unwrap()
    }

    fn passes(&self, job: &str, step: &str, env: &[(&str, &str)]) -> bool {
        let output = self.run(job, step, env);
        if !output.status.success() {
            eprintln!(
                "{step}: {}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        }
        output.status.success()
    }

    fn outputs(&self) -> BTreeMap<String, String> {
        fs::read_to_string(self.path("output"))
            .unwrap_or_default()
            .lines()
            .filter_map(|line| line.split_once('='))
            .map(|(key, value)| (key.to_owned(), value.to_owned()))
            .collect()
    }

    /// Run the preflight's steps that follow its image list.
    fn preflight(&self) -> bool {
        self.passes("preflight", JOIN, &[]) && self.passes("preflight", PINS, &[])
    }
}

#[test]
fn a_release_candidate_checks_its_final_version_pins_before_signing() {
    let release = Release::new(|_| {});
    assert!(release.preflight());
    let outputs = release.outputs();
    assert_eq!(
        outputs["names"], "hermes ollama-proxy",
        "runtime images are built at the tag while the release is signed"
    );
    assert_eq!(outputs["identity"].len(), 64, "{outputs:?}");
    let pins: Value =
        serde_json::from_slice(&fs::read(release.path("preflight/version-pins.json")).unwrap())
            .unwrap();
    assert_eq!(pins["release"], "v0.1.0", "the final release's command");
    for (name, digest) in [
        ("hermes", &release.hermes),
        ("ollama-proxy", &release.proxy),
    ] {
        assert_eq!(
            pins["components"][name]["image"],
            format!("ghcr.io/nvidia/nemoclaw/v1/{name}@{digest}"),
            "the index staging will push"
        );
    }
    assert_eq!(
        pins["agentImages"][0]["adapters"],
        json!(["nvidia.fabric.hermes"])
    );
    let docker = fs::read_to_string(release.path("fixture/docker.log")).unwrap();
    assert!(!docker.contains("--tag"), "nothing is pushed: {docker}");
    let cargo = fs::read_to_string(release.path("fixture/cargo.log")).unwrap();
    let command = cargo
        .lines()
        .find(|line| line.contains(" release-pins "))
        .unwrap();
    assert!(
        command.starts_with("unset "),
        "the pinned protoc, not the caller's: {cargo}"
    );
}

#[test]
fn missing_tools_invalid_metadata_or_inconsistent_pins_stop_the_preflight() {
    // The pinned build tools don't install.
    let release = Release::new(|_| {});
    assert!(release.passes("preflight", JOIN, &[]));
    assert!(!release.passes("preflight", PINS, &[("CI_TOOLS", "1")]));
    let outputs = release.outputs();
    assert!(!outputs.contains_key("identity"), "{outputs:?}");
    let recorded = [
        ("CHECKED", outputs["names"].as_str()),
        ("LISTED", "success"),
        ("JOINED", "success"),
        ("PINNED", "failure"),
    ];
    assert!(release.passes("preflight", "Record what the preflight checked", &recorded));
    let summary = fs::read_to_string(release.path("summary.md")).unwrap();
    for recorded in [CONTROLLER, SOURCE, CANDIDATE, "`v0.1.0`", "failure"] {
        assert!(summary.contains(recorded), "{recorded}: {summary}");
    }
    assert!(
        !summary.contains(&release.hermes["sha256:".len()..]),
        "a release candidate's digests stay private: {summary}"
    );

    // A platform's config isn't the one its manifest names.
    let release = Release::new(|blobs| {
        let config = blobs
            .iter()
            .find(|(_, raw)| {
                let document: Value = serde_json::from_str(raw).unwrap();
                document["os"] == "linux" && document["schemaVersion"].is_null()
            })
            .unwrap()
            .0
            .clone();
        blobs.insert(config, "{}".into());
    });
    assert!(!release.passes("preflight", JOIN, &[]));

    // versions.json pins another Fabric than the agent image declares.
    let release = Release::new(|_| {});
    let mut versions: Value = serde_json::from_str(VERSIONS).unwrap();
    versions["imageSources"]["fabric"]["fabric.tar.gz"]["url"] = json!(format!(
        "https://codeload.github.com/NVIDIA/NeMo-Fabric/tar.gz/{}",
        "0".repeat(40)
    ));
    fs::write(release.path("fixture/versions.json"), versions.to_string()).unwrap();
    assert!(release.passes("preflight", JOIN, &[]));
    let output = release.run("preflight", PINS, &[]);
    assert!(!output.status.success());
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(error.contains("another Fabric revision"), "{error}");
    assert!(!release.outputs().contains_key("identity"));
}

#[test]
fn staging_drafts_only_the_images_the_preflight_checked() {
    let release = Release::new(|_| {});
    assert!(release.preflight());
    let outputs = release.outputs();
    let checked = fs::read(release.path("preflight/metadata/hermes.metadata.json")).unwrap();
    let other = format!("sha256:{}", "c".repeat(64));
    let stages = |hermes: &str, metadata: &[u8], controller: &str| {
        let image = |name: &str, digest: &str| {
            json!({"name": name, "repository": format!("ghcr.io/nvidia/nemoclaw/v1/{name}"),
                "index_digest": digest, "manifests": {"manifests": []}})
        };
        let inventory = json!([
            image("hermes", hermes),
            image("ollama-proxy", &release.proxy),
            image("vllm", &format!("sha256:{}", "b".repeat(64))),
        ]);
        fs::write(release.path("inventory.json"), inventory.to_string()).unwrap();
        fs::create_dir_all(release.path("bundles")).unwrap();
        fs::write(release.path("bundles/hermes.metadata.json"), metadata).unwrap();
        release.passes(
            "stage",
            "Require the images the preflight checked",
            &[
                ("IDENTITY", outputs["identity"].as_str()),
                ("CHECKED", outputs["names"].as_str()),
                ("CONTROLLER", controller),
            ],
        )
    };
    assert!(stages(&release.hermes, &checked, CONTROLLER));
    assert!(
        !stages(&other, &checked, CONTROLLER),
        "another Hermes index"
    );
    assert!(
        !stages(&release.hermes, b"{}", CONTROLLER),
        "other agent metadata"
    );
    assert!(
        !stages(&release.hermes, &checked, &"4".repeat(40)),
        "another controller"
    );
}

#[test]
fn nothing_is_signed_packaged_or_staged_until_the_preflight_passes() {
    // The jobs that select and build images, find the CI bundles, and freeze
    // the controller, which the preflight needs.
    let before = BTreeSet::from([
        "select",
        "build",
        "runtimes",
        "bundles",
        "security-controller",
        "preflight",
    ]);
    for signing in [
        "",
        "windows_amd64",
        "darwin_arm64",
        "darwin_arm64 windows_amd64",
    ] {
        for installer in ["", "true"] {
            for tag in [TAG, "v0.1.0"] {
                for rebuild in [false, true] {
                    let vars = [
                        ("RELEASE_SIGNING", signing),
                        ("MACOS_INSTALLER_SIGNING", installer),
                    ];
                    let case = format!(
                        "RELEASE_SIGNING={signing:?} MACOS_INSTALLER_SIGNING={installer:?} {tag} rebuild={rebuild}"
                    );
                    let failed = results(&vars, tag, rebuild, |job| {
                        if job == "preflight" {
                            "failure"
                        } else {
                            "success"
                        }
                    });
                    let ran: Vec<_> = failed
                        .iter()
                        .filter(|(job, result)| {
                            **result != "skipped" && !before.contains(job.as_str())
                        })
                        .map(|(job, _)| job)
                        .collect();
                    assert!(
                        ran.is_empty(),
                        "{case}: {ran:?} ran after the preflight failed"
                    );
                    let passed = results(&vars, tag, rebuild, |_| "success");
                    let windows = signing.contains("windows_amd64");
                    let macos = signing.contains("darwin_arm64");
                    let macos_installer_signing = installer == "true";
                    for (job, runs) in [
                        ("preflight", true),
                        ("sign-windows", windows),
                        ("windows-installer-bundle", windows),
                        ("windows-installer", windows),
                        ("sign-macos-3s", macos),
                        ("sign-macos", macos),
                        ("macos-installer", true),
                        ("sign-macos-installer-3s", macos_installer_signing),
                        ("sign-macos-installer", macos_installer_signing),
                        ("stage", true),
                    ] {
                        assert_eq!(passed[job] == "success", runs, "{case}: {job}");
                    }
                }
            }
        }
    }
}

#[test]
fn signing_and_windows_installer_block_on_direct_failures_and_cancellation() {
    let all_signing = [
        ("RELEASE_SIGNING", "darwin_arm64 windows_amd64"),
        ("MACOS_INSTALLER_SIGNING", "true"),
    ];

    // Direct prerequisite failures block downstream signing, installers, and stage even when build is skipped.
    let failure_cases: &[(&str, &[&str])] = &[
        (
            "bundles",
            &[
                "sign-windows",
                "windows-installer-bundle",
                "windows-installer",
                "sign-macos-3s",
                "stage",
            ],
        ),
        (
            "security-controller",
            &[
                "preflight",
                "sign-windows",
                "windows-installer-bundle",
                "windows-installer",
                "sign-macos-3s",
                "stage",
            ],
        ),
        (
            "sign-windows",
            &["windows-installer-bundle", "windows-installer", "stage"],
        ),
        ("windows-installer-bundle", &["windows-installer", "stage"]),
        ("sign-macos-3s", &["sign-macos", "macos-installer", "stage"]),
    ];
    for &(failed, blocked) in failure_cases {
        let outcome = results(&all_signing, TAG, false, |job| {
            if job == failed { "failure" } else { "success" }
        });
        for &job in blocked {
            assert_eq!(outcome[job], "skipped", "failed {failed} must block {job}");
        }
    }

    // Cancellation stops each changed job even after all its direct prerequisites succeed.
    for target in [
        "sign-windows",
        "windows-installer-bundle",
        "windows-installer",
        "sign-macos-3s",
    ] {
        let canceled = results_when(&all_signing, TAG, false, |job| job == target, |_| "success");
        assert_eq!(
            canceled[target], "skipped",
            "canceled workflow must skip {target}"
        );
        assert_eq!(
            canceled["stage"], "skipped",
            "canceled {target} must block stage"
        );
    }
}

/// What GitHub decides for each job of the release workflow: `skipped`, or for
/// a job that runs, the result `ended` gives it.
pub(super) fn results(
    vars: &[(&str, &str)],
    tag: &str,
    rebuild: bool,
    ended: impl Fn(&str) -> &'static str,
) -> BTreeMap<String, &'static str> {
    results_when(vars, tag, rebuild, |_| false, ended)
}

/// Evaluate the release workflow DAG using GitHub Actions' implicit `success()`
/// semantics: without an explicit status check function, a job skips whenever
/// the workflow is canceled or any direct or transitive ancestor did not
/// succeed (including a skipped ancestor behind a job that opted into running).
fn results_when(
    vars: &[(&str, &str)],
    tag: &str,
    rebuild: bool,
    cancelled: impl Fn(&str) -> bool,
    ended: impl Fn(&str) -> &'static str,
) -> BTreeMap<String, &'static str> {
    let workflow = workflow();
    let jobs = workflow["jobs"].as_object().unwrap();
    let mut results = BTreeMap::new();
    let mut ancestors: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    while results.len() < jobs.len() {
        let decided = results.len();
        for (name, job) in jobs {
            let needs: Vec<String> = match &job["needs"] {
                Value::String(need) => vec![need.clone()],
                Value::Array(needs) => needs
                    .iter()
                    .map(|need| need.as_str().unwrap().to_owned())
                    .collect(),
                _ => Vec::new(),
            };
            if results.contains_key(name) || !needs.iter().all(|need| results.contains_key(need)) {
                continue;
            }
            let mut job_ancestors = BTreeSet::new();
            for need in &needs {
                job_ancestors.insert(need.clone());
                job_ancestors.extend(ancestors[need].iter().cloned());
            }
            let condition = job["if"].as_str().unwrap_or("true").trim();
            let condition = condition
                .strip_prefix("${{")
                .and_then(|condition| condition.strip_suffix("}}"))
                .unwrap_or(condition);
            // Without a status function, GitHub wraps the condition in implicit
            // success(), which is false if any direct or transitive ancestor
            // failed, was canceled, or was skipped.
            let status = ["always()", "cancelled()", "success()", "failure()"]
                .iter()
                .any(|function| condition.contains(function));
            let is_cancelled = cancelled(name);
            let all_ancestors_succeeded = !is_cancelled
                && job_ancestors
                    .iter()
                    .all(|ancestor| results[ancestor] == "success");
            let context = Context {
                needs: &needs,
                ancestors: &job_ancestors,
                results: &results,
                vars,
                tag,
                rebuild,
                cancelled: is_cancelled,
            };
            let runs = (status || all_ancestors_succeeded) && context.evaluate(condition);
            results.insert(name.clone(), if runs { ended(name) } else { "skipped" });
            ancestors.insert(name.clone(), job_ancestors);
        }
        assert!(
            results.len() > decided,
            "release.yml's jobs need each other"
        );
    }
    results
}

#[derive(Clone, Debug, PartialEq)]
enum Token {
    Open,
    Close,
    Comma,
    Not,
    And,
    Or,
    Equal,
    NotEqual,
    Text(String),
    Name(String),
}

fn tokens(condition: &str) -> Vec<Token> {
    let mut tokens = Vec::new();
    let mut chars = condition.chars().peekable();
    while let Some(c) = chars.next() {
        tokens.push(match c {
            c if c.is_whitespace() => continue,
            '(' => Token::Open,
            ')' => Token::Close,
            ',' => Token::Comma,
            '!' => {
                if chars.peek() == Some(&'=') {
                    chars.next();
                    Token::NotEqual
                } else {
                    Token::Not
                }
            }
            '&' | '|' | '=' => {
                assert_eq!(chars.next(), Some(c), "{condition:?}");
                match c {
                    '&' => Token::And,
                    '|' => Token::Or,
                    _ => Token::Equal,
                }
            }
            '\'' => Token::Text(chars.by_ref().take_while(|&c| c != '\'').collect()),
            c if c.is_ascii_alphanumeric() => {
                let mut name = c.to_string();
                while let Some(&next) = chars.peek() {
                    if !(next.is_ascii_alphanumeric() || "_-.".contains(next)) {
                        break;
                    }
                    name.push(next);
                    chars.next();
                }
                Token::Name(name)
            }
            c => panic!("{c:?} in {condition:?}"),
        });
    }
    tokens
}

/// A value of GitHub's expression language, as far as release.yml's job
/// conditions use it.
enum Expression {
    Bool(bool),
    Text(String),
}

impl Expression {
    fn truthy(&self) -> bool {
        match self {
            Self::Bool(value) => *value,
            Self::Text(value) => !value.is_empty(),
        }
    }

    fn text(&self) -> String {
        match self {
            Self::Bool(value) => value.to_string(),
            Self::Text(value) => value.clone(),
        }
    }
}

struct Context<'a> {
    needs: &'a [String],
    ancestors: &'a BTreeSet<String>,
    results: &'a BTreeMap<String, &'static str>,
    vars: &'a [(&'a str, &'a str)],
    tag: &'a str,
    rebuild: bool,
    cancelled: bool,
}

fn eat(tokens: &[Token], at: &mut usize, token: &Token) -> bool {
    let next = tokens.get(*at) == Some(token);
    *at += usize::from(next);
    next
}

impl Context<'_> {
    fn evaluate(&self, condition: &str) -> bool {
        let tokens = tokens(condition);
        let mut at = 0;
        let value = self.or(&tokens, &mut at);
        assert_eq!(at, tokens.len(), "{condition:?}");
        value.truthy()
    }

    fn or(&self, tokens: &[Token], at: &mut usize) -> Expression {
        let mut value = self.and(tokens, at);
        while eat(tokens, at, &Token::Or) {
            let right = self.and(tokens, at);
            value = Expression::Bool(value.truthy() || right.truthy());
        }
        value
    }

    fn and(&self, tokens: &[Token], at: &mut usize) -> Expression {
        let mut value = self.comparison(tokens, at);
        while eat(tokens, at, &Token::And) {
            let right = self.comparison(tokens, at);
            value = Expression::Bool(value.truthy() && right.truthy());
        }
        value
    }

    fn comparison(&self, tokens: &[Token], at: &mut usize) -> Expression {
        let left = self.unary(tokens, at);
        for (operator, equal) in [(Token::Equal, true), (Token::NotEqual, false)] {
            if eat(tokens, at, &operator) {
                let right = self.unary(tokens, at);
                return Expression::Bool(left.text().eq_ignore_ascii_case(&right.text()) == equal);
            }
        }
        left
    }

    fn unary(&self, tokens: &[Token], at: &mut usize) -> Expression {
        if eat(tokens, at, &Token::Not) {
            return Expression::Bool(!self.unary(tokens, at).truthy());
        }
        let token = tokens[*at].clone();
        *at += 1;
        match token {
            Token::Open => {
                let value = self.or(tokens, at);
                assert!(eat(tokens, at, &Token::Close));
                value
            }
            Token::Text(text) => Expression::Text(text),
            Token::Name(name) if eat(tokens, at, &Token::Open) => {
                let mut arguments = Vec::new();
                while !eat(tokens, at, &Token::Close) {
                    arguments.push(self.or(tokens, at));
                    eat(tokens, at, &Token::Comma);
                }
                self.call(&name, &arguments)
            }
            Token::Name(name) => self.lookup(&name),
            token => panic!("unexpected {token:?}"),
        }
    }

    fn call(&self, name: &str, arguments: &[Expression]) -> Expression {
        Expression::Bool(match (name, arguments) {
            ("always", []) => true,
            ("cancelled", []) => self.cancelled,
            ("success", []) => {
                !self.cancelled
                    && self
                        .ancestors
                        .iter()
                        .all(|ancestor| self.results[ancestor] == "success")
            }
            ("contains", [text, part]) => text
                .text()
                .to_lowercase()
                .contains(&part.text().to_lowercase()),
            _ => panic!("a job condition calls {name}(), which this model of GitHub lacks"),
        })
    }

    fn lookup(&self, name: &str) -> Expression {
        match name.split('.').collect::<Vec<_>>().as_slice() {
            ["true"] => Expression::Bool(true),
            ["false"] => Expression::Bool(false),
            ["needs", job, "result"] => {
                assert!(
                    self.needs.iter().any(|need| need == job),
                    "{job} isn't needed"
                );
                Expression::Text(self.results[*job].into())
            }
            ["needs", "select", "outputs", "rebuild"] => Expression::Text(self.rebuild.to_string()),
            ["vars", var] => Expression::Text(
                self.vars
                    .iter()
                    .find(|(key, _)| key == var)
                    .map(|(_, value)| value.to_string())
                    .unwrap_or_default(),
            ),
            ["github", "ref_name"] => Expression::Text(self.tag.into()),
            _ => panic!("a job condition reads {name}, which this model of GitHub lacks"),
        }
    }
}

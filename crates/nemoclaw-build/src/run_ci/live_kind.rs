// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Run the Kubernetes live tests on a temporary kind cluster, and delete
//! the cluster whatever the outcome.
//!
//! The pinned kind executable is downloaded by checksum. The cluster gets
//! the pinned Agent Sandbox release, as a platform would provide it; the
//! SDK under test installs nothing cluster-wide. While the cluster is
//! prepared, the node pulls the pinned images that the cases' pods run. The
//! tests verify the native bundle and run its OpenTofu and providers without
//! a Helm executable. The kind case pulls its agent image from a registry
//! this run owns, with a login, so it needs the pull Secret the case creates.

use super::*;
use nemoclaw_build::ci::live;

/// Agent Sandbox release the tests run against, as a platform would: the one
/// the pinned OpenShell's own Kubernetes tests use. Its core manifest has been
/// `sandbox.yaml` since v0.5.1.
const AGENT_SANDBOX_URL: &str =
    "https://github.com/kubernetes-sigs/agent-sandbox/releases/download/v1.0.3/sandbox.yaml";
const AGENT_SANDBOX_SHA256: &str =
    "725fafdabe6aac202a89dc57f1cfe0e2e92f3164c8c2bd343fffca52f7039d96";

fn tool_directory(name: &str) -> PathBuf {
    Path::new(".tools").join(name)
}

/// Install a verified kind binary, returning its path.
async fn kind(pins: &Pins, platform: &str) -> Result<PathBuf> {
    let artifact = artifact(pins, platform, "kind")?;
    let directory = tool_directory(&format!("kind-{}", &artifact.sha256[..12]));
    let path = directory.join("kind");
    if !path.is_file() {
        let bytes = download(artifact).await?;
        fs::create_dir_all(&directory)?;
        fs::write(&path, bytes)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755))?;
        }
    }
    Ok(std::path::absolute(path)?)
}

/// Deletes the cluster when dropped.
struct Cluster {
    kind: PathBuf,
    name: String,
}

impl Drop for Cluster {
    fn drop(&mut self) {
        // Keep the cluster for inspection when asked to, whatever the outcome.
        if std::env::var_os("NEMOCLAW_KEEP_KIND_CLUSTER").is_some() {
            eprintln!(
                "Kept kind cluster {}; delete it with: kind delete cluster --name {}",
                self.name, self.name
            );
            return;
        }
        let _ = Command::new(&self.kind)
            .args(["delete", "cluster", "--name", &self.name])
            .stdin(Stdio::null())
            .status();
    }
}

pub(super) async fn run_live_kind(
    pins: &Pins,
    platform: &str,
    configure: &dyn Fn(&mut Command),
    archive: Option<&Path>,
    images: live_images::Source<'_>,
    hcl_cases: Option<&[String]>,
) -> Result<()> {
    let diagnostics = nemoclaw_build::ci::diagnostics::prepare("live-kind");
    if !platform.starts_with("linux_") {
        return Err("the Kubernetes live tests run on Linux only".into());
    }
    let bundle = std::path::absolute(Path::new("dist").join(platform))?;
    if !bundle.join("manifest.json").is_file() {
        return Err("build the bundle first: cargo ci bundle".into());
    }
    // The suite runs only HCL E2E cases, so with none it needs no cluster.
    let cases = nemoclaw_build::hcl_cases::on(
        Path::new("."),
        nemoclaw_build::hcl_cases::Runner::LiveKind,
        hcl_cases,
    )?;
    if cases.is_empty() {
        eprintln!("live-kind: no HCL E2E case selected");
        return Ok(());
    }
    let node = pins
        .images
        .get("kindNode")
        .ok_or("versions.json has no kindNode image")?;
    let kind = kind(pins, platform).await?;
    let inputs = tempfile::Builder::new()
        .prefix("nemoclaw-live-kind-")
        .tempdir()?;
    let mut nonce = [0u8; 4];
    getrandom::fill(&mut nonce).map_err(|_| "cannot name the test cluster")?;
    let name = format!("nc-live-{}", nemoclaw_build::hex(&nonce));
    let kubeconfig = inputs.path().join("kubeconfig");
    let cluster = Cluster {
        kind: kind.clone(),
        name: name.clone(),
    };
    run(Command::new(&kind)
        .args([
            "create", "cluster", "--name", &name, "--image", node, "--wait", "180s",
        ])
        .arg("--kubeconfig")
        .arg(&kubeconfig))?;
    // The pinned images the cases' pods run, pulled into the node while the
    // rest of the cluster is prepared, so no case waits on a registry.
    let node_container = format!("{name}-control-plane");
    let pulls = Pulls::start(pins, &node_container)?;

    // Install Agent Sandbox with the node's own kubectl, as cluster setup.
    let manifest = download(&Artifact {
        url: AGENT_SANDBOX_URL.into(),
        sha256: AGENT_SANDBOX_SHA256.into(),
    })
    .await?;
    let kubectl = |args: &[&str]| -> Command {
        let mut command = Command::new("docker");
        command
            .args([
                "exec",
                "-i",
                &node_container,
                "kubectl",
                "--kubeconfig",
                "/etc/kubernetes/admin.conf",
            ])
            .args(args);
        command
    };
    let mut apply = kubectl(&["apply", "--server-side", "-f", "-"])
        .stdin(Stdio::piped())
        .spawn()?;
    apply
        .stdin
        .take()
        .ok_or("cannot write the Agent Sandbox manifest")?
        .write_all(&manifest)?;
    if !apply.wait()?.success() {
        return Err("cannot install Agent Sandbox in the test cluster".into());
    }
    run(&mut kubectl(&[
        "-n",
        "agent-sandbox-system",
        "rollout",
        "status",
        "deployment/agent-sandbox-controller",
        "--timeout=300s",
    ]))?;
    run(&mut kubectl(&[
        "wait",
        "--for=condition=Established",
        "crd/sandboxes.agents.x-k8s.io",
        "--timeout=120s",
    ]))?;

    // An agent image from this checkout, by digest, loaded into the node and
    // described by its metadata bundle.
    let (target, harness) = live_images::agent();
    let prefix = format!("{name}-agent");
    let tag = format!("{prefix}:{target}");
    let metadata = inputs.path().join("agent.metadata.json");
    let cleanup = matches!(images, live_images::Source::Build).then(|| ImagesCleanup(tag.clone()));
    let (id, node_image) = match images {
        live_images::Source::Archive(archive) => (
            load_archived_agent(&kind, &name, archive, inputs.path())?,
            format!("docker.io/library/{}:{target}", live_images::SHARED),
        ),
        live_images::Source::Commit(commit) => {
            pull_pushed_agent(commit, platform, &node_container, &metadata).await?
        }
        live_images::Source::Build => {
            live_images::build_agent(platform, &prefix)?;
            let id = String::from_utf8(
                Command::new("docker")
                    .args(["image", "inspect", "--format", "{{.Id}}", &tag])
                    .output()?
                    .stdout,
            )?;
            nemoclaw_build::images::export_metadata(&tag, &metadata)?;
            run(Command::new(&kind).args(["load", "docker-image", "--name", &name, &tag]))?;
            (id, format!("docker.io/library/{tag}"))
        }
    };
    let image = format!("docker.io/library/{prefix}@{}", id.trim());
    // kind loads the image by tag only; name it by digest too, so a sandbox
    // that references the digest finds it on the node instead of pulling.
    run(Command::new("docker").args([
        "exec",
        &node_container,
        "ctr",
        "-n",
        "k8s.io",
        "images",
        "tag",
        &node_image,
        &image,
    ]))?;
    // The run's own registry, holding the agent image under a new index
    // digest; the case pulls it from there.
    let registry = kind_registry::Registry::start(&inputs.path().join("registry")).await?;
    let pushed_metadata = inputs.path().join("registry/agent.metadata.json");
    let pushed = registry
        .push(&node_container, &image, &metadata, &pushed_metadata)
        .await?;
    // The host reaches the node at its address on the kind network, where a
    // NodePort Service publishes a case's gateway.
    let node = node_address(&node_container)?;

    // The runner must carry this build's bundle even when the agent image
    // came from a previous commit. Only the Job case needs it on the node.
    let cli = format!("{name}:cli");
    if cases
        .iter()
        .any(|case| case == "kind-kubernetes-in-cluster")
    {
        let _cleanup = ImagesCleanup(cli.clone());
        run(Command::new("docker")
            .args(["buildx", "bake", "cli", "--load"])
            .env("IMAGE_PREFIX", &name)
            .env("AGENT_PLATFORM", platform.replace('_', "/")))?;
        run(Command::new(&kind).args(["load", "docker-image", "--name", &name, &cli]))?;
    }

    // Each kind HCL E2E case, bound to this cluster and agent image in new
    // namespaces, runs as its own nextest command: `hcl_live::case` runs one
    // case. The cluster is deleted afterward. Each command rewrites the
    // profile's JUnit report; keep each one, so the step reports all cases.
    let Some((profile, file)) = Step::LiveKind.junit() else {
        unreachable!("live-kind writes a JUnit report")
    };
    let junit = Path::new("target").join("nextest").join(profile).join(file);
    let revision = nemoclaw_build::ci::diagnostics::revision();
    let mut reports = Vec::new();
    let mut result = Ok(());
    pulls.wait()?;
    for case_name in &cases {
        let case = inputs.path().join(format!("{case_name}.yaml"));
        let mut namespace = [0u8; 6];
        getrandom::fill(&mut namespace).map_err(|_| "cannot name the case's namespace")?;
        fs::write(
            &case,
            kind_case(
                &fs::read_to_string(
                    Path::new(nemoclaw_build::hcl_cases::DOCUMENTS)
                        .join(format!("{case_name}.yaml")),
                )?,
                &live::uuid()?,
                node,
                &format!("nc-hcl-{}", nemoclaw_build::hex(&namespace)),
                &format!("kind-{name}"),
                &pushed,
                harness,
            )?,
        )?;
        let mut command = match archive {
            Some(archive) => archived(Step::LiveKind, archive, &pins.nextest, configure)?,
            None => {
                let [args] = Step::LiveKind.cargo_args() else {
                    unreachable!("live-kind is one nextest command")
                };
                let mut command = cargo();
                configure(&mut command);
                command.args(*args);
                command
            }
        };
        command
            .env("NEMOCLAW_TEST_KUBECONFIG", &kubeconfig)
            .env("NEMOCLAW_TEST_KUBE_CONTEXT", format!("kind-{name}"))
            .env("NEMOCLAW_TEST_CLI_IMAGE", &cli)
            .env("NEMOCLAW_TEST_BUNDLE", &bundle)
            .env("NEMOCLAW_TEST_AGENT_METADATA", &pushed_metadata)
            .env("NEMOCLAW_HCL_CASE", case_name)
            .env("NEMOCLAW_HCL_DOCUMENT", &case)
            .env(
                "NEMOCLAW_HCL_RUN",
                inputs.path().join("hcl").join(case_name),
            )
            .env("TF_VAR_kubeconfig", &kubeconfig)
            .env(
                "TF_VAR_pull_credentials",
                format!(
                    r#"{{ username = "{}", password = "{}" }}"#,
                    kind_registry::USER,
                    kind_registry::PASSWORD
                ),
            )
            // Only the image pull above needs the registry.
            .env_remove(REGISTRY_USERNAME)
            .env_remove(REGISTRY_PASSWORD);
        // A command that writes no report must not repeat the previous one.
        let _ = fs::remove_file(&junit);
        // Every case runs; the first failure is the step's.
        let mut outcome = run(&mut command);
        if let Some(diagnostics) = &diagnostics {
            outcome = nemoclaw_build::ci::diagnostics::Case {
                revision: &revision,
                name: case_name,
                document: &case,
                run: &inputs.path().join("hcl").join(case_name),
                destination: diagnostics,
            }
            .finish(outcome);
        }
        if let Ok(xml) = fs::read_to_string(&junit) {
            reports.push(xml);
        }
        if result.is_ok() {
            result = outcome;
        }
    }
    if !reports.is_empty() {
        let joined = ci::timing::join_consecutive(&reports)
            .and_then(|xml| fs::write(&junit, xml).map_err(|error| error.to_string()));
        if let Err(error) = joined {
            eprintln!("cannot join the live-kind JUnit reports: {error}");
        }
    }
    drop(registry);
    drop(cluster);
    drop(cleanup);
    result
}

/// The endpoint's scheme and host in a case whose NodePort Service publishes
/// the gateway. The case's node port stays.
const PUBLISHED_ENDPOINT: &str = "https://192.0.2.1:";

/// The node's IPv4 address on its Docker network.
fn node_address(container: &str) -> Result<std::net::Ipv4Addr> {
    let output = Command::new("docker")
        .args([
            "inspect",
            "--format",
            "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}",
            container,
        ])
        .stdin(Stdio::null())
        .output()?;
    String::from_utf8(output.stdout)?
        .split_whitespace()
        .find_map(|address| address.parse().ok())
        .ok_or_else(|| format!("cannot read the address of {container}").into())
}

/// The kind case bound to one run: its UID, which is also its token audience,
/// namespace (which also names the stub model's and the issuer's), optional
/// kubeconfig context, agent image, and harness. For the host CLI, a case whose
/// NodePort Service publishes the gateway names the node's address; another
/// names no endpoint, since each command forwards its own free port. A case
/// with an external gateway names no context: NemoClaw reaches that gateway
/// only through its endpoint.
fn kind_case(
    template: &str,
    uid: &str,
    node: std::net::Ipv4Addr,
    namespace: &str,
    context: &str,
    image: &str,
    harness: &str,
) -> Result<String> {
    let zero = format!("nc-registry:5000/agent@sha256:{}", "0".repeat(64));
    let published = format!("https://{node}:");
    let mut bindings = vec![("3f6d2b8e-1c4a-4e7f-9b2d-5a8c0e1f7d36", uid)];
    if template.contains(PUBLISHED_ENDPOINT) {
        bindings.push((PUBLISHED_ENDPOINT, &published));
    }
    bindings.push(("nc-hcl-kind", namespace));
    if template.contains("kind-nemoclaw") {
        bindings.push(("kind-nemoclaw", context));
    }
    bindings.extend([(zero.as_str(), image), ("nvidia.fabric.openclaw", harness)]);
    Ok(live::bind_case(template, &bindings)?)
}

/// The registry credentials a pull of pushed images uses, as for
/// `images export-metadata --registry`.
const REGISTRY_USERNAME: &str = "NEMOCLAW_REGISTRY_USERNAME";
const REGISTRY_PASSWORD: &str = "NEMOCLAW_REGISTRY_PASSWORD";

/// Pull the agent image `commit` pushed for this platform straight into the
/// node, and write its metadata bundle from the registry. A Docker save of a
/// pulled image lacks its config, so neither goes through the host engine.
/// Returns the image's digest and its name on the node.
async fn pull_pushed_agent(
    commit: &str,
    platform: &str,
    node: &str,
    metadata: &Path,
) -> Result<(String, String)> {
    let arch = platform.trim_start_matches("linux_");
    let reference = nemoclaw_build::ci::commit_image(live_images::agent().0, commit, arch);
    let digest = String::from_utf8(
        Command::new("docker")
            .args([
                "buildx",
                "imagetools",
                "inspect",
                &reference,
                "--format",
                "{{.Manifest.Digest}}",
            ])
            .stdin(Stdio::null())
            .output()?
            .stdout,
    )?
    .trim()
    .to_owned();
    if !digest.starts_with("sha256:") {
        return Err(format!("cannot resolve {reference}; sign in to ghcr.io first").into());
    }
    let credentials = std::env::var(REGISTRY_USERNAME)
        .ok()
        .zip(std::env::var(REGISTRY_PASSWORD).ok());
    let bundle = nemoclaw_build::images::registry_metadata(
        &format!("{}@{digest}", nemoclaw_build::ci::COMMIT_IMAGES),
        credentials.clone(),
    )
    .await?;
    nemoclaw_build::images::write_bundle(&bundle, metadata)?;
    // The credentials reach ctr through the environment, not its arguments.
    let mut pull = Command::new("docker");
    pull.arg("exec");
    let script = match &credentials {
        Some((username, password)) => {
            pull.env(
                "NEMOCLAW_PULL_CREDENTIALS",
                format!("{username}:{password}"),
            )
            .args(["-e", "NEMOCLAW_PULL_CREDENTIALS"]);
            r#"exec ctr -n k8s.io images pull --platform "$1" --user "$NEMOCLAW_PULL_CREDENTIALS" "$2" > /dev/null"#
        }
        None => r#"exec ctr -n k8s.io images pull --platform "$1" "$2" > /dev/null"#,
    };
    pull.args([
        node,
        "sh",
        "-c",
        script,
        "sh",
        &format!("linux/{arch}"),
        &reference,
    ])
    .stdin(Stdio::null());
    run(&mut pull)?;
    Ok((digest, reference))
}

/// Import the saved images into the node without a host Docker load or re-export.
fn load_archived_agent(kind: &Path, name: &str, images: &Path, inputs: &Path) -> Result<String> {
    let archive = inputs.join("images.tar");
    run(Command::new("zstd")
        .args(["-d", "-q", "-f", "-o"])
        .arg(&archive)
        .arg(images))?;
    let target = live_images::agent().0;
    let (digest, metadata) = nemoclaw_build::images::archived_image_metadata(
        &archive,
        &format!("docker.io/library/{}:{target}", live_images::SHARED),
    )?;
    fs::write(inputs.join("agent.metadata.json"), metadata)?;
    run(Command::new(kind)
        .args(["load", "image-archive", "--name", name])
        .arg(&archive))?;
    Ok(digest)
}

/// The pinned images that every kind case's pods run: the gateway, the
/// sandbox supervisor and runtime, and the development issuer, which the
/// kind module's stub model also runs. Pulled by the first case, they took
/// 12 s or more of its time.
const PULLED: [&str; 4] = [
    "gateway",
    "supervisor",
    "sandboxRuntime",
    "developmentIssuer",
];

/// Pulls of the pinned images into the node, each its own process, so they run
/// beside the rest of the cluster setup. The node's kubelet then finds each
/// image present, as a sandbox finds the agent image. A pull still running when
/// dropped is stopped.
struct Pulls(Vec<(String, std::process::Child)>);

impl Pulls {
    fn start(pins: &Pins, node: &str) -> Result<Self> {
        let mut pulls = Self(Vec::new());
        for name in PULLED {
            let image = pins
                .images
                .get(name)
                .ok_or_else(|| format!("versions.json has no {name} image"))?;
            let child = Command::new("docker")
                .args(["exec", node, "crictl", "pull", image])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .spawn()?;
            pulls.0.push((image.clone(), child));
        }
        Ok(pulls)
    }

    /// Wait for every pull, failing on the first that failed.
    fn wait(mut self) -> Result<()> {
        while !self.0.is_empty() {
            let (image, mut child) = self.0.remove(0);
            if !child.wait()?.success() {
                return Err(format!("cannot pull {image} into the kind node").into());
            }
        }
        Ok(())
    }
}

impl Drop for Pulls {
    fn drop(&mut self) {
        for (_, child) in &mut self.0 {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// Removes a local image tag this run built.
struct ImagesCleanup(String);

impl Drop for ImagesCleanup {
    fn drop(&mut self) {
        let _ = Command::new("docker")
            .args(["image", "rm", "--force", &self.0])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn the_job_case_binds_its_namespace_and_image_without_inserting_a_host_context() {
        let bound = kind_case(
            include_str!("../../../nemoclaw-e2e/cases/kind-kubernetes-in-cluster.yaml"),
            "u-1",
            std::net::Ipv4Addr::LOCALHOST,
            "nc-run",
            "host-context",
            "registry/agent@sha256:1",
            "h",
        )
        .unwrap();
        assert!(bound.contains("nc-run"));
        assert!(bound.contains("registry/agent@sha256:1"));
        assert!(!bound.contains("host-context"));
    }

    #[test]
    fn the_kind_cases_bind_their_cluster_namespace_and_image() {
        let node = std::net::Ipv4Addr::new(172, 18, 0, 9);
        let development =
            include_str!("../../../nemoclaw-e2e/cases/kind-kubernetes-development.yaml");
        let bound = kind_case(
            development,
            "u-1",
            node,
            "nc-n",
            "kind-c",
            "nc-registry-1:5000/agent@sha256:1",
            "h",
        )
        .unwrap();
        // An unpublished gateway names no endpoint or port.
        assert!(!bound.contains("127.0.0.1") && !bound.contains("172.18.0.9"));
        assert!(bound.contains("http://model.nc-n-model.svc.cluster.local:8000/v1"));
        assert!(!bound.contains("nc-hcl-kind") && !bound.contains("@sha256:0000"));

        let template = include_str!("../../../nemoclaw-e2e/cases/kind-kubernetes-oidc.yaml");
        let bound = kind_case(
            template,
            "u-1",
            node,
            "nc-n",
            "kind-c",
            "nc-registry-1:5000/agent@sha256:1",
            "h",
        )
        .unwrap();
        // A published gateway's endpoint names the node, at the case's port.
        assert!(bound.contains("          endpoint: https://172.18.0.9:30080\n"));
        assert!(bound.contains("        namespace: nc-n\n"));
        assert!(bound.contains("http://model.nc-n-model.svc.cluster.local:8000/v1"));
        assert!(bound.contains("https://issuer-oidc.nc-n-issuer.svc.cluster.local:8443"));
        assert!(bound.contains("        audience: u-1\n"));
        assert!(bound.contains("        ref: nc-registry-1:5000/agent@sha256:1\n"));
        assert!(!bound.contains("nc-hcl-kind") && !bound.contains("@sha256:0000"));

        let template = include_str!("../../../nemoclaw-e2e/cases/kind-kubernetes-external.yaml");
        let bound = kind_case(
            template,
            "u-1",
            node,
            "nc-n",
            "kind-c",
            "nc-registry-1:5000/agent@sha256:1",
            "h",
        )
        .unwrap();
        // An external gateway's document names no context; its endpoint
        // names the node, and the stub's namespace names the deployment's.
        assert!(bound.contains("    endpoint: https://172.18.0.9:30081\n"));
        assert!(bound.contains("http://model.nc-n-model.svc.cluster.local:8000/v1"));
        assert!(bound.contains("  uid: u-1\n"));
        assert!(bound.contains("        ref: nc-registry-1:5000/agent@sha256:1\n"));
        assert!(!bound.contains("kind-c") && !bound.contains("nc-hcl-kind"));
    }

    #[test]
    fn archived_agent_reaches_kind_without_loading_or_saving_host_images() {
        let root = tempfile::tempdir().unwrap();
        let config = br#"{"os":"linux","architecture":"arm64"}"#;
        let digest =
            |bytes: &[u8]| format!("sha256:{}", nemoclaw_build::hex(&Sha256::digest(bytes)));
        let manifest = serde_json::json!({"schemaVersion": 2, "config": {"digest": digest(config)}, "layers": []}).to_string();
        let id = digest(manifest.as_bytes());
        let index = serde_json::json!({"manifests": [{"digest": id, "annotations": {"io.containerd.image.name": "docker.io/library/nc-live-images:openclaw"}}]}).to_string();
        let mut archive = tar::Builder::new(Vec::new());
        for (path, bytes) in [
            (
                format!("blobs/sha256/{}", &digest(config)[7..]),
                config.as_slice(),
            ),
            (format!("blobs/sha256/{}", &id[7..]), manifest.as_bytes()),
            ("index.json".into(), index.as_bytes()),
        ] {
            let mut header = tar::Header::new_gnu();
            header.set_size(bytes.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            archive.append_data(&mut header, path, bytes).unwrap();
        }
        let archive = archive.into_inner().unwrap();
        fs::write(root.path().join("images.tar.zst"), &archive).unwrap();
        // The fake decompressor copies the fixture bytes; the real zstd path is
        // exercised by the live suite. Commands run in a child with its own PATH.
        for (name, script) in [
            (
                "zstd",
                "#!/bin/sh\nif [ \"$3\" = -c ]; then /bin/cat \"$4\"; else /bin/cp \"$6\" \"$5\"; fi\n",
            ),
            (
                "kind",
                "#!/bin/sh\n[ \"$1 $2 $3 $4\" = 'load image-archive --name nc-test' ] || exit 90\n/bin/cp \"$5\" \"$FAKE_ROOT/imported.tar\"\nexit \"${FAKE_KIND_EXIT:-0}\"\n",
            ),
            (
                "docker",
                "#!/bin/sh\nprintf unexpected > \"$FAKE_ROOT/docker-called\"\nexit 91\n",
            ),
        ] {
            let path = root.path().join(name);
            fs::write(&path, script).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
        }
        for failure in [false, true] {
            let output = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "run_ci::live_kind::tests::archive_load_child",
                    "--nocapture",
                ])
                .env("FAKE_ROOT", root.path())
                .env("FAKE_DIGEST", &id)
                .env("FAKE_KIND_EXIT", if failure { "1" } else { "0" })
                .env("PATH", root.path())
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            assert_eq!(fs::read(root.path().join("imported.tar")).unwrap(), archive);
            assert!(!root.path().join("docker-called").exists());
        }
    }

    #[test]
    fn archive_load_child() {
        let Some(root) = std::env::var_os("FAKE_ROOT") else {
            return;
        };
        let root = PathBuf::from(root);
        let result = load_archived_agent(
            &root.join("kind"),
            "nc-test",
            &root.join("images.tar.zst"),
            &root,
        );
        if std::env::var("FAKE_KIND_EXIT").unwrap() == "1" {
            assert!(result.is_err(), "failed Kind import must fail the step");
        } else {
            assert_eq!(result.unwrap(), std::env::var("FAKE_DIGEST").unwrap());
            let metadata: serde_json::Value =
                serde_json::from_slice(&fs::read(root.join("agent.metadata.json")).unwrap())
                    .unwrap();
            assert_eq!(metadata["schema_version"], 2);
            assert!(metadata["blobs"][std::env::var("FAKE_DIGEST").unwrap()].is_string());
        }
    }
}

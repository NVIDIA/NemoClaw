<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# NemoClaw CLI Reference

Use `nemoclaw` from a [verified native bundle](../get-started/install.md).
Run commands from the directory containing your deployment YAML, and select the same state directory for every operation.
The [CLI parser](../../crates/nemoclaw-cli/src/args.rs) defines the following commands and options.
The [process tests](../../crates/nemoclaw-cli/tests/commands.rs) cover execution behavior.

## Commands

Use these commands for deployment authoring and lifecycle operations.
Invocation of the running agent belongs to its native interface.
Each command takes the following input and has the following result:

| Syntax | Input | Result and Effect |
|---|---|---|
| `nemoclaw onboard [FILE]` | Optional supported YAML template | Interactive authoring. Saves validated YAML to a new file, previews `plan`, and asks before running `apply`. Pass `--write-only` to save YAML only. |
| `nemoclaw plan FILE` | YAML path or `-` for stdin | Text preview. Observes resources without mutating runtime resources. |
| `nemoclaw plan --destroy` | Retained state, without YAML | Text preview of workload deletion and retention. |
| `nemoclaw apply FILE` | YAML path or `-` for stdin | Text result. Computes a checked plan and applies it. |
| `nemoclaw diagnostics --output FILE` | Saved setup failure | New local tar archive for review. |
| `nemoclaw export` | Retained state, without YAML | Observed YAML after configuration and ownership checks. |
| `nemoclaw export FILE --format hcl --output DIR` | YAML path or `-` for stdin | A new OpenTofu project in HCL, written once to `DIR`, which must be new or empty. Reads no state and no target. |
| `nemoclaw export --format hcl --output DIR` | Retained state, without YAML | The deployment's OpenTofu project in HCL, written once to `DIR`, which must be new or empty, with a copy of the deployment's OpenTofu state. |
| `nemoclaw destroy` | Retained state, without YAML | Text result. Removes owned workloads under the retention rules. |
| `nemoclaw openshell [--] ARGS` (alias `osh`) | Retained state and any referenced TLS files | Runs the bundle's pinned OpenShell CLI against the saved gateway and workspace. Supports gateways with no authentication, mTLS, or OIDC. |

### Collecting Setup Diagnostics

After a failed or interrupted plan or apply, run the following command with the same user account and state directory:

```console
nemoclaw diagnostics --output setup.tar
tar -xOf setup.tar setup.json
```

Review the JSON before attaching the archive to a support request.
It contains the operation, time, versions, a hash of the state directory path, recent steps, and a sanitized failure summary.
The summary can still name resources or include sensitive text that the CLI cannot recognize.
The command excludes raw configuration, state, and Fabric messages. It never contacts the deployment or uploads the archive.
Choose a new output path. The command refuses to overwrite files.

The CLI keeps one failure per state directory in `nemoclaw-setup` under an absolute `XDG_STATE_HOME` or, by default, under NemoClaw's user configuration directory.
A successful retry leaves the failure available. Check its timestamp before sharing.
The CLI keeps up to 32 recent steps and includes recognized fields from a referenced Fabric startup report.
An unavailable report appears as `unavailable`. If the CLI cannot save the failure, setup still returns its original error and an earlier record may remain.

### Running OpenShell Against a Deployment

`nemoclaw osh` runs the bundle's OpenShell CLI, pinned to the gateway version, against the deployment's gateway and workspace.
The bundle includes it on Linux amd64, Linux arm64, and macOS Apple silicon; on Windows, use WSL 2.

```sh
nemoclaw osh --state-dir .nemoclaw sandbox list
nemoclaw osh --state-dir .nemoclaw -- sandbox exec -n assistant --tty -- sh
```

Use the same state directory and bundle as apply.
After `nemoclaw destroy`, `nemoclaw osh` refuses until you apply the configuration again, because destroy removes the deployment's workspace and any managed gateway.
NemoClaw reads its own options, such as `--state-dir` and `--bundle`, up to the first OpenShell argument or the optional `--`, and passes the rest to OpenShell unchanged.
OpenShell replaces the NemoClaw process, so input, output, signals, and the exit status are OpenShell's.
OpenShell keeps the deployment's configuration in `<state-dir>/openshell/`, apart from your own OpenShell profiles.

`nemoclaw osh` supports these gateway authentication methods:

| Authentication | Setup |
|---|---|
| None, such as a managed Docker or Podman gateway | None. |
| mTLS | Keep the files that `spec.gateway.tls` references, and their environment variables, available. NemoClaw links them into OpenShell's configuration. |
| OIDC | Sign in once, as [Logging In to an OIDC Gateway](#logging-in-to-an-oidc-gateway) describes. |

The gateway must have an endpoint that this host can reach; for a managed Kubernetes or OpenShift gateway, add `expose` to the YAML before the first plan, as [Publishing the Gateway Outside the Cluster](../build-deploy/kubernetes.md#publishing-the-gateway-outside-the-cluster) describes.
An external gateway needs sign-in settings (`gateway.oidc`) in the YAML; with only a token (`credential`), or without an endpoint, use a [separately configured OpenShell CLI](../agents-inference/interfaces.md#selecting-a-standalone-cli-for-bearer-token-gateways).

#### Logging In to an OIDC Gateway

Register the gateway with OpenShell once, before any other `nemoclaw osh` command; registering signs in:

```sh
nemoclaw osh --state-dir .nemoclaw -- gateway add https://gateway.example.com --name=nc-3f9a1c2b7d4e8a60 \
  --oidc-issuer=https://idp.example.com/realms/openshell --oidc-client-id=openshell-cli \
  --oidc-audience=openshell '--oidc-scopes=openid offline_access'
```

Use the gateway endpoint and workspace that plan and apply print, and the identity provider's issuer and CLI client ID; the audience and scopes are optional.
If a private CA signed the gateway's certificate, OpenShell reads it from `<state-dir>/openshell/openshell/gateways/WORKSPACE/mtls/ca.crt`. NemoClaw links `spec.gateway.tls.ca`, or a managed cluster gateway's CA, there; otherwise, copy the CA there before registering.
Run `nemoclaw osh -- gateway login` to sign in again.

When the deployment YAML holds the OIDC settings, plan and apply print both commands, as `Register once:` and `Sign in again:`, with the same `--state-dir` and `--bundle` options. A managed gateway takes them from `openshell.gateway.oidc`, and OpenShell's default client ID, `openshell-cli`; add `--oidc-client-id` for another client. An external gateway takes them from `gateway.oidc`:

```yaml
gateway:
  oidc:
    issuer: https://idp.example.com/realms/openshell
    clientId: openshell-cli
    audience: openshell
    scopes: openid offline_access
```

OpenShell handles sign-in, token storage, and renewal, as [its authentication guide](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/docs/how-it-works/gateways/authentication.mdx#oidc) describes:

- Without a browser, set `OPENSHELL_NO_BROWSER=1` before signing in to use a code on another device.
- For automation, set `OPENSHELL_OIDC_CLIENT_SECRET` to a confidential client's secret, and keep it set while commands run. Never put it in YAML.

The signed-in identity needs membership in the deployment's workspace.
Deployment operations still use the credential that NemoClaw authenticates with.
After changing the identity provider settings, run `nemoclaw osh -- gateway remove WORKSPACE` with the same options, then register again.

The `development` authentication profile of managed Kubernetes and OpenShift gateways is for isolated testing and has no OpenShell CLI access.

Apply can download models and check readiness.
It does not request model or agent responses.
Destroy does not prompt for confirmation and deletes sandbox files and conversation history.
Read [deployment lifecycle](../build-deploy/usage.md) and preview deletion before destroying a deployment.

`nemoclaw onboard [FILE] --output FILE` starts a new deployment document with a fresh UID.
It uses the template's answers as suggestions, or built-in defaults when no template is supplied.
The output defaults to `deployment.yaml`.
Onboarding never overwrites an existing file.
It requires a terminal.
During authoring, it reads the target's engines, the selected image, and the model catalog without modifying runtime resources.
After saving, it runs `plan` against the saved file, asks before running `apply`, and offers to open an interactive terminal UI or start a foreground dashboard port forward when available.
Pass `--write-only` to stop after saving without loading a bundle, touching `--state-dir`, or running `plan` or `apply`.
An unverified read or absent image can leave an advisory and allow saving. A confirmed conflict blocks saving.
The saved file holds only the template's values and your answers.
`plan` fills the omitted fields with the defaults of the release in use.
Known engine incompatibility or conflicting image platform, manifest digest, or NVIDIA NeMo Fabric adapter requirements blocks onboarding review and saving.
The [onboarding guide](../get-started/onboard.md) describes how to run it, what it reads from the target, and what to do with the saved file.

### Writing a Configuration Out as HCL

`nemoclaw export FILE --format hcl --output DIR` writes the configuration out once as an OpenTofu project that your team owns.
The project is the graph that `apply` would compile, with new ownership generations, rendered in HCL with the providers' schemas and formatted by `tofu fmt`:

| File | Holds |
|---|---|
| `versions.tf` | The providers, pinned to the bundle that wrote the project, and their configuration |
| `variables.tf` | The deployment UID, images, an external gateway's endpoint, and `destroy` |
| `gateway.tf`, `inference.tf`, `sandboxes.tf` | The gateway and workspace, inference and model servers, and sandboxes with their agents |
| `outputs.tf`, `main.tf` | Outputs, and any block that no other file holds |
| `README.md` | How to install the providers from the bundle, the credential variables to set, and the teardown command that keeps retained storage |

Credentials stay environment variable names, as in the YAML; the project holds no credential values.
The CLI never reads, regenerates, or merges the project, and a later release does not update it.
What the project gives up compared with the CLI is listed in [Choosing a Path](../build-deploy/opentofu-project.md#choosing-a-path).

The command writes projects for Docker, Podman, and external gateways.
It refuses a managed Kubernetes or OpenShift gateway, whose configuration depends on the state directory, ownership receipt, and kubeconfig that the CLI supplies.

For a managed Docker gateway on Docker Desktop, add `--docker-desktop`:

```sh
nemoclaw export deployment.yaml --format hcl --output deployment-tofu --docker-desktop
```

This publishes managed model services without an explicit placement on `127.0.0.1` and gives sandboxes the endpoint `http://host.openshell.internal:PORT/v1`.
Without the flag, those services publish on their Docker network's bridge address, which Docker Desktop cannot bind on the host.
The flag requires a managed Docker gateway and leaves explicit service placements unchanged.
Writing the project does not query the engine; select the option for the engine where the project will run, including when writing it on another host.
Loopback service ports must be free across deployments on that engine.

### Handing a Deployment Over to HCL

`nemoclaw export --format hcl --output DIR` writes an existing deployment out as an OpenTofu project that your team owns.
It writes the project as `export FILE --format hcl` does, from the deployment's saved configuration and ownership generations, and copies the deployment's OpenTofu state to `DIR/terraform.tfstate` under the same resource addresses, so OpenTofu manages the running resources instead of creating new ones.
`DIR` must be new or empty.

The command refuses, without writing a project or copying the state, while an apply or a destroy is unfinished, after a destroy, or when the OpenTofu state doesn't hold the resource bindings that the saved configuration declares.
It refuses the gateways that `export FILE --format hcl` refuses.

The command changes nothing in the state directory, which keeps its copy of the OpenTofu state.
If it stops partway, `DIR` can hold some of the files, so run it again with a new or empty directory.

The CLI doesn't track the move, so once your team runs OpenTofu in `DIR`, don't run `nemoclaw apply` or `nemoclaw destroy` against the old state directory: both would manage resources that the project also manages, and `destroy` would remove them.
Delete the state directory once `tofu plan` in `DIR` reports no changes.

## Credential Resolution

Plan and apply derive credential requirements from the parsed document.
Apply requires every credential reference.
Plan requires only the gateway, cluster, and image metadata references.
It reports missing inference, web search, and API integration credentials as deferred work.

For a reference to `NAME`, the CLI uses the nonempty environment variable `NAME` first.
If `NAME` is unset or empty, the CLI reads the file whose path `NAME_FILE` holds, such as a mounted Kubernetes Secret.
The file must contain UTF-8 text, be at most 64 KiB, and have a nonempty value after the CLI removes trailing carriage returns and line feeds.
An unreadable or invalid file leaves the reference unresolved.

The CLI prompts only for unresolved required references.
Terminal prompts hide entered values.
When configuration comes from stdin, all required references must resolve without prompting.
The CLI retains collected values only in memory for the current operation and supplies them through the SDK secrets boundary.
Use `--non-interactive` with plan or apply to fail with the unresolved reference names instead of prompting.
Credential values are not written to desired state, output, diagnostics, or deployment state by this fulfillment step.

## Options

Global options can appear before or after the subcommand.
Each option applies to the commands in its scope:

| Option | Scope | Meaning |
|---|---|---|
| `--state-dir DIR` | All commands | Deployment state directory for lifecycle commands. Defaults to `.nemoclaw`. |
| `--bundle DIR` | All commands | Explicit verified bundle for lifecycle commands. Defaults to the bundle containing the CLI. |
| `--verbose`, `-v` | All commands | Include internal resource addresses and completed-step timings. |
| `--progress MODE` | All commands | `auto` (default) selects inline terminal progress or plain redirected output. `plain` disables animation. `off` suppresses progress. |
| `--output FILE`, `-o FILE` | `diagnostics` | Create a new tar archive. |
| `--output FILE`, `-o FILE` | `export`, `onboard` | Write YAML to a file. Onboarding requires a new file. |
| `--express` | `onboard` | Start [Express](../get-started/onboard.md#using-express-on-dgx-spark-and-dgx-station) without the offer, or fail with the reason this machine doesn't qualify. Cannot be combined with a template or `--no-express`. |
| `--no-express` | `onboard` | Don't read this machine for Express or offer it. Cannot be combined with a template. |
| `--write-only` | `onboard` | Save deployment YAML without loading a bundle, touching `--state-dir`, or running `plan` or `apply`. |
| `--output FORMAT`, `-o FORMAT` | `plan`, `apply`, `destroy` | Select `text` (default) or `json`, including destroy previews. |
| `--non-interactive` | `plan`, `apply` | Resolve credentials from `NAME` or the file that `NAME_FILE` names. Fail instead of prompting for unresolved required references. |
| `--discard-sandbox-files` | `plan`, `apply` | Let a new image replace a sandbox whose `/sandbox/workspace` and `/sandbox/artifacts` aren't on volumes the new sandbox mounts again, deleting its files and conversations or starting it without them. Without it, plan and apply refuse that replacement before changing anything; see [upgrading agent images](../build-deploy/state.md#upgrading-agent-images). |
| `--destroy` | `plan` | Preview destroy. Cannot be combined with a YAML input. |
| `--help`, `-h` | CLI and subcommands | Display help. |
| `--version`, `-V` | CLI | Display the CLI version. |

Global options can appear before or after the subcommand.
Plan and apply require an explicit input.
Use `-` to read stdin.
Export and destroy do not accept a YAML path.

## Output and Failure

Plan, apply, and destroy write text results to stdout unless `-o json` is selected.
Export continues to write YAML to stdout or its selected file.
Use explicit JSON output for scripts:

```sh
nemoclaw plan -o json --progress off --state-dir .local/deployment deployment.yaml
nemoclaw apply -o json --progress off --state-dir .local/deployment deployment.yaml
nemoclaw plan --destroy -o json --progress off --state-dir .local/deployment
```

Text plans identify resource actions, retained resources, deferred work, and unverified checks.
Friendly labels replace known internal addresses.
Verbose output includes those addresses, and unknown resources keep their native identity.
Scoped and route-inline inference registrations include their authored provider name and definition path in result text.
Search-provider labels name the integration type.
Use verbose output to distinguish registrations with different credential references.
Normal output groups image bindings by action sequence.
Verbose output lists each binding.
Deferred work produces a prominent incomplete-plan result even when the known change list is empty.
A plan with deferred work returns 0 because the preview succeeded.
Scripts must also check `complete` before treating it as a complete plan.
Unresolved engine, hardware, image, or gateway prerequisites and missing credential references appear as deferred work.
A known engine or image or adapter incompatibility rejects planning.
Service readiness scheduled for apply appears under `unverified`, without making the resource plan incomplete.
`complete: true` means resource planning has no deferred work.
It does not establish service readiness or working inference.
Failures refreshing managed-resource identity or required gateway observations still return a nonzero exit code.
Text output partitions established resources into unchanged plans and planned changes, and reports new resources separately.
Refresh differences have a separate count: they can include computed metadata even when no resource action is planned.
Text output also summarizes advertised models and credential-reference availability.
`--verbose` adds observation statuses.
JSON output preserves the full discovery report, including query provenance and separate runtime and deployment resource scopes.

Apply summarizes actual changes.
A successful operation does not establish working model or agent responses.
Plan and apply text list each sandbox's agent with the runtime ID that state records, and print the command that invokes it.
A plan lists the runtimes the last apply left.
For each enabled agent interface, apply text also prints the commands that forward it and read its token, and how to sign in.
It never prints a token.
Destroy distinguishes removed resources from retained storage.
The retained list describes tracked resources, not every surviving host file or external service.
For a managed Docker or Podman gateway, `gateway storage` lists the configured engine and subnet and the expected volume, network, and initializer container names.
The network reserves the subnet only while it exists.
Refer to [agent runtimes during apply](../build-deploy/usage.md#agent-runtimes-during-apply) and [retention](../build-deploy/state.md#deletion-and-retention).

Progress goes to stderr independently of the result format.
The default inline Ratatui display uses the normal terminal screen, preserving completed milestones in scrollback.
It uses a compact panel for active resource operations and elapsed time without taking keyboard input or entering fullscreen mode.
Interactive operation starts stay in the panel.
Completed milestones and errors remain in scrollback.
Interactive progress starts with a compact NVIDIA / NemoClaw wordmark.
Recognized Kitty (0.28 or later) and Ghostty terminals add the NVIDIA eye above the progress panel without querying the terminal or reading input.
Unknown terminals, tmux, GNU Screen, Zellij, narrow windows, and nonempty `NO_COLOR` use the text wordmark.
Successful completion headings are green, including destroy.
Destructive actions and retention warnings remain amber, and failures use red.
Labels carry the same meaning without color.
A nonempty `NO_COLOR` disables styling while preserving inline progress.
Redirected streams and JSON and YAML results have no added styling.
`--progress plain` also disables styling and the wordmark.
Plain output reports stage changes and throttled waiting updates without cursor movement.
Use `--progress plain` for a terminal transcript or accessibility.
Use `--progress off` to suppress progress while preserving results and errors.
Warnings remain in final text and JSON output even when progress is off or the operation fails.
Redirected stderr uses plain progress by default, so scripts requiring a quiet stream should explicitly select `off`.

Resource operations come from OpenTofu's machine-readable events.
Download progress shows bytes and a percentage only when a valid total is known.
It is not overall deployment completion.
Elapsed time is a heartbeat, not evidence that the runtime advanced to another startup stage.
Model-loading details unavailable from the existing event stream remain generic readiness or infrastructure waits.
Default progress omits known implementation steps.
Unrecognized resources and errors remain visible.
Verbose output adds implementation steps, internal addresses, timings, and outcomes.
Progress is best-effort and never determines the operation's success.

The CLI preserves the [SDK result fields](../../crates/nemoclaw-sdk/src/deployment/mod.rs) and adds plan completeness and collected warnings for scripts:

| Field | Meaning |
|---|---|
| `outcome` | `planned`, `succeeded`, or `destroyed`. |
| `complete` | Whether a planned result has no deferred work. Inspect this alongside the exit code. |
| `warnings` | Operator-action messages collected during the operation, also reported on failures. They do not change `complete`. Omitted when empty. |
| `changes` | Resource addresses and planned or applied action lists. An empty list does not mean apply skipped readiness checks. |
| `connection` | Gateway endpoint and UID-derived workspace selectors from plan or apply. They do not establish access or configure NVIDIA OpenShell CLI credentials. `gatewayEndpoint` is omitted for a managed Kubernetes or OpenShift gateway without `expose`. `openshellCliUnavailable`, when present, explains why this client platform or gateway cannot use the bundled CLI. `openshellRegistration`, for an OIDC gateway with an endpoint, lists the `openshell` arguments that register it and sign in once. |
| `serviceUrls` | Apply-only URLs the gateway reports for sandbox service exposures, by sandbox and service name, with `""` for the unnamed endpoint. The URLs carry no credential, so the service must authenticate its own clients. Omitted when empty. When apply cannot read them, `warnings` says so. |
| `agents` | Each sandbox's agent, by sandbox name: `agent`, its name, and `runtimeId`, the runtime ID that `fabric-agent-ctl invoke --runtime-id` takes. A plan reports the runtimes the last apply left, and apply reports the runtimes after its changes. `runtimeId` is omitted while state records no runtime. Never contains a credential. Omitted when empty. When apply cannot read state, `warnings` says so. Refer to [invoke an agent](../agents-inference/interfaces.md#invoking-an-agent). |
| `deferred` | Unresolved planning prerequisites. Omitted when empty. |
| `resourceSources` | Authored provider `name` and definition `path`, keyed by opaque scoped resource address. Intent metadata, not proof of an established resource. Omitted when empty. |
| `unverified` | Advisories about checks such as apply-time service readiness or an unavailable catalog. Does not change `complete`. Omitted when empty. |
| `discovery` | Plan query targets, typed observations, credential-reference availability, and resource inventory. Refer to the [SDK report contract](sdk.md#reading-plan-discovery-and-resource-inventory). Omitted when empty. |
| `retained` | Retained resource addresses reported by the operation, not an inventory of every surviving file or external service. Omitted when empty. |
| `expectedRetainedObjects` | For managed Docker or Podman gateway storage, maps the `retained` address to the configured `engine` and `subnet` and the expected names in `volumes`, `networks`, and `containers`. Values come from saved configuration and can persist after manual cleanup. [Check the engine](../build-deploy/usage.md#removing-retained-resources) to confirm what remains. Omitted when empty. |
| `interfaces` | After apply, each enabled agent interface: `sandbox`, `interface`, its loopback `port` for an HTTP interface, the `tokenPath` in the sandbox for an interface with a token, `signIn` (`token_in_url_fragment`, `bearer_token`, `none`, or `adapter_documented`), and, for an interface with a terminal UI, the `terminal` command to run in the sandbox with `TOKEN` in place of the token. Never contains a token. Omitted when empty. Refer to [agent interfaces](../agents-inference/interfaces.md#reaching-an-agent-interface). |

Handled operation errors use the selected format: text on stderr, or one JSON result on stdout with `outcome: failed` or `outcome: interrupted`.
The failure object includes `operation`, `stateDirectory`, optional `input`, and `error.message`.
For an invalid document, `error.diagnostics` lists its errors in document order, at most 20, each with its `message` and, when the error has a place, its `path`, such as `spec.sandboxes.coding.agent.auth`, and its `line` and `column` in the input.
When available, `remainingState` describes the known effects and `help` supplies a next step.
Apply and destroy failures before a mutating subprocess launches report “No runtime resources changed.”
Local planning state might still have been written.
After a mutating subprocess launches, later failures report retained resources when known or keep the uncertainty warning, even with progress disabled.
The warning does not assert that changes completed.
Provider-generated replacement refusals name the retained resource and changed provider fields without printing their values.
External Ollama model failures identify the service's upstream field and its validated local endpoint.
Diagnostics identify the operation, cause, and confirmed retention where available.
They do not imply rollback or cleanup when resource state is unknown.
Short protected values cause child error details and resource and download progress to be withheld.
Refer to [diagnostic disclosure](../security/security.md#diagnostic-disclosure).
On Unix, SIGINT, SIGTERM, and SIGHUP cancel ongoing work, including credential prompts.
A terminal that closes, such as when an SSH session drops, sends SIGHUP.
During an apply or destroy, the first signal stops OpenTofu from starting further resource operations.
The command waits until those in progress finish and the state records them, which takes as long as the slowest of them, such as a Helm install that waits for its gateway.
A second SIGINT or SIGTERM stops OpenTofu immediately; a repeated SIGHUP doesn't.
A resource that it was creating can then be missing from the state.
A command started with SIGHUP ignored, as `nohup` does, keeps running after its terminal closes.
Interruption preserves the recorded recovery boundary.
Follow [recovery](../build-deploy/usage.md#updates-and-recovery) before retrying.
The CLI exits with one of these codes:

| Exit Code | Meaning |
|---|---|
| 0 | Operation completed. A plan can still report deferred work. |
| 1 | Operation or output failure. |
| 2 | Argument-parser error. |
| 130 | Operation interrupted. |

Help, version output, and argument-parser diagnostics remain text.
An output-stream failure or forced process termination can prevent a complete JSON result.
Do not treat missing or partial output as an empty plan.
Use [inference verification](../agents-inference/inference.md#verifying-the-result) to interpret successful apply results.

An export observation failure does not replace an existing file selected by `--output`.
Shell redirection can truncate a file before the CLI runs.
Check success before using redirected output.
Refer to [recovery](../build-deploy/usage.md#updates-and-recovery) for interrupted operations and preserved state.

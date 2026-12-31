<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# NemoClaw E2E CI

Direct E2E coverage runs through Vitest.

The Deep Agents Code baseline uses Nemotron 3.5 Super VL for public NVIDIA inference.
It verifies the installed Nemotron 3 Ultra harness profile without calling Ultra.
The baseline also checks that native conversations survive rebuild.
Its existing invalid-credential lifecycle creates a real `dcode` thread containing parenthesized SQL bind markers.
The installed thread inspector reads that conversation before and after sandbox replacement.
After `dcode` resumes, the inspector verifies the new user turn in the original thread.
Classifier, SQLite TEXT/BLOB, and WAL archive tests own deterministic parsing, credential denials, and database immutability.
A passing support test validates the scenario wiring; qualification still requires a live result for the tested revision.

The `sandbox-survival` target retains the raw OpenShell stop/start proof and
also checks cold public OpenClaw recovery on Docker and native Podman. After
public `stop`, it invokes `recover` once without warming the command transport
or listener. One-shot native and forwarded HTTP health probes must succeed,
and the sandbox and container IDs must remain unchanged. The existing artifact
sink records the candidate revision, runtime, identities, command results and
health status. Startup polling and zero-wait policy remain in deterministic
source tests. The public recovery command allows both 300-second readiness
waits, the 120-second OpenClaw startup wait, and five minutes for the remaining
checks. The lifecycle phase allows 25 minutes. The target allows 125 minutes,
including test cleanup and workflow finalization.

Messaging providers, lifecycle, pairing, Hermes Discord, native Hermes inference
switching, and token-rotation targets use a
test-only Node preload for their synthetic Discord enrollment tokens. The
fixture runs in installer and CLI children and returns a bot identity only for
the matching synthetic token at Discord's identity endpoint. Other requests
and real credentials retain normal authentication. This fixture establishes
enrollment state for those targets; it does not prove live Discord authentication
or message delivery. `support/discord-enrollment-child.test.ts` owns the child
transport and production compiler contract. Existing live assertions still own
provider attachment, persisted state, native configuration, stop/start, and cleanup.
The native Hermes rebuild receives the synthetic transport separately from the
stored bot token. The rebuild still reads that token from its credential store.

The `hermes-e2e` target also exercises the packaged native Switchyard plugin through real
OpenShell credential injection and egress enforcement. A host-side HTTP fixture supplies a
healthy provider and a separately listening destination forbidden by the fixture's effective policy.
Two attached providers have independent issued handles and endpoint bindings. Each handle works
at its own endpoint; using it at the other healthy endpoint must fail before that peer sees a request.
The test also checks successful judge/answer routing, a forbidden redirect, direct destination
denial, provider failure and recovery, caller-auth non-disclosure, and salted scans for both credentials.
Disabled managed execution and an unmatched model exercise the original-provider continuation
against an allowed endpoint and the forbidden peer. These controlled callbacks qualify the native
continuation and OpenShell boundary, not universal Hermes interception or the supervised adaptive journey.
It restores the fixture policy and removes both providers in `finally`. Only temporary child-process transport configuration changes; production
provider validation and protected startup files stay unchanged. This does not qualify hosted
provider TLS, adaptive onboarding, or `inference.local` isolation in a routed sandbox. The
standard Hermes sandbox can retain that legacy route on the current OpenShell 0.0.116 pin.
This phase adds no shared-route control or new `inference.local` offering and imposes no policy tier restriction.
Probe output contains only fixed answers, booleans, observed callback status and bounded failure categories.
Relay 0.8.x can omit upstream details for unmatched routes; unobserved status stays unavailable rather
than being reconstructed from provider bodies. Captured probe streams are capped at 4096 bytes.
Support tests own fixture responses, redacted evidence, and probe syntax; they are not live OpenShell evidence.
Judge-preflight tests distinguish a withheld probe from a sent request that failed and verify cleanup for both.

The clean Hermes root-entrypoint scenario also owns the Switchyard package's real-image
contract. It checks the shipped files and root ownership, proves the healthy supervised
gateway has not loaded the plugin, and uses a separate test-only Hermes process to prove
native loading and cleanup on the image's architecture. The isolated process loads the
production-generated adaptive deployment with local upstream fixtures. It sends a request
through the `switchyard` route and requires the classifier to select the efficient target.
It then runs the shipped judge qualifier against native routing marks and separate
judge/answer token accounting. The qualifier's deterministic tests own evidence rejection,
cleanup, and both gateway launch gates. A separate routed-startup scenario installs the
production-generated routing files through the production publisher, including its native
request-free validation and lock. It passes the resulting expected-input fingerprint and starts the real
entrypoint with resolver placeholders and local provider fixtures on a network-disabled
container. It covers both a reused capable judge and an explicitly configured dedicated
judge. Each mode requires the selected judge and answer calls before the gateway listens,
with no call to the unselected judge client. The scenario
then requires gateway readiness with routing activation configured under the gateway user.
The packaged qualifier validates classification and separate token accounting before startup
continues. This proves the successful entrypoint handoff, not OpenShell credential rewriting
or real provider access. Container cleanup removes the fixture processes, placeholders, and
routing files. The clean package probe still leaves its supervised gateway unchanged.
Each routed-startup mode also checks the native client deadline and retry policy in isolated
gateway-user processes with authenticated loopback providers. Efficient and capable answer streams
emit one partial event after 20 seconds and then stall; the selected judge sends a delayed body
prefix after response headers. Each call must fail at the unchanged 120-second client deadline, with scheduling tolerance,
and make one attempt. Separate HTTP 503 cases exhaust the configured answer candidates, with
one failed attempt per physical call. Judge failures stop before answer selection.
One active answer stream per judge mode is cancelled after its partial event. Caller settlement
and runtime shutdown each have a five-second bound; the fixture must observe upstream connection
release before runtime shutdown. Timeout and cancellation cases reject fallback, replay, successful
stream terminators, and native routing bypass. Every case retains a bounded result before aggregate
failure. A separate process watchdog fails a hung probe; it cannot establish deadline success.
The cases run concurrently in separate native processes and are removed with their owned container.
`support/hermes-switchyard-upstream.test.ts` owns deterministic fixture authentication,
per-client endpoint localization, and preservation of production judge selection and credentials.
`test/agents/hermes/hermes-switchyard-package.test.ts`
owns deterministic archive, manifest, architecture, digest, and unsafe-member rejection.
The Hermes jobs in `.github/workflows/managed-images.yaml` run this suite on native
amd64 and arm64 runners against each job's built image. Both the PR build and publication
jobs require it before exporting their validated image contracts. Their architecture-specific
artifacts retain the probe results, including failures. Both architectures must pass for
Switchyard release qualification; a startup-hold result alone does not qualify the package.

The PR Hermes amd64 job enables passive crash diagnostics for the isolated package probe
only after preparation succeeds. If debugger package installation fails, qualification runs
without crash capture. Core-setting and cleanup failures still fail the job.
Python's fault handler records Python stacks; the probe records executable identity and memory
mappings before and after native shutdown. Only that probe raises its core soft limit, to 256 MiB.
On exit 134 or 139, host GDB reads the core against the still-running container's executable and
libraries. Debugger auto-loading and network symbol lookup are disabled. Artifacts contain bounded,
redacted stack and mapping text, without frame arguments, locals, or raw memory. Missing symbols,
unloaded libraries, or the core size limit can prevent a complete stack.
The raw core stays in the container and a private runner temporary directory, never the artifact
root. The collector removes its temporary copy; the workflow's always-step restores the original
core pattern and removes remaining diagnostic containers and copies before artifact upload.
This capture does not retry the probe, change its exit status, or establish a repair when it passes
without crashing. Other architectures and release jobs retain the existing qualification behavior.

OpenClaw inference switching explicitly approves the sandbox CLI's matching admin request before switching providers, because applying the new configuration restarts the gateway.
Ordinary agent-turn targets run without that approval; they must succeed with the native method's write scope.
Changes to the OpenClaw scope patch select the compatible-endpoint, latency, skill-lifecycle, inference-switch, and full OpenClaw targets on both runtimes, plus the Docker llama.cpp GPU target. The compatible-endpoint case owns the native in-sandbox CLI-to-gateway consumer proof before admin approval: it checks command success, the model reply, and newly observed mock-provider traffic separately.
The full OpenClaw cases verify readiness after explicit admin approval and an ordinary agent turn. When the approved device matches the calling CLI's existing identity, the CLI confirms the already-granted admin scope through a read-only gateway request before exiting, so later ordinary calls retain the rotated token's approved metadata. This confirmation uses the existing transport with normal token-cache writes; other device commands keep their read-only shared-state behavior. Approvals for confirmed other devices retain their existing behavior. If reading the local identity fails, the CLI reports that approval completed but the handoff failed, and exits unsuccessfully with recovery guidance.
The llama.cpp GPU case proves ordinary inference before approval, then uses the existing admin-only cron operation and exact-request helper for denial, approval, and privileged-consumer evidence. Its former requirement for an ordinary greeting to request admin is replaced by successful inference; GPU, model, authentication, and cleanup assertions remain live.

The OpenClaw Discord and Slack pairing targets approve the sandbox CLI's exact
pending admin request before invoking native pairing management. They retain
the state-root checks, pending code and user checks, approval, allowlist state,
repeat-approval refusal, and cleanup. The initial list command must succeed;
its echoed channel name adds no pairing evidence and is no longer asserted.
The pairing targets keep their existing assertion limits.

The rebuild target verifies command success and restored native state without
checking completion wording. The survival target proves baseline sandbox access
through its native readiness command, which checks both command success and the
expected response. It omits the duplicate `echo alive` probe. Restore, denial,
native execution, and cleanup checks remain live.

OpenClaw owns TUI turn ordering and `chat.send` correlation.
Fixes and regression coverage for those behaviors belong upstream.

DCode Ultra readiness uses the same nonempty-content template parameter as the
pinned managed DCode profile for the canonical and hosted model IDs. The public
NVIDIA endpoint keeps its existing request shape. The headless check verifies
that malformed native inference evidence stops connect before session attach;
native response bodies remain absent from diagnostics.

The `ubuntu-repo-cloud-langchain-deepagents-code` target requires only `NVIDIA_INFERENCE_API_KEY`.
It always runs the Tavily check without a Tavily credential: managed Python may reach the preset,
system and project Python are denied, and the preset's removal denies managed Python again.
A failure of that check fails the target. The workflow forwards no Tavily credential.
Authenticated Tavily qualification is manual. An operator runs the check directly with
`NEMOCLAW_E2E_TAVILY_AUTHENTICATED=1` and a real `TAVILY_API_KEY` held on the host;
the check registers a uniquely named disposable provider on the host and attaches it to the test sandbox.
The real key stays in the host/gateway credential path. Sandbox Python submits a placeholder
that OpenShell rewrites at egress. The check requires HTTP 200 before removal and a new
`DENIED` audit event for `api.tavily.com:443` afterward.
The audit event must follow the captured log cursor and identify the fresh managed-Python probe process.
Cleanup removes the disposable provider and restores the prior `ocsf_json_enabled` setting, including its unset state.
Cleanup removes the Tavily preset only after this invocation successfully applied it.
Earlier setup failures preserve existing policy while disposable-provider removal and audit-setting restoration still run.
Removal preserves shared gateway credentials and unrelated sandbox attachments.
Adding the preset alone restores its direct network rule; provider access requires an explicit attachment.
A raw OpenShell attachment is temporary: it leaves the saved opt-out unchanged, so rebuild omits Tavily again.
The existing Linux x86_64 target runs the credential-free check. WSL ARM qualification remains manual;
there is no supported WSL ARM selector for this scenario.
The policy live-state tests own attachment discovery, identity checks, partial failures, and operator-rule preservation.
The extra-provider planning and recreate tests own rebuild exclusion and explicit re-enable behavior.

Interactive TUI targets require `expect`. The unified workflow installs it
before those targets run; local runners must provide it themselves.

The DCode Auto-mode check captures bounded, redacted per-thread debug logs before
failure recovery. Its cleanup removes those logs from the disposable sandbox.
The authenticated native-local routing scenario uses a serial timeout contract
for both onboarding calls, rebuild, restart, consumer, credential scan and sibling
denial. Its catalogue job adds both DCode scenario budgets to the existing
75-minute routing allowance, for a total of 243 minutes. This preserves the
inherited suite's overall limit instead of summing every per-test failure guard.
Manual PR runs use the catalogue and job timeout from the trusted workflow commit on `main` or `v0`, so
a candidate's job-timeout change applies only after it reaches that commit.
The protected managed-image GPU job allows 90 minutes, with 60 minutes for setup and providers,
15 minutes for rollback, and 15 minutes reserved for cleanup, evidence, and runner headroom.

On disposable GitHub runners, the `full-e2e` OpenClaw launch segment uses the
final host user's home at mode `0775` with `umask 0002`. It removes only that
test sandbox's persistent readiness receipt before the existing probe and two
PTY launch sessions, then requires a valid lease and records its status. The fixture
restores the original home mode and umask in cleanup. Local runs and preinstalled
Launchable validation retain their original home permissions. Deterministic
permission denials remain owned by `src/lib/state/launch-readiness-lease.test.ts`.

OpenClaw launch evidence reads inline or zstd-compressed SQLite transcript rows.
Inline-only schemas can omit the compression columns.
Compressed payloads and their expanded data must each fit within 4 MiB.
The verifier checks the recorded expanded length and UTF-8 before validating
message order and transcript-prefix digests.

The native Podman row of Hermes GPU startup installs its reviewed host prerequisites before candidate checkout.
It uses the pinned host-dependency action for `conmon`, `fuse-overlayfs`, `golang-github-containers-common`, `iptables`, `nftables`, `slirp4netns`, and `uidmap`.
The container configuration package supplies Podman's standard image policy and seccomp files.
The install refuses package removals, preserving the runner's Docker and containerd packages and their supplied runtime.

- `.github/workflows/e2e.yaml` compares the commits before and after each push to `main` or `v0`.
  It selects targets and jobs that own changed files, then publishes the `Relevant E2E` check.
  It also supports trusted manual dispatches for the latest PR commit.
  Full manual runs dispatched against either branch publish the `Release qualification` check for the candidate commit SHA.
- `.github/workflows/hosted-runner-recovery.yaml` evaluates first-attempt
  failures from approved `main` or `v0` workflows and requests one full rerun only when
  every non-passing job has authenticated GitHub-hosted runner-loss evidence.
- `.github/workflows/e2e-main-retry.yaml` evaluates eligible `E2E main` and `E2E v0` push
  attempts and uploads attempt evidence. It never authorizes a broad failed-job
  rerun; retry decisions belong to bounded operation-level policies.
- The `staging-brev-launchable` job in `.github/workflows/e2e.yaml` validates
  the baked candidate without installing or copying NemoClaw source.
- The explicit-only `staging-brev-launchable-identity` job verifies a real
  Launchable boot, SSH access, the image and baked runtime identity.
  It does not run onboarding or inference and does not satisfy release
  qualification.
- `.github/workflows/platform-vitest-main.yaml` publishes `CI / Platform Compatibility` for Ubuntu 26.04, macOS, and WSL.
  Its independent macOS live job and WSL shard 1 run live E2E only when the workflow tests `main` or `v0` and Docker is available.
  This workflow does not publish or satisfy `Release qualification`.
- `.github/workflows/portable-profile-e2e.yaml` publishes experimental portable-profile evidence.
- The explicit-only `portable-hermes-finalization` job in `.github/workflows/e2e.yaml`
  runs the portable-profile scenario on the reviewed x86-64 NVIDIA GPU runner with
  rootless Podman 5.7. It builds Podman and rootlessport from the pinned v5.7.0
  source commit. It reuses the reviewed native pasta, netavark, and aardvark-dns
  components. The scenario retains the trusted job's compatible crun selection
  when host preparation replaces the client configuration, so local image builds
  and the managed registry use the reviewed runtime. It proves that mismatched receipt and registry authority
  pauses onboarding and makes `doctor` fail. It then restores valid authority
  and requires finalization and `doctor` to accept the same authenticated
  readiness evidence. Deterministic finalization tests own unhealthy gateway,
  missing secret, and redacted-diagnostic failures. This job does not qualify
  Hermes inference or widen Portable profile support. Select it with
  `jobs=portable-hermes-finalization`. This selects Podman even when you also
  select `targets`.
  The live scenario also runs the receipt-bound Hermes build, registry
  publication, and OpenShell create transaction against those services.
  Its managed-registry HTTP readiness check uses a bounded read-only policy with
  attempt evidence. A failure attempts to retain redacted container state, the
  published port mapping, and a bounded registry log tail before cleanup.
  Unavailable diagnostics do not suppress the readiness failure.
  If the fixed sandbox or staged Hermes image build fails, the live scenario
  retains its exit status, signal, optional allowlisted error code, and a fixed
  error category.
  It discards the raw build output.
  Trusted Portable Podman setup requires at least 128 tasks of remaining headroom
  on its finite API-service boundary before registry creation. The job selects a
  1024-task limit, disabled per-container cgroups, and the `crun` OCI runtime
  because `runc` cannot launch containers without separate cgroups. The pinned
  setup action creates the initial service configuration. The trusted E2E workflow
  selects SHA-256-verified crun 1.28, writes its runtime mapping, and restarts
  the service before candidate checkout. The live fixture carries that verified
  mapping into the private config regenerated by portable host preparation.
  Rootless Podman may place the registry in a sibling scope even with container
  cgroups disabled. After registry HTTP
  readiness, the live scenario verifies a finite effective limit and at least
  128 tasks of headroom across the registry's actual cgroup and every non-root
  ancestor. Cgroup v2 has no `pids.max` limit on its root.
  Setup records service, user, host, and cgroup headroom in
  `portable-podman-process-headroom.json`; the workflow retains its
  runtime selection in `portable-podman-crun-authority.json`.
  It fails when RLIMIT_NPROC, service TasksMax, host-thread, or cgroup pids
  headroom is less than 128 tasks. The live scenario requires registry HTTP 200
  and retains bounded container-cgroup diagnostics if readiness fails. Unavailable
  diagnostics do not suppress the readiness failure.
- `.github/workflows/podman-cpu-proof.yaml` publishes PR-only experimental runtime evidence.
- `.github/workflows/sandbox-images.yaml` provides reusable sandbox-image build and test evidence.
  `.github/workflows/e2e.yaml` selects free-standing jobs, including `whatsapp-qr-compact` and `ollama-auth-proxy`.

The `agent-turn-latency` target makes one JSON OpenClaw hosted turn and one Hermes
hosted API turn. The OpenClaw fixture keeps the host pipe open while the wrapper
closes the dispatch child's stdin. The fixture holds its writer open until command
completion, so inheriting that pipe blocks until the test timeout, regardless of
the model-time cap. The OpenClaw turn also requires at most 60 seconds outside
OpenClaw's reported agent duration. Missing or inconsistent timing fails that bound.
Both turns record the selected provider, model, answer, and elapsed time. The Hermes
turn also records the HTTP status. Parser combinations, explicit local forwarding,
requested timeouts, message-file input, and stdin aliases belong to deterministic
tests. The real-child input cases include a relative symbolic-link chain to a regular
file with spaces while stdin contains competing data. This target is selectable for
Docker and Podman through the existing runtime matrix.

## WSL2 IPv6 native-local policy proof

`TC-INF-19` requires WSL2 Docker and IPv6-only ULA resolution for
`host.openshell.internal`. It binds the authenticated host fixture on `::`,
rejects DNS answers with an IPv4 fallback, and sends a sandbox chat through the
OpenShell-issued credential handle. Public, link-local, and loopback IPv6 requests
must receive `policy_denied` HTTP 403; a timeout does not satisfy denial.
Fixture cleanup removes the sandbox and host endpoint.

The `inference-routing-openclaw-native` catalogue target runs on Ubuntu Docker and
Podman. It skips `TC-INF-19` and does not qualify the WSL2 regression.
The WSL lane in `CI / Platform Compatibility` installs native Ubuntu Docker.
It does not provision IPv6-only ULA resolution, so it runs its existing full
E2E suite without invoking `TC-INF-19`.

WSL2 ARM Docker Desktop qualification remains unverified. No PR catalogue
selector currently provides that platform. Run `TC-INF-19` on a prepared
WSL2 Docker Desktop host with IPv6-only ULA resolution before claiming this
qualification. A passing Ubuntu catalogue run or WSL non-live shard cannot
replace this missing live evidence.
The source tests own CIDR membership and receipt compatibility. E2E support tests
own resolution classification and probe command construction.
On a prepared WSL2 Docker Desktop host, run:

```bash
NEMOCLAW_RUN_LIVE_E2E=1 npx vitest run --project e2e-live test/e2e/live/openclaw-inference-switch.test.ts -t '^TC-INF-19'
```

## CI execution shape

### Protected DGX Spark qualification

The explicit-only `llama-cpp-dgx-spark-qualification` job uses the existing unified
E2E workflow. Dispatch it against the PR's trusted base branch (`v0`, or legacy `main`) with `targets` empty,
`jobs=llama-cpp-dgx-spark-qualification`, `allow_dgx_spark_runner_queue=true`, and
the current same-repository PR's `pr_number`, `checkout_repository=NVIDIA/NemoClaw`,
`checkout_sha`, and `base_sha`. Set `workflow_sha` to the trusted branch revision
used by the dispatch. The workflow must contain this caller on that branch before it can
run; dispatching candidate workflow code on the protected runner is not supported.

The hosted plan job authenticates the open PR and exact revisions. It loads candidate
manifest and activation data without executing candidate code. Candidate runner,
approval environment, and staged model path must match the trusted workflow revision. Executable
llama.cpp image build inputs must also match that revision; the candidate's digest-bound
plan supplies the pinned source, CUDA, recipe, and agent qualification inputs.

The configured runner must be a physical DGX Spark with NVIDIA GB10, a supported
Docker/NVIDIA runtime, OpenShell prerequisites, and the exact locally staged GGUF.
Administrators must restrict the runner group to the trusted base-branch workflow and
protect the configured environment with required approval. The workflow does not
create those protections or download the model. Runs serialize without cancelling
active qualification, use an owned loopback registry, and build the trusted CLI.

The runner validates GPU identity, model and image digests, protocol and OpenClaw
agent results, and cleanup. Successful runs publish the revision-bound receipt and
its digest-bound plan through the shared 14-day artifact retention path. Failed or
interrupted runs instead publish a validated failure record identifying the phase,
owned run scope, recovery check, and conservative cleanup state. A failure record
never establishes qualification success. Keys, exception text, prompts, model paths,
and raw runtime logs are excluded from failure diagnostics. Only validated records
enter the final upload directory. A missing prerequisite, failed assertion, or
incomplete cleanup still fails the job. The trusted CommonJS launcher uses the
installed `tsx` loader for CommonJS and deferred ESM source imports; plain Node
execution of that source graph is not supported. This lane is excluded from default and
release-required suites, and does not promote an image or close hardware qualification.

The launcher handles SIGINT and SIGTERM independently of synchronous worker commands.
It stops the worker process group before current-owner cleanup and records an interrupted
failure, not a successful qualification. SIGKILL, host loss, or unavailable Docker can
prevent cleanup; operators must inspect the recorded run's resources in those cases.
Managed agent recovery uses an exact run-bound owner marker, isolated gateway state,
and run-owned volume labels. Ordinary failure, interruption, and fallback cleanup share
that recovery path. Foreign resources are preserved; unproven recovery retains its
ownership evidence and still fails qualification.

Scoped creation records its unique create-attempt label before submission and the
immutable sandbox ID after confirmation. Cleanup reconfirms that ID through the isolated
gateway before deletion. Interrupted creation can resolve its first ID from the saved
nonce. When no attempt was submitted, cleanup skips sandbox deletion and removes only
run-owned setup resources. Unresolved or mismatched identity requires operator inspection;
the sandbox name alone never authorizes deletion. Legacy owner records remain unproven
and are preserved rather than interpreted as a new transaction with no submitted create.

### Candidate CLI Artifact

The candidate CLI comes from the source commit that an E2E run tests.
The `generate-matrix` job prepares it once through the shared `ci-compile-artifacts` action.
Main CI and PR CI use that action too. It always produces the CLI and full plugin,
with Node.js 24.22.1, and verifies the embedded source revision and source maps.
E2E loads the action from a separate checkout of the trusted workflow revision.
The existing E2E artifact handoff retains the CLI and shared-module payload during this migration.
The job publishes root `dist/` and `nemoclaw/dist/shared/` in one content-addressed artifact.
The boundary validator derives artifact consumers from jobs that use the pinned preparation action.
It excludes `generate-matrix` and the no-build and trusted-build jobs in `E2E_JOB_POLICY`.
Each selected consumer restores the artifact instead of running `npm run build:cli`.
Each consumer runs the pinned preparation action with `build-cli: "false"` to install Node.js and project dependencies.
The `managed-image-multiarch-startup` job builds the candidate CLI and its shared policy boundary before native Hermes qualification.
It rejects preexisting output, verifies the required artifacts, and then starts the direct managed-image contracts.
When an older trusted workflow exports startup evidence without a Hermes Discord result,
the candidate consumer builds its CLI and runs the native contract against the same immutable Hermes image.
Identity validation precedes that execution. A failed native contract rejects qualification,
and the original evidence artifact remains unchanged.
Its amd64 shard exports digest-addressed npm and agent system inputs for protected offline builds.
For the `sandbox` runtime user, it also exports the completed OpenClaw image with only its candidate revision tag.
The trusted controller accepts both v1 multiarch activation and v2 Deep Agents
base activation. PR image-publication runs build all three managed-agent bases
from the selected checkout's Dockerfiles, pins and lockfiles on native CPU runners.
Each candidate base has a separate OCI layout and receipt bound to its agent,
source SHA, trusted workflow SHA, platform, run ID and attempt. The protected
GPU controller verifies these identities and every config, manifest and layer
digest before using candidate bases offline. In a protected startup PR run, the
trusted resolver may select a published OpenClaw base only when its direct inputs
match the candidate. The GPU controller rechecks that published base's digest.
Hermes and Deep Agents Code use candidate bases in protected startup PR runs.
Failed verification stops the run.
Runs without a PR source retain published OpenClaw and Hermes bases; Deep Agents
uses a published base with v1 activation and a candidate base with v2 activation.
The receipt command retains its Deep Agents default for existing callers; an
explicit agent selects the OpenClaw or Hermes contract.

OpenClaw HTTP liveness can precede heartbeat activation. The protected startup check polls only
missing heartbeat evidence within the shared 240-second startup deadline. It still requires the
configured interval and rejects malformed or conflicting records without retrying them.

The shared compiler uses native GitHub caching of `dist/` and `nemoclaw/dist/`
for main CI, PR CI, and E2E candidate preparation. Its key includes the checkout
SHA, trusted recipe revision, action content, Node version, and runner platform.
A full cache match skips dependency installation and compilation; a miss rebuilds
the same output. Both paths verify output completeness and source identity.
A rejected cache hit fails the job. The job summary gives its key and a cache-deletion command.
Delete that cache, then rerun the failed jobs to rebuild on a miss.
Rerunning before deletion restores the same invalid entry.
Main CI and main E2E can reuse an entry for the same source and recipe.
PR caches remain scoped to their merge refs, so manual E2E can miss a PR CI entry.
Cache eviction and concurrent misses can cause additional builds. Each workflow
prepares once before its parallel consumers.

Manual PR E2E accepts source branches only in `NVIDIA/NemoClaw`.
The workflow checks the PR source repository through GitHub before candidate execution.
Repository writers are trusted to populate compiled caches before their changes merge.
Maintainers must review and adopt fork contributions onto a repository branch before manual E2E.
Ordinary fork PR CI remains available in its separate cache scope.

The `managed-image-protected-runtime` qualification does not use this artifact.
It builds the CLI from the trusted workflow checkout and never executes or restores the candidate CLI.

#### Artifact Identity

For a pull request (PR) run, `checkout_sha` identifies the selected head or exact base source
commit. A base replay sets `checkout_sha` equal to `base_sha` and keeps the same trusted workflow
SHA and selectors as the failed head run.
The trusted workflow runs from `github.workflow_sha`.
A push or manual run uses `github.sha` when `checkout_sha` is empty.

The artifact manifest records these values:

- The candidate repository and commit SHA.
- The trusted workflow SHA, run ID, and attempt.
- The source tree and lockfile digests.
- The Node.js and npm versions, runner platform, and build command.
- The payload digest.

The artifact name contains the candidate commit SHA and payload SHA-256 digest.
The `generate-matrix` job emits one `nemoclaw-e2e-cli-provenance-v1` JSON object through its `cli_artifact_provenance` output.
Each artifact-using job passes that object as the restore action's only `provenance-json` input.

Each artifact-using job invokes the repository-owned `restore-e2e-cli-artifact` composite action at a full commit SHA.
The workflow does not load the action implementation from the candidate checkout.
Before download, the action rejects extra or missing provenance fields.
The action requires the candidate checkout SHA, repository, workflow SHA, and run ID to match the provenance object.
The producer attempt must not be newer than the consumer attempt.
The action downloads the artifact by immutable ID and sets digest mismatch handling to `error`.

Before the action restores root `dist/` and `nemoclaw/dist/shared/` into the workspace, it verifies these conditions:

- The upload digest is present and well formed.
- The candidate SHA matches the expected commit.
- The manifest matches the source, workflow run, toolchain contract, and payload.
- The restore action uses the pinned Node.js 24.22.1 process to stream each file as binary data when it verifies SHA-256 digests.
- The archive contains no path traversal, links, special files, or files outside root `dist/` and `nemoclaw/dist/shared/`.
- Neither root `dist/` nor `nemoclaw/dist/` already exists, including as a dangling symbolic link.
- The candidate checkout's `nemoclaw/` path is a directory and is not a symbolic link.
- The CLI entry point and required shared modules are nonempty regular files.
- The staged `dist/build-identity.json` names the candidate commit SHA.

If a pre-restore check fails, the action stops before it adds either directory to the workspace.
After the checks pass, the action restores root `dist/` and `nemoclaw/dist/shared/`, then runs `bin/nemoclaw.js --version`.
If the version command fails, the action stops before the live test runs.
This boundary keeps candidate source separate from the trusted workflow implementation.

The `base-image-publication` job selects managed-image authority before any stock-onboarding consumer starts.

For a manual same-repository PR run, the trusted planner compares immutable base and candidate commit trees against the reviewed image-input paths.
When those paths are unchanged, the planner finds the PR base's latest reviewed image input on the trusted workflow commit's first-parent history.
It selects the nearest fully successful cohort publication at or after that commit.
It downloads the complete cohort and Deep Agents Code base contracts by immutable artifact ID.
It binds each artifact to the selected workflow run, attempt, revision, artifact ID, and digest.
The cohort validator requires OpenClaw, Hermes, and LangChain Deep Agents Code on `linux/amd64` and `linux/arm64`.
Only then does it emit `managed_image_revision` and the complete cohort receipt.

When a reviewed image input changed, the planner validates every returned managed-image PR workflow run for the candidate commit and selects the newest successful run by run ID.
An earlier failed run does not block a later successful run.
Every returned run must belong to the same open PR and an NVIDIA/NemoClaw source branch.
The planner downloads one `managed-pr-contract-*` artifact for each shipped agent.
It binds every artifact to the workflow run, attempt, candidate commit, artifact ID, and digest.
It requires every shipped agent once, one candidate revision, one release, and one cohort before it assembles the candidate catalog.
No matching successful run, invalid or duplicated run metadata, or incomplete, duplicated, mixed, or substituted artifact evidence stops before any stock-onboarding consumer starts.
Manual PR E2E does not fall back to local Dockerfile builds.

PR image publication builds each shipped agent on native AMD64 and ARM64 runners.
The workflow retains PR all-agent image contracts for seven days so manual PR E2E can bind them
after review. An expired contract blocks live E2E before candidate execution.
Each platform retains its own digest contract and runs the direct startup checks.
If native startup exhausts its command-boundary probes, the error includes a JSON diagnostic summary in the CI log.
Two observations, each limited to five seconds, read container state and the final 80 log lines before cleanup.
The summary records available state fields, read results, and fixed error flags while excluding raw logs, configuration, and credentials.
A false flag does not exclude an error missing from the retained log tail.
Use the summary to diagnose startup; container removal still requires separate verification.
For OpenClaw, those checks also run the shared agent-reload proof against the image's generated
gateway policy and installed distribution. The proof checks live named-agent discovery, gateway
health, and a nonzero exit after a restart-class bind failure. Google Chat's reload-off exception
is tracked separately in #13274.
Both OpenClaw platforms also require the shared native legacy migration proof, using the image's
pinned 2026.9.5 and 2026.9.7 runtimes, installed migration coordinator, and 2026.10.5 target.
It checks a copied JSON backup through native Doctors, canonical data and config preservation,
unchanged backup bytes, idempotence, and refusal of downgrades or nonempty retired Telegram data.
This isolated migration proof does not cover snapshot extraction or the full restore startup gate;
the `state-backup-restore` live test owns that boundary.
Its migration and refusal scenarios share one operation deadline within the existing
45-minute test allowance, leaving time for setup, cleanup, and artifact upload in the
unchanged 60-minute job. Each scenario retains its own assertions, artifacts, and cleanup.
Docker activation selects the matching platform catalog and runs the existing all-agent lifecycle test.
Rootless Podman activation remains AMD64. The catalog reader accepts only one platform per catalog;
it rejects missing agents, mixed platforms, revisions, releases, and cohorts.
AMD64 artifact names remain unchanged. ARM64 artifacts use the `managed-pr-contract-arm64-` prefix.
`MANAGED_IMAGE_PLATFORM=linux/arm64` selects them in the trusted catalog resolver and assembly command.

Routine changes to existing dependency pins, lockfiles, and image digests use
this path policy; they do not need a new dependency registry or per-version
workflow edits. Regression cases exercise the real policy for OpenClaw, Hermes,
Deep Agents, Pi, OpenShell, and shared npm inputs. These are artifact-selection
tests, not live qualification. OpenShell's gateway-only jobs select the candidate
release through the existing trusted installer verifier. New release trust
records, controller protocols, permissions, and unsupported platforms still need
their own review. Historical upgrade fixtures keep their historical versions.
Pi retains its separate candidate contract and qualification receipts below;
selecting a shipped-agent catalog does not qualify Pi.

### Hermes NVIDIA Stripped-State Recovery

The native NVIDIA branch of `live/hermes-inference-switch.test.ts` owns the real registered rebuild boundary for #14094.
Its catalogue entry and workflow define the test and job deadlines.
It keeps the healthy Discord-state rebuild, then tests a separate damaged-state rebuild in the same disposable sandbox.
The missing coverage dimension is recovery when all three managed NVIDIA credential fields already contain `[STRIPPED_BY_MIGRATION]`.

`fixtures/hermes-nvidia-recovery.ts` seeds only those three fields through the sandbox owner's mutable config.
It checks the route, regular-file ownership, links, and size, compares file metadata around the write, and reopens the config to verify the exact damaged input.
These snapshot checks detect observed changes; they do not exclude concurrent writers.
It does not alter config permissions, guard hashes, supervisor state, or credential stores.
The public rebuild must recover three agreeing issued references, retain the noncredential config fingerprint and a test-owned user-state file, preserve Discord settings, report healthy NVIDIA inference, and return `PROBE_OK` from a real Hermes request.
Recovery requires the registered native NVIDIA provider attachment and verified sandbox identity.
The guarded restore checks the source digest and permits only the three credential-field replacements.
Ordinary configuration writes and readiness checks must still reject stripped credentials.
Neither rebuild sets `NVIDIA_INFERENCE_API_KEY` or `DISCORD_BOT_TOKEN`.
The test-only enrollment transport receives the synthetic token through `NEMOCLAW_E2E_DISCORD_TOKEN`.
The synthetic Discord enrollment transport does not establish real Discord delivery.
Existing terminal cleanup still owns the disposable resources; the fixture adds no mutation retry or backup deletion.

Source caller tests and the integration tests in `test/agents/hermes/hermes-nvidia-restore-validation.test.ts` and `hermes-restart-config-seal-write-lock.test.ts` own recovery eligibility and transaction refusal.
`support/hermes-nvidia-recovery.test.ts` executes the fixture against local files and owns its mutation, refusal, and diagnostic-output contracts.
`support/hermes-discord-rebuild-contract.test.ts` owns evidence sequencing and rejection.
These deterministic tests do not qualify the installed guard.

Upstream #14153 recorded a decrease of two live assertion points against its base.
The OpenShell `0.1.7` integration has a separate assertion audit; that historical count does not describe its delta.
The v0.1.9 target requires fresh runtime qualification.
The Discord-state reader must exit successfully before its exact settings comparison; support tests reject valid output followed by a failed read after either rebuild.
The upstream removals retain these dispositions:

| Removed check | Retained owner or reason |
| --- | --- |
| Repeated native-turn exit, PONG, and model checks | `runHermesPongWithRetry` already rejects these failures. `support/hermes-inference-switch-command-shape.test.ts` tests that rejection; live authenticated-request evidence remains. |
| Diagnostic config-export exit | The diagnostic export is removed because it has no separate product outcome. Live config integrity and inference checks remain. |
| Proxy fixture's OpenShell metadata readback | Support tests own fixture arguments. Live route readback and Hermes CLI inference prove the resulting NemoClaw route; mock-backed runs also retain authenticated request evidence. The Anthropic metadata check remains. |
| Repeated recovery-probe output shape | The fixture tests own constant diagnostic fields and fingerprint format. Live seed/verify command success and the cross-rebuild fingerprint comparison remain. No checks move into the Python probe. |

Live evidence must identify the exact CLI revision and matching immutable managed-image digest through the candidate image authority above.
If fixture seeding, rebuild preflight, or installed readiness refuses the damaged state, stop and retain the failure evidence; do not update guard anchors or bypass readiness.

### Candidate OpenShell release admission

An upgrade PR can carry `ci/openshell-upgrade-trust.json` instead of requiring a
separate PR to add each release record to the base verifier.
The JSON contains `schemaVersion: 1`, a `releases` array, and
`revokedTemplateSha256`. Each release records the version, official formula and
checksum-manifest identities, installer and Brev pin layouts, sandbox hashes,
supervisor digest, and operational-template hashes. It cannot replace artifact
identities for a release already recorded on the base. Later upgrades must
retain prior records and revocations. Revoked hashes cannot authorize execution,
even when retained in a historical record.

Candidate validation does not require an approving GitHub review or a maintainer
permission lookup. The PR must be open, originate in this repository, and target
`main` or `v0`. The trusted reader checks the captured candidate and base commits
before and after fetching inert source data. Merge inputs must match the captured
base and candidate parents. Changed PR identity or unavailable API data fails validation.

The trusted installer checker compares local sources with the captured commit.
It then verifies upstream checksum and formula records through the existing
network-backed hash check. The E2E version selector uses the same validation.
Registry data already covered by trusted history uses local validation.
The trusted checkout's revocations and template checks still apply to older candidates.
Candidates predating the registry can use only base-trusted records. The API reader
requires a complete directory listing to establish absence; request failures never mean absence.
Neither reader executes candidate scripts or grants merge permission.

The controller executes the captured base's `tools/e2e/candidate-openshell-version.mts`.
A PR must consume a base containing this reader to use validation without a review.
After merge, the verifier reads the registry beside its trusted checkout, never
from the candidate working directory. Normal repository review and branch protection
still govern merging.

`Security / Candidate Upgrade Admission` refreshes the `check-hash` commit status
on upstream PR changes. Its existing review signal can also request reevaluation;
the controller does not read reviews or use them as testing authorization.
When `check-hash` is required, both that status and the native hash check must pass.
Candidate SDK packaging runs only after validation succeeds and the PR requires a
new SDK archive. Artifacts bind the PR number and captured candidate/base commits.
Official archive integrity, lockfile consistency, and trusted audit policy remain required.
Admission rejects observed multiple open PRs at the same candidate SHA because `check-hash` is commit-wide.
The controller scans open PRs across source branches before releasing outputs and again before reporting success.
Malformed or duplicate results and exhausted pagination bounds cannot establish uniqueness.
The paginated API is not a snapshot. Concurrent changes can hide a PR across page boundaries without producing duplicate records.
Bounded scans cannot establish atomic, repository-wide uniqueness.
GitHub PR changes and status writes are not atomic. A new or reopened PR after the final read
can share an earlier status. A later controller refresh may invalidate it;
scheduling or API failures can prevent that refresh.
Admission writers queue by candidate SHA, including writers from different source branches and event types.
Each event can write only to its captured SHA. An older event cannot invalidate a successor commit.
The controller uses GitHub's maximum pending queue and does not cancel a running writer.
Events known to be stale are rejected before status writes.
If GitHub identity reads fail before invalidation, an earlier success can remain visible.
After attempting invalidation, the queued writer reports failure on later errors, even when its PR closes or changes.
Failed discovery or identity validation releases no admission outputs.
If GitHub cannot accept the terminal status or the runner stops, the result can remain pending; inspect the run and refresh the survivor.
Do not use a commit status as PR-specific approval. Resolve API failures or commit ambiguity and confirm a fresh result for the intended PR.
Closing a conflicting PR does not refresh admission for the surviving PR.
Wait for competing admission runs on that SHA to finish before refreshing the survivor.
After resolving the ambiguity, rerun that PR's admission workflow or trigger its review-submission, editing, or dismissal signal.
Confirm the new admission result before proceeding.
Privileged consumers must retain their live, PR-bound admission checks.

For a new OpenShell TypeScript SDK version, the same approval also binds the root
and plugin manifests, lockfiles, and SDK archive identity in `ci/reviewed-npm-audit.json`.
The trusted producer accepts only official, integrity-pinned SDK archives. It keeps
the base registry, npm, audit, and exception policy; candidate policy cannot relax them.
The producer uses the base checkout, not candidate code, and disables npm scripts.
Its package credential is available only during the package step.

PR CI uses the existing `main` bundle for SDK versions already trusted by the base.
A new version uses an artifact bound to the PR, candidate commit, base commit, and
approval record. The locator checks the producing workflow and event. Each trusted
installer then rechecks approval, local manifests and locks, and archive integrity.
For merge-based PR CI, GitHub must identify the checkout as the PR's current merge
commit, with the approved base and candidate as its two parents. The verifier reads
that commit's manifests and locks and compares them with the local files. The merged
dependency graph must retain the approved SDK identity and pass the trusted package
policy. Direct candidate E2E continues to require the approved candidate's file bytes.
If the merge uses a newer base, synchronize the PR before rerunning candidate SDK CI.
Obtain another review only when the admitted inputs or governing policy changed.
The API credential is limited to trusted preparation and removed before npm runs.
If CI starts before the approved artifact exists, wait for the admission workflow's
SDK job, then rerun CI. Changed or revoked approval cannot reuse the older artifact.

The protected runtime controller uses candidate validation for source projection as described under [Push and Manual PR E2E](#push-and-manual-pr-e2e).
Approval does not permit a new SDK dependency graph on protected E2E hosts, qualify Pi, or pass candidate catalogs to an external operator.
Those boundaries require their own supported implementation and validation.
Passing the hash check is not full E2E qualification.

Unchanged runs pass the selected base revision and complete cohort receipt to every stock-onboarding consumer.
Changed-input runs pass the authenticated candidate catalog separately to those consumers.
The candidate CLI artifact cannot contain the catalog.
The GitHub token remains available only to the trusted planner and is not included in the candidate CLI artifact.
The manual E2E planner selects the AMD64 candidate catalog.

The same-repository `Images / Build, Test, and Publish Managed Images` PR workflow also runs the
OpenClaw managed-image MCP discovery and lifecycle scope in two independent matrix jobs. Each job
assembles one exact candidate catalog from the workflow's published contracts, uses a fresh runner
and sandbox, records the authenticated discovery diagnostics, scans the evidence for fixture
credentials, and must pass.
These are two required acceptance executions, not retries; either failure remains a failed check.
OpenClaw feature tests use the shared explicit admin-approval fixture before native operations
that require elevated scopes. It approves only the request ID emitted by the current sandbox's
non-admin CLI, after the existing selector verifies that device and its requested scopes.
The fixture transfers its approval script through non-terminal `exec --stdin`. The exact-request
path then starts an interactive shell through `openshell sandbox exec` for the named gateway and
runs the verified script bytes in that prepared shell's non-interactive interpreter. The
interpreter inherits the approval wrapper while isolating the script's exit and cleanup trap. This
preserves the credential boundary without feeding a bulk script through terminal line editing.
Cleanup removes the temporary script after success or failure; a cleanup failure also fails the fixture. The fixture checks
the transferred bytes against the host's digest before evaluation and rejects a replaced script.
If approval fails, the fixture records the command exit code and whether that request remains pending.
It discards raw device records and command output after emitting fixed diagnostic categories.
Managed-image activation retains its cron-consumer proof. Feature setup can stop after the exact
approval and verify the grant through its own native operation, avoiding an unrelated cron job or
agent session. Sessions/agents coverage requires the main session seed to succeed and does not
approve arbitrary pending devices or silently skip the main-session cases.
The feature tests exercise the CLI instead of separately asserting that its source and compiled files exist.
The full onboarding test relies on its existing status poll, which fails when status never succeeds.
MCP tests retain live allow/deny enforcement and credential-rotation checks without asserting policy
serialization or the provider-update success message.
MCP credential scans check each supplied host credential against every selected sandbox state path.
A credential match or scan error fails the check.
The scan follows valid file and directory symlinks and reads regular file contents.
It matches all supplied credentials in one file-reading pass per selected path.
Live scans emit only fixed stage names, path indexes, batch sizes and grep statuses.
These markers distinguish command entry and scan progress without exposing paths or credentials.
Nested dangling aliases, including Hermes's optional SQLite aliases, have no file contents to scan.
Explicitly selected dangling paths, directory traversal errors, and regular file read errors still fail.
An absent path is accepted only when its parent directory is readable and searchable.
The scan treats credentials as literal strings and suppresses scan output before artifact capture.
Approval phase labels live with the existing
fixture evidence helpers; moving these labels does not move live assertions.
The concurrent-add probe retries only the rejected command after status proves that the other
command committed one coherent bridge. The rejected command must report the exact portable
host-lock timeout, optionally followed by the current recorded-owner-is-still-running remediation.
Unknown or unverifiable-owner diagnostics remain failures. The deterministic classifier and one-retry
bound are covered by `support/mcp-bridge-reliability.test.ts`. The retry has its own command artifact
and must succeed idempotently from the verified committed source. Production Hermes add owns reload-transport reconciliation, so
the E2E boundary does not retry a Hermes mutation after transport loss.
Deep Agents native discovery may repeat once when the mock reports missing discovery tools and
OpenShell records a policy-transition connection closure for the same endpoint during that command.
The fixture must first confirm that neither controlled endpoint received a tool call. Ordinary
policy denials, unavailable logs, and unknown failures remain failures. Both commands and the log
probe share the original five-minute deadline. Each attempt retains its command artifacts;
`mcp-bridge-reliability.ts` writes bounded retry evidence without raw policy logs.
`support/mcp-bridge-deepagents-policy.test.ts` owns the classifier, reconciliation, and deadline checks.
The workflow records one publication cohort before its PR producer matrix runs. Failed-job reruns
reuse that cohort and replace only the stable run-scoped artifact owned by each retried agent.
Consumers accept one complete cohort from the same run at the current or an earlier attempt. They
reject mixed cohorts, another run, a future attempt, and another candidate revision.
The managed-image scope does not claim trusted-private DNS-rebinding coverage: host and sandbox
`/etc/hosts` fixtures do not control the OpenShell supervisor's egress resolver. Full MCP bridge E2E
coverage retains that assertion for environments with supervisor-authoritative DNS.
On OpenShell 0.1.9, the full-suite DNS fixture selects the workload's supervisor by sandbox ID and namespace, then verifies its cgroup and upstream resolver.
A loopback DNS forwarder overrides only the selected fixture hostname with an IPv4 address and returns no AAAA answer for it.
Other queries use the supervisor's existing upstream resolver over UDP or TCP.
Temporary owned `iptables` or `ip6tables` rules redirect queries to the loopback forwarder.
They match only the verified supervisor cgroup, selected upstream address, and TCP or UDP port `53`.
The host `/etc/hosts` mapping remains for host-side admission checks.
Denial checks require generated override answers as well as the existing policy-denial and no-arrival evidence; IP pins remain unchanged.
Cleanup verifies that owned rules are absent, restores the host's hosts file, and closes the forwarder.
Unconfirmed cleanup fails the fixture.
The trusted-private fixture uses its existing host HTTPS listener for the default OpenShell 0.1.9
host-network supervisor. Its discovered interface address must be routed-private,
not the Podman gateway's link-local alias. Legacy bridged workloads retain the relay.
The trusted-private HTTPS fixture records bounded TLS, request-header, and completed-body counters
before the status assertion and during final cleanup. TLS errors use fixed code buckets; these
diagnostics contain no raw errors, request data, or credentials and do not establish successful
authenticated discovery. The server and event streams close before final diagnostic persistence.
Persistence has a 10-second deadline; a write failure or timeout is reported after resource cleanup,
so later cleanup entries can continue.
Onboarding repair and resume fixtures capture bounded, read-only Podman ownership observations
before and after the resumed command. They retain only validated fixed-schema facts and never raw
child output. These separate observations do not replace the production ownership decision or prove
which predicate rejected an earlier invocation; command results and cleanup remain authoritative.
The `onboard-repair` target also changes the model of a ready OpenClaw sandbox after placing a
synthetic credential marker in its workspace. The pre-delete state backup must reject the marker.
The target compares the sandbox identity and published registry route before and after the failure.
It sends an in-sandbox request to `inference.local` to confirm the source route still handles inference.
After removing the marker, the same target completes the model-change recreate, checks that the
replacement has a new sandbox identity, and sends inference through the selected replacement route.

Full MCP bridge E2E also owns the supervisor's corporate-CA TLS consumer check:
onboarding receives the fixture CA through `NEMOCLAW_CORPORATE_CA_BUNDLE`, and the
trusted-private probe must discover authenticated tools from the HTTPS fixture
signed by that CA through supervisor egress. Cloud onboarding separately verifies
installed bundle contents and permissions; file presence alone is not TLS-consumer
evidence. The managed-startup unit tests own activation ordering and identity checks.
Cloud onboarding checks that migrated credentials are removed and unrelated legacy entries
remain, with redaction applied before assertion formatting. Credential-store tests cover
equal-valued unrelated fields, complete-file deletion when no unrelated entries remain,
and preservation after failed migration.
Cloud onboarding also downloads a leading-hyphen file and directory through the installed CLI,
checks their bytes, and verifies that a leading-hyphen symbolic-link source is refused without
replacing the host destination. Source tests own path normalization and publication safety;
this live check owns the real CLI, OpenShell transfer, and sandbox filesystem boundary.

If the Hermes replacement-credential restart or subsequent bridge removal fails, MCP E2E captures host-side
OpenShell supervisor logs and the runtime container's state and startup output
before asserting the original failure. These reads remain available when sandbox
exec is rejected in `Error` state. Container reads require exactly one validated
runtime resource handle. Each output stream uses a 32 KiB capture buffer and each command has a 30-second limit; log
capture retains at most 200 lines from the last two minutes for OpenShell and
three minutes for the runtime container, with fixture credentials redacted.
The collector also streams `/tmp/nemoclaw-start.log` from the stopped container into
the bounded redactor, which retains the last 32 KiB and removes secret fragments at
the capture boundary. It reads only that archive member without unpacking files on
the host and includes the capture-omission notice in the retained artifact.
The same collector retains startup, container, supervisor, and host gateway evidence after failed
onboarding, restore, rebuild, and cloud security checks. Expected nonzero outcomes can be declared so a normal
refusal does not trigger collection; a timeout still captures evidence. Diagnostic acquisition does
not retry the mutation or replace its result.
OpenClaw launch evidence reports whether a SQLite rejection concerns file metadata or the transcript table, without exposing paths, identities, or session contents. The existing evidence checks remain required.
The weather lifecycle and sandbox survival fixtures invoke native plugins through an admitted agent turn with a local fixture request.
They verify the actual paired tool result in that session's native store; the model's reply alone cannot establish execution.
A failed native weather-plugin invocation also records unauthenticated liveness and readiness HTTP status codes, bounded to two three-second probes. It does not repeat the tool invocation or replace its failure.

The same workflow publishes each Pi pull-request candidate by immutable digest after validating the
local image, removes registry credentials, validates the anonymously pullable digest, and uploads a
`managed-candidate-contract-*` artifact bound to the pull-request head. Pi remains outside the
`managed-pr-contract-*` all-agent catalog pattern and every release alias. The checked-in Pi
qualification receipts may consume these candidate contracts only when the recorded image-source
paths are unchanged through the receipt commit.

Keep a Pi upgrade in one PR with two publication steps:

1. Commit and push the image inputs, leaving both existing receipts and their authority unchanged.
   Local hooks permit this source-only step and report qualification as pending.
2. After both candidate images publish, add their receipts and matching authority in the same PR.
   Keep image inputs unchanged between the source and receipt commits.

Use `tools/managed-images/collect-pi-qualification.mts` from a reviewed tooling checkout to prepare
the receipt commit. Run it with the upgrade checkout as the working directory. Supply a GitHub API
token through `GITHUB_TOKEN`; do not put credentials in the command or patch. The collector reads
Git objects without passing that token to Git and does not execute the upgrade checkout's code.

```bash
node /path/to/reviewed-checkout/tools/managed-images/collect-pi-qualification.mts PR_NUMBER RUN_ID > /path/to/pi-refresh.patch
git apply --check /path/to/pi-refresh.patch
git apply /path/to/pi-refresh.patch
```

The selected managed-images run must have succeeded for the current open upstream PR commit.
The collector verifies both artifact archive digests, platforms, source revision, release and
publication attempt. It rechecks the PR and run before printing a three-file patch: both receipts
and their authority hashes. It does not apply the patch, publish changes or certify full lifecycle
qualification. Review the patch and run the existing receipt refresh check before committing it.
Do not apply a partial patch after a collection error.

CI does not permit the source-only exception. It requires refreshed receipts before the PR can pass.
A partial receipt or authority change remains an error in local hooks and CI.

Pi full lifecycle qualification runs on Linux AMD64. Linux ARM64 remains release-gated by its native
managed-image build, startup, publication, and checked-in receipt. The receipt refresh check requires
the Linux AMD64 and Linux ARM64 receipts to identify one source revision, release, and publication
cohort.

The gateway restart fixture restarts the user service it stopped. If no service was selected, the candidate CLI startup code starts the registered gateway.

Pi qualification keeps the hosted onboarding, rebuild, recovery, policy, and credential checks.
After public destroy, the target onboards a fresh Pi sandbox against an authenticated local
compatible endpoint. A fresh Pi process must send the selected model to that endpoint. The target
rebuilds Pi and requires another authenticated request for the recorded model. The upstream
credential must stay outside the sandbox, and public destroy must leave the sandbox absent.

The hosted lifecycle retains its 90-minute allowance. The native phase adds 60 minutes for
onboarding, two requests, a rebuild, isolation, and cleanup. Each of the three hosted Pi read tasks
may retry once after a qualifying transient failure. Each attempt has a five-minute timeout, and a
retry waits 10 seconds. The test allows 166 minutes, including 16 minutes for retries. The target
allows 176 minutes, including 10 minutes of job headroom. The target selector stays unchanged.
A selected service that cannot restart remains selected for cleanup; recovery does not switch to another startup path.
Restart inputs are checked before stopping the gateway. A failed start ends the test before health polling. Sandbox readiness, retained state, and agent turns remain separate assertions.

#### Timing Baseline

The pre-change baseline uses GitHub Actions `Build CLI` step timings from these workflow runs:

| Workflow run | Job | Tested candidate | `Build CLI` duration |
| --- | --- | --- | --- |
| [30574154335](https://github.com/NVIDIA/NemoClaw/actions/runs/30574154335) | `cloud-inference` | `385f598` | 18.740 seconds |
| [30574154335](https://github.com/NVIDIA/NemoClaw/actions/runs/30574154335) | `cloud-onboard` | `385f598` | 18.793 seconds |
| [30503498077](https://github.com/NVIDIA/NemoClaw/actions/runs/30503498077) | `Shared E2E (vllm-docker-storage)` | `d52d459` | 18.756 seconds |

The three observed build steps have a median duration of 18.756 seconds.
This baseline measures only the replaced build step.
Artifact upload, download, validation, and the dependency on `generate-matrix` add runtime and can affect the workflow critical path.
Do not use the build-step median to claim savings in runner time or workflow elapsed time.

A manual PR E2E run tests candidate code but executes `.github/workflows/e2e.yaml` from trusted `main`.
The PR run cannot measure this workflow change before merge.
After merge, use a passing `main` run and complete these steps:

1. Match the job selection, runner labels, and first attempt to the baseline.
2. Record durations for the candidate build, artifact upload, artifact download, combined verification and restore step, job, and workflow.
3. Sum affected step durations for runner-time comparison.
4. Compare matched job and workflow elapsed times.
5. Identify each result by workflow run, tested commit SHA, trusted workflow SHA, and attempt.

Do not substitute a theoretical value for post-change CI evidence.

#### Historical Fixtures

The historical fixtures retain these version boundaries:

| Fixture | Required boundary |
| --- | --- |
| `openshell-gateway-upgrade` | Install the reviewed v0.0.89, v0.0.123, and v0.0.141 x86-64 fixtures with pinned installer commits, digests, and OpenClaw archives. Attempt the 0.1.x cutover with registered sandboxes and require refusal. Verify the dashboard forward, sandbox phases, workspace marker, credential custody, and authenticated agent turns remain intact. Verify the old gateway service when the fixture provides it. Create each fixture-declared stopped sandbox, preserve its workspace marker, and restore its stopped phase after the lifecycle check. |
| `rebuild-openclaw` | Retain the reviewed old-base build in the target. Build and create the old sandbox before testing the candidate rebuild path. |

The gateway-upgrade target observes the v0.0.89 forward through its legacy SSH registry.
The v0.0.123 fixture uses a direct `ForwardTcp` service outside that registry.
For that service, the target compares executable, complete arguments (gateway, workspace, sandbox, and ports),
PID, start time, and listener before and after refusal to require the same process.

The gateway fixture prepares private OpenShell and npm install locations before the historical install, preserving existing private executables.
The fixture sets a canonical private `XDG_BIN_HOME` for both installer generations.
Its current installer still receives duplicate-slash `HOME` and `XDG_CONFIG_HOME` values for the systemd service scenario.

The v0.0.123 fixture uses one running survivor and one stopped sandbox.
Both retain workspace-preservation checks; the stopped sandbox also retains its lifecycle check and stopped-phase assertion.
This replaces the original three-sandbox topology with the smallest mixed-state recovery case.
The removed second stopped sandbox repeated the same preservation and lifecycle checks.
The live target no longer qualifies recovery with two stopped sandboxes in one upgrade.
The installer deadline remains 35 minutes; measured runtime for this smaller fixture still requires live qualification.

These targets may restore the shared artifact for the candidate CLI.
They must not replace a historical installer, package, image, or version boundary with that artifact.
The gateway fixture already binds its remote historical inputs to immutable commits and cryptographic digests.
The workflow does not republish those inputs as artifacts.
Before the historical install, GitHub-hosted Linux runners remove group and world
write permissions from a verified root- or runner-owned `/usr/local/bin`.
Preparation rejects symlinks, foreign owners, and unsafe ancestors. It records
the original and resulting modes. Other hosts retain their existing permissions.
Deterministic tests own installer identity, OpenShell release asset selection,
NemoClaw restore behavior, and Dockerfile patch behavior. The live target does not
assert OpenClaw database tables, migration checkpoints, or other third-party
storage details.

The v0.0.141 fixture adds recent-release compatibility with one running and one stopped sandbox.
It retains the released OpenShell 0.0.116 path, so it does not substitute for historical gateway replacement coverage.
The existing support tests verify fixture identity, archive pins, and adapter behavior.
The recent fixture uses the native agent RPC before and after cutover refusal because its convenience command requests administrator scope.
Manual PR selection uses the catalogue from trusted `main`; a newly added selector becomes available after that catalogue merges.
The OpenShell destination and workspace marker repairs in PR #14276 are prerequisites for completing upgrade qualification.

The retained live target owns legacy-gateway cutover refusal and the usable-survivor
boundary. Deterministic rebuild-flow tests own post-backup recreate failure,
preserved backup and registry state, recovery-journal retention, and successful
retry; stale-recovery tests own fail-closed behavior when no authoritative live
policy remains.

### Hermes Sandbox Image Artifact

The sandbox image workflow builds the Hermes production image in the dedicated
30-minute `build-hermes-sandbox-image` job. It uses full-SHA-pinned Buildx
actions and a GitHub Actions cache scoped to the runner OS and architecture.
The producer adds a bounded 32 GiB swap file and validates the guarded
production build arguments before the build. It loads the image locally with
registry writes disabled. After the build, it scans the completed image for
node-tar and verifies the sandbox-readable installed files. It then uploads the
compressed image as the one-day `hermes-isolation-image` artifact.

The 90-minute `test-hermes-sandbox-image` job downloads and loads that artifact instead of
rebuilding the image.
Within that job, the secret-boundary and root-entrypoint steps have 45- and 30-minute budgets respectively.

To reproduce root-entrypoint failures locally, load the run's `hermes-isolation-image` artifact into Docker and run:

```bash
NEMOCLAW_HERMES_TEST_IMAGE=nemoclaw-hermes-production NEMOCLAW_RUN_LIVE_E2E=1 \
  npx vitest run --project e2e-live test/e2e/live/hermes-root-entrypoint-smoke.test.ts
```

For Rancher Desktop, also set `DOCKER_HOST=unix://$HOME/.rd/docker.sock`.
Use a native image for process-identity checks; QEMU can cause the startup guard to reject a valid PID 1.
To build a native image from the checkout with its pinned published base, run `docker build -f agents/hermes/Dockerfile -t nemoclaw-hermes-local .`.
Then set `NEMOCLAW_HERMES_TEST_IMAGE=nemoclaw-hermes-local` in the test command.
Refusal scenarios execute startup as PID 1.
They require exit code 1 for root preparation or 78 for non-root layout repair.
They then start the retained container with a verification script to check the refusal reason and filesystem state.
This second pass does not launch Hermes again.
The sandbox user owns the config directory and can remove its history file.
Sticky-bit protection prevents the gateway user from removing sandbox-owned config files.

The former root-level `test/e2e-test.sh` and `test/e2e-gateway-isolation.sh` suites have been
removed. Their production-image security coverage now belongs to
`test/e2e-runtime/managed-image-openclaw-security.test.ts` and the
`managed-image-openclaw-security` job in `.github/workflows/sandbox-images.yaml`. Keep real shell,
installer, process, Docker, OpenShell, `/proc`, and sandbox boundaries in E2E tests when those
boundaries are the behavior under test.

The managed-image test retains final-image module loading, runtime environment loading for sandbox
shells and exclusion for root shells, protected blueprint directories, and writable plugin state.
Source tests own environment generation and blueprint apply/snapshot logic; the image test does not repeat the fake-OpenShell apply sequence
or its progress messages. Configuration hash, seal, and normalizer checks ended with those retired
implementations. `test/e2e-non-root-smoke.sh`, run by `pr-self-hosted.yaml`, retains the entrypoint
check under `no-new-privileges`.

## Platform Evidence

`.github/workflows/platform-vitest-main.yaml` publishes the `CI / Platform Compatibility` workflow.
It runs the Ubuntu 26.04 compatibility contracts and the full Vitest suite in four shards on macOS and WSL.
The matrix disables `fail-fast`.
Each macOS Vitest shard has a 30-minute budget. The independent macOS live E2E
job has a 150-minute budget, including its 70-minute live test and cleanup.
The first WSL shard has a 300-minute budget: 90 minutes for shared setup and non-live tests,
100 minutes for full E2E, 50 minutes for the selected Hermes dashboard case, and 15 minutes
after each live suite for cleanup and artifact retention. A further 30 minutes covers shard-1
root contracts, runtime startup, and live-evidence upload. The other shards have 90 minutes.

WSL setup checks the systemd manager after package installation. An unavailable bus or a timed-out
probe permits one restart of the job's Ubuntu distro, followed by bounded readiness probes.
Other errors stop setup. The helper masks `docker.service` and `docker.socket` in the job-owned
distro so the masks survive a restart. The test script checks Docker again immediately before
Vitest. The helper removes the masks and requires Docker health before the live step.

The independent macOS job and WSL shard 1 run focused live E2E only when the run tests `main` and Docker is available.
WSL shard 1 also runs the Hermes case from `dashboard-remote-bind` through the production installer and OpenShell CLI.
It checks remote dashboard reachability, loopback API health, and non-loopback API refusal before and after sandbox restart.
Otherwise, the workflow records the skip and retains the platform contract evidence.
Therefore, the workflow is platform evidence, not `Release qualification`.
Only a full manual `.github/workflows/e2e.yaml` run can publish the release check.

The live steps give candidate test code the job-scoped `GITHUB_TOKEN` and repository `NVIDIA_INFERENCE_API_KEY`.
The macOS step sets both in its process environment.
The WSL step uses the trusted PowerShell helper to forward both into the WSL test process.
The workflow sets these credentials only for the live steps, but candidate code can copy either value while a step runs.
GitHub invalidates `GITHUB_TOKEN` after the job.
`NVIDIA_INFERENCE_API_KEY` remains valid until it expires or is revoked; the workflow does not revoke it.

## Retired Brev source-install coverage

Issue #7490 retired the generic Brev source-install lane. The unified workflow
and staging Launchable job own its product coverage:

| Legacy suite | Disposition | Current owner |
|---|---|---|
| `full` | Launchable E2E | `staging-brev-launchable` runs `full-e2e` in preinstalled mode against the baked candidate. |
| `credential-sanitization` | Unified E2E | `credential-sanitization` |
| `telegram-injection` | Unified E2E | `telegram-injection` |
| `messaging-providers` | Unified E2E | `messaging-providers` |
| `messaging-compatible-endpoint` | Unified E2E | `messaging-compatible-endpoint` |
| `dashboard-remote-bind` | Unified E2E | `dashboard-remote-bind` owns install, onboard, artifacts, and terminal cleanup for OpenClaw and Hermes. It retains OpenClaw remote-dashboard audit findings and verifies after onboarding and restart that Hermes API health works on loopback while the host non-loopback API port refuses TCP connections. |
| `gpu` | Unified E2E | `gpu-e2e` runs on the dedicated GPU runner. |
| `all` | Retired | The selector only duplicated `credential-sanitization` and `telegram-injection`. |

The retired nightly caller no longer runs. The explicit
`E2E / Issue 9880 Staging Reproduction` workflow is a temporary issue-specific
exception: its host-side Vitest controller reads the accepted staging image handoff,
creates a temporary workspace on the configured Launchable, runs five bounded fresh
OpenClaw CLI sessions against the baked image, deletes the workspace, and uploads
redacted evidence, and confirms that the workflow-owned workspace is absent. It
constructs the Brev controller only in the issue target and binds credential-bearing
execution and deletion to the workspace ID recorded during creation. The live test,
cleanup, workflow step, and workflow job timeouts each contain their nested operation
budgets. Each Brev subprocess receives only the temporary workflow `HOME` and its
command-specific environment. The workflow removes that `HOME` after the scenario.
Cleanup gives the unique create request a two-minute visibility window. It records the
first exact-name workspace ID, verifies that ID again, and deletes only that ID.
It does not restore source copying, source installation, the legacy suite selector,
or scheduled Brev coverage.
Each push to `main` selects E2E work from the changed files.
Manual GPU validation must use `gpu-e2e`, or `gpu-vllm-export` for the two managed vLLM export cases.
It must not provision a generic Brev VM.

## Credential-free tests

Credential-free tests that can use the standard Ubuntu runner, CLI build, and
artifact policy opt into the shared E2E job with a tag beside the test:

```typescript
// @module-tag e2e/credential-free
```

Discovery reads tagged files from the `e2e-live` and `integration` Vitest
projects. It derives each test ID from the filename and supplies only the ID,
repository-relative file, and Vitest project to the test matrix. Keep the
filename stem unique and lowercase kebab-case. Do not add the test to a separate
catalog or manually maintained workflow matrix.

The E2E workflow owns the shared job's runner, timeout, setup, permissions,
secrets, and artifact handling. Keep a dedicated workflow job when a test needs
different capabilities, such as credentials, a custom runner, additional setup,
or a different timeout.

Both `jobs` and `targets` selectors continue to accept the test ID. Run the
discovery command locally to inspect the generated test matrix:

```bash
npx tsx tools/e2e/credential-free-tests.mts
```

The `vllm-docker-storage` job also checks startup log history through a real
Docker daemon at `/run/docker.sock`. A pinned CPU-only BusyBox container emits
a startup error, restarts automatically, and emits 80 newer records. The production
log reader must recover the earlier stderr error before fixture cleanup.
The fixture has no network access, host mounts, GPU, or credentials. Cleanup
removes only its uniquely named container and retains the shared image cache.
Source tests own record bounds, ordering, redaction, fallback, and installer cleanup ordering.
The support test owns the shell fixture's two-attempt output.

### External gateway health

`external-gateway-health` is an explicit-only retained job for the external
OpenShell target work in issue #9872. The trusted workflow downloads and
verifies the exact OpenShell SDK archive with package-read permission. The
candidate job receives the archive but no package credential. It calls a local
OpenShell 0.1.9 gateway over HTTPS with an explicit CA. The target confirms
that its configured authentication file path does not exist before and after
the health request. A successful request proves that public health does not
require a credential read or make an authenticated gateway call.

Use `jobs=external-gateway-health` for the manual pull request E2E run. The
target records the expected release, reported release, public health status,
and transport. It also stops the gateway and removes its temporary state.

## Catalogue Targets

Every catalogue profile installs a lockfile-selected reviewed OpenShell SDK archive before restoring the candidate CLI.
The shared package job downloads and verifies the active SDK and any approved transition replacement with package-read permission.
Catalogue jobs receive the run-scoped archives without package credentials and reject a missing artifact or more than one approved transition pair.
Catalogue and external-gateway health jobs add each reviewed archive to npm's cache, then reinstall dependencies from the lockfile with package scripts disabled.
This preserves the locked dependency versions and avoids npm resolving a new peer dependency graph during SDK installation.
Both jobs verify that the SDK connection API loads before running tests.
This keeps the private optional dependency available for SDK-backed commands such as configuration export.

For Docker, the shared fake messaging API fixture publishes its credential-free proxy on
`127.0.0.1` for the default OpenShell 0.1.14 host networking. Podman retains `0.0.0.0` publication.
The API container remains on an internal network without published ports.

The `config-export-sandbox-policy` checks run in the `network-policy` target and in the Hermes jobs (`hermes-e2e` and `security-posture-hermes`) for #15308.
After onboarding, each adds one user-authored REST rule with `policy-add --from-file`.
The rule allows `GET` on one path to a host-gateway port, for the sandbox's `curl` binary only.
The check requires that rule to allow its request and deny a `POST` to the same path and a `GET` to another path, and the host server must receive only the allowed request.
It then runs the candidate `config export` command through the real SDK connection.
The YAML must carry the rule with the same host, port, binary, and allow rule, and must contain no `filesystem_policy`, `process`, or `landlock`.
The export report must list each of those three sections as omitted, and the output must contain no credential value.
When export is expected to refuse (on Podman, with messaging state that it can't verify, or with a credentialed inference route over plain HTTP, such as the mock inference server), the check still proves V0 enforcement and records that export didn't run.
Unit tests own the refusals for secondary agents (`verify-additional-agents.test.ts`) and identity drift (`verify-export-source.test.ts`).

The `config-export-inference-hosted-hermes` selector runs the Hermes export checks for #11286 and #15306 in the `security-posture-hermes` target.
After canonical hosted-inference onboarding and the managed config-drift check, its `hermes-tooling-config-export-live` helper stages a representative Hermes skill (`e2e-export-skill`) and registers a managed MCP bridge via `nemoclaw <sandbox> mcp add bookings --url https://api.githubcopilot.com/mcp --env BOOKINGS_MCP_TOKEN --no-probe`, invokes `config export` through both the `nemoclaw`
and `nemohermes` launchers without editing the policy, and removes both the bridge (`mcp remove`) and the staged skill before returning. It requires the validated documents to have identical specs and checks
the Hermes agent type, latest stable release header and its pinned image digest, hosted route, effective policy (dropping migrated `mcp_bridge_bookings`), `spec.integrations.bookings` (`kind: api` with `mcp.rules`), `agent.integrationRefs`, `agent.mcp.servers.bookings`, exported `{ folder: /sandbox/skills }` and `bundled: { enabled: true }` fields, copied `<skills-dir>/e2e-export-skill/SKILL.md` files for both launchers, review/changed report entries, and omission
of credential values. It then changes the fixture's recorded sandbox fingerprint and requires both
launchers to fail without publishing a file before restoring the registry. The assertion budget is
unchanged because this contract replaces a redundant nonempty-log assertion in the same scenario.

The shared successful export phase leaves the release version unset and checks the header and image
against independently fetched latest stable release pins. The Hermes launcher comparison does the
same for both launchers. A missing
or duplicate release header fails validation; a release lookup failure remains an infrastructure failure.

The shared Hermes export fixture checks refusal exit status 2, matching expected category sets,
a matching field for each active refusal cause, absence of output files, and omission of credential
values. Refusal detail wording is incidental and can change during redaction. Redaction erases the
credential finding's category token. The fixture normalizes that finding to the source contract's
`unsupported` category; it cannot establish the original token. Domain config-export tests own the
original category and exact refusal messages. Live evidence checks the field for each active
expected refusal cause, the header, exit status, and absence of output files and credential values.
Both launchers must report the same normalized field/category set. Every finding must identify an
allowed cause, and the header must match the normalized finding categories.
The effective-policy refusal is allowed alongside any expected source refusal when its finding is present.
For a published export, the fixture reads each integration's `credential.env` and the sandbox's
`agent.integrationRefs` from both launchers' YAML. Both must match the integrations of the source's
channels. Support tests cover a match, a caller that expects no channel, a different credential
variable, and an agent that lists no integration.

The `hermes-discord` target owns the live messaging export boundary for #12987 and #15389. After
Discord onboarding, it requires the persisted sandbox state to contain the configured Discord
channel, then uses the shared Hermes export fixture to run both real CLI launchers. The target
names Discord as the channel it expects the export to publish. Both launchers must publish a
document that holds the Discord integration, keeps only the policy endpoints that bind no source
provider, and names the channel in the export report, and neither may expose a credential. Each
document must list the `discord` integration in `agent.integrationRefs`, with the credential
variable that the exporter maps for it. The E2E support tests cover the integration, policy, and report checks with the
exporter's real output. They also cover the refusal selection and category comparison for a
messaging plan that cannot be verified.
The target owns the shared export fixture in the catalogue so fixture changes select this live check.
The target removes redundant CLI-presence, sandbox-list, and standalone provider-get probes: later
live commands use both CLIs, read the persisted sandbox entry, and require the named provider to be
attached before testing its rewrite. Its health check requires Hermes's `"ok"` response before
continuing because later phases depend on that instance being ready. No live assertion count
increases.

The `openclaw-skill-cli` target also owns the live skills and managed MCP export boundary for Issue #15306. After
`nemoclaw skill install` and agent verification on the live OpenClaw sandbox, its shared
`openclaw-tooling-config-export-live` fixture registers a managed MCP bridge via
`nemoclaw <sandbox> mcp add bookings --url https://api.githubcopilot.com/mcp --env BOOKINGS_API_KEY --no-probe`,
runs `nemoclaw config export` without editing the policy, validates the published `v1alpha1` YAML
(`agent.skills.directories: [{ folder: /sandbox/skills }]`, `duplicates: reject`,
`spec.integrations.bookings` with `mcp.rules`, `agent.integrationRefs`, `agent.mcp.servers.bookings`,
and dropped `mcp_bridge_bookings`), the copied `<skills-dir>/<skill>/SKILL.md` file,
`# review skills.directories` and `# changed` report lines, secret omission, and the agent image
reference, and removes the bridge with `mcp remove` before returning. Domain
(`src/lib/domain/config/export-mcp.test.ts`, `src/lib/domain/config/export-skills.test.ts`), action
(`src/lib/actions/config/observe-export-mcp.test.ts`, `src/lib/actions/config/export-skills.test.ts`),
CLI integration (`test/cli/config-export-tooling-e2e.test.ts`), and `e2e-support`
(`test/e2e/support/config-export-tooling-e2e.test.ts`) suites own deterministic MCP and skill mapping,
duplicate-name refusal, download transfer safety, bundled/disabled/unresolved skill handling, and
cleanup-failure rejection across OpenClaw and Hermes. The target retires its redundant
`fs.existsSync(CLI_ENTRYPOINT)` pre-check because subsequent live commands invoke `CLI_ENTRYPOINT`
directly and package-contract tests own CLI entrypoint presence; no live assertion count increases.

The `ubuntu-repo-cloud-langchain-deepagents-code` target owns live Deep Agents export evidence for
Issue #11860. Its ordered checks first exercise opt-in observability and thread approval, then restore
the disabled baseline. Observability turns register unique prompts before execution. Cleanup uses the
native thread ID from a valid direct-turn result. If that result is malformed or the command fails after
persisting state, it lists only the probe's private cwd with `--limit 2 --json` and accepts an empty list
or exactly one thread whose recorded cwd matches. Ambiguous results fail cleanup without deleting a
thread. Listing, deletion, and removal of the private directory each use a 30-second host timeout with
a five-second kill grace. A failed command or timeout marks cleanup as failed, retains the private
directory and recovery instructions, and allows policy and capture cleanup to continue.
The same target writes an npm cache marker under the DCode native home before its existing rebuild.
After rebuild, it verifies that the marker survived, the sandbox is Ready, and a DCode action succeeds.
The thread-approval check also saves a preference through the pinned DCode writer before its first named rebuild.
It requires comment removal and byte-identical restoration of the saved config through production state transfer.
Before and after rebuild, all three identity aliases must exit successfully and report the configured route,
provider, model, and endpoint. Both installed identity files must remain root-owned with mode `0444`,
and the sandbox user must be unable to open them for writing. Wrapper unit tests own metadata parsing,
legacy fallback, unsafe-file rejection, and output filtering; this live check owns installed startup and restore composition.
After native tool use, the revocation rebuild must preserve the logical conversation database and
the three tool-written workspace files while restoring effective `disabled` capability behavior.
The probe compares private state digests and never emits database contents. Deterministic tests in
`test/state/dcode-wal-snapshot.test.ts` own diagnostic acceptance in an active WAL, chunk boundaries,
archive readback, and credential rejection in raw sidecar bytes.
The TUI check then runs without changing that registry baseline. The installed
CLI on Docker must emit a v1alpha1 document with the `deepagents` harness, hosted OpenAI-compatible route,
credential reference, and independently observed effective policy.
On Docker, the fixture compares the registry before and after export. State validation confirms that the
sandbox remains ready after the read-only command.
Registry targets on Podman require the unsupported-runtime refusal and no output file.
They retain source identity observations, state checks, target-specific checks, and cleanup.
Successful-export schema, secret, and integration field checks remain on Docker because v1alpha1 export does not support Podman.
The fixture contract and runtime refusal are covered in `support/e2e-phase-config-export-validation.test.ts`.

The OpenClaw shard of the pinned Docker `mcp-bridge` target also owns Error-state recovery for
the candidate's reviewed OpenShell release. After its healthy-source rebuild checks, it kills only the runtime bound to the
test-created native sandbox ID, observes Error, and rebuilds without reintroducing the MCP host
secret. A different container must preserve a workspace marker and complete the authenticated MCP
tool call with the existing denial rule. The Podman and explicit-only development-runtime targets
retain their existing bridge checks and record this additional Docker compatibility proof as not
applicable. Capture validation, credential sanitization, source drift refusals and lifecycle-transition
rules remain covered by source and component tests.

The OpenClaw `mcp-bridge` shard also owns public pin recovery for #10464. After proving the existing
credential rotation and denied-tool behavior, it replaces only the live endpoint pins with an
unrelated public address and requires a policy denial. It then runs
`mcp update fake --refresh-public-pins` and requires an authenticated native tool call while the
denied tool remains blocked. Existing restart and rebuild checks retain their own assertions.
A stale-pin Node lookup failure also requires a fresh successful OpenShell DNS policy-refusal audit
for that exact hostname. Missing, stale, failed or unrelated audit evidence cannot establish denial.
The network probe runs once; only audit reads repeat within the existing five-read bound.
Source tests own public-target validation, source conflicts, and preservation of every policy field
except `allowed_ips`. This live step proves that OpenShell enforces the refreshed policy; it does not
depend on an external DNS rotation happening during the test. A failed step restores the captured
policy before normal sandbox cleanup.

The pin-recovery proof stays within the existing assertion budget by retiring fixture-detail checks:
the probe's fixed HTTP method and JSON-RPC fields, and the removed proxy's `enc:v1:` and `proxy.pid`
markers. `test/mcp/mcp-bridge-servers.test.ts` owns the fake server's protocol behavior, and
`test/state/registry.test.ts` proves legacy MCP state is omitted from runtime and disk. Live checks
still verify the authenticated request, policy denials, absence of MCP URLs, provider names and
credentials from the registry, and restart, rebuild and cleanup outcomes.

The `sandbox-operations` target owns live final-gateway cleanup on Docker and native Podman. It leaves one sandbox live after removing only its local registry entry, then requires a
`destroy --cleanup-gateway` of the registered sandbox to preserve the gateway and report the live
sandbox and recovery commands. CLI integration tests own the nonzero exit for that refusal.
After cleanup, it onboards and destroys one final sandbox,
requires the bounded command to finish, and proves both the sandbox and gateway runtime are absent.
The survivor must reach OpenShell Ready before it is unregistered, and the gateway must still report
connected after the preservation attempt. The OpenShell start exit, native health, and retained
workspace marker prove the restart; the final install's successful exit proves its onboarding phase.
The outer destroy command deadline is twice the CLI's heavy-operation deadline so the CLI can
finish its own timeout, absence, and gateway checks. The survivor onboarding budget stays separate.
Deterministic destroy tests own the exact 30-second retry schedule and delayed-list sequence.

`deferred-onboarding-hermes` and `deferred-onboarding-langchain-deepagents-code` exercise the
public installer and the installed `nemohermes` or `nemo-deepagents` command on Docker and Podman. The installer child receives
none of the three accepted inference credential variables. The test verifies that installation does
not create a sandbox, complete onboarding, or register a gateway, then supplies the public NVIDIA
credential and completes onboarding in the same home. The `nvidia-api` profile owns that credential;
the test uses it only for the continuation command. Installer-plan and installer integration tests
own provider classification, invalid inputs, and the deterministic decision matrix.

`tools/e2e/target-catalogue.mts` declares live E2E targets that share one execution shape.
Each entry owns these target properties:

- Stable catalogue ID, target ID, shard, and Vitest file.
- Outcome-first display name for GitHub Actions.
- Source paths that select the target after a push to `main`.
- Execution profile, runner or key into the trusted runner-routing map, and timeout.
- OpenShell install mode, non-interactive installer selection, and CLI artifact use.
- Reviewed host packages, host preparation, and optional cloudflared prerequisite.
- Runner telemetry and one reviewed artifact layout.
- PR Review Advisor selection. Standard-profile targets are selectable by default; a credentialed target must set `prAdvisorSelectable` before the Advisor may recommend its logical target ID.
- Optional Vitest title selector.
- Target-specific environment variables.
- Full-run qualification membership.

For host commands with `HOME`, `HostCliClient` defaults `NPM_CONFIG_PREFIX` to `$HOME/.npm-global`.
An explicit `NPM_CONFIG_PREFIX` or `npm_config_prefix` takes precedence.
The fixture preserves `PATH`; installer ownership and permission checks still apply.

Host preparation is the reviewed E2E runner preparation mode.
`none` makes no runner-level change.
`hermes-swap` provisions swap for the remaining measured Hermes execution lanes.
Targets that require cloudflared set `cloudflared: true` in the catalogue.
The reusable workflow installs the pinned amd64 Debian package after validating its SHA-256 digest and package metadata.
The installation step does not receive a catalogue profile credential.

The test file is always one owning path.
List each additional source file or directory whose change requires the target.
Changes to shared catalogue execution paths select every catalogue target.

The `openclaw-inference-switch` target owns baseline route initialization, lifecycle, and provider switching.
Its Docker variant also owns fresh custom-image route initialization.
On Docker, its live `onboard --from` step exercises local Docker BuildKit and OpenShell image handoff.
Podman uses stock managed-image onboarding because its driver does not support Dockerfile workloads.
The host fixture checks its durable managed-image receipt against the selected cohort before post-onboarding probes.
Both paths require a ready sandbox and an authenticated baseline request from the selected image.
The deterministic build, inspect, create-reference, and failed-build stop checks live in
`test/onboarding/onboard-custom-dockerfile.test.ts`.
The Dockerfile fixture contains only a different baked model and stale limits.
Custom Dockerfile onboarding uses the existing startup and pairing settlement checks before
restarting the native gateway for the initial inference route, as external-image onboarding does.
The target requires onboarding to create the selected model without those limits, then preserves that native configuration through restart and rebuild.
The OpenClaw native NVIDIA switch variant starts with the public NVIDIA endpoint selected as an OpenAI-compatible provider on Balanced.
This exercises fresh creation with the endpoint already present in OpenClaw's bundled policy (#14013), then checks inference, restart, rebuild, provider switching, and cleanup.
The mock Anthropic switch variant starts with an authenticated OpenAI-compatible fixture.
The Anthropic variant starts on a native OpenAI-compatible route, then switches to a native Anthropic endpoint.
Both Anthropic-variant endpoints require publicly trusted HTTPS.
The three MCP agent lanes, credential-generation window, and Anthropic switch publish fixtures through
reviewed cloudflared quick tunnels. Their public URLs use system-trusted HTTPS. For local HTTPS
origins, cloudflared verifies the fixture CA and certificate hostname; it never disables TLS verification.
Native POST, SSE, credential, policy-denial, and lifecycle assertions are unchanged.
The local reusable consumer workflow installs the reviewed cloudflared binary for MCP and the credential-generation window.
The Anthropic switch uses the standard-profile workflow; its OpenClaw native-custom test resolves the verified binary through the fixture helper.
Both workflows preserve candidate checkout, SDK and image provenance, and Docker Hub credential guards.
They do not provision Brev relays or pass forwarding identities or managed-fixture session keys.

Public certificate validation, endpoint boundaries, bounded attempts, 45-second readiness deadlines,
and product assertions remain required. Explicit registration or readiness HTTP 429 stops setup without
another registration; other failures retain the three-attempt bound.
Readiness and fixture-directed curl requests identify themselves as `NemoClaw-E2E-PublicFixture/1.0`.
Readiness retains a bounded Cloudflare challenge category without logging raw response headers or curl errors.
The expected origin status and three consecutive successes remain required; an edge challenge never establishes readiness.
For public HTTPS fixtures, MCP destination, executable, and address-pin denial probes require a CONNECT-level
proxy 403 with no origin HTTP response. A final HTTP 403 alone can come from the public edge and does not
establish an OpenShell policy denial. The separate raw OpenShell `allowed_ips` HTTP probe requires curl
success, an exact HTTP 403, and zero upstream requests.
Rootless Pasta copies the runner's primary IP into its namespace, so that IP cannot identify the host fixture there.
The local HTTP hop stays on the runner; host and sandbox probes use the same public endpoint without private-host trust overrides.
Its mock rejects a missing or incorrect credential, and the existing sandbox request and OpenClaw model run must both succeed.
The config probe validates the scoped Anthropic credential reference inside the sandbox before redaction.
The native NVIDIA variant uses its existing public credential before and after switching from the custom provider to NVIDIA Endpoints.
The interactive policy-preset sequencing fixture uses the same public HTTPS transport and retains its Personal native-provider assertions.

OpenShell 0.1.14 includes the overlapping-rule validation fix in [#5088](https://github.com/ai-openshell/openshell/pull/5088). Personal arbitrary-hostname traffic remains blocked by [#3856](https://github.com/ai-openshell/openshell/issues/3856): hostless `allowed_ips` rules are excluded from policy DNS eligibility. Keep these live assertions and report their failures separately; policy validation alone does not qualify Personal mode.
Route assertions use JSON fields so terminal column alignment does not affect the result.
Hermes inference-switch installation uses an authenticated local fixture before its model-only switch.
The baseline model expectation comes from the environment passed to installation.
The native NVIDIA variant then switches to the public endpoint with its public credential.
Its sandbox inference and Hermes API probes retain response bodies and record curl's HTTP status separately in stderr.
HTTP 408, 429, and 5xx responses can use the existing three-attempt limit with five seconds between attempts.
A curl timeout after HTTP 200 headers can also retry when its diagnostic identifies a transient transport failure.
Authentication, authorization, policy, and malformed-input diagnostics prevent retries even when the HTTP status would otherwise qualify.
A successful probe still requires HTTP 200, the selected model, and a `PONG` response.
Each attempt retains its command artifact, and the retry artifact distinguishes first-attempt success, recovery, and exhaustion.

Most entries use one ID for catalogue selection, evidence, and artifacts.
Matrix-style targets use one target ID for evidence and artifacts, with separate catalogue IDs and shards for each concrete execution.

The `double-onboard-hermes` and `onboard-resume-hermes` entries run the existing
onboarding scenarios with Hermes and API port 8643. `double-onboard-hermes`
retains one sandbox identity check and proves dashboard and API forward ownership
after reuse. `onboard-resume-hermes` retains its before-and-after resume evidence.
The original entries retain OpenClaw coverage. `double-onboard` also repeats
onboarding with a changed model and verifies replacement identity, the OpenClaw
primary model, and the recorded selection. It then runs `nemoclaw uninstall --yes --destroy-user-data`,
verifies that the managed OpenClaw state volume is gone, and onboards the same
sandbox name again. Unit and integration tests own the drift decision and
interactive confirmation cases.

Give each entry one `displayName` in the form `<area>: <observable outcome>`.
Do not include this implementation metadata or workflow text in the display name:

- The target ID or an issue number.
- `Catalogue`, `live`, or `E2E`.
- A test path.
- A runner or sandbox ID.

`E2E_TARGET_CATALOGUE` is one logical target set.
The planner partitions that set into GitHub Actions matrices, one for each execution profile.
The execution profile owns the credentials available to its target step:

- `standard` displays `no provider credential` and receives no NVIDIA API credential.
- `nvidia-api` displays `NVIDIA API key` and receives `NVIDIA_API_KEY` on trusted `main` runs and authenticated same-repository PR runs.
- `nvidia-inference` displays `NVIDIA inference API key` and receives `NVIDIA_INFERENCE_API_KEY` on trusted `main` runs and authenticated same-repository PR runs.
- `github-read` displays `GitHub read token` and receives the job-scoped `GITHUB_TOKEN` only for the target step when `trusted_main` is `true`.
  The reusable workflow enforces this boundary; an authenticated same-repository PR caller sets `trusted_main` to `true`.

`common-egress-agent` runs 4 isolated scenario shards.
The balanced OpenClaw shard also checks the installed no-search configuration and sends a fresh documentation-search request.
Its structured reply must report unavailable search and contain no installation-documentation result; reduced tool evidence must show no successful fetch or search-provider call, execution, or result.
This fresh turn must disclose the known disabled-search state without tool activity. Its payload and final visible answer must both satisfy the unavailable-search reply contract. C1 opts into `finalReplyContract: "unavailable-search"`; missing or fabricated `meta.finalAssistantVisibleText` rejects an otherwise successful CLI turn deterministically. Final text cannot override a failed or replay-risk CLI response. C1 rejects every tool call, execution, and result, including generic search, file reads, shell commands, memory access, and unknown tools. This restriction belongs to the unavailable-search evidence check. Direct-fetch hook and tool behavior is covered by the real-distribution integration proof.
The plugin, agent manifest, and blueprint require OpenClaw 2026.9.2 or newer. Image builds enforce the blueprint minimum and include only the current reviewed runtime pins. Rebuild coverage uses the exact managed image. Historical gateway-upgrade coverage injects a reviewed archive into the frozen old installer; it does not use the current Dockerfiles. Generated configuration grants conversation-hook access only to the NemoClaw plugin. Before gateway startup, the entrypoint also reconciles that grant in restored native configuration, preserving unrelated plugin settings. Both root and non-root startup apply it after offline restoration. Direct OpenClaw commands reconcile the grant without rotating an existing valid gateway token. OpenClaw requires this opt-in for the prompt, turn-admission and completion hooks; without it, prompt filtering and lifecycle cleanup cannot run. The real-distribution proof checks the generated grant against the pinned loader policy before exercising those hooks. The real-distribution proof exercises the OpenClaw 2026.9.2 compatibility minimum, including propagation of the prompt hook’s tool allowlist. The source hook tests own prompt construction and tool denial.

When search is disabled, requests for web research receive an empty per-turn tool allowlist before inference. This keeps discovery and substitute tools out of those requests. Explicit search, research, look-up, and browse requests without a supplied source identify external research, as do provider requests such as “Google”, web-location or outside-repository lookups, live/current queries, and requests for official or published documentation, best practices, search results, CVEs, or security advisories. Operational prompts using general verbs such as “investigate” or “find” without an external signal (for example, “Investigate incident 1234 on cluster X.” or “Find the root cause of the failure in incident 1234.”) retain their tools, while direct search-tool and provider-probe blocking stays active. A local task or supplied URL does not exempt a separate request for web research. Questions about local work, such as “What files are in the current directory?”, keep their tools without naming a local path. Searches targeting the project, current directory, logs, memory or a supplied URL retain their tools. A local term in the research topic does not identify a local source. Direct URL retrieval also keeps its tools. Words inside a supplied URL do not establish intent to search the web. The real distribution harness verifies prompt-hook propagation and the runtime prompt-policy and filtering contract. The execution hook also blocks search-provider calls and discovery immediately.

Identified substitute probes are blocked after a denied search, using run or session identity. Each active turn retains at most three aliases: run ID, session key, and session ID. A matching `agent_end` releases that turn through any unique associated alias. A known run ID takes precedence over shared session aliases; ambiguous session-only cleanup cannot release either active run. The state table reserves ownership for at most 1,024 concurrent turns while search is disabled, including ordinary turns. Completed ordinary turns release their slots immediately.
Before inference, `before_agent_run` reserves turn ownership and initializes supplied-source scope from its prompt. Prompt construction is read-only, and a tool denial cannot reserve an unadmitted identity. Abandoned prompt builds therefore do not consume turn capacity. At capacity, new turns are refused. Untracked substitute calls remain blocked even after another turn completes, while a new admitted turn can use the freed slot. No global overflow deadline prevents recovery after completion.

Repeated admission does not erase a retained denial. One unreferenced timer expires abandoned turn ownership after OpenClaw's maximum timer-safe turn window plus one minute for cleanup. Matching completion releases a retained identity immediately. A static warning reports refused admission at capacity. Configuration recovery and gateway shutdown clear turn ownership and its timer.

Required prompt, admission, tool-safety, and lifecycle hooks must register successfully; an error aborts plugin registration even if search is currently enabled. Calls without identity fail closed for substitute tools; lifecycle events cannot make them safe to correlate. Ordinary local work and direct fetches remain available in admitted runs that have not attempted search, including when other turns fill the remaining slots. A turn explicitly scoped to user-supplied sources can continue that work after a denied search-provider call. A separate web-research request removes that exception; completion clears it with the owning turn. The real OpenClaw distribution harness exercises the installed tool wrapper and hook runner with controlled search and substitute calls, proving denial before tool execution. This agent turn owns model compliance after unavailable search.
The parsed JSON must contain only the two requested fields. Surrounding prose must consist only of recognized unavailable-search disclosures or a search-provider setup instruction. A paired Markdown JSON code fence is allowed. Other prose, unsupported search or documentation claims, extra JSON objects, and extra fields fail validation.
Changes to `agents/openclaw/manifest.yaml`, `nemoclaw-blueprint/blueprint.yaml`, `nemoclaw/package.json`, `nemoclaw/src/index.ts`, `nemoclaw/src/denied-search-state.ts`, `nemoclaw/src/runtime-context.ts`, `nemoclaw/src/search-config.ts`, `scripts/generate-openclaw-config.mts`, `scripts/nemoclaw-start.sh`, or `src/lib/openclaw/agent-json-provenance.ts` select this balanced OpenClaw shard.
Each attempt records bounded reply diagnostics before validation, including parse and surrounding-prose status, expected field names, extra-field count, search-status category, and documentation value type.
Artifacts retain no raw reply, arbitrary field names, queries, URLs, or retrieved content.
The negative-path reducer uses no expected fetch URL; its validator checks the unavailable-search behavior directly.
Each scenario supplies its validator and diagnostic projector together. Unavailable-search artifacts contain only fixed counts for tool activity, discovery, successful fetches, provider mentions, and completion, plus the same acceptance result. Both rejected completed turns and failed-turn collection use that projector.
C2 and C3 verify the policies installed by ordinary OpenClaw and Hermes open onboarding.
C2 requires a native OpenClaw web-fetch result for the fixed public Wikidata reference.
Before C2 and Personal public-reference turns, the fixture uses OpenClaw's configuration CLI to set an identifying `NemoClawE2E` fetch User-Agent. Wikimedia requires automated clients to identify themselves; the stock browser User-Agent can receive HTTP 429. Setup must succeed before SSH or inference starts. The production configuration, URL, fetch proof, retries, and deadlines are unchanged. The fixture setting remains inside a deliberately retained diagnostic sandbox; ordinary cleanup destroys it.
C3 verifies the Hermes Nous managed-tool policy presets and the fixed terminal command that fetches that reference.
The Hermes check requires a successful paired terminal call and result from the current request and session.
Its prompt supplies the fixed command as JSON and requests verbatim decoding; the proof still rejects any change to the command.
A fresh per-attempt token prevents prior-session or cached output from supplying that proof.
Dedicated Hermes E2E targets retain lifecycle and inference coverage.
The OpenClaw integration proof does not establish Hermes terminal-tool egress.

The Personal public-fetch shard exercises ordinary onboarding with an explicit Personal selection; it does not exercise Portable profile selection.
It uses OpenClaw as one representative agent witness, runs with `nvidia-inference`, sets web search to `none`, and receives neither a Brave Search nor a Tavily Search API key.
The Personal and C2 OpenClaw public-reference agent assertions disable ordinary agent-attempt shell artifacts because OpenClaw stdout can contain fetched content and complete URLs.
OpenShell SSH configuration stays in a private temporary file outside the artifact directory.
The assertion attempts removal after it finishes and fails if the directory remains.
A failed agent attempt retains only schema metadata, the attempt number, failure class, exit code, signal, timeout state, and one allowlisted diagnostic summary.
Raw OpenClaw session and trajectory JSONL stay inside the sandbox. Reduced agent evidence artifacts retain schema metadata, the source hostname and protocol, bounded aggregate counts, and status booleans while omitting fetched content, complete URLs and queries, tool names, and provider values.
For OpenClaw 2026.9.2, the reducer reads nested tool records from the session transcript. Each record must match the trajectory run and an allowed `web_fetch` wrapper. A failed, missing, duplicate, or unrelated result cannot establish fetch success.
When a redacted agent turn fails with tool-evidence validation enabled, the helper also attempts a read-only session reduction before cleanup.
The failure artifact records fixed collection status and the existing aggregate tool-evidence projection, without raw session data or command errors.
This diagnostic read cannot accept the failed turn or change its retry classification.
Both scenarios collect bounded session tool-result diagnostics even when the agent reply fails its assertion.
At most 64 tool-result records retain numeric HTTP status, a tool-error flag, and a call-pairing flag.
HTTP status comes from a numeric tool-result field or the fixed `Web fetch failed (NNN):` prefix in an OpenClaw `web_fetch` error result.
Failed tool results also retain an allowlisted `errorCategory`: `http`, `invalid-url`, `invalid-max-chars`, `disabled`, `extraction`, `fetch-failed`, `other`, or `unknown`.
Results without a tool error record `null`; unrecognized or missing categories become `unknown`.
`fetch-failed` identifies only the generic `fetch failed` message; it does not establish a network cause.
Unknown tool errors may include fixed `failureSignals`: `dns`, `tls`, `timeout`, `connection`, `blocked`, or `truncated`.
These labels identify text matches for diagnosis; they do not establish a cause or qualify the fetch.
These records exclude raw error messages, nested causes, tool parameters, content, URLs, and credentials.
An agent's final text alone does not establish the HTTP result.
Missing tool-result evidence remains unavailable; collection does not add retries or change the fetch and reply assertions.
After an unsuccessful agent assertion, both scenarios make one separate sandbox curl request to the same expected HTTPS URL.
The probe uses a 15-second curl limit within a 20-second command limit and does not follow redirects.
Its artifact records HTTP status, exit code, signal, and timeout state, or marks the probe unavailable.
It does not retain response bodies, headers, or raw errors.
This separate request cannot establish the original `web_fetch` response and never changes success or retry decisions.
Diagnostic write errors after a failed turn preserve the original retry classification.
Required evidence for a successful turn must still be saved.
The Personal live assertions require `web_fetch` for one fixed public reference, reject `web_search` and Brave Search or Tavily Search use, permit public access from curl, and deny loopback and link-local targets.
C2 retains its expected-reply and parsed-result checks; its tool-result diagnostics do not add the Personal validation contract.

The `concurrent-gateway-ports` target records the original dashboard listener before and after its raw, unscoped OpenShell restart.
A separate observed forward uses an ephemeral localhost port and records readiness, exit status, signal, and allowlisted sandbox-state or bind-failure flags.
Its diagnostics exclude raw process output and credentials.
An unavailable forward or an unset flag does not establish the cause of an earlier dashboard failure.
The observed forward cannot recover the original dashboard or satisfy its assertions.
Diagnostic cleanup terminates only the separately owned forward; the target retains its existing sandbox and gateway cleanup.
Listener inspection and diagnostic write failures do not replace the restart outcome.
Unconfirmed observer cleanup fails an otherwise successful restart.
After raw stop/start succeeds and the sandbox reaches Ready or Running, the target waits for OpenClaw's in-sandbox HTTP endpoint.
It uses the manifest endpoint, `http://localhost:18789/`, independently of the host dashboard forward.
The read-only poll accepts HTTP 200 or 401 and retries only curl connection-refused or empty-response results (7 or 52 with HTTP 000).
Transport failures, other curl results, and unexpected HTTP responses fail immediately; each attempt has its own artifact.
The target then runs one `nemoclaw <sandbox> recover` in the survivor's gateway context.
The readiness poll and recovery share the existing 60-second recovery deadline; the poll also retains the configured probe-attempt bound.
Recovery runs after both listener snapshots and observer cleanup, so it cannot hide the original forward's exit.
Both gateway-cleanup policies require recovery to succeed and the dashboard to answer within the existing probe budget.
The pre-restart dashboard checks still prove that destroying the alternate sandbox preserves the survivor.
Raw OpenShell start does not restore a forward that exits when its readiness poll observes the stopped sandbox.

Failed native readiness in this target and the OpenClaw `channels-stop-start` shard also attempts a read-only owner snapshot before cleanup.
The snapshot uses the uniquely resolved container ID and a separate 10-second diagnostic command limit.
It records bounded owner heartbeat, boot identity, PID namespace, process start time, and snapshot-worker observations.
It excludes raw owner payloads, configuration paths, hostnames, and process arguments.
Missing or inaccessible evidence remains unavailable; a numeric PID does not establish owner liveness across namespaces.
Collection failure preserves the readiness failure and its original deadline.

GitHub Actions renders each catalogue execution as `<display name> / <credential boundary>`.
All catalogue profiles call `.github/workflows/e2e-standard-profile.yaml`.
Each target selects its runner through the catalogue.
The reusable workflow validates the catalogue plan before candidate checkout.
It derives the artifact path and upload name from the target ID, shard, and reviewed layout.
It then owns checkout, Docker authentication, reviewed host preparation, setup, CLI artifact restoration, OpenShell installation, runner telemetry, Vitest execution, evidence manifest creation, artifact upload, and Docker credential cleanup.
Catalogue host packages are allowlisted: `expect`, `conmon`, `fuse-overlayfs`, `golang-github-containers-common`, `iptables`, `nftables`, `slirp4netns`, and `uidmap`.
Only `gpu-double-onboard` and `hermes-slack` declare the seven native Podman prerequisites through `podmanHostPackages`; their Docker rows receive no added packages.
The planner combines common `hostPackages` with `podmanHostPackages` only for Podman rows and emits the existing `host_packages` input.
The reusable workflow installs those packages through the pinned host-dependency action before workspace preparation.
An optional `selector` limits execution to matching tests in the target's declared Vitest file.
A host package or selector alone does not require a dedicated workflow job.
When a target selects non-interactive installation, the reusable workflow sets `NEMOCLAW_NON_INTERACTIVE=1` for its OpenShell install step.
The reusable workflow sets `NEMOCLAW_E2E_EXPECTED_SHA` to the candidate commit for every target.
On an exact-revision manual PR run, `NEMOCLAW_E2E_RISK_SIGNAL_EXPECTED_SHA` carries that commit to the risk-signal reporter; it remains empty on main push runs.
The standard layout writes product evidence and `evidence-manifest.json` under `e2e-artifacts/live/<target-id>`.
When `shard` is not `default`, the standard layout adds the shard directory.
The security-posture matrix uses the reviewed flat-shard layout to preserve its existing artifact names.
Its native OpenClaw configuration probe requires loading the proxy environment, validating the configuration, and reading `gateway.mode` to succeed in sequence.
The returned mode must be `local`; a failure in any step fails the probe.
For OpenShell 0.1.14, its process report identifies the non-root workload boundary at PID 1 separately from the `nemoclaw-start` children.
The probe runs as the managed image's declared sandbox owner and requires zero capabilities and `NoNewPrivs=1`.
It records denied PID-1 executable-link access as `null`; it does not infer an executable path from the command line.
Child executable links must remain readable and identify system Bash. Missing processes and denied child inspection fail the probe.
The report's `processScope: workload-container` identifies the process census; it does not attest the PID-1 executable binary.
Separate `containerPair` evidence binds engine launch metadata to that workload and its uniquely labelled supervisor before and after the census.
It checks running identities, entrypoints, non-root users, capability drops, no-new-privileges, and provider-specific network settings.
The supervisor must use the pinned 0.1.14 image and pass its native health command. Docker also requires its read-only root filesystem.
The inspection selects metadata fields and excludes environments, supervisor arguments, credentials, and health logs.
The `gpu-double-onboard`, `gpu-e2e`, and `llama-cpp-generic-gpu` targets keep the standard layout and select `linux-amd64-gpu-rtxpro6000-latest-1` through the catalogue.
The llama.cpp target compares the selected model's authenticated `/v1/models` `meta.n_ctx`
with the generated OpenClaw primary model's context window, with no explicit context override.
It retains the compared values in `qualification-evidence.json`. The existing agent turn proves
inference through the managed route and backend, replacing two duplicate raw chat smoke tests.
The GPU memory-offload assertion also rejects a missing matching process because its memory value
is then `NaN`; a separate process-existence assertion is unnecessary. Authentication denial,
runtime ownership, Ready state, and cleanup assertions remain unchanged.
The `gpu-e2e` target also qualifies attached-Ollama and fixed managed-vLLM configuration export on
native Linux Docker. Each scenario runs the candidate CLI, checks its named service,
rejects credential disclosure, and retains the generated YAML.
The Hermes attached-Ollama scenario onboards Hermes on the host Ollama service and checks that the export
succeeds with the Hermes harness and reports the context window onboarding recorded, at least 64000 tokens (#15307).
Unit tests build that startup profile by hand, so only this scenario observes what real Hermes onboarding records.
The existing CUDA, authentication, and inference lifecycle scenarios remain separate. The catalogue allows 150 minutes for this target.
Select `targets=gpu-vllm-export` to run only the initial and after-retirement managed vLLM export cases.
This explicit selector retains the GPU runner, 150-minute target deadline, credentials, assertions, and cleanup.
It writes evidence under `gpu-e2e/vllm`; its result does not qualify the four Ollama cases.
Default, changed-file, and `gpu-e2e` selections retain the complete target without adding the focused selection.
The fixture retries read-only daemon readiness checks on connection refusal or curl
timeout, for at most 20 reads. It records each attempt and stops on any other failure; model
preparation, onboarding, and export mutations are not retried.
Cleanup destroys each sandbox before its inference runtime and removes private output files.
Each attached-Ollama export scenario gives the candidate CLI a private per-test `HOME`. Cleanup
removes its sandbox, stops the gateway runtime, and removes the gateway registration before it
removes that state and the exported YAML.
Retained workflow jobs are exceptions to the catalogue shape.
Keep one only for a multi-job handoff, an unrepresented credential boundary, or an execution contract the reusable profile cannot represent.

### Brave Search coverage

Brave Search is an optional integration. Its tests use synthetic credentials and mocked responses; the live E2E gate does not require a Brave account.
`test/onboarding/brave-search-integration.test.ts` runs the production credential probe against a loopback HTTP backend.
A test-only curl wrapper replaces only the canonical Brave URL and refuses other HTTP destinations.
It preserves the real curl request, private credential file, query parameters, and response classification.
The worker backend returns deterministic search results and HTTP 401, 403, 429, and 503 failures.
The test removes its worker and temporary files after success or failure.

The `brave-search` live target retains the Brave-specific isolation regression for #7425.
It onboards a real OpenShell sandbox with a synthetic Brave credential, then starts a real `openclaw agent` command and opens a fresh login shell.
The agent probe waits for the command's wrapper to exec Node, inspects only that child, and terminates its process group after inspection; it does not assert an inference result.
It observes its own child because Yama blocks `/proc` environment reads across unrelated process trees, including the already-running gateway.
Both observations must show an absent key or an OpenShell placeholder; missing or unreadable process evidence fails.
The test uses the `nvidia-inference` profile and never reads a real Brave secret.
Its host curl wrapper routes validation to the loopback backend and delegates unrelated requests.
A test-only Node preload intercepts only onboarding's optional Brave egress subprocess and returns a failed probe without sending the request.
The OpenShell CLI and installed component paths remain unchanged, so the production component-integrity check reads the real binaries.
Sandbox creation, provider attachment, the production isolation guard, and the two runtime observations still execute through real OpenShell.
The fixture verifies that validation ran and the configured Brave probe was intercepted, so disabled search cannot pass as isolation evidence.
The target then runs `nemoclaw config export` on the same sandbox with stdout output.
On Docker, the YAML must write Brave as a v1 `kind: api` integration with the Brave endpoint, header, read-write rules, and `BRAVE_API_KEY`.
The agent must reference it, and OpenClaw must load the Brave plugin from the read-only plugin volume at `/sandbox/plugins`.
The synthetic key must not appear in the output.
On Podman, export must refuse.
Cleanup destroys the sandbox and removes the mock backend, curl wrapper, and preload.
Backend startup and request-report waits each have a five-second deadline; a failed wait terminates the worker and removes its temporary directory.

`test/e2e/support/brave-search-isolation.test.ts` owns deterministic probe selection, raw-key rejection, missing-process failures, and stub delegation checks.
It does not substitute for runtime isolation evidence.
The coverage disposition is:

| Former live evidence | Current owner and scope |
| --- | --- |
| Successful Brave validation | The local-backend integration test covers successful and failed HTTP validation without an external quota. |
| Stable export, credential references, profile validation, and safe diagnostics | `src/lib/adapters/config/live-export-source.test.ts` and the config domain tests exercise production export logic with mocked SDK metadata. `brave-search` exports its live sandbox and checks the Brave integration, plugin, and absent key. |
| OpenClaw search configuration and credential placeholder | `test/generation/generate-openclaw-config-web-search.test.ts` tests generated configuration. |
| Raw credential rejection and search response verification | `src/lib/onboard/web-search-verify.test.ts` covers the production isolation guard, placeholder requests, results, and failures with mocked sandbox commands. |
| Disabled-search reuse and retained policy | `src/lib/onboard/openclaw-setup.test.ts` and `policy-resume-selection.test.ts` cover reconciliation and policy selection. |
| Raw Brave credential isolation in the running agent and fresh login shell | `brave-search` retains both real sandbox observations with a synthetic key. |
| Sandbox identity, cleanup, and inference/MCP provider credential rewriting | The existing lifecycle, security-posture, and `openshell-credential-generation-window` live targets retain the shared runtime boundaries. |
| A live Brave result, model-generated search title, and Brave service reachability | Removed from the gate. These depended on third-party availability and quota; mocked coverage does not claim to qualify the live Brave service. |
| Brave-specific export assertion helper and its self-tests | `braveExportOutcome` reads the export result for `brave-search`; `brave-search-isolation.test.ts` covers its refusal, success, and leaked-key cases. |

### Tavily Search export coverage

The `tavily-search-export-openclaw` and `tavily-search-export-hermes` targets each onboard a real Classic sandbox with a synthetic Tavily credential and run `nemoclaw config export` on it with stdout output.
`test/e2e/fixtures/tavily-backend.ts` routes onboarding's Tavily key validation to a loopback backend through a test-only curl wrapper, and its Node preload refuses the optional in-sandbox Tavily probe, curl for OpenClaw and Python for Hermes, without sending it.
The test first requires one authenticated validation request and one refused probe, so a silently disabled provider cannot pass.
On Docker, the YAML must write Tavily as a v1 `kind: api` integration with `POST /search` and `POST /extract` rules and `TAVILY_API_KEY`, and the agent must reference it.
The OpenClaw export must also load the Tavily plugin from the read-only plugin volume at `/sandbox/plugins`; the Hermes export needs no plugin.
The synthetic key must not appear in the output.
On Podman, export must refuse.
`test/onboarding/tavily-search-integration.test.ts` runs the production key validation against the loopback backend, and `test/e2e/support/tavily-search-export.test.ts` covers the preload and the export outcome helper.

The common-egress targets retain their live network policy and agent-fetch boundaries.
They disable optional search explicitly and use the `nvidia-inference` profile.
The weather case checks five initial presets, then adds the weather preset and runs an agent curl to Open-Meteo.
The agent saves the JSON response.
The weather turn requires both the parsed payload and final visible answer to contain only `WEATHER_AGENT_OK`, apart from surrounding whitespace.
Printed commands or tool-call markup containing that token fail this check and use the existing failed-turn diagnostic collection.
The host independently checks the saved response's location, temperature, time, and Celsius unit, then records its SHA-256 hash.
When session reduction succeeds, a failed weather agent assertion records aggregate session error, final-status, tool-call, execution, and result counts, including exec call and result counts.
The artifact excludes raw session content and credentials; these counts do not establish why the command failed.
Disabled-search diagnostics optionally record compiled-context observations for the latest completed model run.
They record runtime-marker presence, disabled-search instruction presence, unavailable-search instruction presence, and a bounded provider-tool count.
Missing or wholly redacted compiled context remains unknown, including when it follows an earlier readable context.
Raw prompts, tool definitions, and run identities are excluded.
These observations describe sanitized native context stored before transport; they do not prove provider receipt or instruction compliance.
Brave preset inclusion belongs to the existing onboarding policy tests, independent of weather coverage.

### Catalogue Execution Evidence

Every catalogue execution writes `evidence-manifest.json` in its target artifact directory.
The manifest uses kind `nemoclaw-e2e-evidence-v1`.
It records `targetId`, the candidate repository and commit, the trusted workflow repository and commit, the GitHub Actions run ID and attempt, the job status, the artifact directory, and `productEvidenceFileCount`.
A successful target must write at least one product evidence file before the workflow writes a successful manifest.
If the target reports success without product evidence, manifest creation fails instead of certifying an empty run.
A catalogue Vitest selection that runs no tests exits nonzero before manifest creation, including when every selected test skips.
Failed targets still write a manifest for diagnosis, and the existing artifact upload publishes the manifest with the target artifacts.
The manifest is secret-free diagnostic evidence.
It does not replace the workflow job result or the strict `Release qualification` aggregate.

The deprecated built-in Model Router target and its router-log diagnostics were removed with the feature (#14066).
Legacy destroy and uninstall cleanup remain covered by their existing lifecycle tests.
Retired selectors fail validation instead of silently selecting another target.

Run the planner locally to render the complete default selection as a Markdown table:

```bash
npx tsx tools/e2e/workflow-plan.mts --summary
```

Add the existing `--jobs` or `--targets` selector to render a filtered plan:

```bash
npx tsx tools/e2e/workflow-plan.mts --summary --jobs hermes-e2e
npx tsx tools/e2e/workflow-plan.mts --summary --jobs hermes-gpu-startup --native-hermes-gpu-diagnostic
npx tsx tools/e2e/workflow-plan.mts --summary --targets ubuntu-repo-cloud-openclaw
```

The command renders a Markdown summary to standard output.
To publish that output in a GitHub Actions job, append it to `$GITHUB_STEP_SUMMARY`:

```bash
npx tsx tools/e2e/workflow-plan.mts --summary >> "$GITHUB_STEP_SUMMARY"
```

The workflow's `--ci-output` mode uses the same renderer for its job summary.
The table includes the typed registry matrix, shared test matrix, catalogue profile matrices, retained workflow jobs, and staging Brev execution.

Each execution row declares three coverage fields:

- `agentRuntime` names the agent runtime that the execution asserts. Use `none` when the execution does not start an agent. Use `unresolved` only with an `unresolvedReason`.
- `observableOutcome` names the behavior that produces the evidence. Catalogue targets use their outcome-oriented `displayName` as this value.
- `environmentOrInferenceEndpoint` names the host boundary or inference endpoint that distinguishes the evidence.

Typed registry tests derive each human-readable execution title as
`<observableOutcome> [<agentRuntime>; <environmentOrInferenceEndpoint>]`.
Typed registry tests prefix that title with the stable target ID. Workflows use
the ID prefix for selection, while the semantic tuple makes the test purpose and
evidence boundary visible in Vitest and GitHub Actions.

Keep coverage metadata with the execution owner:

- Catalogue targets declare it in `tools/e2e/target-catalogue.mts`.
- Executable typed targets declare it in `test/e2e/registry/definitions/baseline.ts`.
- Shared credential-free tests declare it in `tools/e2e/credential-free-tests.mts`.
- Retained workflow jobs and staging Brev declare it in `.github/workflows/e2e.yaml`.

Single workflow jobs use the `E2E_AGENT_RUNTIME`, `E2E_OBSERVABLE_OUTCOME`,
`E2E_ENVIRONMENT_OR_INFERENCE_ENDPOINT`, and optional `E2E_UNRESOLVED_REASON`
environment entries. Matrix jobs put variant-specific values in the corresponding
snake-case include entries and use `coverage_variant` when one job contributes
multiple rows. `tools/e2e/workflow-plan.mts` composes and validates these sources.
Do not add a separate hand-maintained execution list.

The optional `native_hermes_gpu_diagnostic` workflow input selects only the existing native Hermes GPU scenario.
It requires `jobs=hermes-gpu-startup` and empty `targets`. It defaults to false.
Use it to diagnose native startup without running the retired-control rejection cases.
It qualifies only native GPU startup. The fallback and compatibility-only matrix identities now verify rejection of retired GPU controls. They no longer prove a successful compatibility container replacement.

Native GPU startup also sends a request through the running Hermes API and requires the fixture's
reply plus a new authenticated request for the configured model. The separate direct request checks
the sandbox credential boundary; it does not establish that Hermes loaded its inference route.
Record the selection in the dispatch grant and preserve it for base replay.
Native diagnostics use a separate concurrency group from full qualification.
The run’s E2E Execution Plan summary identifies native-only scope and the two unqualified scenarios.
Pinned PR-candidate diagnostics retain the existing reporting restriction and do not post a PR comment.

The typed registry contains executable matrix cells only. Each cell must name
executable platform, install, runtime, and onboarding routes plus resolved
coverage metadata. A declared lifecycle route must also be executable. Registry
construction rejects invalid cells. Selecting a removed or unknown target ID
fails and lists the available IDs. Proposed platform, agent, or runtime
combinations stay in their owned planning issue until fixtures and execution
ownership exist. Explicit-only workflow rows keep their coverage dimensions but
do not join the default release matrix.

The report also groups repeated observable outcomes. Those rows are retained only when agent runtime or environment provides distinct evidence. Validation rejects two rows with the same three coverage dimensions.

## Full E2E inference availability

`live/full-e2e.test.ts` owns the live sandbox arithmetic probe.
Source installs use the recorded custom native endpoint when present, or retain the legacy fixture route.
The Brev Launchable uses the native NVIDIA endpoint. Native routes use supervisor-issued credential handles.
The test verifies the native provider attachment
on the declared gateway and retains that route across its temporary native model edit.
The live boundary proves attachment, credential resolution, and a real inference response.
The support tests own route selection, command encoding, credential rejection, and model-edit configuration.
The deterministic public-key format precondition lives in `fixtures/hosted-inference.ts`;
`support/public-nvidia-switch-provider.test.ts` retains its acceptance and rejection cases.
The probe requires a successful response containing the expected answer.
`live/full-e2e-inference-probe.ts` owns parsing and retry behavior;
`support/full-e2e-inference-probe.test.ts` verifies that behavior.
The stateless request has no tools or conversation persistence, so repeating it
has no application mutation. It may consume another inference request.

The probe retries once after five seconds when curl exits 22 with empty
stdout and exactly reports HTTP 429, 500, 502, 503, or 504. It also retries
when curl exits 28 with empty stdout and reports a timeout with zero response
bytes. Neither result identifies whether the gateway or upstream caused the
failure. Every request has its own command artifact and a 90-second curl limit.
Each reply-budget attempt logs bounded availability evidence, including recovery
or exhaustion,
before writing its artifact. The aggregate log survives an artifact-write failure
and is retained after Brev cleanup; the artifact exists only when its write succeeds.
The existing two reply budgets permit at most four requests in total.
Persistent retriable HTTP responses, zero-response timeouts, other HTTP errors,
ambiguous transport failures, and unknown errors fail.
The existing response validation and answer assertion remain unchanged.

## Launch-readiness locked-image acceptance

Use the repository helper to test an existing OpenClaw sandbox without
rebuilding its locked image:

```bash
scripts/test-launch-readiness-lease.sh <openclaw-sandbox>
```

Run this helper on Linux after the sandbox's final durable home and state
volume is mounted and after final policy and network provisioning is complete.
The launch-readiness lease path that it validates is currently Linux-only.
The helper must run as the same numeric user that later runs `launch`, and that user must own the sandbox's NemoClaw state.
The host must provide that user a secure, independently writable OS runtime authority under `/run/user/<numeric-uid>`; do not redirect it with environment variables.
The host must provide the util-linux `script` command and GNU `timeout` command.

The helper rebuilds the candidate CLI, runs `connect --probe-only`, and then
runs two logical `launch` sessions during the same fixed lease. Each logical
session may retry once with a fresh run ID and input only when the OpenClaw
session store contains a structured transient provider-unavailability record
and cleanup succeeds. A managed `openai-completions` assistant record with empty
array content, `stopReason=error`, and string `errorCode=503` qualifies regardless
of provider error wording. Conflicting error classes and authentication or policy
diagnostics still prevent retry. Other eligible server codes require the known
`InternalServerError` or `ServiceUnavailableError` class.
Authentication, authorization, policy, malformed-response,
cleanup, and unknown failures stop the acceptance test without retrying.
Each successful real pseudo-terminal attempt sends two distinct messages and
`/exit`, then requires process exit status `0`. The OpenClaw session store must
append two nonempty `user` and `assistant` record pairs in one session. The helper
does not compare message content. Terminal output is a bounded failure diagnostic only.
Empty-message failures include the message index, role, and allowlisted provider
error metadata from JSONL or SQLite. Provider error text and unknown field values
are omitted. These diagnostics do not change failure classification or retries.
Failed launch attempts also retain the last turn-verifier exit status and fixed
cleanup stages: started, child reaped, and completed with cleanup status. Only the
existing final provider marker authorizes a retry after successful cleanup.
Baseline and PTY cleanup calls run independently so a fatal shell error in one
cannot skip the other. Failed calls retain their last 2 KiB of error output through
the fixture's normal redaction boundary, and any cleanup failure prevents retry.
The PTY cleanup wait checks the monitor socket inside the sandbox with a five-second deadline.
It rejects a persistent socket or an entry with invalid type, ownership, permissions, or link count without removing it.
The separate removal step still requires socket absence, an unchanged directory identity during removal, and no unknown entries.
The host launch harness uses a non-login Bash shell with its supplied environment.
It does not source user login or logout files. A failing logout file can disrupt Bash 5.1 exit-trap cleanup.
Deterministic unit tests separately prove selection of the complete preflight
and lease paths, stale-producer exclusion, the fixed time-unsafe quarantine,
refusal to recover when prior evidence cannot be durably fenced, and the named
performance stages.

## Inactive Windows MXC OpenClaw qualification

`windows-mxc-openclaw-process-container.test.ts` is an explicit local
qualification target for epic #8178. It exercises an operator-supplied native
Windows OpenShell package and a staged OpenClaw artifact through the OpenShell
`process_container` driver. It does not register MXC, call `wxc-exec.exe`
directly, or establish Windows support.
The generated driver configuration records the prototype configuration
qualified by this target: normal AppContainer mode,
`privateNetworkClientServer`, the host egress proxy, and an
operator-supplied supervisor relay. This configuration broadens the candidate
sandbox relative to the earlier less-privileged probe and is not a production
default.

The target requires a Windows x64 host that passes the minimum MXC candidate
check. It rejects a dirty NemoClaw checkout and requires exact expected
identities for that checkout, the original OpenShell distribution artifact,
the extracted OpenShell CLI, gateway, supervisor relay, separately rooted
`wxc-exec.exe`, complete OpenClaw artifact tree, Node.js, and OpenClaw
entrypoint. It observes these paths through the inactive native stable-file
boundary before sandbox mutation but does not mint the provider-owned authority
required to qualify or activate the distribution. The target also requires an
existing work root and records the operator's exact host-preparation declaration.
It observes whether the test process is elevated but does not change host ACLs or elevation.
Compute the canonical artifact-tree digest after staging:

The OpenClaw artifact, share, and host-state directories must be fresh siblings
directly beneath the declared drive root. This matches the current package's
shallow-share requirement and the qualified workaround for MXC parent-path
traversal. The generated agent environment redirects `TEMP` and `TMP` into a
test-owned directory beneath the writable share; it does not expose the host
temporary directory to the sandbox. Host-only configuration remains outside
the sandbox share.

```powershell
npx tsx tools/e2e/windows-mxc-openclaw-artifact-tree.mts $env:NEMOCLAW_WINDOWS_MXC_OPENCLAW_ROOT
```

Set the following environment variables to paths or lowercase identity
values. Do not put credentials in them.

| Variable | Meaning |
| --- | --- |
| `E2E_ARTIFACT_DIR` | Existing directory outside the NemoClaw checkout for secret-free qualification receipts |
| `NEMOCLAW_E2E_EXPECTED_SHA` | Exact 40-character NemoClaw checkout revision |
| `NEMOCLAW_WINDOWS_MXC_OPENSHELL_DISTRIBUTION_ARTIFACT` | Original OpenShell distribution artifact path |
| `NEMOCLAW_WINDOWS_MXC_OPENSHELL_DISTRIBUTION_ROOT` | Root of the extracted OpenShell distribution |
| `NEMOCLAW_WINDOWS_MXC_OPENSHELL_DISTRIBUTION_SHA256` | Expected original OpenShell distribution artifact SHA-256 |
| `NEMOCLAW_WINDOWS_MXC_OPENSHELL_CLI` | Extracted `openshell.exe` path |
| `NEMOCLAW_WINDOWS_MXC_OPENSHELL_GATEWAY` | Extracted `openshell-gateway.exe` path |
| `NEMOCLAW_WINDOWS_MXC_OPENSHELL_RELAY` | Extracted `openshell-supervisor-relay.exe` path from the same package |
| `NEMOCLAW_WINDOWS_MXC_ROOT` | Root of the separately supplied MXC distribution |
| `NEMOCLAW_WINDOWS_MXC_WXC_EXEC` | `wxc-exec.exe` beneath the separate MXC root |
| `NEMOCLAW_WINDOWS_MXC_OPENSHELL_VERSION` | Exact OpenShell package version |
| `NEMOCLAW_WINDOWS_MXC_OPENSHELL_REVISION` | Exact 40-character OpenShell source revision |
| `NEMOCLAW_WINDOWS_MXC_OPENSHELL_CLI_SHA256` | Expected OpenShell CLI SHA-256 |
| `NEMOCLAW_WINDOWS_MXC_OPENSHELL_GATEWAY_SHA256` | Expected OpenShell gateway SHA-256 |
| `NEMOCLAW_WINDOWS_MXC_OPENSHELL_RELAY_SHA256` | Expected OpenShell supervisor relay SHA-256 |
| `NEMOCLAW_WINDOWS_MXC_WXC_EXEC_SHA256` | Expected `wxc-exec.exe` SHA-256 |
| `NEMOCLAW_WINDOWS_MXC_HOST_PREPARATION` | declaration `wxc-host-prep-prepare-system-drive`; the target records but does not perform or verify this persistent host mutation |
| `NEMOCLAW_WINDOWS_MXC_WORK_ROOT` | Existing Windows drive root for fresh, test-owned sibling share and host-state directories |
| `NEMOCLAW_WINDOWS_MXC_OPENCLAW_ROOT` | Staged native OpenClaw artifact root directly beneath the declared drive root |
| `NEMOCLAW_WINDOWS_MXC_NODE` | Node.js executable beneath the artifact root |
| `NEMOCLAW_WINDOWS_MXC_OPENCLAW_ENTRY` | OpenClaw entrypoint beneath the artifact root |
| `NEMOCLAW_WINDOWS_MXC_OPENCLAW_VERSION` | Expected OpenClaw version |
| `NEMOCLAW_WINDOWS_MXC_OPENCLAW_ARTIFACT_TREE_SHA256` | Expected canonical artifact-tree SHA-256 |
| `NEMOCLAW_WINDOWS_MXC_NODE_SHA256` | Expected Node.js SHA-256 |
| `NEMOCLAW_WINDOWS_MXC_OPENCLAW_ENTRY_SHA256` | Expected OpenClaw entrypoint SHA-256 |

The target creates a random OpenClaw gateway token for readiness, forwarding,
and chat checks. It passes that token through the MXC agent environment. Current OpenShell
`process_container` packaging can therefore expose its encoded configuration,
including the token, to privileged host process inspection while `wxc-exec.exe`
starts the sandbox. The token is never written to the receipt or supplied in
the OpenClaw command arguments, is not reused, and is useful only for the
temporary loopback OpenClaw gateway. The host client uses a temporary config
file that is deleted before a passing receipt is written. Cleanup attempts sandbox deletion, stops
the recorded OpenClaw process, clears the in-memory environment value, and
removes both test-owned run directories, including the MXC agent environment
file, runtime home, state, configuration, and gateway logs. A direct
process-tree termination is an emergency cleanup fallback only. The host-side
OpenShell processes receive an allowlist of Windows runtime variables rather
than the complete caller environment. Before using a termination fallback,
the host binds the process ID to the expected executable, command arguments,
and creation time. For OpenClaw, it also validates the probe-parent ancestry.
The host rejects a mismatched or reused PID. The fallback uses the
`taskkill.exe` beneath the validated Windows system root. If the OpenClaw
process, OpenShell forward, or OpenShell gateway needs that fallback, the qualification
fails. The delete retry and process-termination paths are failure containment,
not compatibility workarounds that permit a passing result; their presence does
not assume a specific upstream defect. Remove them only when failed or partial
OpenShell lifecycle operations can still guarantee teardown without host-side
cleanup.

Run only the explicit target:

```powershell
$env:NEMOCLAW_RUN_LIVE_E2E = "1"
$env:NEMOCLAW_RUN_WINDOWS_MXC_OPENCLAW_E2E = "1"
npx vitest run --project e2e-live test/e2e/live/windows-mxc-openclaw-process-container.test.ts
```

The target verifies OpenClaw startup and in-sandbox health, read-write and denied
filesystem behavior, an authenticated host-loopback forward, and one
provider-credential-free mock-backed agent turn that returns exactly `CHAT_OK`. It keeps
the forward active while deleting the sandbox and requires the listener,
forward process, sandbox registry entry, and recorded OpenClaw process to stop.
The target starts forwarding only after in-sandbox OpenClaw health, the
OpenClaw process identity, filesystem enforcement, and the sandbox registry
entry pass. After the owned host listener appears, the target makes at most 12
authenticated health observations at one-second intervals. It observes again
only while the owned forward process remains active and OpenClaw reports a
nonzero structured transport error with kind `closed`, code `1006`, and reason
`no close reason`. Authentication, authorization, policy, timeout,
malformed-output, forward-process exit, and all other failures stop the qualification. The
target writes a secret-free `windows-mxc-forward-health-readiness-<run-id>.json`
artifact with the bound, delay, sanitized attempt outcomes, and final result.
It does not inspect OpenShell terminal wording or repeat the forward mutation.
The complete create, forward, chat, and cleanup flow runs twice to detect stale
state. After preflight and local setup succeed, it
writes a secret-free receipt for either verdict and records whether sensitive
runtime artifacts were removed. Receipt schema version 4 retains the observed
gateway-configuration digest and also classifies startup
as not observed, spawn failed, exited before readiness, health timeout, or ready.
The ready outcome means that the in-sandbox health probe succeeded.
It does not mean that the qualification passed.
Use `verdict` and `startup.versionExitCode` to diagnose the result.
A nonzero version exit code produces a failed qualification.
It retains only bounded numeric child and version exit codes; it does not retain
child output, error text, command arguments, paths, or credentials. Cleanup
removes both test-owned run directories for every verdict because MXC can write
the temporary gateway token to its agent environment file. A failed run retains
the secret-free receipt and any secret-free forward-readiness artifact written
before the failure.
The host-preparation declaration is operator evidence, not an ACL attestation.
Gateway mTLS, governed egress policy enforcement, managed inference,
gateway-restart recovery, standard-user operation, and production activation
remain outside this target.

If a failed receipt has a non-null `cleanup.retainedSandboxName`, OpenShell did
not confirm removal of that sandbox. The retained process environment can
hold the temporary gateway token until sandbox deletion is confirmed. Inspect
the registry and delete only the recorded name:

```powershell
$receipt = Get-Content "C:\path\to\receipt.json" -Raw | ConvertFrom-Json
& $env:NEMOCLAW_WINDOWS_MXC_OPENSHELL_CLI sandbox list -o json
& $env:NEMOCLAW_WINDOWS_MXC_OPENSHELL_CLI sandbox delete $receipt.cleanup.retainedSandboxName
```

The retired `hermes-dashboard` selector remains a compatibility alias for
`hermes-e2e` in both selector inputs. Reports use the canonical
`hermes-e2e` name. That lane always enables dashboard coverage while preserving
the manually selected `mock`, `internal-nvidia`, or `public-nvidia` inference
mode.

That existing lane also owns Hermes interface export evidence for #11433. It onboards with public
dashboard port 19000 through both port aliases, internal port 19120, browser TUI enabled and API
port 8643. Both CLI names must export the same validated interface values. Existing host dashboard
and API probes verify the public endpoints; the export fixture separately checks the deployed
dashboard process's internal port and TUI flag, then probes that internal listener. Process evidence
contains only the numeric port and TUI boolean. The fixture retains identity-drift rejection,
registry restoration and export-file cleanup. The `security-posture-hermes` lane retains canonical
disabled/default interface coverage. This extends one existing behavior dimension and adds no target.

The `hermes-inference-switch` lane also verifies native Hermes configuration
ownership. The gateway, dashboard, CLI, and TUI share `/sandbox/.hermes`; the
switch test proves the dashboard reports the new model without creating the
retired `profiles/dashboard-home/config.yaml` shadow copy. The OpenShell route
registry remains the durable routing and credential-custody record, while the
completed onboarding session remains unchanged as historical onboarding
evidence. Deterministic startup and action tests own the corresponding launch
environment and session non-rewrite checks.

The local baseline uses an authenticated fixture on port 11434.
Real Hermes gateway requests must reach that endpoint with the selected model at startup and after a model-only switch.
The `double-onboard-hermes` lane requires sibling denial and an authenticated request from the owning sandbox.
OpenClaw retains its existing shared-route scenario.
Deterministic startup and action tests own reference rotation, schema validation, guarded writes, and failure compensation.

Seven redundant Hermes switch assertions are removed: four model-field projections and the obsolete `models` map belong to configuration tests; two hash-tool success strings duplicate checked exit statuses.
The live dashboard, API, CLI, hash exit status, file permissions, and credential isolation checks remain.
Double-onboard retains one registry observation after both read-only stale commands because neither command can recreate registration.
Managed-image cleanup retains the polling predicate that requires successful inventories and absence from both OpenShell and the container runtime; repeated post-poll checks add no evidence.
The managed-image Hermes turns additionally require a fresh authenticated completion for the selected model from the responder on port 8000.
OpenClaw and Deep Agents Code retain their current main qualification scenarios.

The native switch restarts the gateway to refresh provider credentials. The live lane requires
successful probes that each identify one gateway PID before comparing its lifecycle.
Support tests reject failed, empty, and ambiguous PID probes.

The Hermes Slack lane accepts only correctly scoped OpenShell resolver
placeholders for both Slack assignments in `.env` and for the API egress probes.
The saved assignments must each match the currently injected generation.
Support tests execute the file probe against absent, current, raw, stale, duplicate, mismatched,
and malformed values. The live lane retains startup, policy, raw credential
scans, both Slack API calls, and resource cleanup as required evidence.

## Native plugin and package lifecycle

Issue #11766 retired the dedicated `openclaw-plugin-runtime-exdev` workflow job
and its custom-image prebuild/recreation fixtures. That removes one default E2E
job and the image-ownership contract it existed to verify.

The standard `full-e2e` target now owns native OpenClaw installation,
invocation, update command access, local-source replacement, self-update dry
run, restart survival, credential non-exposure, and removal in one sandbox.
After replacing plugin v1 with v2, it restarts through the native gateway
command and invokes the updated tool through the running gateway. A separate
CLI inspection cannot prove that the gateway discarded its cached plugin code.
Each fixture version registers a distinct, no-argument local tool. A normal
agent turn exercises admission and execution; metadata-only audit records must
pair a successful completion with a start for the same run, tool, and call.
This avoids assertions on weather fields, tool arguments, or reply wording.
The audit read polls at most five times, one second apart, for asynchronous
persistence; it never repeats the agent turn. Existing admin approval grants
access to the audit command. Execution of each version's distinct tool proves
installation and replacement; JSON plugin inventory proves removal. Those
postconditions replace redundant install and uninstall exit checks. The same
checks run for source installs and baked Launchables.
`rebuild-openclaw` proves a user-installed native plugin survives rebuild with
no NemoClaw ownership metadata. On the pinned Docker runtime, it kills the exact test-owned
container and observes `Error`. A different container must restore the workspace and native plugin,
and the OpenClaw health endpoint must become ready. It also stops the source through OpenShell,
verifies the same source is `Stopped` with its Docker container stopped, and repeats recovery.
The CLI observer's deterministic tests own the `Stopped` to `not_ready` mapping.
The identity-fenced disruption helper is shared with the MCP target; native readiness and MCP
networking remain separate contracts. The retained receipt
identifies whether native readiness or provider-backed MCP was proved; neither substitutes for the
other. The original healthy-source checks and all MCP assertions remain in place. `rebuild-hermes` proves native user-plugin and
lazy-package state survive rebuild. Managed-image activation exercises native
OpenClaw and Hermes discovery before and after gateway restart. Deterministic
state-restore tests prove complete native directories are archived without
image-plugin exclusions.

Before rebuilding the stopped OpenClaw source, the same target stops Docker and confirms that
`docker info` fails. It then requires `nemoclaw uninstall --yes` to fail with the Docker-unavailable
container-cleanup diagnostic while the sandbox remains registered. The target restores Docker and
verifies `docker info` before rebuilding; cleanup repeats restoration before deleting the sandbox
if the proof fails. The existing stopped-source proof supplies the registered `Error` state;
the target does not kill and observe a second source. The removed rebuild completion-text check
repeated the exit and restored-state checks. The removed fixture-write and restored-marker exit
checks are covered by the retained exact restored marker, configuration, and loaded-plugin proof.

On Docker and rootless Podman, managed-image activation also adopts the
published OpenClaw and Hermes digests through `--from-image`. It confirms
OpenShell readiness, the durable external-image receipt, identity-drift
rejection before replacement, rebuild from the recorded digest, NemoClaw
destruction, and shared image retention. If the rebuild fails or times out, the
target attempts to capture bounded, redacted lifecycle diagnostics before cleanup.

Hermes images with the startup-completion helper wait up to 10 seconds for the non-root supervisor before configuration integrity inspection.
The supervisor publishes completion after gateway startup, auxiliary startup, and Tirith finalization.
The receipt binds the supervisor and gateway process generations; inspection rechecks it afterward.
An unsafe receipt, missing completion at the deadline, or a changed process generation fails verification.
All existing topology, ownership, permission, and metadata checks, including `st_ctime_ns`, remain required.
Integrity failures are not retried.
The receipt schedules inspection; it grants no security authority and does not prove that all native writers have stopped.
Retained images without the helper and root-separated startup retain their existing integrity contracts.

The same Docker and rootless Podman jobs run a separate legacy-volume refusal
case before agent activation. It creates a disposable owned volume without
OpenShell attachment approval. The production preflight must reject that volume.
The test then reads the original marker, ownership, mode, and symlink to verify
that they remain unchanged. Cleanup removes only the fixture volume and helpers.
This case needs no inference service, gateway, GPU, or sudo.

The maintainer decision for #12603 removes automatic copying of legacy volumes.
The live copy-failure, copy-retry, destination-selection, and migrated-state
attachment checks are therefore removed. Legacy data preservation remains covered
by the refusal case. Fresh-volume activation, agent turns, lifecycle, security
refusal, and cleanup remain covered by the activation case.

These earlier removals retain their existing evidence owners:

| Removed live check | Retained evidence owner |
| --- | --- |
| Four checks repeated after cleanup polling | The same poll's terminal errors and two-inventory absence condition; negative cases in `support/managed-image-activation-diagnostics.test.ts` |
| Separate architecture non-null assertion | Per-contract platform parsing still rejects mismatches; architecture cases in `src/lib/onboard/sandbox-workload-preparation.test.ts` |
| Catalog cohort and extra-key fixture guards | Production catalog validation and positive/negative source tests in `sandbox-workload-preparation.test.ts`; live per-agent digest selection remains |
| Engine `info` exit assertion | Keep the diagnostic artifact; real onboarding, lifecycle and engine inventory operations establish availability |
| Constant managed-receipt `shared` field | Receipt construction in `src/lib/onboard/managed-workload/onboard-orchestration.test.ts`; live digest and provenance checks remain |

## Device-auth health classification

Issue #11946 retired the standalone `device-auth-health` target. The target
repeated these retained contracts:

| Removed assertion | Retained owner |
|---|---|
| Install, onboard, list, status, and sandbox inference succeed. | `full-e2e` |
| An authenticated compatible endpoint receives the sandbox request. | `openclaw-inference-switch` |
| Gateway, dashboard, and inference HTTP 401 responses remain reachable. | `src/lib/verify-deployment.test.ts` and `src/lib/verify-deployment-agent.test.ts` |
| Status keeps a reachable authenticated route online. | `test/cli/sandbox-status-json.test.ts` |
| A real dashboard remains exposed through its supported host forward. | `dashboard-remote-bind` |

The deleted helper tests covered only the retired target's command environment,
retry loop, and cleanup calls. They did not own a product behavior.

## Cloud inference consolidation

Issue #11946 also retired the standalone `cloud-inference` target. The target's
supported outcomes now have these owners:

| Removed assertion | Retained owner |
|---|---|
| Install, PATH setup, list, status, hosted inference, and sandbox inference succeed. | `full-e2e` |
| Fresh managed sandbox state contains no `auth-profiles.json` or secret-shaped credential values. | `full-e2e` and `test/e2e/support/sandbox-credential-boundary.test.ts` |
| Repository skills contain valid frontmatter and content. | `test/repository/repo-skills-validation.test.ts` |
| `/sandbox/.openclaw` and `openclaw.json` have the required image layout. | `test/e2e-runtime/managed-image-openclaw-security.test.ts` |

The fresh-sandbox check starts without user-managed profiles. Existing-state cleanup preserves
unrelated profiles, as covered by `test/agents/openclaw/runtime/auth-profile-boundary.test.ts`.
That component fixture also observes which profiles reach Doctor in root and non-root startup.
`full-e2e` exercises native Doctor lint and agent turns.

The optional `/sandbox/.openclaw/skills` directory had no pass or fail state.
The deleted provider retry classifier and sandbox-layout wrapper served only the
retired target.

## OpenShell development artifact retention

The `openshell-dev-artifact` job resolves the public OpenShell `dev` release
once for each selected `mcp-bridge-dev` run. It records the source commit and
the GitHub asset ID, source URL, size, and SHA-256 digest for every required
Linux x64 archive and checksum file. It rejects release drift during download,
then uploads the verified bytes under a content-addressed name with the shared
14-day E2E retention policy.

`mcp-bridge-dev` is an explicit-only compatibility lane. Empty-selector full-suite
dispatches test the candidate's reviewed stable OpenShell release and do not
select the development runtime.

The OpenClaw, Hermes, and LangChain Deep Agents Code shards restore and verify that same artifact with the trusted workflow revision.
The `actions/setup-node` step selects Node.js 24.22.1 and disables automatic package manager caching before candidate checkout.
The trusted workflow installs the exact reviewed npm 12 archive before it installs planner dependencies.
An argument- and asset-allowlisted `gh` shim presents only the retained files to the unchanged trusted `scripts/install-openshell.sh` path.
A separate `curl` shim blocks network fallback.
The installer still checks the release checksums and archive structure before installation.
Each product shard revokes Docker credentials, then installs OpenShell before candidate dependency preparation begins.
Dependency preparation can read candidate project configuration and is the first candidate-controlled execution boundary.
The candidate CLI artifact restore runs after dependency preparation.
This ordering protects the bytes consumed by the trusted installer before candidate-controlled execution starts.
It does not make the installed OpenShell files immutable after dependency preparation starts on the same runner.
Subsequent product steps operate in candidate-controlled state.
A missing, replaced, or corrupt upstream asset fails the resolver as an infrastructure failure.
The job error reports the failed identifier and source URL, and `resolution.json` records them when the artifact directory remains writable.
The three product shards do not start in that case, so the run cannot report a product failure before reaching product assertions.

## Larger-runner routing

The larger-runner experiment is inactive while the configuration variable
`E2E_LARGER_RUNNER_LABEL` is unset. In that state, every eligible lane continues
to use `ubuntu-latest`. The trusted `generate-matrix` job builds one runner map
before checking out test code, and it consumes the variable only when the
workflow repository is `NVIDIA/NemoClaw`, the ref is `refs/heads/main`, and
no alternate checkout SHA is requested. Manual PR E2E dispatches therefore remain on
standard runners even though they use the trusted workflow definition from `main`.

Manual PR E2E dispatches and direct push or manual `main` runs use a
bounded swap fallback for eligible hosted Hermes image-building lanes. The
fallback does not change runner routing. The trusted workflow provisions the
fallback as the first job step, before checking out or executing the selected
revision. Manual PR E2E requires a maintainer-supplied lowercase 40-character
checkout SHA plus matching trusted workflow and dispatch revisions. Direct-main
mode rejects alternate checkout and workflow revisions and requires the
workflow source to match the run revision. Both modes require an ephemeral
GitHub-hosted Linux x64 runner. Candidate code cannot supply the program or
arguments passed to `sudo`.

The trusted step requires at least 32 GiB (34,359,738,368 bytes) of usable swap.
It reuses active swap that meets this requirement.
Otherwise, it preserves at least 16 GiB of available disk capacity under
`/mnt`, creates a root-owned mode-`0700` directory, and creates an exclusive
randomized mode-`0600` file.
The file allocation is 32 GiB plus 4,096 bytes (34,359,742,464 bytes).
The additional 4,096 bytes keep the usable swap capacity at or above 32 GiB
after formatting.
Setup failure stops before candidate checkout and removes partial state only
after proving the file inactive or successfully disabling it.
After `swapon` succeeds, the trusted step makes up to five activation
observations, one second apart.
If visibility remains stale, cleanup treats the file as active.
Cleanup removes it only after `swapoff` succeeds.
Successful state is discarded with the ephemeral runner.

The fallback covers agent-turn latency and Hermes inference switch,
the Hermes stable MCP shard, the Hermes common-egress and channel
stop/start shards, the dashboard-bearing `hermes-e2e` lane, `hermes-discord`,
and Hermes security-posture tests. Rebuild lanes with workflow-managed swap,
dedicated-runner lanes, `mcp-bridge-dev`, and non-Hermes shards do not use it.
Candidate-authored workflow definitions and fork-owned runs cannot reach it.

The fallback exists because the alternate-checkout trust boundary deliberately
keeps PR-authored code from selecting the administrator-managed larger-runner
label; changing the PR checkout cannot safely grant itself that capacity.
Remove the fallback only after trusted `main` and manual PR E2E runs use
ephemeral GitHub-hosted runners with at least 32 GB RAM without weakening the
source guards, and five consecutive runs of every protected lane complete
without runner loss while runner-pressure telemetry reports less than 1 GiB of
swap used.

The eligible set is limited to the measured or repeatedly interrupted heavy
lanes:

- `common-egress-agent`;
- `hermes-e2e`, including dashboard coverage, and `hermes-discord`;
- the native NVIDIA `hermes-inference-switch` mode;
- the Hermes shards of `security-posture` and `channels-stop-start`;
- the `hermes` and `deepagents` shards of `mcp-bridge`.

The OpenClaw shards of the matrix jobs, the `openclaw` MCP shard,
`mcp-bridge-dev`, and `openshell-credential-generation-window` remain on
`ubuntu-latest`; unrelated jobs retain their existing runner assignments.
The credential-generation window runs as an independent fresh-runner job in
parallel with the stable MCP agent matrix. Empty-selector dispatches and
explicit `mcp-bridge` selections run both jobs, while the credential-window job
keeps its own release provenance, secret scan, and artifact.
Both jobs receive the supervisor image digest and binary provenance for the
candidate's reviewed OpenShell release from the trusted candidate resolver.
The provenance identifies the source revision and the CLI, gateway, and standalone
sandbox binary hashes. Missing or unreviewed runtime evidence stops the jobs.
Candidate approval and installer source validation still apply; selecting a
reviewed release does not establish a live test result.
Before setting the variable, an organization owner must:

1. Create a GitHub-hosted Ubuntu x64 larger runner with 8 vCPU, 32 GB RAM, and
   300 GB SSD in a dedicated runner group.
2. Set the group maximum concurrency to 4 and restrict repository access to
   `NVIDIA/NemoClaw` and workflow access to
   `NVIDIA/NemoClaw/.github/workflows/e2e.yaml@refs/heads/main`.
3. Record at least five standard-runner samples for each eligible lane,
   including queue time, execution time, peak CPU, memory and disk use,
   infrastructure failures, and estimated cost.
4. Copy the larger runner's workflow label into the repository variable, then
   repeat the same measurements for at least five representative executions
   per migrated lane.

Clearing `E2E_LARGER_RUNNER_LABEL` is the rollback. It sends the eligible lanes
back to `ubuntu-latest` without changing selectors, test setup, or test
semantics. Do not replace this experiment with a persistent self-hosted runner;
that requires a separate decision.

## Push operations

The consolidated workflow keeps its operational reporting in the same job
graph as the live targets:

- GitHub Actions run history is the authoritative record for push and
  manual E2E results.
- `E2E / Main Retry Evidence` publishes an advisory same-commit reliability table for
  trusted pushes to `main` and explicit manual qualification runs. It keeps
  first-pass success, pass-after-retry, exhausted retries, and pass/fail flips
  distinct,
  and never treats retry records or runner-pressure classifications as proof
  that a manual run reached a terminal result. Manual identity comes from the
  run-bound dispatch receipt; its terminal result additionally requires at
  least one canonical `nemoclaw-e2e-evidence-v1` manifest bound to the same run,
  attempt, candidate SHA, trusted workflow repository, workflow SHA, and job
  status. Outcomes from trusted pushes to `main` instead require the canonical
  retry-controller artifact. Missing or malformed identity/outcome evidence
  leaves a run unclassified. Retry and runner-pressure files contribute only
  allowlisted failure classes: their complete, missing, or malformed state is
  reported separately, so malformed classification data cannot erase an
  otherwise authenticated outcome. Both evidence-state counts appear in the
  grouped JSON and Markdown table. The table never changes a required check,
  release conclusion, or rerun decision.
- The `report-same-commit-reliability` job appends the Markdown table to its
  GitHub Actions job summary and uploads the bounded, allowlisted
  `same-commit-reliability.json` and `same-commit-reliability.md` files as
  `same-commit-reliability-<source-run-id>-<attempt>` with 14-day retention.
  Artifact ZIP entries are structurally validated before an allowlisted file is
  read: ambiguous relative paths, links, encryption, split/ZIP64 archives,
  duplicate names, unsupported compression, inconsistent headers, excess
  entries, oversized contents, and CRC mismatches are rejected.
- Automated issue routing and the workflow's `issues: write` capability are
  retired. Any future issue escalation should use a separately reviewed
  exceptional threshold, such as the same lane failing twice consecutively or
  remaining broken for 24 hours, rather than posting on every failed schedule.
- `scorecard` writes the push/manual result summary and posts it to the
  daily or full-run Slack route. The summary:
  - separates queue time from execution time for the ten jobs with the longest
    combined duration;
  - reports the runner class as `standard`, `larger`, or `unknown` without
    exposing runner labels;
  - adds this run's semantic phase runtime table;
  - compares each of the ten slowest current tests with up to ten prior
    completed push runs; and
  - compares the trusted cloud-onboard timing summary with the latest
    prior-release `e2e.yaml` run.
- The push comparison reads only validated `e2e-runtime-summary.json`
  artifacts retained for 14 days. Manual runs can display the comparison but
  never enter its baseline. The table reports the current outcome, prior median
  and p95, prior pass/fail/skip counts and rates, the failure streak including
  the current run, and the most common failed phase across the compared runs.
  It marks a total or phase regression only when the current duration exceeds
  the prior median by both at least 20% and at least 30 seconds.
- A separate flake watch shows at most five current tests that both passed and
  failed across the current run and up to ten prior completed push runs.
  It ranks them by pass/fail flips and then failure count. It reports
  pass/fail/skip counts, failure rate, pass/fail flips, current failure streak,
  and the most common failed phase. The failure-rate denominator and
  pass/fail-flip count exclude skips.

- Selective dispatches remain silent unless they run on `main` with
  `post_to_slack=true`, which uses the preview Slack route. Branch-dispatched
  runs never receive Slack webhook secrets.

### Weekly unit-test gap review

Treat every automatic `main` E2E failure as a test-gap review input. Generate a
report for the preceding 168 hours with GitHub CLI authentication already
configured:

```bash
evidence_dir="$(mktemp -d)"
chmod 700 "$evidence_dir"
npm run e2e:unit-gaps -- \
  --days 7 \
  --cache-dir "$evidence_dir/cache" \
  --output "$evidence_dir/unit-test-gaps.md" \
  --json-output "$evidence_dir/unit-test-gaps.json"
```

The command reads push runs from `e2e.yaml` and `portable-profile-e2e.yaml` on
`main`. Online collection requires `--cache-dir`. The command creates the cache
directory with mode `0700` and writes normalized job-and-signature JSON files
with mode `0600`. Each cache entry binds sanitized evidence to one GitHub run ID
and attempt. A later seven-day run with the same cache directory reuses matching
entries. Each invocation reads logs for at most 50 uncached failed runs. When
more failed runs remain, the command saves normalized job names and sanitized
signatures for that batch. The command then exits nonzero. Rerun the command
with the same cache directory. Repeat until the command completes; each rerun
reuses prior batches and collects the next one. The command reports cache hits
and planned failed-log reads.

The command extracts signatures in memory and does not retain raw GitHub logs.
It applies the shared full secret redactor and removes volatile identifiers,
paths, URLs, sandbox names, and durations from each selected cause candidate.
Treat the cache and reports as credential-bearing until a human reviews them;
redaction reduces exposure but does not prove that a file is credential-free.

The command stops on GitHub authentication, authorization, and rate-limit
failures. It exits nonzero when a selected run is unfinished or failed-run
evidence is unavailable. Do not accept a partial report as the weekly ledger.
Every GitHub read names `NVIDIA/NemoClaw`, so a fork or different checkout remote
cannot substitute another repository's run data.
The command also stops when a workflow reaches the 1,000-run collection limit.
Narrow the selected range and retry so the report cannot omit older runs silently.

Review one row per cause candidate instead of one row per failed job. Confirm
the selected candidate against the first causal line and identify the owning
component before changing code. Then apply the row's test action:

- For a deterministic product failure, add a unit or package-contract
  regression test that fails for the observed behavior before changing the
  product code.
- For a harness failure, add an `e2e-support` test for the decision, cleanup
  path, or diagnostic.
- For an external failure, test NemoClaw's retry and diagnostic response with
  fault injection. Do not reproduce the provider, registry, network, or runner
  outage in a unit test.
- For a row that needs triage, name the missing contract only after confirming
  the cause from the linked run.

The Markdown and JSON reports start each row with review status `open` and no
regression test. During review, record the test file and complete test title in
the row and change the status only after the test fails without the fix and
passes with it. A cause candidate is complete when that test evidence and a
later passing run of the linked E2E target are both recorded. Delete the
evidence directory after publishing only the reviewed, credential-free
conclusions in the owning issue or pull request. Remove the named directory and
confirm its absence:

```bash
rm -rf -- "$evidence_dir"
test ! -e "$evidence_dir"
```

A manual run with `jobs=staging-brev-launchable` runs only `Exact staging Brev Launchable`.
Push runs do not select this job.

A manual trusted-`main` run with
`jobs=staging-brev-launchable-identity` and an empty `targets` selector runs
only `Exact staging Brev Launchable identity`. It builds the candidate
image, deploys the standing Launchable, waits for workspace and SSH readiness,
checks the concrete boot image and baked runtime identity, and confirms two
consecutive absent workspace observations during cleanup. A passing run uploads
`lane.log`, `launchable-identity.json`, and `cleanup.json`. A failed run uploads
the bounded evidence produced before failure only when preparation created the
evidence directory; a preparation failure produces no lane artifact. After
workspace preparation, `cleanup.json` records the final cleanup result. The
identity receipt records onboarding, inference, and full E2E as `not-run`.

The identity job runs on `ubuntu-latest`. GitHub assigns a fresh hosted-runner VM
to the job and decommissions the VM after the job finishes. `BREV_API_KEY` and
`BREV_ORG_ID` are environment values only in the preparation step. `brev login`
writes the raw API key and organization identifier to the runner account's
`$HOME/.brev/credentials.json` inside an owner-only `.brev` directory. Later
trusted Brev steps read that file through workspace cleanup.

A successful `brev refresh` writes the Brev user SSH private key to
`$HOME/.brev/brev.pem`, generated host entries to `$HOME/.brev/ssh_config`, and
an include directive to `$HOME/.ssh/config`. Brev and OpenSSH use this runner
account home so the SSH readiness check can read the host entry. The workflow
removes the API credential file and verifies its absence before artifact upload.
The SSH private key and configuration remain on the hosted-runner VM until
GitHub decommissions it.

The image dispatch token is available as `GH_TOKEN` only to the identity
validation step on the GitHub-hosted runner. Ending that step removes its
process access. Removing the local Brev API credential file and ending the
token-bearing step do not revoke the issuer-side credentials. They remain valid
until they expire or an administrator revokes them. The job does not check out
candidate code on the hosted runner. It does not send `BREV_API_KEY`,
`BREV_ORG_ID`, `GH_TOKEN`, or the Brev user SSH private key to the Launchable
workspace, and it does not receive an inference credential.
After the identity validation step, a reserved cleanup step rechecks only the
workflow-owned workspace name. The job is absent from push, default, full, and
release-required selections.

A manual run with `include_staging_brev_launchable=true` and empty `jobs` and
`targets` selectors runs the default workflow E2E selection plus `staging
Brev Launchable`. The workflow names this selection `E2E full <branch>` (`main` or `v0`), with the
correlation ID when one was supplied, so maintainers can find the newest full
manual run without scanning every run's jobs.

Each full or focused Launchable dispatch uses `github.run_id` in its workflow concurrency identity,
so another dispatch cannot supersede it while it waits. The trusted `main`
workflow dispatch verifies that the dispatching and rerunning actors have
repository `maintain` or `admin` permission before the Launchable path's source
checkout. That automatic role check authorizes `staging-brev-launchable` and
`staging-brev-launchable-identity`; neither job uses GitHub environment
approval.

Both Launchable jobs and `.github/workflows/staging-launchable-full.yaml` share the
`staging-brev-launchable-cpu` concurrency group with `queue: max` and `cancel-in-progress: false`.
One job or workflow runs at a time, and up to 100 pending entries wait without replacing each other.
GitHub cancels new entries when the queue is full. Entries run in the order they enter the group;
that order can differ from workflow dispatch order.

For a full manual run dispatched against `main` or `v0`, `Release qualification` waits
for every E2E job that does not require a separate opt-in, including `Exact staging Brev Launchable`. The strict aggregate reports whether that full run
passed; it does not authorize or reject a tag. For a release decision, report
the newest identifiable full run, its timestamps, tested commit SHA, workflow
result, `Release qualification` result, and every job that did not succeed.
Compare the tested SHA with the release candidate, but do not require a match or
apply a staleness threshold. The maintainer can proceed with the reported status,
rerun focused jobs, or request another full run.
The release-tag skill records only the general E2E decision and any reason for
proceeding with exceptional status in the signed release brief.

Separately, every release candidate requires a successful candidate `Exact staging Brev Launchable` job. That evidence can come from a Launchable-only or
full run and cannot be waived by the maintainer's general E2E decision. The job
builds the candidate image, deploys the standing Launchable, verifies the
booted image and baked runtime, runs the preinstalled full E2E suite with
inference, and confirms workspace absence.

After preparation succeeds, the Launchable upload retains `lane.log` and each
phase artifact created before exit. A preparation failure can produce no
artifact. A later early failure can retain only `lane.log`. A successful job
contains `launchable-e2e.json`, `full-e2e.log`, and `cleanup.json`;
`cleanup.json` exists only after the job confirms workspace absence.
The preinstalled suite resolves its gateway name and port from the external
gateway declaration before registering cleanup. It removes its first sandbox
with `--no-cleanup-gateway`, confirms the exact platform registration remains,
and runs fresh same-agent onboarding plus inference through that retained
registration. Final cleanup preserves the external registration and service.
Source-install runs retain their test-owned gateway cleanup.
The Launchable controller enables `NEMOCLAW_E2E_COMMAND_EVIDENCE=1` to retain
completed command records in `full-e2e.log`. Each `NEMOCLAW_E2E_COMMAND` JSON
line contains redacted argv, UTC start and finish timestamps, duration, exit
status, signal, and timeout state. Spawn failures also emit a record. Commands
that explicitly disable artifact persistence emit none. Output bodies remain
in guest artifacts; this stream does not export them. Oversized command argv
is omitted with `commandOmitted: "size-limit"`. Abrupt guest or transport loss
can leave no completion record for an active command. Older baked suites may
emit no records; the controller reports that absence rather than inferring
command times from phase reports.
The preinstalled suite does not run the source-install cold-onboarding budget
and does not declare that budget as tested coverage.
When the preinstalled full E2E fails after SSH succeeds, the job attempts to
append bounded, redacted host state and fixed lifecycle classifications to
`lane.log` before cleanup. On the host, the SSH command reads the system journal
and returns only fixed PID 1 lifecycle and OpenShell gateway bind
classifications. Raw journal messages and credential values do not reach the
GitHub-hosted runner or `lane.log`. If a probe fails or the shared budget
expires, `lane.log` records that result and cleanup continues. The diagnostic
phase is read-only, uses one 30-second budget, and does not retry the failed E2E
or repair the workspace.
The listener diagnostic uses the baked suite's gateway resolver, including its
declaration path, loopback endpoint parsing, port checks, and conflict checks.
An unavailable resolver or rejected declaration leaves that probe failed;
it does not substitute port 8080 or prevent workspace cleanup.

### Hosted-Runner Recovery

`Automation / Recover Platform CI Runner` can request one full rerun for an eligible `CI / Platform Compatibility` push.
Recovery queues are separate for each source workflow and branch; newer runs on the same branch remain serialized.
It does not handle `E2E main`.
The complete non-passing job listing must contain only authenticated hosted-runner-loss evidence for the workflow's approved runner labels.
An ordinary assertion failure, mixed failure set, incomplete listing, custom or self-hosted label, changed evidence, or ambiguous pagination prevents recovery.

For eligible `E2E main` push runs, `E2E / Main Retry Evidence` records `passed-first-attempt`, `passed-after-retry`, `failed-no-retry`, or `ignored` without requesting a workflow rerun.
A failed job can represent a deterministic product assertion, authentication or authorization failure, policy denial, malformed input, ambiguous mutation, cleanup failure, or an external transient.
GitHub job conclusions do not distinguish those classes, so a broad failed-job rerun is not authorized evidence.
External operations use an explicit bounded retry policy at the operation level; new shared paths use the bounded operation helper.
Operation-level retry artifacts retain each attempt.
Hosted runner loss remains owned by `Automation / Recover Platform CI Runner`.
The observer ignores manual source runs and source runs superseded by a newer `main` push, checks out only trusted default-branch code, and receives no repository secrets.

The runner-allocation and internal-error failures handled by
`Automation / Recover Platform CI Runner` originate in GitHub Actions, outside
repository-controlled workflow code. The workflow contains these failures without claiming to repair
their source. Remove `.github/workflows/hosted-runner-recovery.yaml` and its
controller only after the platform-evidence workflow records 30 consecutive days
with no first-attempt failure accepted by the recovery classifier, or after that
workflow stops using GitHub-hosted runners. Each accepted `Automation / Recover Platform CI Runner`
request resets that observation window.

### Runner comparison telemetry

Trusted `main` runs without an alternate checkout SHA record runner-comparison
telemetry for 9 routed workflow lane identities / 11
concrete job executions.

- `agent-turn-latency`, spanning its sequential OpenClaw and Hermes setup
- `common-egress-agent` with the `openclaw-balanced-weather`,
  `openclaw-open-reference`, and `hermes-open-reference` shards
- `mcp-bridge` with the `hermes` shard
- `mcp-bridge` with the `deepagents` shard
- `channels-stop-start` with the `hermes` shard
- `hermes-discord`
- `hermes-e2e`, including dashboard coverage
- `hermes-inference-switch` with the `native-nvidia` mode
- `security-posture` with the `hermes` shard

The two extra instrumented executions come from the 3 `common-egress-agent`
scenario shards that enable runner comparison.
The Personal public-fetch shard runs without runner-comparison telemetry.
The OpenClaw matrix entries for `mcp-bridge`,
`channels-stop-start`, and `security-posture` are not instrumented.
The #7145 standard-versus-larger-runner cohort compares the same lane and
equivalent workload while varying the runner class. The newly instrumented
`agent-turn-latency` extends diagnostic coverage; this does not route it to a
larger runner.

Each execution writes one bounded, ordered v2 time series to the canonical
`runner-comparison.jsonl` ledger. It contains:

- an `initialize` endpoint after commit-bound artifact restoration; the rebuild
  jobs initialize after their fixed-capacity swap;
- a distinct `scenario-start` for every test handled by the execution;
- a `periodic` sample on an approximately 60-second fixed cadence;
- a `phase` sample before each semantic phase transition and when the final
  phase stops; and
- a `finalize` endpoint from an `always()` step immediately before artifact
  checking and upload.

The progress pulse owns both stall reporting and periodic comparison sampling,
so it never creates a second timer. Phase samples that cross a periodic deadline
consume that slot, and delayed probes skip missed slots instead of producing a
catch-up burst. Each successful append also prints one bounded
`E2E_RUNNER_COMPARISON_SAMPLE` line in the job log.

The v2 ledger accepts at most 256 samples. Ordinary sampling stops once 255
records exist to reserve the last slot for `finalize`. A missing, historical-v1,
already-finalized, full, or invalid ledger permanently disables comparison
sampling for that test progress instance. If canonical sampling becomes unavailable,
the existing five-minute full snapshot becomes the best-effort fallback.
That full profile may run `ps`, `docker stats`, and `docker system df`
sequentially with a 15-second timeout each, or 45 seconds in the worst case;
canonical sampling suppresses this heavier collection while it remains active.
Other lanes stop canonical sampling without creating a second evidence stream.
Historical v1 ledgers and summaries remain readable, but a v1 ledger cannot be
extended or mixed with v2 samples.

Probe cost depends on the sample kind. `initialize` and `finalize` read only
kernel and filesystem sources and launch no child process. `periodic` adds one
one-second `ps` probe and does not call Docker. `scenario-start` and `phase`
samples add the same bounded process probe plus two-second `docker stats` and
`docker system df` probes. The emitted schema contains only numeric fields,
fixed process classes (`docker-buildkit`, `openshell`, or `other`), and fixed
sample metadata, including the explicit target and shard labels. It never
records process or container names, command lines, child output, or arbitrary
environment and secret values. Docker memory evidence is reduced to the largest
retained container value; maximum Docker CPU considers every row in the bounded
command output. When the globally largest process is in the Docker/BuildKit
class, the collector also reads that process's `VmRSS`, `RssAnon`, `RssFile`,
`RssShmem`, and optional `VmSwap` values from procfs. PID and process
identity remain private to the collector, and the breakdown is `null` if the
process exits, its identity changes, procfs denies access, or the resident
components are incomplete or inconsistent. The outer `rssKb` is the `ps`
selection and ranking observation; `breakdown.vmRssKb` is the immediately
following procfs observation and may differ when a live process changes memory.

The finalizer validates the complete ledger before writing
`runner-comparison-summary.json`. The v2 summary reports the sampled window from
`initialize` until immediately before artifact scanning or upload. Initialization
follows artifact restoration and any required rebuild swap. For the Hermes
`security-posture` shard, the window includes OpenShell installation and
installer-backed NemoClaw setup, but not workspace preparation or artifact restoration.
The summary reports CPU average and busiest interval; one-minute load;
available, cached, reclaimable, swap, root-cgroup current/peak/limit, and
endpoint OOM-counter evidence; memory and I/O pressure; workspace bytes and
inodes; Docker image, container, and build-cache usage; largest container
memory and CPU; and the largest fixed process class by RSS. Extrema include the
semantic phase where they were observed when attribution is sound. CPU
intervals ending at a `scenario-start` remain unattributed because they can
span two tests, and extrema whose selected observation is `initialize` have a
`null` phase. OOM deltas are also `null` unless both endpoint counters are
available. Unsupported or unreadable measurements are `null`.

The largest-process summary carries the breakdown from the same sample that
provided the maximum total RSS; it does not combine per-component maxima from
different samples. Treat this as an approximate breakdown of one process's RSS,
not as a Docker/BuildKit process-tree working set: file-backed RSS can count
shared mappings in more than one process, and this evidence excludes host page
cache and sibling processes.

The root-cgroup peak is a lifetime counter that includes Docker siblings but
can also include host activity before the measured window. Compare it only
across runs with the same runner setup. Canonical v2 `memory.availableKb` comes
only from `/proc/meminfo` `MemAvailable` and is `null` when that field is
unavailable. Separately, the adjacent progress/stall resource line falls back
to the portable free-memory value and labels that value as `memory free`.

The comparison time series is diagnostic-only and is not an input to terminal
classification or retry policy. Runner-comparison telemetry does not affect
`E2E / Main Retry Evidence` decisions. `Automation / Recover Platform CI Runner` remains limited to
authenticated runner-loss evidence for its platform-evidence workflow.

Treat a missing summary as unavailable evidence, not as low utilization. A
hard runner loss can prevent finalization or artifact upload. When you compare
standard and larger runners, use runs with the same commit SHA, workflow
inputs, target, and shard. Pair the artifact with the GitHub Actions runner
label, queue time, result, and usage or cost metadata. The ledger is a time
series for one execution only; this telemetry does not maintain cross-run
rolling history or write to the GitHub Actions step summary. Both output files
are private regular files on the runner (`0600`) with strict per-line and total
size limits.

Cloud onboarding creates its disposable installer workspace and isolated `HOME`
under the runner account's home directory. Native SDK lifecycle operations require
trusted gateway-state ancestors, so this workspace must not live beneath the
world-writable system temporary directory. The test cleanup removes the workspace.

Raw cloud-onboard traces stay under the runner temporary directory. Before
artifact upload, `scripts/e2e/sanitize-trace-timing.py` reduces them to the
allowlisted `cloud-onboard-trace-timing-summary.json` timing schema and deletes
the raw directory. Aggregation ratchets require `report-to-pr` and `scorecard`
to wait for the same execution-job set.

Registry-driven Vitest targets also enable onboard trace collection. Each live
matrix target writes raw traces under the runner temporary directory, sanitizes
them before upload, deletes the raw trace directory, and uploads only
`e2e-artifacts/live/<target>/cloud-onboard-trace-timing-summary.json` with the
target artifact. These per-target summaries are artifact evidence only; the
Slack/GitHub scorecard comparison remains tied to the dedicated `cloud-onboard`
artifact so baseline aggregation stays stable.
Older issue references to Vitest target artifacts under `e2e-artifacts/vitest/`
map to this consolidated `e2e-artifacts/live/` registry-target artifact layout.

Every `e2e-live` test and every credential-free integration test selected by
the shared E2E workflow planner declares an ordered semantic phase plan in
`meta.e2ePhases` and uses its automatic progress fixture. Normal E2E output
identifies the workflow target and test scenario, then shows immediate phase
start and completion lines with both phase and total elapsed time. A transition
looks like:

```text
[e2e target="cloud-onboard" scenario="onboards a hosted sandbox"] [phase 2/4] completed: onboard the sandbox — passed in 2m 14s (total 2m 21s)
[e2e target="cloud-onboard" scenario="onboards a hosted sandbox"] [phase 3/4] started: verify hosted inference (total 2m 21s; phase 0s)
```

For `e2e-live`, the stateful fixture appends `release registered E2E resources`
after the test-declared plan, so the displayed phase count includes that
terminal phase. Registered cleanup duration, failures, and stall diagnostics
are attributed there. Workflow-selected integration tests instead declare and
enter their own final release phase. Soft assertion failures remain attributed
to the semantic phase in which they occurred rather than being reassigned to
resource release.

If one phase remains active for five minutes, a content-free diagnostic adds
the target/scenario identity, total and phase duration, age of the last child
output, current redacted command or cleanup activity, and runner resources. It
repeats every ten minutes while that same phase remains active. Automatic child
output observation forwards only a timestamp and stream name, never contents.
Operations with bounded retries may emit immediate content-free
`progress.event(...)` lines for a timeout, cleanup, backoff, or retry; event
labels are explicitly logged and must never contain child output, request data,
credentials, or tokens.

During fixture teardown, the fixture writes `test-progress.json` into each
test's existing artifact directory for passing and failing tests. The summary
keeps the test identity and overall timestamps, plus each recorded phase's
timestamps, duration, outcome, child-output event count, and last-output timestamp.
It records the target from `E2E_TARGET_ID`, falling back to the Actions
`GITHUB_JOB` identity, and records `NEMOCLAW_E2E_SHARD` when set. Compare
extracted artifacts from multiple runs with:

```bash
npm run test:runtime-audit -- path/to/run-1 path/to/run-2
```

The audit groups each test by target and optional shard, ranks the groups by
p95 runtime, and reports variability plus the slowest observed phase's duration
and outcome. Push and ordinary manual runs include the same table for that
run in the GitHub Actions scorecard summary. Their push trend uses only the
bounded timing and outcome summary rather than downloading historical raw test
artifacts. Keep phase labels specific to test behavior, call
`progress.phase("literal phase label")` at the declared boundaries in order,
and transition through the final test-declared phase on every passing path.
Both fixtures reject a passing test that never reaches that phase; only the
stateful live fixture enters its resource-release phase automatically.
Validate phase coverage without executing test bodies with:

```bash
npm run test:e2e-phases:check
```

### Managed vLLM final-consumer lifecycle

The existing `gpu-e2e` target runs its managed vLLM case twice. Each cycle onboards
the supported fixed profile on port 18000, exports its configuration, then checks
status, doctor, and connect with the port override cleared. Normal cleanup destroys
the final sandbox and checks actual container and listener absence before any
fixture fallback cleanup. The second cycle proves that onboarding can reacquire
the released GPU resources.

Source tests own shared-consumer retention, receipt ownership, invalid recorded
routes, and interrupted-cleanup recovery. The physical Spark Express test retains
its existing platform-specific qualification.

### DGX Spark Express vLLM

`dgx-express.test.ts` contains separate physical-host cases for Spark and Station Express.
The Spark case qualifies the second DGX Spark Express inference option, the catalog-backed fixed vLLM profile.
The canonical runner requires an explicit selector matching `E2E_TARGET_ID`; it rejects missing, unknown, or mismatched selections before starting Vitest.
The Spark case requires a qualified NVIDIA DGX Spark with Docker, NVIDIA Container Toolkit, OpenShell prerequisites, enough storage for the pinned image and model, and no unrelated `nemoclaw-vllm` container.
The target accepts only a local Docker socket and the default Docker context, rejects remote selectors, and treats Docker inspection errors as preflight failures instead of absent resources.
The target sources `scripts/install.sh` from the candidate checkout, calls the Express option-selection functions with option 2, and invokes the candidate CLI directly for onboarding.
It does not run the hosted installer bootstrap, clone or ref selection, dependency installation, CLI exposure, or the real terminal prompt.
Separate installer tests own those earlier boundaries.
The live target refuses to replace a pre-existing sandbox or `nemoclaw-vllm` container.
It preserves the shared Hugging Face cache, records the created sandbox and container identities, and revalidates each identity before cleanup.
If onboarding exits nonzero, the target captures the managed-container log tail and sandbox details before cleanup.
The standard E2E artifacts retain bounded command output.
After onboarding, both physical-host cases request vLLM health on loopback.
Each case also checks connection refusal on every discovered unintended IPv4 and IPv6 address.
Spark and Station retain their own probe targets and request results.

Run the target from a clean candidate checkout on the Spark host:

```bash
E2E_JOB=1 E2E_TARGET_ID=spark-express-vllm NEMOCLAW_RUN_LIVE_E2E=1 NEMOCLAW_SANDBOX_NAME=e2e-spark-vllm npx tsx tools/e2e/live-vitest-invocation.mts run --test-path test/e2e/live/dgx-express.test.ts --selector '^spark-express-vllm:'
```

A passing Spark target establishes that the source-checkout option-2 path selects the fixed vLLM preset and recipe.
The managed container carries catalog provenance and the catalog-derived serve command.
Health requests succeed on loopback; connections to every other discovered host address are refused.
The authenticated native local provider completes a sandbox chat request, and unrelated sandbox egress receives an HTTP `403` response.

The checker preserves coverage for every file under `test/e2e/live/` and adds
workflow-selected integration files from the authoritative shared-job planner.
Live modules import `fixtures/e2e-test.ts`; selected integration modules import
`fixtures/workflow-e2e-test.ts` and declare their final release phase explicitly.
It also follows shared E2E runtime helpers. Run child processes through
`ShellProbe` or an existing audited progress-aware boundary; new direct async
process boundaries fail the check. Synchronous calls require both a positive
timeout shorter than the first heartbeat and `killSignal: "SIGKILL"`. Keep child
contents in redacted artifacts and report only timestamp-based output activity
to the console. Pass the fixture-provided frozen, canonical `progress`
capability unchanged to an audited subprocess boundary; do not replace it with
a custom, copied, or no-op adapter.

## Push and Manual PR E2E

Manual PR candidate runs and exact-base comparison runs use separate workflow concurrency groups.
Baseline groups include jobs and targets, so different selections cannot replace each other's pending runs.
New candidate runs can supersede older candidate runs for the same PR. They cannot cancel a baseline comparison.
Baseline groups include the PR number and base commit and disable active-run cancellation.
Check for an existing matching run before dispatch; concurrency groups do not provide an ordered queue for duplicate pending runs.
Preserve both run IDs across handoffs and avoid overlapping shared-resource work when measuring runtime differences.

The `token-rotation` target uses real OpenShell sandbox recreation with test messaging tokens
and a local inference fixture. It leaves the default pre-recreation backup enabled and checks
that `/sandbox/work/credential-preserve.txt` retains its contents after changing the Telegram
token. This proves the workspace-preservation boundary, not external messaging authentication.

E2E does not run automatically for pull requests.
Pull requests retain deterministic CI, including the `e2e-support` Vitest project.
Each push to `main` compares `github.event.before` with `github.sha`.
The planner selects catalogue targets, tagged credential-free tests, registry targets, and retained workflow jobs that own changed files.
Changes to the central workflow, planner, or shared execution helpers select the complete default E2E set.
`Relevant E2E` requires every selected workflow job to pass.
For trusted manual PR runs, the same check also records selected results and references the existing dispatch receipt.
The [review queue evidence contract](../../tools/pr-review-advisor/REVIEW-QUEUE.md#results) defines artifact validation and incomplete results.
The central workflow has no scheduled trigger.

The workflow planner connects each trusted input to its execution and evidence boundary:

```mermaid
flowchart LR
  push["main push diff"] --> planner["Workflow planner"]
  manual["Full manual dispatch<br/>or manual selectors"] --> planner
  planner --> registry["Typed registry matrix"]
  planner --> shared["Shared test matrix"]
  planner --> profiles["Catalogue profile matrices"]
  planner --> retained["Retained workflow jobs"]
  profiles --> reusable["Reusable profile workflow"]
  registry --> dedicated["Dedicated GitHub Actions jobs"]
  shared --> dedicated
  retained --> dedicated
  reusable --> evidence["Diagnostic product evidence"]
  dedicated --> evidence
  reusable -->|"push or PR job results"| relevant["Relevant E2E"]
  dedicated -->|"push or PR job results"| relevant
  reusable -->|"full manual job results"| release["Release qualification"]
  dedicated -->|"full manual job results"| release
  release --> decision["Status for maintainer decision"]
```

Selected jobs retain their runner, credential, evidence, and cleanup boundaries.
A main push can queue repository-owned GPU runners or create external resources when a selected target requires them.
The main-run observer records attempt evidence but does not request broad failed-job reruns.
Each E2E test owns any bounded operation-level retry policy.

`Exact staging Brev Launchable` runs only for a trusted manual dispatch against `main`.
The job reads these credentials from repository Actions secrets:

- `BREV_API_KEY` authenticates the trusted host-side Brev CLI for workspace
  operations in the organization identified by `BREV_ORG_ID`. Candidate code
  does not receive this API key.
- `NEMOCLAW_IMAGE_DISPATCH_TOKEN` is exposed as `GH_TOKEN` only to the trusted
  host controller. The controller uses it to list successful producer runs in
  `brevdev/nemoclaw-image` and download the selected staging handoff artifact.
- `NVIDIA_API_KEY` supplies the public NVIDIA endpoint credential. The workflow
  exports it as `NVIDIA_INFERENCE_API_KEY` into the Brev guest for full E2E.
  The preinstalled suite selects `build` for `brev-quickstart` and probes the
  public endpoint. Code in the baked candidate checkout can read and use the key.

Follow the [Staging Brev Launchable Boundary](../../.agents/skills/nemoclaw-maintainer-e2e/SKILL.md#staging-brev-launchable-boundary)
for credential access, lifetime, and cleanup.
For a same-repository PR revision, the job builds and runs the candidate commit with this same credential boundary.
The PR branch must be in `NVIDIA/NemoClaw` because the image producer does not accept a sibling-repository candidate.

The `NEMOCLAW_STAGING_LAUNCHABLE_ID` repository Actions variable selects the
standing Launchable. Keep its value equal to the Launchable ID in the default
URL owned by
[`nemoclaw-maintainer-validate-launchable`](../../.agents/skills/nemoclaw-maintainer-validate-launchable/SKILL.md).

When an eligible `E2E main` push workflow completes, `E2E / Main Retry Evidence` records its conclusion and the available source-attempt evidence.
It does not request a broad failed-job or workflow rerun.
An owning E2E test can retry an external operation only through its checked-in bounded policy.
After evaluation succeeds, the observer uploads an artifact named for the current attempt.
The artifact contains one `attempts` summary for each source attempt through the current attempt.
The `totalRunnerMinutes` field contains the cumulative runner time for those summaries.
A later successful attempt sets `action` to `passed-after-retry` and `flaky` to `true`.
The observer ignores manual PR runs and a run superseded by a newer `main` push.

GitHub's workflow-dispatch permission is the actor authorization for a PR revision run.
The workflow does not add a second `maintain` or `admin` role gate.
Before checkout, it verifies the open PR, target repository and `main` branch, current source repository and commit, base commit, and trusted workflow commit from the GitHub PR API.

The API must report `NVIDIA/NemoClaw` as the PR source repository. Empty `jobs` and `targets` select:

- every default-selected free-standing workflow E2E except `Exact staging Brev Launchable`;
- every catalogue target across all credential profiles;
- every shared credential-free test; and
- every default registry target.

A same-repository PR may also select any supported E2E job or target.
Main and manual PR runs use the same typed planner from the trusted workflow revision.
The planner derives managed-image prerequisites from the selected jobs' dependency graph.
Gateway auth and external gateway health can run without managed-agent image publication;
selecting an image consumer alongside them retains that consumer's publication gate.
When either gateway job is selected, the trusted installer verifier reads the exact candidate's blueprint,
installer, Brev installer, and supervisor pins as data and selects its reviewed OpenShell release.
Gateway auth and external gateway health use that version, not the version pinned on `main`.
Unreviewed releases, inconsistent pins, and modified installer templates fail admission.
Adding release trust remains a reviewed change; selecting an already trusted version needs no
version-specific workflow change. A focused pass is not full release qualification.
PRs from forks, including other NVIDIA repositories, are rejected before candidate execution.
Launchable retains its image-producer requirements.
The trusted workflow definition remains on `main` and binds the latest PR commit to the current PR base SHA.
It does not run GitHub's synthetic merge commit.
Before candidate execution, the workflow uploads a `nemoclaw-e2e-dispatch-v2` receipt for the trusted manual run.
The full-main `Release qualification` aggregate does not use this receipt.

When a manual PR selects a new SDK version, trusted preparation validates its captured candidate and base commits.
The archive producer packages the admitted SDK.
Compilation and runtime preparation recheck PR identity, checked-out dependency sources, and archive bytes before installation.
For an admitted manual PR revision, SDK consumer steps pass the job’s read-only `GITHUB_TOKEN`
to the trusted dependency-install helper. The helper uses it for admission preparation and removes it
before invoking npm. The SDK import probe also runs without the token.
GitHub invalidates this token after the job ends.
The package-download credential stays in the trusted archive producer.
The protected controller projects only SDK fields onto its trusted dependency graph.
Preparation verifies this projection and rechecks admission before staging the archive.
Ordinary `main` and exact-base runs retain their reviewed SDK packages.

The `base-image-publication` job first resolves any authenticated PR managed-image catalog.
When a PR catalog is selected, explicit targets with no `jobs` selector and no `managed-image-` target use it without waiting for main's base images.
Other selections with a PR catalog retain the Deep Agents Code base prerequisite, including full runs and protected managed-image build targets.
Runs without a PR catalog require a trusted main base and managed-image publication.
PR runs select the nearest fully successful publication on the trusted workflow commit's first-parent history.
The publication must cover the PR base's latest reviewed image input.
For that publication, the job binds the run ID, attempt, revision, cohort artifact ID, and artifact digest before it emits `managed_image_revision`.
It validates the complete three-agent, two-architecture cohort artifact and the immutable Deep Agents Code base artifact from that publication attempt.
`generate-matrix` runs first and selects whether publication is required.
Stock-onboarding jobs still depend on publication, so incomplete publication creates no onboarding fanout.
Direct `main` runs use the same publication workflow and artifact contract.

Protected managed-image build jobs apply a separate rule to their reusable base receipt.
The producer must be from the same workflow run and no later than the consumer attempt.
Receipt verification remains bound to the producer attempt.
For a manual PR run, the protected startup job uses a trusted resolver to compare
the candidate's OpenClaw base Dockerfile and its inputs with the published base's
source revision. Matching inputs permit an immutable published base reference.
Changed or unverified inputs use a base built from the exact candidate instead.
The final managed image always builds from the selected candidate commit.
The GPU job verifies the same-run build-cache identity and any published OpenClaw base digest.
For OpenClaw with the `sandbox` runtime user, it reuses the completed CPU image only when the producer and consumer attempts match.
The receipt binds the candidate, workflow, cohort, platform, runtime user, base reference, image config digest, and archive digest and size.
The CPU job derives the config digest from the hash-verified immutable registry manifest; Docker's local image ID remains a separate contract field.
The GPU job verifies the receipt, archive, config, Docker metadata, and any OCI metadata before loading the single image and revision tag.
It rejects an existing destination tag, then checks the loaded image's labels, platform, and runtime user.
It publishes the verified image to the isolated registry and pins the resulting manifest digest while requiring the same config digest.
An invalid handoff fails qualification.
A missing handoff from an older CPU producer, an earlier-attempt handoff, or the legacy `root` runtime user retains the offline OpenClaw build.
Hermes and Deep Agents Code retain their existing offline builds.
Runtime assertions, phase deadlines, and cleanup reserves remain unchanged; image reuse alone does not establish a passing runtime result.
Manual PR qualification runs the GPU build helper from trusted `main`, so a premerge run cannot exercise candidate changes to that helper.
Validate those changes separately through an explicitly authorized local run while retaining the trusted workflow boundary.

The Deep Agents Code managed-image target uses the shared receipt check to verify its image digest, source revision, and cohort.
Onboarding and fresh re-onboarding do not supply a base-image override.
The retained `dcode-base-image.json` artifact records publication evidence; it does not select the managed workload's image.

PR Review Advisor maps changes to either of these shared journaled-recreation handlers to recommended E2E coverage:

- `src/lib/onboard/machine/handlers/sandbox-resume.ts`.
- `src/lib/onboard/machine/handlers/sandbox.ts`.

The risk plan selects the `openshell-gateway-upgrade` catalogue target and the
`ubuntu-repo-cloud-langchain-deepagents-code` typed target.
The catalogue target covers the installer-driven OpenShell gateway upgrade handoff.
The typed target covers the LangChain Deep Agents Code sandbox recreation path.

A same-repository PR run with empty selectors exposes these values to candidate-controlled job processes:

- Long-lived API keys from repository secrets: `NVIDIA_INFERENCE_API_KEY` and `NVIDIA_API_KEY`.
- Docker Hub credentials from `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN`, available to candidate processes through the job's temporary Docker configuration until cleanup.
- Long-lived messaging credentials from repository secrets: `TELEGRAM_BOT_TOKEN_REAL`, `DISCORD_BOT_TOKEN_REAL`, `SLACK_BOT_TOKEN_REAL`, and `SLACK_APP_TOKEN_REAL`.
- The job-scoped `GITHUB_TOKEN`, exposed only to the target step in the `token-rotation` and `openshell-gateway-upgrade` catalogue executions.
  It has `contents: read` access.
  Candidate code can use it while either target runs.
  GitHub Actions invalidates it after the reusable workflow job.
- Messaging account and channel identifiers from repository secrets: `TELEGRAM_ALLOWED_IDS`, `TELEGRAM_AUTHORIZED_CHAT_IDS`, `TELEGRAM_CHAT_ID`, `TELEGRAM_CHAT_ID_E2E`, `DISCORD_CHANNEL_ID_E2E`, and `SLACK_CHANNEL_ID_E2E`.

The workflow does not rotate or revoke these API keys, Docker Hub credentials, or messaging credentials. To remove later access, rotate or revoke every listed credential in the external service that issued it. The workflow cannot erase identifiers copied by candidate code. Review the complete candidate diff before dispatch.
Live targets can create external resources.
After a failure, inspect the workflow artifacts and remove resources that target cleanup did not remove.

For `managed-image-protected-runtime`, the workflow supplies the long-lived `NVIDIA_API_KEY` repository secret only to the trusted qualification step. Trusted host code uses it for NGC login and passes it as `NGC_API_KEY` and `NIM_NGC_API_KEY` to the temporary, cohort-owned NIM container. Managed candidate sandboxes receive generated local route tokens instead of this key. Before starting NIM or vLLM, the live fixture rejects a pre-existing cohort container name. It records the full container ID, requested image, immutable image ID, cohort owner, and provider label, then removes only the container with that exact full container ID after revalidating every field. Missing, ambiguous, name-reused, drifted, or indeterminate cleanup evidence fails the test, as does any retained ID or name. A fail-closed refusal can leave the secret-bearing NIM container alive until runner teardown; inspect the redacted artifacts and remove only the verified container. The final workflow step removes the job's isolated Docker credential directory and fails if that removal does not complete. The workflow does not revoke the NVIDIA API key. Revoke it, or rotate it and disable the old value, in the issuing NVIDIA service. Verify that the exposed key is no longer valid.

When `docker run` reports that it could not find the digest-pinned vLLM image locally, this run pulled the image. After the vLLM container is removed, the fixture removes that image. When the Docker image store and the NIM model cache share a filesystem, this frees space for the NIM model download. The `remove-run-pulled-vllm-image` artifact records the removal result. A removal failure does not fail the test by itself; NIM readiness remains the gate. The fixture leaves a pre-existing vLLM image in place.

Before you dispatch `native-runtime-qualification-producer`, review the `NVIDIA_API_KEY` boundary below.
The host-side preparation step receives the long-lived repository secret and uses it to create runner-local registry authentication and pull pinned GPU images.
The step deletes the registry authentication file and unsets the variable before candidate execution.
The workflow does not revoke the API key.
The key remains valid in the issuing NVIDIA service until it expires or that service revokes it.
If exposure occurs or cleanup cannot be confirmed, revoke the key in the issuing NVIDIA service.
Alternatively, rotate the key and invalidate the old value.
Verify that the old value is invalid.

After you accept this credential boundary, dispatch `native-runtime-qualification-producer` from trusted `main` for a same-repository open PR.
Use the first workflow attempt.
The executing workflow commit and `workflow_sha` input must equal the PR-recorded base commit.
The dispatcher must have GitHub permission to run the workflow; the E2E workflow adds no second actor-role check.

The trusted workflow binds the candidate commit, base commit, workflow commit, repository, PR, run, attempt, and 24-case plan.
The unprivileged installer and live-test processes run with `env -i` under a temporary account.
They receive no GitHub, inference provider, API, or messaging credential.
Docker is unavailable to these processes.
Before any self-hosted qualification job runs, set the GitHub Actions repository variable `NATIVE_RUNTIME_EPHEMERAL_RUNNER_POOL` to `enabled`.
Set the repository variable `NATIVE_RUNTIME_ARM64_GPU_RUNNER_LABEL` to the reviewed ARM64 GPU runner label.
The workflow provides no ARM64 GPU fallback runner.
The candidate must contain `test/e2e/live/native-runtime-qualification-case.test.ts`.
Each successful case uploads the validated installer, runtime, operation, and optional NVIDIA CDI receipts.
The workflow does not upload the candidate `execution.json` or `case-evidence.json` staging files.
A failed case uploads no case-evidence artifact.
The aggregate job runs only after all 24 cases succeed.
It rejects an incomplete or mixed cohort before it emits the 24-case evidence artifact.
If the executor or required runner capacity is absent, the producer fails closed instead of claiming qualification.
This qualification does not register or select Podman in production and does not establish public Podman support.

Before candidate execution, the producer stops Docker, masks its service and socket, removes Docker sockets, and rejects a usable `docker` command.
Cleanup terminates processes owned by the candidate account and removes that account.
If cleanup fails or the runner becomes unavailable, inspect the host and remove the ephemeral runner from service.
Recover or replace the runner before dispatching a new run.
Do not rerun the same workflow attempt; the producer rejects attempts after the first.
Dispatch a new run after recovery.
If a case fails, use the GitHub Actions job log.
Inspect a case artifact only when its upload step completed.

For the initial manual PR run, provide these inputs:

- The current PR number.
- The lowercase 40-character SHA of the latest PR commit.
- The PR source repository.
- The lowercase 40-character PR base SHA.
- The SHA of the trusted workflow commit on `main`.

If the head run fails, use the read-only CI failure classifier when it is available. Stop without a
base replay when it identifies known infrastructure failure. Only an unresolved candidate failure
may be replayed with the same selectors against the exact PR base: set `checkout_sha` to the
recorded base SHA and `checkout_repository` to `NVIDIA/NemoClaw`, while leaving `base_sha` and
`workflow_sha` unchanged. The workflow run is the evidence; do not publish a separate commit status
or automatically replay the base.

For the default same-repository PR revision selection, leave `jobs` and `targets` empty and keep `include_staging_brev_launchable=false`.
To select the protected managed-image runtime qualification, set `jobs=managed-image-protected-runtime`.
The 90-minute job records its start before checkout. Setup and provider qualification share the first
60 minutes; rollback and final inventory share the next 15 minutes. Commands retain their individual
limits and are capped by the remaining phase budget. The fixture reserves five minutes for cleanup,
and the workflow reserves eight minutes for registry removal, source restoration, artifact upload,
and Docker credential cleanup, with two minutes of runner headroom. A late setup or exhausted phase
fails qualification; it cannot publish a passing receipt by skipping agent or cleanup assertions.
NIM login and image preparation run in a supervised child so registry waits obey the same deadline.
NIM and vLLM readiness probes attempt to retain bounded, redacted container state and the last 200
log lines when they fail or receive SIGTERM or SIGINT. Diagnostics use the verified full container
ID before owner cleanup removes the container. The existing command timeout and kill grace bound
diagnostic collection: after supervisor termination, it has only the remaining grace period.
A hung diagnostic command is killed when that grace expires, so evidence may be partial.
Successful readiness does not collect logs. The AMD64 cache upload uses fast compression for its
uncompressed Docker image archive; image identities and offline-build checks remain unchanged.
Leave `targets` empty.
Keep `include_staging_brev_launchable=false`.
The candidate must contain `ci/protected-managed-image-multiarch-activation-v1.json` and `ci/protected-managed-image-runtime-activation-v1.json`.
The GPU job reads OpenShell sources from the candidate commit as data, then validates their pins and operational templates.
When the candidate needs trust absent from the controller's registry, preparation and both verifications repeat [candidate validation](#candidate-openshell-release-admission).
The registry and installer sources must match the candidate's committed files.
Candidate and base commits must still match the open upstream PR.
Candidates covered by the controller's registry use local validation.
For source projection, the job exposes its GitHub token as `GITHUB_TOKEN` only to preparation and both verification steps, with `contents: read` and `pull-requests: read` permissions.
The token exists in those step environments and is absent from the live qualification environment.
It projects only the reviewed installer, supervisor and feature-check modules, plus version literals, into the trusted controller checkout.
It verifies the projected sources before installing the SDK or building the controller, then rechecks them before qualification.
The job restores the trusted sources after qualification and retains source-digest records with its artifacts.
An admission rejection changes no files.
A failed verification blocks qualification.
A failed restoration fails the job.
Preparation records the dispatch commits, fixed projection paths, and original and projected digests in a mode-0600 recovery receipt under the trusted checkout's `.git` directory before changing sources.
File reads and replacements use `/usr/bin/python3` in isolated mode with an empty environment.
Its standard-library descriptor-relative operations open each directory with `O_NOFOLLOW`, keep temporary creation and rename bound to the opened parent, and reject detached directory chains.
Projection, rollback, receipt publication, and restoration share this boundary; replacements recheck the expected source before publication.
A rejected race retains the recovery receipt for reconciliation after the directory tree is safe again.
Restoration validates that receipt, the trusted commit, and every destination before writing originals read from the trusted Git commit.
It needs neither live admission nor the candidate checkout, so unavailable API access cannot block cleanup.
The receipt cannot supply replacement bytes or authorize candidate execution.
Restoration rejects changed identities, unsafe files, unrelated edits, and bytes that match neither the recorded projection nor the trusted originals.
If a restoration write fails, completed trusted writes remain in place and the same receipt permits another restoration attempt.
The workflow runs recovery after a failed or cancelled preparation when a receipt exists, including a failed projection whose rollback also failed.
It skips recovery when preparation did not succeed and created no receipt.
A successful preparation still requires recovery; a missing receipt then fails cleanup.
Malformed receipts and dangling receipt symlinks fail cleanup instead of being skipped.
Recovery receives the preparation outcome without a GitHub API token.
The receipt remains in Git metadata for idempotent recovery; a later admitted preparation replaces it after validating the clean trusted sources.
Inspect the job log and projection artifacts when recovery rejects a receipt or destination.
Those records identify tested inputs; they do not prove live E2E success.
The job also selects the candidate OpenShell SDK from the controller's reviewed current or replacement archives.
It projects the SDK identity into the trusted manifest and lockfile, then installs the verified archive before building the CLI.
The SDK version must match the candidate runtime version.
Changed SDK dependency metadata or transitive dependencies require a trust/bootstrap review; unrelated candidate npm changes never enter the controller.
Live qualification must still pass for the selected candidate; source projection and archive-install tests do not establish that result.
When a parsed OpenClaw result fails the provider, model, completion, or assistant-answer checks, the job reports a bounded diagnostic.
The workflow revision must contain this helper; a premerge run using an older trusted workflow cannot report it.
It contains only allowlisted status fields, flags, counts, and text lengths.
The diagnostic excludes raw responses, payload text, prompts, transcripts, and credentials.
Use it with the failed assertion and retained cleanup evidence; it does not establish a cause or a passing result.
To select native runtime qualification evidence production, set `jobs=native-runtime-qualification-producer`.
Leave `targets` empty and keep `include_staging_brev_launchable=false`.
For this producer run, the executing workflow SHA, `workflow_sha` input, and PR base SHA must match.
Confirm that the PR comes from `NVIDIA/NemoClaw`, the required ephemeral runner variables are configured, and the workflow has not been rerun.
To run Portable Hermes finalization evidence, set
`jobs=portable-hermes-finalization` and leave `targets` empty. This explicit lane
selects Podman 5.7 itself, uses the exact candidate checkout, and obtains its
runtime binary and helper artifact through trusted workflow jobs before
candidate execution.
A trusted `main` workflow step validates the open PR before candidate checkout.
It requires `NVIDIA/NemoClaw` as the source repository before authorizing the full ordinary plan and credential profiles.
A second validation after checkout rejects a changed selected commit, base commit, repository, or
NVIDIA ownership before preparation.
Candidate runs cannot publish release qualification.

The Actions run is advisory for the pull request and is not a required merge context.
Treat a head or base run as passing evidence only when the `E2E` workflow concludes with `success`
for the recorded PR number, selected repository, selected commit SHA, base commit SHA, and executing
workflow SHA. A changed PR source repository, head commit SHA, or base commit SHA invalidates a
head-to-base comparison.

The platform-evidence workflow runs only on configured pushes to `main`.
It serializes runs for the same ref, retains the pending queue, and does not cancel an older commit when a newer `main` push arrives.
The experimental portable-profile workflow can run for pull requests, matching `main` pushes, and manual dispatch.
Its `portable-launch` job runs only when `github.ref` is `refs/heads/main`.
The `portable-launch` job's exercise step exposes the long-lived repository `NVIDIA_INFERENCE_API_KEY` to the checked-out source through its environment.
The hosted-inference fixture copies that key into `/run/nemoclaw/portable-inference.json`, a mode-`0600` file beneath the current-user-owned mode-`0700` `/run/nemoclaw` directory.
Code running as the current user can read that descriptor until the production loader consumes it or cleanup removes it.
The descriptor has a one-hour admission window; that window does not expire or revoke the API key.
The production loader consumes and unlinks the descriptor before provider selection.
The always-run workflow cleanup removes `/run/nemoclaw/portable-inference.json` and `/run/nemoclaw/.portable-inference.json.tmp` and fails if it cannot remove either path.
Runner teardown is the fallback that discards the ephemeral runner filesystem; only issuer rotation or revocation removes later API-key access.
The Podman CPU proof runs only for matching pull request changes.
The sandbox-image workflow accepts manual and reusable workflow calls for image build and test evidence.

## Onboard performance budget

The push/manual scorecard evaluates the trusted `cloud-onboard` timing
summary against `ci/onboard-performance-budget.json`. The budget covers the
warm-system path and is advisory: exceeding the total-duration cap or a
regression threshold emits a GitHub Actions warning and adds details to the run
summary, but does not fail the scorecard job.

The config separates the absolute total-duration budget from total and phase
regression thresholds. Phase regressions are diagnostic and are only compared
when the current run and prior-release baseline contain the same known onboard
phase names. Cold image pulls, first-time model downloads, provider outages,
and runner or network incidents can still affect the signal, so maintainers
should inspect the timing table before acting on a warning.

For PRs, the unified PR Review Advisor builds and renders guidance from the
deterministic risk plan for the PR SHA and changed-file set. It
recommends jobs for known regression families and includes `cloud-onboard` when
changes affect onboard behavior, trace timing, scorecard analysis, budget
configuration, or the unified E2E workflow. Compatibility schema fields may
classify that guidance as required, but rendered advisor guidance remains
non-authoritative. Model advice is additive and cannot downgrade the
deterministic floor. PR Review Advisor recommendations remain advisory.
A repository-authorized user decides whether to dispatch this trusted selection for the current PR revision.
For API-confirmed same-repository sources, the selection may include secret-backed targets such as `network-policy`.
Fork contributions require maintainer review and adoption onto a repository branch before manual E2E.
The Advisor comment labels the requested coverage, but does not restrict a same-repository PR to that recommendation.
No PR E2E controller dispatches the risk plan.

The `full-e2e` target enforces a separate hard acceptance contract for the
first fresh onboarding path in that job. It measures from the onboard root span
(a conservative anchor before wizard step `[1/8]`) through the first non-empty
agent response and reads the registered workload receipt. The receipt must be
`managed-image`, use an exact digest that matches the registered sandbox image
tag, identify the selected publication cohort and exact source revision, and
forbid a local BuildKit prebuild. The path enforces the calibrated root and phase
limits in the budget file and limits
the longest onboard output gap to 60 seconds. A violation fails
`full-e2e`, and the target writes its evidence to `onboard-progress-budget.json`.
The artifact records the first-turn command wall clock and OpenClaw's internal
agent duration separately. Older or malformed OpenClaw output records an
explicit unavailable reason instead of fabricating a duration.
The artifact also identifies the model, provider, inference mode, and prompt contract.
When the performance budget evaluation fails, the target also retains decoded spans in
`onboard-trace.json` through the shared redacting artifact sink. This write follows the
measured timestamps and budget summary. Trace parsing or an earlier first-turn error can
prevent this additional artifact.
When every deterministic cold-onboard budget passes and the real first turn exits
successfully with the expected sentinel, a sole root-end-to-first-turn overage
is recorded as a structured, non-blocking hosted-latency anomaly rather than a
PR regression.
The same overage remains blocking when accompanied by a root-start or phase-budget failure.

The checked-in `nemoclaw.onboard.phase.sandbox` budget remains 208,000 ms.
A sandbox-phase overage qualifies for anomaly classification only when it is the sole performance overage and the run uses a managed image.
For a qualifying overage of at most 5,000 ms, `full-e2e` records a `sandbox-phase-tail` anomaly instead of a blocking performance violation.
An overage greater than 5,000 ms remains blocking.
A local BuildKit prebuild fails the workload-evidence contract and cannot qualify for anomaly classification.
Every other performance contract remains blocking, as do the existing first-turn command exit, BuildKit, gateway-builder no-fallback, output-silence, sentinel, E2E job outcome, and cleanup contracts.

For `sandbox-phase-tail`, the trusted push scorecard uses the latest five eligible samples from the same agent, setup mode, platform, base-build mode, and workload kind.
A current anomaly passes only when four valid prior same-cohort samples exist and none contains a sandbox-phase anomaly.
A current anomaly remains blocking in these cases:

- One or more queried prior push summaries are unavailable.
- Fewer than four valid prior same-cohort samples are available.
- One prior sample in the five-sample window contains a sandbox-phase anomaly.

The second anomaly in the five-sample window therefore blocks immediately.
These sandbox-phase recurrence rules do not change the hosted first-turn policy described below.

The trusted push scorecard stores the current eligible sample in the
`e2e-runtime-summary` artifact.
The scorecard compares only samples with the same agent, provider, model,
inference mode, and prompt contract.
The recurrence window contains the 12 most recent eligible samples from
push `main` runs.
The current anomaly fails the scorecard when the window is full and contains at
least one earlier anomaly.
A current sample without an anomaly does not fail because of an earlier anomaly.
Missing, malformed, or functionally unsuccessful samples do not enter the window.
The scorecard waits for 12 eligible samples when retained history is incomplete.
The canonical E2E uploader retains each push summary for 14 days.

The sandbox-phase recurrence rule does not recalibrate the checked-in budget.
Recalibration remains deferred until five successful samples from the same commit are available.

The two Hermes rebuild jobs and both reusable-workflow Hermes image exporters
add a bounded 32 GiB swap file on their ephemeral hosted runners before the
memory-heavy image build. The rebuild fixture verifies that floor and
provisions the same swap file on GitHub Actions when a trusted control-plane
run uses the workflow definition from `main`. Those paths build large Hermes
image layers and can otherwise exhaust the runner's default memory and swap
during Docker layer export. Apart from those rebuild and export paths, E2E jobs
add swap only through the trusted Hermes main-workflow fallback described in
[Larger-runner routing](#larger-runner-routing).

The exporters leave swap active through their final image operation. Their
GitHub-hosted runners own terminal disposal of the swap and its backing file;
the workflows do not add a failure-prone teardown step for that ephemeral state.

These assertions run inside the existing `full-e2e` lifecycle instead of a
second standalone onboarding run. This keeps the measurement on the job's first
sandbox build, avoids warming Docker layers before a duplicate performance
test, and makes `full-e2e` the source of truth for the hard cold-path contract.

## DGX Station Express

The explicit `dgx-station-express` target runs the local Station Express installer with cached Nemotron 3.5 Super VL weights, checks routed sandbox inference, and uninstalls the job runtime. See [Station dispatch](docs/dgx-station-dispatch.md) for prerequisites, workflow selection, and evidence boundaries.
After installation, this target requires vLLM health requests to succeed on loopback and refuse every other assigned IPv4/IPv6 host address.
The existing controller retains the inspected bindings, probe targets and per-request results for the candidate revision.
Source tests own port and authentication permutations; these runtime requests prove Docker and host network enforcement.

## Bearerless vLLM Provider Validation

The `inference-routing` target runs TC-INF-09 compatible-endpoint routing on Docker and Podman.
Its Docker-only bearerless companion validates the production provider against a loopback binding on port 18080.
Podman skips only that companion.
Artifacts retain inspected bindings, the probe command, validation result, container requests and ID-based cleanup.
Readiness retries cover only refused or reset connections during the fixture's idempotent startup GET.
The check permits at most six attempts within ten seconds, with a one-second delay, and records each failure.
HTTP, timeout and TLS errors stop the check without retrying. Provider validation runs once after readiness succeeds.
Source tests own authentication, ownership and port permutations.

## DCode Native Local Inference

The credential-free `inference-routing` job owns the real OpenShell boundary for
DCode local inference in `live/inference-routing.test.ts`.
TC-INF-15 rebuilds and restarts the authenticated owner, then runs DCode against
the recorded endpoint. It checks a bounded credential scan and denies an
unattached sibling access to that endpoint. TC-INF-16 runs DCode against a
credentialless endpoint and checks that upstream requests omit authorization.
Both cases use synthetic credentials and register cleanup before onboarding.
OpenShell commands use the fixture's explicit gateway environment because the
child environment does not inherit the active gateway selection.
Source tests own receipt validation, endpoint selection, configuration, and
lifecycle handoffs. The live cases own consumer execution, credential
substitution, and sandbox isolation.

## Config export E2E

The `config-export-*` selector aliases run existing E2E jobs and reuse their sandbox setup.
The job entry points remain directly under `live/`.
The shared export validation helpers live under [`live/config-export/`](live/config-export/).

| Migration feature | Selector or job | Export evidence |
| --- | --- | --- |
| Hosted inference | `config-export-inference-hosted-hermes` and the typed E2E targets | OpenAI-compatible hosted route YAML and Hermes launcher parity |
| Native OpenRouter | `hosted-inference-openrouter` (TC-INF-07 and TC-INF-07H) | OpenClaw and Hermes route YAML with the OpenRouter endpoint, model, and credential reference |
| Native NVIDIA Endpoints | `hermes-inference-switch` | OpenClaw and Hermes route YAML with the NVIDIA Endpoints URL, model, and `NVIDIA_INFERENCE_API_KEY` reference |
| Local inference | `config-export-inference-local` | Attached Ollama and managed vLLM YAML |
| Messaging | `config-export-messaging` | Hermes Discord export published by both launchers |
| Sandbox policies | `config-export-sandbox-policy` and the registry and Hermes jobs | An authored REST rule enforced in V0 and carried in the exported YAML, with the image policy sections omitted and reported, plus the base policy in the exported YAML |
| v1 validation | [Typed E2E targets](live/registry-targets.test.ts) | Required v1 parsing on Docker, export refusal on Podman, and evidence for targets that produce no sandbox |

The local inference, Hermes, messaging, and policy selectors reuse the `gpu-e2e`,
`security-posture-hermes`, `hermes-discord`, and `network-policy` jobs.
The typed jobs retain `config-export-evidence.v1.json` and the validated YAML on success.

[`config-export-inference-hosted.ts`](live/config-export/config-export-inference-hosted.ts) checks a
native hosted route after onboarding. It runs the installed Classic export, parses the unedited YAML
with the export contract, and requires one primary route that selects the
named hosted provider with the expected endpoint, model, and credential reference. The YAML must not
contain a managed service or the credential value. Every case exports before any rebuild or route
change. In E2E run 51124671804, export refused both OpenRouter sandboxes after their rebuild because
their managed startup profile no longer matched the one v1 export supports; the cause is not yet
known. TC-INF-07 and TC-INF-07H export their `NEMOCLAW_PROVIDER=openrouter` sandbox before their
rebuild checks. The OpenClaw and
Hermes NVIDIA Endpoints cases each onboard a separate `NEMOCLAW_PROVIDER=build` sandbox and run only
in the native NVIDIA variant of `hermes-inference-switch`. The OpenClaw case selects text-only input
because export refuses image input. Onboarding needs the provider key to verify the route; the
export check reads only the credential env name.

## Fixed hosted provider qualification

`live/inference-routing-provider-smoke.test.ts` owns the credential-backed OpenRouter smoke.
Select `openrouter` with `NEMOCLAW_INFERENCE_ROUTING_PROVIDER_SMOKE` to run both
OpenRouter agent cases.
Use an approved disposable environment and OpenRouter credential from its approved source.
These tests are outside the credential-free `inference-routing` PR lane.
A skipped OpenRouter case is missing qualification evidence.
TC-INF-05 uses the same probe for NVIDIA credential isolation.
Its separate environment, process, filesystem, and canary checks are replaced by the probe results;
support tests cover leak detection and control cleanup.

OpenRouter onboards OpenClaw and starts a fresh agent process.
The `hosted-inference-openrouter` target also onboards Hermes and Deep Agents Code with the same
OpenRouter key and model. The Hermes case requires a real turn before rebuild, a successful
`connect --probe-only`, and an immediate real turn after rebuilding without a fresh host credential.
If that turn fails, it records only bounded classifications of the sandbox credential environment,
managed config slots, and OpenShell provider attachment. It checks the reply even when
`hermes -z` exits zero.
The Deep Agents Code six-assertion case checks onboarding, credential isolation,
the native TOML route, and one fresh `dcode -n --json` response.
The OpenClaw case checks the native endpoint, credential placeholder,
selected adapter, response model, and nonempty answer.
The OpenRouter case switches the running sandbox to a second model and back.
After each successful switch, it requires a fresh OpenClaw response whose reported model matches the selection.
An unavailable or rate-limited intermediate model fails the first switch.
The case does not read either route. The `inference get` source tests cover recorded-model behavior.
After onboarding, the OpenRouter case runs one sandbox probe before its first native agent request.
The OpenRouter model-switch requests and follow-up agent responses do not repeat that scan.
The probe checks the raw environment and a bounded file sample for a salted fingerprint of the selected credential.
The probe tries `ps aux`, then `ps -ef`, to check process arguments.
If neither command returns process output, the case fails. Only the fingerprint enters the probe;
reports contain booleans and the sampled file count. A planted synthetic control confirms the scanner can detect a match.
The sample inspects up to 200 files smaller than 1 MiB, taking the first 64 KiB of each readable file.
This is not an exhaustive filesystem scan. The scan checks only sandbox environment variables, process arguments, and sampled files.
It does not prove credential isolation in host processes or upstream requests.
Separate smoke assertions check native configuration and require a fresh, nonempty provider response.
The Deep Agents Code case uses the same bounded credential scan before checking its generated
provider route and a fresh, nonempty JSON response. Deterministic tests own its resolver handle
rejection and credential binding.
Deterministic tests own protocol/header construction, ownership collisions,
sandbox isolation, restart, and failed-operation recovery.

The smoke requires the approved `NEMOCLAW_OPENROUTER_MODEL`; it does not select a default model.
Credentials remain in the test host environment and OpenShell provider store; artifacts redact them.
The cleanup helper destroys each test sandbox. The Deep Agents Code case checks sandbox absence even if onboarding fails.
The OpenClaw and Hermes cases check absence after successful onboarding; failed onboarding uses best-effort cleanup.
Neither path proves removal of credentials from the OpenShell provider store.
Discard the approved disposable gateway after each run, including failed onboarding. Use a fresh gateway for a retry.

Select `targets=hosted-inference-openrouter` explicitly.
This Docker target reuses `inference-routing-provider-smoke.test.ts` and the trusted E2E controller.
It requires explicit selection. Default suites and changed-file selection do not include it,
even when a workflow or provider source changes. Advisor can recommend the OpenRouter target.
Selection does not grant dispatch or credential access.
The credential-free `inference-routing` target remains separate.

OpenAI, Anthropic, Gemini, and Hermes Provider use deterministic source contracts for fixed
endpoint and method selection, request headers and body, native agent configuration,
provider-bound credentials, and rejection of crossed routes. OpenAI, Anthropic, and Gemini
also have response-parsing contracts. Hermes malformed HTTP 2xx body parsing is deferred
to #13290. Their four former credentialed selectors are unavailable. These contracts do not
demonstrate live upstream authentication, model availability, or a fresh remote answer.
That evidence is deferred for issues #12589 and #12955; neither issue waits on those E2Es.

Before dispatch, obtain an approved disposable environment and OpenRouter credential source.
Credential-bearing hosted runs require the canonical `e2e.yaml` workflow from `main`.
Branch-dispatched workflows receive no hosted-provider or registry credentials, even for an approved candidate.
The controller passes only `OPENROUTER_API_KEY` to the test step.
Set `NEMOCLAW_OPENROUTER_MODEL` to an approved model.
Missing credentials or models fail before onboarding. A selected test that skips cannot produce passing evidence.
The existing controller binds artifacts to the tested source revision and trusted workflow revision.
For an authorized hosted-provider candidate run, the trusted reporter comments on the PR after the selected jobs finish.
It rechecks the open PR's head, base, and repository before posting the candidate commit, workflow commit, selected results, and artifact link.
The artifacts retain scenario evidence and per-sandbox `cleanup.json` when produced. Inspect cleanup outcomes separately; missing evidence is not a pass.
A changed PR head or base rejects the comment. Other candidate dispatches retain their existing artifact-only reporting path.
For a manual same-repository PR run, GitHub workflow-dispatch permission authorizes the operator.
The controller verifies the open PR, repository, candidate commit, base commit, and workflow revision before credential forwarding.
Review the complete candidate diff and approve the selected credential source before dispatch.
Candidate-controlled host processes can read or copy the selected provider key while the test runs.
The sandbox isolation check does not attest isolation from those host processes.
Job cleanup and artifact redaction do not revoke the key or erase a copy made by candidate code.
Rotate or revoke the key in its issuing provider to remove later access.
Hermes interactive OAuth evidence is also deferred for Slice 2 (#12589).

The native NVIDIA `hermes-inference-switch` target enrolls Discord, rebuilds
the sandbox without host credential overrides, verifies the retained Discord
settings, requires healthy `status --json` output from `nvidia-prod`, and runs a Hermes turn.
The status call checks the installed guard through the CLI without a host key override.
This checks the live OpenShell credential
generation and archived-state restore boundary for #13633. The target uses its
public `NVIDIA_API_KEY` credential profile. The `hermes-discord` target retains
its internal hosted inference credential and Discord security checks.
Source tests own reference validation and settings preservation.
`support/hermes-discord-rebuild-contract.test.ts` checks the credential-profile
boundary and calls the same typed rebuild helper as the live test, including failure propagation. Each target
retains its existing cleanup and credential redaction.
Discord schema defaults and nonsecret generated environment lines are covered
by `test/generation/generate-hermes-config.test.ts`. Registry persistence is
covered by `test/state/registry.test.ts` and onboarding messaging tests. The
live target retains runtime credential isolation, policy denial, native
Discord transport, the published config export, and cleanup. The native switch
target owns post-rebuild inference and retained Discord settings.

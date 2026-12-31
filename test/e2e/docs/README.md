<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# NemoClaw E2E Fixtures

NemoClaw E2E now has one target execution model, Vitest as the harness and
GitHub Actions as the matrix. Vitest owns discovery, filtering, timeouts,
reporters, fixture lifecycle, skips, and CI integration. NemoClaw owns the
domain layer: target metadata, phase fixtures, product clients, evidence
artifacts, redaction, cleanup, expected-state probes, and typed assertion
helpers.

The retired typed-shell target runner is documented in
[`RETIREMENT.md`](./RETIREMENT.md). Do not add new durable behavior to the old
YAML/bash runner shape.

Direct E2E implementations now live in Vitest. The former
`test/e2e/test-*.sh` entry points have been removed.

## Sources Of Truth

| Task | Source |
| --- | --- |
| Live target IDs and metadata | `test/e2e/registry/registry.ts`, `test/e2e/registry/definitions/baseline.ts` |
| GitHub Actions matrix emission | `test/e2e/registry/run.ts --emit-live-matrix` |
| Live target execution | `test/e2e/live/registry-targets.test.ts` |
| Homogeneous target catalogue and execution | [Catalogue Targets](../README.md#catalogue-targets) |
| Main-push and manual selection | `tools/e2e/workflow-plan.mts` |
| Phase fixtures and clients | `test/e2e/fixtures/` |
| Expected-state probes | `test/e2e/registry/expected-states.ts` |
| Product-facing setup/onboarding state | `test/e2e/manifests/*.yaml` |
| Migration status and retirement decisions | GitHub issues and pull requests |

## Target Model

The typed registry still describes targets as layered metadata:

```text
base environment
  -> onboarding profile / manifest
    -> expected state
      -> optional lifecycle profile
        -> suite metadata for migration tracking
```

Live execution happens through shared fixtures:

- `environment` checks CLI/install/runtime readiness.
- `onboard` performs supported onboarding profiles.
- `lifecycle` performs supported post-onboard mutations.
- `stateValidation` normally probes host-observable expected state before
  configuration export. Targets with ordered cloud checks run it after export
  so those checks can first restore any export-relevant settings they change.
- `configExportValidation` runs against the retained state. Each typed target
  declares one config export expectation:
  - `required` must match the target manifest, live sandbox registry, and
    effective network policy.
  - `expected-refusal` must complete with its declared category without
    creating a file.
  - `no-usable-sandbox` must record an expected preflight or onboarding
    failure. State validation must also prove that the sandbox is absent. This
    expectation does not invoke config export.

  The missing-custom-presets target fails after creating its sandbox. It must
  validate that retained sandbox and export its configuration with `required`.
  The onboarding fixture still requires the missing-presets failure. Export
  validation checks the retained runtime configuration, not onboarding completion.

  OpenClaw cloud targets that require export select text-only input at
  onboarding because the v1 export format cannot represent image input.

  The typed registry targets ask the `cloud-openclaw` onboarding for one
  read-only host mount at `/sandbox/e2e-host-mount` on Docker rows; other
  callers onboard without one. Its host directory holds one file with a random
  sentinel, and cleanup removes the directory after the sandbox. Podman refuses
  host mounts, so its rows onboard without one. For a mounted sandbox,
  `required` export also needs exactly one `omitted hostMounts` report line that
  names the mount's host directory, target, and `readOnly: true`. The report
  may not contain the sentinel, and the YAML may contain neither the sentinel
  nor the mount paths.

- `artifacts`, `secrets`, `cleanup`, and `shellProbe` provide shared fixture
  services.
- The automatic `progress` fixture reports the ordered semantic phase plan for
  each `e2e-live` case. Normal output contains the target/scenario identity,
  immediate phase starts and completions, and phase plus total durations. The
  harness appends `release registered E2E resources` to cover registered
  cleanup. After five minutes in one phase, a content-free stall diagnostic
  adds child-output age, current redacted command or cleanup activity, and
  runner resources; it repeats every ten minutes while the phase remains
  active.
- Credential-free integration tests selected by the shared E2E planner use the
  lightweight `workflow-e2e-test` fixture for the same progress and artifact
  contract without depending on the stateful live fixture services.

The `test/e2e/fixtures/` path is fixture/support code, not a test
harness or runner. Vitest remains the only test harness.

Before it validates deployment semantics, the config export fixture scans raw
export text for literal known fixture secrets, wrapped or YAML-escaped base64
and base64url forms, and literal, escaped, wrapped, or encoded internal
credential transport markers. It separately checks decoded YAML scalar keys
and values, including binary scalars, for literal or encoded secrets and
internal transport markers.
The fixture caps each exporter stdout and stderr stream at 64 KiB. Effective
policy stdout is limited to 1 MiB; truncated observations fail before export.
Before reading or retaining an export, it opens the file without following symbolic
links.
The open descriptor must identify a regular file with exactly one hard link,
no larger than 1 MiB. After the descriptor read, the published path must still
identify the same device and inode with exactly one hard link. The fixture
rejects a replacement or an added hard link. It
creates the export in a private temporary directory, registers cleanup before
it invokes the CLI, and removes the directory before it writes retained evidence.

For `required` coverage, the fixture checks the producer-owned v1alpha1 envelope
and all fields used in its semantic comparison. Cross-branch import
compatibility remains a separate contract. Semantic expectations remain
independent of the exporter. The fixture reads the target manifest and host
registry directly, then queries the effective policy through the OpenShell CLI.
It captures these expectations before it invokes config export, so exporter-side
mutations cannot redefine the expected deployment state. It also compares the
registry before and after the command. It rejects an unsafe registry inference
endpoint before invoking export or publishing endpoint data in evidence.
Policy reads and config export use the same filtered host environment as
onboarding and state validation, preserving configuration paths and runtime
selection without passing undeclared credentials. When the hosted inference
adapter is active, its `compatible-endpoint` binding maps the manifest's
`NVIDIA_INFERENCE_API_KEY` reference to `COMPATIBLE_API_KEY`; other credential
references must still be declared by the manifest.

The typed live-target timeout contract budgets a two-minute config export
ceiling for `required` and `expected-refusal`. A `required` target also budgets
a one-minute effective-policy read. A `no-usable-sandbox` target adds neither
ceiling because it does not invoke config export. The
`dcode-rebuild-invalid-credential` target has a 130-minute base budget for its
lifecycle and ordered cloud checks. With required export, its default test
timeout is 133 minutes and its job ceiling is 153 minutes.
`NEMOCLAW_TEST_TIMEOUT`, in milliseconds, can raise but cannot
lower the derived test timeout. The derived job ceiling keeps at least 20
minutes of headroom and rounds up to a whole minute.

The `config-export-evidence.v1.json` artifact binds each result to the source
revision, CLI version, and compiled CLI entry-point hash. Each record includes
elapsed time and a structured command outcome when the fixture invokes the
CLI. A timed-out, signaled, or otherwise incomplete command fails as a
transport error before refusal classification. Successful `required` evidence
includes the exact validated export bytes, byte count, and SHA-256 hash after
the security checks and cleanup pass. It also publishes those exact bytes as
`config-export.yaml` so reviewers can inspect and parse the exported document
directly. Refusal and failure evidence do not publish the YAML file or export
metadata.
Its failure stage distinguishes transport errors from export failures, while
cleanup has its own diagnostic so it cannot hide the primary failure. Evidence
diagnostics are bounded and remove literal, encoded, wrapped, or escaped known
secrets and internal credential transport markers before publication.

The secret scan covers registered fixture values, not arbitrary unregistered
secrets. Review selected exports before retaining them as migration fixtures.

OpenClaw failure probes read only regular, single-link log files without following symlinks.
They omit log content above 16 KiB or changed during the read, so truncation cannot split a credential before host redaction.
Oversized files retain size and permission metadata for diagnosis.

When the missing-custom-presets target fails before its expected policy rejection, it captures these bounded, redacted failure probes before cleanup.
The probes also capture unexpected JavaScript failures; they do not change the onboarding result or the required policy rejection.
Container probes use a resolved full container ID and never delete resources or retry onboarding.

The `full-e2e` restart probe selects a UUID-scoped native OpenClaw provider using the already-tested model and route.
Source installs use `inference.local`; the Brev Launchable uses the native NVIDIA endpoint with its supervisor-issued credential handle.
After NemoClaw stop/start, a gateway-only turn must report that provider and model before the probe restores the original selection.
The probe removes its temporary native entries before the launch checks.
The fixture contains no provider credentials. It sends a JSON patch to native OpenClaw through stdin.

The restart probe no longer rereads native configuration to clone and validate a provider.
The preceding inference turn already verifies the selected model and route.
Native `config validate` and the post-restart gateway turn retain the live configuration and inference checks.
UUID-scoped names replace the fixed-name collision checks; the fixture does not copy existing aliases or credentials.
Patch construction and unique names are tested in `full-e2e-native-model.test.ts` in `e2e-support`.
The removed config-reader and child-error-redaction checks belonged to the deleted cloning command.
Native CLI output still uses the fixture's redaction path.
The live credential scan, launch-readiness checks, restoration, and temporary-entry cleanup remain unchanged.

After a live target succeeds, the E2E workflow requires
`config-export-evidence.v1.json`. It also requires `config-export.yaml` when
the evidence classification is `success`; `expected-refusal` and
`no-usable-sandbox` do not publish YAML. A missing required file fails the
target job.

`suiteIds` remain metadata for reporting and migration planning. They do not
dispatch shell validation suites.

## Selecting One Target

`.github/workflows/e2e.yaml` runs one matrix target by passing its ID through
`TARGET_ID`. The workflow selects the test title with the stable
`-t "^${TARGET_ID}:"` prefix. The title suffix contains the observable outcome,
agent runtime, and environment or inference endpoint. The selector performs the
restriction; `TARGET_ID` alone does not limit which targets run.

The `generate-matrix` job resolves dispatch input through `requireTargets`, so
an unknown id fails there before any target job starts.

`test/e2e/live/registry-targets.test.ts` resolves `TARGET_ID` through the same
registry at module load, which covers a run that sets it another way. An ID no
target declares fails collection with `Unknown target '<id>'. Available
targets: ...`, and an empty ID fails with `Selected target ID '' is not safe
...`. Without those checks, either ID would build a selector that matches
nothing and can exit 0 without executing a target. An unsafe ID also fails with
`Selected target ID '<id>' is not safe ...`; regex-shaped IDs can otherwise
broaden the selector and run unintended live targets. This module-load guard
protects the registry-target catalogue when collection includes
`registry-targets.test.ts`. Both `npm run test:live-e2e` and
`npm run test:e2e-phases:check` include that file, but a collection command that
omits it does not run this guard.

Every typed-registry declaration must have executable platform, install,
runtime, and onboarding routes plus resolved coverage metadata and a config
export expectation. A declared lifecycle route must also be executable.
Registry construction rejects invalid declarations. Proposed combinations
belong in planning issues until their live fixtures exist; they must not be
added as empty skipped tests. Selecting a removed or unknown target ID fails
and lists the available IDs.

## Run Live E2E Locally

Review the selected revision and local changes before running setup or live E2E on your workstation.
A detached worktree shares host privileges, credentials, and Docker access.
Run source you have not reviewed and trusted in a disposable isolated environment.
Keep workstation credentials and its Docker socket outside that environment.
Supply only test-specific credentials and follow the selected test's cleanup and revocation contract.

Run `test:live-e2e` from the checkout whose source you want to test. The command
deletes and rebuilds `dist/` from source in that checkout before Vitest starts.
It includes tracked and untracked source inputs, runs selected test files serially,
and does not retry a failed test. It deletes direct edits under generated `dist/`
and `nemoclaw/runner-dist/` paths.

| Goal | Checkout | Command |
| --- | --- | --- |
| Run one test file with local changes | Current working tree | `npm run test:live-e2e -- test/e2e/live/<name>.test.ts --silent=false --reporter=default` |
| Run all locally eligible live test files | Current working tree | `npm run test:live-e2e -- --silent=false --reporter=default` |
| Run one test file at a commit | Detached worktree at the commit | Use the same focused command in that worktree. |
| Run all locally eligible live test files at a commit | Detached worktree at the commit | Use the same aggregate command in that worktree. |

A local aggregate run is not the GitHub full E2E matrix. Tests that require another
platform, runner, credential, service, or explicit target-specific opt-in can skip
or fail locally. GitHub Actions owns those job capabilities and the strict full-run
aggregate. Interactive TUI targets require the `expect` utility on the local runner.
For trusted GitHub runs targeting the latest PR commit or current `main`, follow
[Run Maintainer E2E](../../../.agents/skills/nemoclaw-maintainer-e2e/SKILL.md).

### Run the current working tree

Use a repository-relative test file to select one live E2E implementation.
Add `-t` when the file contains more than one test and you need one named case:

```bash
npm run test:live-e2e -- \
  test/e2e/live/<name>.test.ts \
  -t '<test-name-regex>' \
  --silent=false --reporter=default
```

Omit `-t` to run the complete file. Omit the test file to collect every
`e2e-live` test file that the local host can run. That aggregate tests `HEAD`
only when `git status --short` is empty. Otherwise, it tests working-tree source.

Review the selected test's environment checks and cleanup contract before you start
it. Live tests can install software and mutate Docker, OpenShell, sandbox, and
external-service state.

### Run a commit without changing the current checkout

Create a detached worktree, prepare that checkout, and run the selected command
inside it:

```bash
SHA='<commit-sha>'
COMMIT="$(git rev-parse --verify "${SHA}^{commit}")"
WORKTREE="$(mktemp -d -t nemoclaw-e2e-XXXXXXXX)"
rmdir "$WORKTREE"
git worktree add --detach "$WORKTREE" "$COMMIT"
(
  cd "$WORKTREE"
  npm run dev:setup
  NEMOCLAW_E2E_EXPECTED_SHA="$COMMIT" npm run test:live-e2e -- \
    test/e2e/live/<name>.test.ts \
    -t '<test-name-regex>' \
    --silent=false --reporter=default
)
```

Omit `-t` to run the complete file. Omit the test file for the aggregate local
run. The detached worktree selects the commit. `NEMOCLAW_E2E_EXPECTED_SHA` supplies
that identity to tests that consume it. Do not use it in a dirty checkout to claim
that a run tested only the named commit.

The subshell returns to the primary checkout and leaves the worktree in place.
Remove external resources recorded by a failed test. Preserve any needed artifacts.
Then run `git worktree remove "$WORKTREE"`.

## Inspect E2E Selection and Support

```bash
# List canonical target ids
npx tsx test/e2e/registry/run.ts --list

# Emit the GitHub Actions fan-out matrix payload
npx tsx test/e2e/registry/run.ts --emit-live-matrix

# Emit the matrix for selected target ids
npx tsx test/e2e/registry/run.ts --emit-live-matrix --targets ubuntu-repo-cloud-openclaw

# Fixture/support tests
npx vitest run --project e2e-support --silent=false --reporter=default

# Validate every live test and workflow-selected integration test without running bodies
npm run test:e2e-phases:check

# Rank one or more downloaded/extracted live artifact directories
npm run test:runtime-audit -- e2e-artifacts/run-1 e2e-artifacts/run-2
```

After an eligible `E2E main` or `E2E v0` push workflow completes, `E2E / Main Retry Evidence` records its conclusion and source-attempt evidence.
It does not request a broad failed-job or workflow rerun.
An E2E test can retry an external operation only through its checked-in bounded policy.
The observer records `passed-first-attempt`, `passed-after-retry`, `failed-no-retry`, or `ignored`.
The `flaky` field is `true` only for `passed-after-retry`.
`Automation / Recover Platform CI Runner` separately owns one rerun of an eligible `CI / Platform Compatibility` push with authenticated GitHub-hosted runner-loss evidence.

After the observer evaluates attempt N, it uploads an artifact named for that
attempt. The artifact contains one `attempts` entry for each source attempt through
N. `totalRunnerMinutes` is the sum across those entries. If evaluation or file
creation fails, the upload step warns that the file is missing and publishes no
evidence artifact. The observer ignores manual PR runs and a run
superseded by a newer push on the same source branch.

The application now lives on `v0`; `main` identities are retained for historical evidence.
Native qualification binds the dispatch ref, current PR base branch, producer run, and
every receipt to the same branch and immutable base commit. For a `v0` consumer, base-image
publication may use workflow metadata marked `deleted` because the workflow is absent
from the new default branch. Both `v0` publications and eligible historical `main`
publications remain selectable in ordinary push verification and historical lookup.
Commit ancestry determines proximity before the `v0` preference breaks a tie.
This metadata exception does not apply to a `main` consumer or disabled workflows.
llama.cpp publication uses a `v0` signing identity,
while historical `main` signatures remain verifiable.
Ordinary `v0` push E2E also accepts this metadata state while retaining publisher-job,
run-provenance, and whole-workflow success checks. It does not select only completed
successful runs before verification, so a newer failed publication cannot be hidden.

GitHub schedules `workflow_run` controllers from the repository default branch (`v1`
after the migration). Updating `v0` alone does not deploy those controllers on `v1`.
Maintainers must deploy them there before automatic review-admission refresh, retry
evidence, or hosted-runner recovery can run. Protected runner and environment rules must
also permit the trusted `v0` workflow. The Launchable image producer belongs to
`brevdev/nemoclaw-image` and still uses that repository's `main` branch.

During fixture teardown, every passing or failing live test writes
`test-progress.json` beside its other target artifacts. The runtime audit
groups those files by target, optional shard, and test name, then reports
median, p95, maximum, p95-minus-median variability, and the slowest observed
phase with its duration and outcome. Push and ordinary manual workflows
publish the current run's table in the GitHub Actions scorecard summary. The
summary reads the target identity from `E2E_TARGET_ID`, falling back to the
Actions `GITHUB_JOB`, and reads `NEMOCLAW_E2E_SHARD` when set. It retains
overall start, finish, and duration, and records each declared or harness-owned
phase's start, finish, duration, outcome, child-output event count, and
last-output timestamp. Use several recent workflow artifact directories to
distinguish a consistently expensive test from a variable one.

Normal phase output repeats the workflow target and test scenario because a
long-running Actions step may not expose Vitest's final report yet. It reports
the current position and semantic label, total and phase elapsed time, and the
outcome when that phase ends:

```text
[e2e target="token-rotation" scenario="rotates a live sandbox credential"] [phase 1/4] started: provision a clean sandbox (total 0s; phase 0s)
[e2e target="token-rotation" scenario="rotates a live sandbox credential"] [phase 1/4] completed: provision a clean sandbox — passed in 48s (total 48s)
[e2e target="token-rotation" scenario="rotates a live sandbox credential"] [phase 2/4] still running: exercise token rotation (total 5m 48s; phase 5m; child output 12s ago; activity command: credential-rotation; ...)
[e2e target="token-rotation" scenario="rotates a live sandbox credential"] [phase 4/4] event: cleanup started: destroy sandbox e2e-token-rotation (total 6m; phase 0s)
[e2e target="token-rotation" scenario="rotates a live sandbox credential"] [phase 4/4] completed: release registered E2E resources — passed in 6s (total 6m 6s)
```

The `still running` line first appears after five minutes in the same phase and
then every ten minutes. Shell probes update child-output liveness and redacted
command activity automatically, but that detail remains hidden until the stall
threshold. Automatic child-output observation forwards only the event timestamp
and stream name, never the output contents.
Use `progress.event("literal content-free status")` only for immediate semantic
events such as an operation timeout, retry cleanup, backoff, or the next
attempt. Event labels are logged, so never include child output, request data,
credentials, or tokens.
For the stateful live fixture, the harness-owned final phase captures registered
cleanup duration, failures, and stalls; each registry entry reports a redacted
start/outcome event and is shown as the active cleanup operation in a stall
heartbeat. Workflow-selected integration tests declare their own final release
phase. Soft assertion failures are recorded against the semantic phase where
they occurred, while successful resource release retains its own `passed`
outcome.

Every `e2e-live` test and every credential-free integration test selected by
the shared E2E planner must declare two to twelve behavior-specific phases and
transition through them in order. For example:

```typescript
const PHASES = [
  "provision a clean sandbox",
  "exercise token rotation",
  "verify the rotated credential",
] as const;

test(
  "rotates a live sandbox credential",
  { meta: { e2ePhases: PHASES } },
  async ({ progress }) => {
    await provisionSandbox();
    progress.phase("exercise token rotation");
    await rotateCredential();
    progress.phase("verify the rotated credential");
    await verifyCredential();
  },
);
```

Use phases for meaningful scenario boundaries, not individual commands. Labels
must be unique within the plan; generic labels such as `setup`, `execute`,
`verify`, and `test body` are rejected. Pass each phase label as a string
literal so the collection-only checker can validate the transition without
executing the test body; variables and array lookups are rejected. A phase
transition may skip optional intermediate phases, which are recorded with a
`skipped` outcome, but it cannot move backward or select an undeclared label.
When a module has multiple tests, including tests with the same phase plan,
keep each literal transition inside its owning test callback so the checker can
attribute it to that case. A helper may own the operational boundary by
accepting a callback that performs the transition.
Completed phases use `passed`, `failed`, or `skipped` outcomes. A passing path
must enter the final declared phase before returning, or fixture teardown fails
the test. In `e2e-live`, do not declare or enter
`release registered E2E resources`; the stateful harness appends and enters it
automatically after the test's phase plan. Workflow-selected integration tests
own and enter their final release phase.
`npm run test:e2e-phases:check` collects every `e2e-live` module plus the
workflow-selected integration modules from the authoritative shared-job plan.
It rejects missing or invalid plans without executing test bodies. Live modules
must import `fixtures/e2e-test.ts`; selected integration modules must import
`fixtures/workflow-e2e-test.ts` and declare their final release phase explicitly.
The same check audits direct child-process boundaries reachable through shared
E2E helpers. Prefer `ShellProbe`; a long-lived process that cannot use it must
live in an explicitly audited progress-aware boundary, close its activity on
exit, and report child output only as `{ stream, atMs }`. Blocking child-process
calls require a positive timeout shorter than the first heartbeat plus
`killSignal: "SIGKILL"`, so that timeout cannot be ignored. Raw output belongs
only in redacted artifacts.

Audited subprocess helpers require the fixture-provided frozen, canonical
`progress` capability. Forward that object unchanged instead of copying
it or constructing a look-alike or no-op adapter. A module-private brand,
runtime registry, frozen-object check, type system, and semantic checker enforce
this boundary.

Progress callbacks are diagnostic-only: callback failures must not change
command execution, test outcomes, or registered resource release.

The retired `--emit-matrix` and `--plan-only` paths must not be reintroduced.

When you add or make a non-comment source change to a live E2E test or a
`test/e2e/live/` helper, update `test/e2e/mock-parity.json`. List each changed
helper under `liveSources` for its owning live test. Also list each explicitly
owned `test/e2e/fixtures/` source under `liveSources` for every owning live test.
The same mapped fast-test rule applies to changes in those shared fixtures.
Removing an owner in the same PR does not remove its base-manifest fast-test
requirement for a changed or deleted fixture.
Unrelated fixtures do not need an owner. If the entry has mapped
fast tests, make a non-comment source change to at least one mapped fast test
in the same PR. Use
`liveOnlyReason` only when no fast test can reproduce the contract. The PR and
`main` CLI coverage shards enforce this changed-file policy alongside the
`e2e-support` project without requiring an immediate backfill of untouched
tests.

## Repository Layout

```text
test/e2e/
  docs/                  # Fixture guide, migration notes, retirement record
  fixtures/              # Vitest fixtures, clients, redaction, artifacts, cleanup
  live/                  # Opt-in live E2E target tests
  manifests/             # Product-facing NemoClawInstance desired state
  mock-parity.json        # Changed live-test to fast-test parity decisions
  registry/              # Typed registry, matrix helpers, expected states
  support/               # Fast fixture/support and metadata tests
```

## CI Entry Points

- `tools/advisors/risk-plan.mts` is the small deterministic recommendation policy
  used by PR Review Advisor. It maps changed runtime surfaces to invariant
  families and canonical `e2e.yaml` jobs; it does not dispatch E2E.

- `.github/workflows/e2e.yaml` compares the before and candidate commits on each
  push to `main` or `v0`, then selects the catalogue targets and retained workflow jobs
  that own the changed files.
  Runner, credential, evidence, and cleanup requirements remain job-specific.
  A maintainer can also dispatch the trusted base-branch workflow against the latest
  commit from an open PR whose source branch is in `NVIDIA/NemoClaw`. The manual path validates the actor,
  PR number, PR source repository, candidate commit SHA, base commit SHA,
  workflow SHA, review reason, and allowed jobs, targets, and Launchable
  combination before candidate checkout.
  A trusted native runtime producer run requires its branch to match the PR base branch and its executing workflow
  commit and `workflow_sha` input to equal the PR-recorded base commit.
  The producer accepts only a same-repository PR and the first workflow attempt.
  The host-side preparation step receives the long-lived `NVIDIA_API_KEY`
  repository secret in its environment. It creates runner-local registry
  authentication and pulls pinned GPU images. It then deletes the registry
  authentication file and unsets the variable before the separate candidate
  installer or live-test process starts. Cleanup removes runner-local registry
  authentication but does not revoke the key. The key remains valid in the
  issuing NVIDIA service until it expires or that service revokes it.

  Manual PR E2E rejects fork sources, including NVIDIA sibling repositories.
  Review and adopt fork contributions onto a repository branch before dispatch.
  Repository writers are trusted to populate the shared compiled cache before merging.

  For a PR revision run, leave `jobs` and `targets` empty for all default-selected
  workflow E2E, catalogue profiles, shared tests, and registry targets.
  `Exact staging Brev Launchable` requires its separate opt-in.
  Supported jobs and targets can also be selected individually.
  Refer to [NemoClaw E2E CI](../README.md).

- `.github/workflows/e2e.yaml` runs selected or all supported live E2E targets and uploads an explicit artifact allowlist.
  The shared E2E uploader retains per-target JSON summaries and command-evidence directories for 14 days.
  The native runtime aggregate upload retains `native-runtime-qualification-<candidate-sha>` for 30 days.
  Final OpenShell gateway-auth artifacts pass a fail-closed safety scan after
  cleanup. The scanner copies safe files into a private staging directory,
  scans that copy again, and adds a marker bound to the current Actions run ID
  and attempt. Unsafe source files are quarantined or deleted. The workflow
  uploads only the staged copy, so later changes to the source directory cannot
  alter the approved payload.
  The allowlist includes each target's sanitized onboard timing summary at
  `e2e-artifacts/live/<target>/cloud-onboard-trace-timing-summary.json`.
  Raw onboard traces stay under the runner temporary directory and are deleted
  before artifact upload.
  These per-target timing summaries are artifact evidence only.
  The Slack and GitHub scorecard timing comparison remains scoped to the
  dedicated `cloud-onboard` artifact.
  Manual PR runs attach `test/e2e/risk-signal-reporter.ts` to live Vitest
  invocations and suppress PR reporting and scorecards. Each risk signal binds
  its result counts to the expected and tested candidate SHA, correlation ID,
  job ID, and shard ID. The workflow boundary requires every selected job shard
  to upload its evidence artifact.
- `.github/workflows/platform-vitest-main.yaml` publishes `CI / Platform Compatibility`.
  It runs the Ubuntu 26.04 compatibility contracts and four full-suite Vitest shards on each of macOS and WSL.
  Runs for the same ref are serialized and retained instead of being canceled by a newer push, preserving distinct-commit evidence on `main`.
  Each macOS Vitest shard has a 30-minute budget.
  The independent `macos-live-e2e` job installs pinned OpenShell and has a 150-minute budget, including its 70-minute live test and cleanup.
  WSL shard 1 has a 180-minute budget for root-required contracts and live E2E; the other shards have 90 minutes.
  WSL stops Docker before non-live Vitest and starts it afterward only for the main-only live path.
  The independent macOS job and WSL shard 1 run focused live E2E only when the run tests `main` and Docker is available.
  Otherwise, those live tests skip and the platform contracts remain as evidence.
  This conditional result is platform evidence, not `Release qualification`.
  The live steps give candidate test code the job-scoped `GITHUB_TOKEN` and repository `NVIDIA_INFERENCE_API_KEY`.
  The macOS step sets both in its process environment.
  The WSL step uses the trusted PowerShell helper to forward both into the WSL test process.
  The workflow sets these credentials only for the live steps, but candidate code can copy either value while a step runs.
  GitHub invalidates `GITHUB_TOKEN` after the job.
  `NVIDIA_INFERENCE_API_KEY` remains valid until it expires or is revoked; the workflow does not revoke it.
- `.github/workflows/portable-profile-e2e.yaml` provides experimental portable-profile evidence on matching `main` changes or manual dispatches.
- The explicit-only `portable-hermes-finalization` job in `.github/workflows/e2e.yaml`
  runs the portable-profile scenario on the reviewed x86-64 NVIDIA GPU runner with
  rootless Podman 5.7. Select `jobs=portable-hermes-finalization` to choose
  Podman, including when you also select `targets`. The scenario includes the
  receipt-bound Hermes build,
  publication, and OpenShell create transaction. A failed sandbox or Hermes image
  build retains a bounded error category and process result without raw build output.
- `.github/workflows/podman-cpu-proof.yaml` provides PR-only experimental runtime evidence with Docker disabled.
- `.github/workflows/sandbox-images.yaml` provides reusable image build and test evidence through manual dispatch and `workflow_call`.
  `.github/workflows/e2e.yaml` selects free-standing jobs, including `whatsapp-qr-compact` and `ollama-auth-proxy`.
- The `staging-brev-launchable` job validates the baked candidate in
  preinstalled mode. Generic Brev VMs with source overlays are not a
  qualification boundary.
- `vitest.config.ts` contains `e2e-support` for fast fixture/support tests and
  `e2e-live` for opt-in live target execution. The PR and `main` CLI coverage
  shards include `e2e-support` for code changes; they never opt into live
  targets.

## Migration Tracking

Migration status is tracked outside the repository. GitHub issues and pull
requests are the source of truth for script-by-script state, ownership,
replacement E2E coverage, and retirement decisions.

GitHub issues and PRs own changing migration status. The key issues are:

- #3588: parent layered E2E architecture epic
- #4941: Vitest fixtures as the target execution model
- #4990: phase fixtures and registry-driven live discovery
- #5098: direct former bash-suite migration epic

The former repo-local migration ledger and generated assertion inventories are
removed because they duplicated live GitHub state and drifted quickly. The
durable guardrails are workflow contract tests and source-shape checks that
verify CI calls Vitest directly and the removed shell suite does not come back.

Prefer new E2E coverage in Vitest fixtures. When shell, installer, process,
platform, or full user-flow behavior is the contract, invoke that real boundary
from the E2E test rather than preserving a second durable runner.

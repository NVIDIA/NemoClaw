#!/bin/bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Case: same-name managed DCode --fresh re-onboard preserves complete native config (#11767).
#
# Start from the typed target's stock DCode sandbox, seed its config with benign
# declared and unrecognized native state, and re-onboard the same name with the
# same route. The live identity, host status, registry, and byte-identical config
# must all survive before the remaining DCode runtime checks execute.

set -euo pipefail

SANDBOX_NAME="${SANDBOX_NAME:-${NEMOCLAW_SANDBOX_NAME:-}}"
REPO="${REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)}"
CLI="${NEMOCLAW_CLI_BIN:-${REPO}/bin/nemoclaw.js}"
PREFIX="04-deepagents-code-fresh-reonboard"
HOSTED_ENDPOINT="${NEMOCLAW_ENDPOINT_URL:-https://inference-api.nvidia.com/v1}"
HOSTED_ENDPOINT="$(node --no-warnings "${REPO}/test/e2e/e2e-cloud-experimental/normalize-hosted-endpoint.ts" "$HOSTED_ENDPOINT")"
DCODE_PROVIDER="$(node --no-warnings "${REPO}/test/e2e/e2e-cloud-experimental/normalize-hosted-endpoint.ts" "$HOSTED_ENDPOINT" --dcode-provider)"
DCODE_IDENTITY_PROVIDER=compatible-endpoint
if [ "$DCODE_PROVIDER" = openrouter ]; then
  DCODE_IDENTITY_PROVIDER=openrouter
fi
CREDENTIAL_CANARY="nemoclaw-dcode-config-get-canary"
REJECTED_MUTATION_MODEL="nemoclaw-rejected-config-mutation"
PERSONAL_LOGIN_PROFILE="/sandbox/.bash_profile"
HOSTILE_LOGIN_FALLBACK="/sandbox/.bash_login"
HOSTILE_PROFILE_MARKER="/tmp/nemoclaw-dcode-hostile-profile-loaded"
HOSTILE_SHELL_ENV="/sandbox/.nemoclaw-dcode-hostile-bash-env"

fail() {
  printf '%s: FAIL: %s\n' "$PREFIX" "$1" >&2
  exit 1
}

pass() {
  printf '%s: OK (%s)\n' "$PREFIX" "$1"
}

sandbox_exec() {
  openshell sandbox exec --name "$SANDBOX_NAME" -- bash -c "$1" 2>&1
}

cleanup_personal_profile_probe() {
  local resource_handle
  resource_handle="$(runtime_resource_handle)" || return 0
  privileged_exec "$resource_handle" /bin/sh -c \
    "rm -f '$PERSONAL_LOGIN_PROFILE' '$HOSTILE_LOGIN_FALLBACK' '$HOSTILE_PROFILE_MARKER' '$HOSTILE_SHELL_ENV'" \
    >/dev/null 2>&1 || true
}

runtime_resource_handle() {
  NEMOCLAW_E2E_SANDBOX_NAME="$SANDBOX_NAME" node <<'NODE'
const { resolvePrivilegedSandboxTarget } = require("./dist/lib/sandbox/privileged-exec.js");

const target = resolvePrivilegedSandboxTarget(process.env.NEMOCLAW_E2E_SANDBOX_NAME);
process.stdout.write(target.resourceHandle);
NODE
}

privileged_exec() {
  local expected_resource_handle="$1"
  shift
  NEMOCLAW_E2E_EXPECTED_RESOURCE_HANDLE="$expected_resource_handle" \
    NEMOCLAW_E2E_SANDBOX_NAME="$SANDBOX_NAME" \
    node - "$@" <<'NODE'
const { executePrivilegedSandboxCommand } = require("./dist/lib/sandbox/privileged-exec.js");

const command = process.argv.slice(2);
const result = executePrivilegedSandboxCommand(
  process.env.NEMOCLAW_E2E_SANDBOX_NAME,
  command,
  {
    expectedResourceHandle: process.env.NEMOCLAW_E2E_EXPECTED_RESOURCE_HANDLE,
    sanitizeEnvironment: true,
  },
);
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exit(result.status ?? 1);
NODE
}

dcode_identity() {
  # Use the image-owned absolute launcher path so identity checks do not
  # depend on the shell PATH.
  openshell sandbox exec --name "$SANDBOX_NAME" -- /usr/local/bin/dcode identity 2>&1
}

identity_field() {
  local output="$1"
  local field="$2"
  printf '%s\n' "$output" | sed -n "s/^${field}:[[:space:]]*//p" | tail -n1
}

assert_identity() {
  local output="$1"
  local model="$2"
  local phase="$3"
  local route provider observed_model endpoint
  route="$(identity_field "$output" Route)"
  provider="$(identity_field "$output" Provider)"
  observed_model="$(identity_field "$output" Model)"
  endpoint="$(identity_field "$output" Endpoint)"
  [ "$route" = "inference" ] || fail "$phase identity route is '${route:-missing}'"
  [ "$provider" = "$DCODE_IDENTITY_PROVIDER" ] || fail "$phase identity provider is '${provider:-missing}'"
  [ "$observed_model" = "${DCODE_PROVIDER}:${model}" ] || fail "$phase identity model is '${observed_model:-missing}'"
  [ "$endpoint" = "$HOSTED_ENDPOINT" ] || fail "$phase identity endpoint is '${endpoint:-missing}'"
}

is_positive_integer() {
  [[ "$1" =~ ^[1-9][0-9]*$ ]]
}

wait_for_status_after_reonboard() {
  local attempt attempts delay_seconds status_json status
  attempts="${NEMOCLAW_E2E_DCODE_STATUS_ATTEMPTS:-5}"
  delay_seconds="${NEMOCLAW_E2E_DCODE_STATUS_DELAY_SECONDS:-5}"
  is_positive_integer "$attempts" || fail "status attempts must be a positive integer"
  [[ "$delay_seconds" =~ ^[0-9]+$ ]] || fail "status retry delay must be a non-negative integer"

  for ((attempt = 1; attempt <= attempts; attempt++)); do
    if status_json="$("$CLI" "$SANDBOX_NAME" status --json)"; then
      printf '%s\n' "$status_json"
      return 0
    else
      status=$?
    fi
    if [ "$attempt" -lt "$attempts" ]; then
      sleep "$delay_seconds"
    fi
  done

  printf '%s\n' "$status_json"
  return "$status"
}

seed_config_source() {
  cat <<'PY'
import os
from pathlib import Path
import sys
import tomllib
import tomli_w

path = Path("/sandbox/.deepagents/config.toml")
model, credential_canary, expected_provider = sys.argv[1:]
original = path.read_text(encoding="utf-8")
config = tomllib.loads(original)
assert config["models"]["default"] == f"{expected_provider}:{model}"
config["update"] = {"check": True, "auto_update": True}
config["ui"] = {"show_scrollbar": True, "show_url_open_toast": False, "theme": "discard"}
config["threads"] = {
    "relative_time": False,
    "sort_order": "created_at",
    "columns": {"initial_prompt": False},
}
config["agents"] = {"startup_command": "discard"}
config["headers"] = {"authorization": credential_canary}
config["hooks"] = {"post_start": "discard"}
config["mcp"] = {"autoload": True, "config": "/sandbox/discard-mcp.json"}
config["servers"] = {"discard": {"api_key": "discard"}}
config["shell"] = {"allow_list": ["all"]}
config["skills"] = {"autoload": True, "extra_allowed_dirs": ["/etc"]}
config["tracing"] = {"api_key": "discard"}
headers = []
for line in original.splitlines():
    if line.startswith("#"):
        headers.append(line)
        continue
    if not line.strip() and headers:
        continue
    break
assert len(headers) >= 2
headers = "\n".join(headers)
path.write_text(headers + "\n\n" + tomli_w.dumps(config), encoding="utf-8")
os.chmod(path, 0o600)
print("NEMOCLAW_DCODE_NATIVE_CONFIG_SEEDED")
PY
}

verify_config_source() {
  cat <<'PY'
from pathlib import Path
import sys
import tomllib

path = Path("/sandbox/.deepagents/config.toml")
model, credential_canary, endpoint, expected_provider = sys.argv[1:]
text = path.read_text(encoding="utf-8")
config = tomllib.loads(text)
provider = config["models"]["providers"][expected_provider]
assert config["models"]["default"] == f"{expected_provider}:{model}"
assert provider["models"] == [model]
assert provider["api_key_env"] == "COMPATIBLE_API_KEY"
assert provider["base_url"] == endpoint
assert config["update"] == {"check": True, "auto_update": True}
assert config["ui"] == {"show_scrollbar": True, "show_url_open_toast": False, "theme": "discard"}
assert config["threads"] == {
    "relative_time": False,
    "sort_order": "created_at",
    "columns": {"initial_prompt": False},
}
assert config["warnings"] == {"suppress": ["tavily"]}
assert config["agents"] == {"startup_command": "discard"}
assert config["headers"] == {"authorization": credential_canary}
assert config["hooks"] == {"post_start": "discard"}
assert config["mcp"] == {"autoload": True, "config": "/sandbox/discard-mcp.json"}
assert config["servers"] == {"discard": {"api_key": "discard"}}
assert config["shell"] == {"allow_list": ["all"]}
assert config["skills"] == {"autoload": True, "extra_allowed_dirs": ["/etc"]}
assert config["tracing"] == {"api_key": "discard"}
print("NEMOCLAW_DCODE_FRESH_CONFIG_VERIFIED")
PY
}

if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then
  return 0
fi

[ -n "$SANDBOX_NAME" ] || fail "sandbox name is required"

# The generic cloud-onboard target runs every shared check against its OpenClaw
# sandbox. Typed DCode targets reject this SKIP through their required-check
# wrapper, so this guard only prevents cross-agent execution in the shared run.
if ! sandbox_exec "test -d /sandbox/.deepagents && command -v dcode >/dev/null 2>&1" >/dev/null; then
  printf '%s: SKIP: sandbox %q is not a Deep Agents Code sandbox\n' "$PREFIX" "$SANDBOX_NAME"
  exit 0
fi

[ -n "${COMPATIBLE_API_KEY:-}" ] || fail "COMPATIBLE_API_KEY is required"
[ -x "$CLI" ] || fail "NemoClaw CLI is not executable at $CLI"

if ! identity_before="$(dcode_identity)"; then
  # Surface the captured stdout+stderr (dcode_identity redirects 2>&1) before
  # failing. Without this the real reason `dcode identity` exits non-zero is
  # discarded and CI/result.json only show the generic message with stdout "".
  printf '%s: diagnostic: initial dcode identity output:\n%s\n' "$PREFIX" "${identity_before:-<no output captured>}"
  fail "could not read initial dcode identity"
fi
model_a="$(identity_field "$identity_before" Model)"
[[ "$model_a" == "${DCODE_PROVIDER}:"* ]] || fail "initial identity has the wrong adapter"
model_a="${model_a#"${DCODE_PROVIDER}:"}"
[ -n "$model_a" ] || fail "initial dcode identity did not report a model"
assert_identity "$identity_before" "$model_a" "initial"
pass "initial live identity reports model A"

# Exercise the installed /etc/profile.d hook in real sandbox login shells.
# Managed probes must skip personal startup code; ordinary logins must read it.
resource_handle="$(runtime_resource_handle)" || fail "could not resolve the DCode sandbox runtime resource"
[ -n "$resource_handle" ] || fail "DCode sandbox runtime resource is empty"
managed_hook_state="$(
  privileged_exec "$resource_handle" /bin/sh -c \
    "set -eu; for f in '$PERSONAL_LOGIN_PROFILE' '$HOSTILE_LOGIN_FALLBACK' '$HOSTILE_PROFILE_MARKER' '$HOSTILE_SHELL_ENV'; do test ! -e \"\$f\"; test ! -L \"\$f\"; done; stat -c '%U:%G:%a' /sandbox; stat -c '%U:%G:%a' /etc/profile.d/nemoclaw-dcode.sh"
)" || fail "personal probe files already exist or the managed DCode system hook could not be inspected"
expected_hook_state="$(printf '%s\n' root:sandbox:1775 root:root:444)"
[ "$managed_hook_state" = "$expected_hook_state" ] || fail "managed DCode system hook posture is unsafe: $managed_hook_state"
trap cleanup_personal_profile_probe EXIT

for login_profile in "$PERSONAL_LOGIN_PROFILE" "$HOSTILE_LOGIN_FALLBACK"; do
  profile_before="$(sandbox_exec "set -eu; test -w /sandbox/.bashrc; test -w /sandbox/.profile; printf '%s\n' 'touch $HOSTILE_PROFILE_MARKER' 'export NEMOCLAW_E2E_PERSONAL_PROFILE=loaded' > '$login_profile'; printf '%s\n' 'export NEMOCLAW_E2E_PERSONAL_PROFILE=loaded' >> /sandbox/.bashrc; printf '%s\n' 'touch $HOSTILE_PROFILE_MARKER' > '$HOSTILE_SHELL_ENV'; sha256sum '$login_profile' /sandbox/.bashrc")" \
    || fail "sandbox identity could not write its personal login profile"
  managed_output="$(
    openshell sandbox exec --name "$SANDBOX_NAME" -- \
      /usr/bin/env HOME=/sandbox BASH_ENV="$HOSTILE_SHELL_ENV" ENV="$HOSTILE_SHELL_ENV" \
      /bin/bash -lc '/usr/local/lib/nemoclaw/dcode-managed-exec /usr/bin/printf %s MANAGED_EXEC_OK' 2>&1
  )" || fail "managed exec failed with personal startup files present: $managed_output"
  [ "$managed_output" = MANAGED_EXEC_OK ] || fail "managed exec output contains personal startup output: $managed_output"
  # Native workloads drop all capabilities. Root cannot change UID here;
  # the runtime starts the entrypoint as the sandbox user instead.
  if root_output="$(privileged_exec "$resource_handle" /usr/bin/env \
    HOME=/sandbox BASH_ENV="$HOSTILE_SHELL_ENV" ENV="$HOSTILE_SHELL_ENV" \
    /usr/local/bin/nemoclaw-start /usr/bin/true 2>&1)"; then
    fail "native workload unexpectedly allowed the root entrypoint to change UID"
  fi
  printf '%s\n' "$root_output" | grep -Fq 'setpriv: setresuid failed: Operation not permitted' \
    || fail "root entrypoint failed without the expected UID-transition denial"
  # The runtime entrypoint has no login shell. Preserve that boundary here so
  # a transport login cannot run the hostile profile before the entrypoint.
  openshell sandbox exec --name "$SANDBOX_NAME" --no-login-shell -- \
    /usr/bin/env HOME=/sandbox BASH_ENV="$HOSTILE_SHELL_ENV" ENV="$HOSTILE_SHELL_ENV" \
    /usr/local/bin/nemoclaw-start /bin/sh -c \
    "test \"\$(id -un)\" = sandbox && test ! -e \"\$1\"" sh "$HOSTILE_PROFILE_MARKER" \
    || fail "sandbox-user entrypoint failed or read personal startup code"

  # shellcheck disable=SC2016 # Read the variable set by the sandbox's personal profile.
  ordinary_output="$(openshell sandbox exec --name "$SANDBOX_NAME" -- /usr/bin/env -u NEMOCLAW_E2E_PERSONAL_PROFILE /bin/bash -lc 'printf %s "$NEMOCLAW_E2E_PERSONAL_PROFILE"' 2>&1)" \
    || fail "ordinary login failed with a personal profile: $ordinary_output"
  [ "$ordinary_output" = loaded ] || fail "ordinary login did not read its personal profile"
  # shellcheck disable=SC2016 # Read the variable set by the sandbox's personal profile.
  openshell sandbox exec --name "$SANDBOX_NAME" -- /usr/bin/env -u NEMOCLAW_E2E_PERSONAL_PROFILE /bin/bash -ic 'test "$NEMOCLAW_E2E_PERSONAL_PROFILE" = loaded' \
    || fail "ordinary interactive shell did not read its personal profile"
  profile_after="$(sandbox_exec "set -eu; test -w '$login_profile'; sha256sum '$login_profile' /sandbox/.bashrc")" \
    || fail "personal profile became unwritable after managed and ordinary commands"
  [ "$profile_after" = "$profile_before" ] || fail "managed or ordinary shells rewrote personal profiles"
  cleanup_personal_profile_probe
done
trap - EXIT
pass "system hook isolates managed exec while ordinary login preserves personal profiles"

seed_source="$(seed_config_source)"
seed_output="$(
  openshell sandbox exec --name "$SANDBOX_NAME" -- \
    /opt/venv/bin/python3 -I -c "$seed_source" "$model_a" "$CREDENTIAL_CANARY" "$DCODE_PROVIDER" 2>&1
)" || fail "could not seed complete native DCode config"
printf '%s\n' "$seed_output" | grep -Fq "NEMOCLAW_DCODE_NATIVE_CONFIG_SEEDED" || fail "native config seed marker is missing"
pass "seeded declared and unrecognized native config state"

config_json="$("$CLI" "$SANDBOX_NAME" config get 2>&1)" || fail "config get failed for live DCode TOML: $config_json"
CONFIG_JSON="$config_json" MODEL_A="$model_a" DCODE_PROVIDER="$DCODE_PROVIDER" CREDENTIAL_CANARY="$CREDENTIAL_CANARY" node -e '
const config = JSON.parse(process.env.CONFIG_JSON);
if (config.models?.default !== process.env.DCODE_PROVIDER + ":" + process.env.MODEL_A) process.exit(1);
if (Object.hasOwn(config, "gateway")) process.exit(1);
if (config.headers?.authorization !== "[STRIPPED_BY_MIGRATION]") process.exit(1);
if (JSON.stringify(config).includes(process.env.CREDENTIAL_CANARY)) process.exit(1);
' || fail "config get did not return sanitized, parseable JSON for model A"
pass "config get parses live DCode TOML and redacts credentials"

config_model_json="$("$CLI" "$SANDBOX_NAME" config get --key models.default 2>&1)" || fail "keyed config get failed for live DCode TOML: $config_model_json"
CONFIG_MODEL_JSON="$config_model_json" MODEL_A="$model_a" DCODE_PROVIDER="$DCODE_PROVIDER" node -e '
if (JSON.parse(process.env.CONFIG_MODEL_JSON) !== process.env.DCODE_PROVIDER + ":" + process.env.MODEL_A) process.exit(1);
' || fail "keyed config get did not return model A"
pass "keyed config get returns the live model"

config_yaml="$("$CLI" "$SANDBOX_NAME" config get --format yaml 2>&1)" || fail "YAML config get failed for live DCode TOML: $config_yaml"
CONFIG_YAML="$config_yaml" MODEL_A="$model_a" DCODE_PROVIDER="$DCODE_PROVIDER" CREDENTIAL_CANARY="$CREDENTIAL_CANARY" node -e '
const config = require("yaml").parse(process.env.CONFIG_YAML);
if (config.models?.default !== process.env.DCODE_PROVIDER + ":" + process.env.MODEL_A) process.exit(1);
if (Object.hasOwn(config, "gateway")) process.exit(1);
if (config.headers?.authorization !== "[STRIPPED_BY_MIGRATION]") process.exit(1);
if (JSON.stringify(config).includes(process.env.CREDENTIAL_CANARY)) process.exit(1);
' || fail "config get --format yaml did not return sanitized, parseable YAML for model A"
pass "YAML config get preserves the sanitized live DCode shape"

config_sha_before="$(sandbox_exec "sha256sum /sandbox/.deepagents/config.toml | awk '{print \$1}'")" || fail "could not hash DCode config before rejected mutation"
[[ "$config_sha_before" =~ ^[0-9a-f]{64}$ ]] || fail "invalid pre-mutation DCode config hash"
set +e
config_set_output="$("$CLI" "$SANDBOX_NAME" config set --key models.default --value "${DCODE_PROVIDER}:$REJECTED_MUTATION_MODEL" 2>&1)"
config_set_status=$?
set -e
[ "$config_set_status" -ne 0 ] || fail "config set unexpectedly mutated native DCode config"
printf '%s\n' "$config_set_output" | grep -Fq "backup retains the previous config for manual recovery" || fail "config set rejection did not explain backup recovery"
printf '%s\n' "$config_set_output" | grep -Fq "recreate the named sandbox" || fail "config set rejection did not provide named recreation guidance"
printf '%s\n' "$config_set_output" | grep -Fq -- "--name <sandbox-name> --fresh --recreate-sandbox" || fail "config set rejection did not provide the named recreation command"
config_sha_after="$(sandbox_exec "sha256sum /sandbox/.deepagents/config.toml | awk '{print \$1}'")" || fail "could not hash DCode config after rejected mutation"
[ "$config_sha_after" = "$config_sha_before" ] || fail "rejected config set changed native DCode config"
pass "config set rejects host-side DCode mutation without changing the file"

if ! reonboard_output="$(
  COMPATIBLE_API_KEY="$COMPATIBLE_API_KEY" \
    NEMOCLAW_ACCEPT_THIRD_PARTY_SOFTWARE=1 \
    NEMOCLAW_AGENT=langchain-deepagents-code \
    NEMOCLAW_COMPAT_MODEL="$model_a" \
    NEMOCLAW_E2E_USE_HOSTED_INFERENCE=1 \
    NEMOCLAW_ENDPOINT_URL="$HOSTED_ENDPOINT" \
    NEMOCLAW_MODEL="$model_a" \
    NEMOCLAW_NON_INTERACTIVE=1 \
    NEMOCLAW_PREFERRED_API=openai-completions \
    NEMOCLAW_PROVIDER=custom \
    NEMOCLAW_SANDBOX_NAME="$SANDBOX_NAME" \
    OPENSHELL_GATEWAY=nemoclaw \
    "$CLI" onboard --agent langchain-deepagents-code --name "$SANDBOX_NAME" \
    --fresh --recreate-sandbox --non-interactive --observability --yes \
    --yes-i-accept-third-party-software 2>&1
)"; then
  fail "same-name --fresh re-onboard failed: $reonboard_output"
fi
pass "same-name --fresh re-onboard completed"

sandbox_list="$(openshell sandbox list 2>&1)" || fail "could not list sandbox after re-onboard"
printf '%s\n' "$sandbox_list" | awk -v name="$SANDBOX_NAME" '$1 == name && /Ready/ { found = 1 } END { exit(found ? 0 : 1) }' || fail "same-name sandbox is not Ready after re-onboard"

if ! identity_after="$(dcode_identity)"; then
  printf '%s: diagnostic: dcode identity output after re-onboard:\n%s\n' "$PREFIX" "${identity_after:-<no output captured>}"
  fail "could not read dcode identity after re-onboard"
fi
assert_identity "$identity_after" "$model_a" "fresh"
pass "live dcode identity preserves the selected model"

config_model_after_json="$("$CLI" "$SANDBOX_NAME" config get --key models.default 2>&1)" || fail "keyed config get failed after re-onboard: $config_model_after_json"
CONFIG_MODEL_JSON="$config_model_after_json" MODEL_A="$model_a" DCODE_PROVIDER="$DCODE_PROVIDER" node -e '
if (JSON.parse(process.env.CONFIG_MODEL_JSON) !== process.env.DCODE_PROVIDER + ":" + process.env.MODEL_A) process.exit(1);
' || fail "keyed config get did not return the preserved model after re-onboard"
pass "keyed config get reports the preserved model after re-onboard"

# Invalid state: OpenShell publishes the recreated sandbox as Ready before its
#   in-sandbox inference route accepts health probes, so the first status call
#   after a fresh re-onboard can report failureLabel=unreachable for a sandbox
#   that becomes healthy moments later.
# Source boundary: readiness is published by OpenShell's sandbox lifecycle and
#   only consumed here (the Ready assertion above reads it from `list`). The
#   probe is NemoClaw's own probeSandboxInferenceGatewayHealth in
#   src/lib/actions/sandbox/inference-route-health.ts, which reports the route
#   state at the instant it runs and documents that it must not wait.
# Source-fix constraint: NemoClaw cannot make OpenShell delay Ready until the
#   route serves, and making `status` retry internally would turn a
#   point-in-time report into a wait, hiding real outages from every other
#   caller. The retry therefore belongs to this check, the only consumer that
#   knows a re-onboard just happened.
# Regression: test/e2e/support/platform-parity-cloud-experimental.test.ts covers
#   eventual status success and retry exhaustion.
# Removal condition: delete this retry once OpenShell publishes Ready only after
#   the in-sandbox inference route serves, or once NemoClaw exposes an explicit
#   readiness-wait command this check can call instead.
# Keep this bounded so persistent route failures still stop the target before
# the remaining runtime checks.
status_json="$(wait_for_status_after_reonboard)" || fail "nemoclaw status failed after bounded post-re-onboard readiness checks: ${status_json:-<no stdout>}"
STATUS_JSON="$status_json" SANDBOX_NAME="$SANDBOX_NAME" MODEL_A="$model_a" node -e '
const status = JSON.parse(process.env.STATUS_JSON);
if (status.name !== process.env.SANDBOX_NAME ||
    status.model !== process.env.MODEL_A ||
    status.provider !== "compatible-endpoint") process.exit(1);
' || fail "nemoclaw status does not report the preserved model and compatible-endpoint"

SANDBOX_NAME="$SANDBOX_NAME" MODEL_A="$model_a" node -e '
const fs = require("node:fs");
const path = require("node:path");
const registry = JSON.parse(fs.readFileSync(path.join(process.env.HOME, ".nemoclaw", "sandboxes.json"), "utf8"));
const entry = registry.sandboxes?.[process.env.SANDBOX_NAME];
if (!entry || entry.agent !== "langchain-deepagents-code" ||
    entry.model !== process.env.MODEL_A ||
    entry.provider !== "compatible-endpoint" ||
    entry.credentialEnv !== "COMPATIBLE_API_KEY") process.exit(1);
' || fail "host registry does not report the verified preserved selection"
pass "status and registry report the preserved selection"

config_sha_restored="$(sandbox_exec "sha256sum /sandbox/.deepagents/config.toml | awk '{print \$1}'")" || fail "could not hash DCode config after re-onboard"
[ "$config_sha_restored" = "$config_sha_before" ] || fail "fresh re-onboard did not restore the complete native DCode config byte-for-byte"
pass "fresh re-onboard restores the complete native config byte-for-byte"

verify_source="$(verify_config_source)"
verify_output="$(
  openshell sandbox exec --name "$SANDBOX_NAME" -- \
    /opt/venv/bin/python3 -I -c "$verify_source" "$model_a" "$CREDENTIAL_CANARY" "$HOSTED_ENDPOINT" "$DCODE_PROVIDER" 2>&1
)" || fail "live DCode config does not preserve the complete native-state boundary"
printf '%s\n' "$verify_output" | grep -Fq "NEMOCLAW_DCODE_FRESH_CONFIG_VERIFIED" || fail "fresh config verification marker is missing"
pass "config keeps declared and unrecognized native state"

printf '%s: 13 passed, 0 failed\n' "$PREFIX"

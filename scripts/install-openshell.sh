#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

set -euo pipefail

# Exit codes consumed by the TypeScript lifecycle adapter. Keep these stable:
# they are the machine-readable contract between formula presence, repair, and
# the temporary Homebrew trust boundary. Raw Homebrew diagnostics never
# authorize standalone startup while a formula or installed keg can retain
# gateway lifecycle authority.
readonly OPENSHELL_HOMEBREW_FORMULA_ABSENT=65
readonly OPENSHELL_HOMEBREW_FORMULA_REPAIR=66
readonly OPENSHELL_HOMEBREW_TRUST_FAILED=67
readonly OPENSHELL_HOMEBREW_UNTRUST_FAILED=68
readonly OPENSHELL_HOMEBREW_OPERATION_FAILED=69

run_trusted_openshell_homebrew_operation() {
  local expected_sha256="$1"
  shift
  [ "${1:-}" = "--" ] || return 64
  shift
  [ "${1:-}" = "brew" ] || return 64
  [ "$#" -gt 1 ] || return 64

  (
    local actual_sha256 cellar formula_file formula_ref status tap_repo trust_active
    formula_ref="nvidia/openshell/openshell"
    trust_active=0

    tap_repo="$(brew --repository nvidia/openshell 2>/dev/null || true)"
    formula_file="${tap_repo}/Formula/openshell.rb"
    if [ -z "$tap_repo" ] || [ ! -f "$formula_file" ]; then
      cellar="$(brew --cellar 2>/dev/null || true)"
      if [ -n "$cellar" ] && [ -d "${cellar}/openshell" ]; then
        exit "$OPENSHELL_HOMEBREW_FORMULA_REPAIR"
      fi
      exit "$OPENSHELL_HOMEBREW_FORMULA_ABSENT"
    fi
    [ ! -L "$formula_file" ] || exit "$OPENSHELL_HOMEBREW_FORMULA_REPAIR"

    [[ "$expected_sha256" =~ ^[a-f0-9]{64}$ ]] \
      || exit "$OPENSHELL_HOMEBREW_FORMULA_REPAIR"
    if command -v sha256sum >/dev/null 2>&1; then
      actual_sha256="$(sha256sum "$formula_file" | awk '{print $1}')"
    elif command -v shasum >/dev/null 2>&1; then
      actual_sha256="$(shasum -a 256 "$formula_file" | awk '{print $1}')"
    else
      exit "$OPENSHELL_HOMEBREW_FORMULA_REPAIR"
    fi
    [ "$actual_sha256" = "$expected_sha256" ] \
      || exit "$OPENSHELL_HOMEBREW_FORMULA_REPAIR"

    # shellcheck disable=SC2317,SC2329 # Invoked indirectly by the EXIT trap below.
    cleanup_openshell_homebrew_formula_trust() {
      status=$?
      trap - EXIT
      if [ "$trust_active" = "1" ] && ! brew untrust --formula "$formula_ref" >/dev/null 2>&1; then
        exit "$OPENSHELL_HOMEBREW_UNTRUST_FAILED"
      fi
      exit "$status"
    }
    trap cleanup_openshell_homebrew_formula_trust EXIT
    trap 'exit 70' HUP INT TERM

    brew help trust >/dev/null 2>&1 \
      || exit "$OPENSHELL_HOMEBREW_TRUST_FAILED"
    brew help untrust >/dev/null 2>&1 \
      || exit "$OPENSHELL_HOMEBREW_TRUST_FAILED"
    brew untrust --formula "$formula_ref" >/dev/null 2>&1 \
      || exit "$OPENSHELL_HOMEBREW_TRUST_FAILED"
    trust_active=1
    brew trust --formula "$formula_ref" >/dev/null 2>&1 \
      || exit "$OPENSHELL_HOMEBREW_TRUST_FAILED"

    "$@" || exit "$OPENSHELL_HOMEBREW_OPERATION_FAILED"
  )
}

if [ "${1:-}" = "--homebrew-formula-operation" ]; then
  shift
  [ "$#" -ge 4 ] || exit 64
  run_trusted_openshell_homebrew_operation "$@"
  exit $?
fi

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

info() { echo -e "${GREEN}[install]${NC} $1"; }
warn() { echo -e "${YELLOW}[install]${NC} $1"; }
fail() {
  echo -e "${RED}[install]${NC} $1" >&2
  exit 1
}

user_local_executable_directory_safe() {
  local current="$1" uid owner mode metadata mode_value
  UNSAFE_USER_LOCAL_EXECUTABLE_PATH="$current"
  [[ "$current" == /* && "$current" != */../* && "$current" != */.. &&
    "$current" != */./* && "$current" != */. ]] || return 1
  uid="$(id -u)" || return 1
  while :; do
    UNSAFE_USER_LOCAL_EXECUTABLE_PATH="$current"
    [[ ! -L "$current" ]] || return 1
    if [[ -e "$current" ]]; then
      [[ -d "$current" ]] || return 1
      if metadata="$(stat -c '%u %a' -- "$current" 2>/dev/null)"; then
        :
      elif metadata="$(stat -f '%u %Mp%03Lp' "$current" 2>/dev/null)"; then
        :
      else
        return 1
      fi
      read -r owner mode <<<"$metadata"
      [[ "$owner" =~ ^[0-9]+$ && "$mode" =~ ^[0-7]{3,4}$ ]] || return 1
      mode_value=$((8#$mode))
      [[ "$owner" == "$uid" || "$owner" == 0 ]] || return 1
      if ((mode_value & 022)); then
        [[ "$current" != "$1" && "$owner" == 0 ]] && ((mode_value & 01000)) || return 1
      fi
    fi
    [[ "$current" != / ]] || return 0
    current="${current%/*}"
    [[ -n "$current" ]] || current=/
  done
}

prepare_openshell_install_directory() {
  local mode="${1:-install}" active_bin active_dir target_dir
  target_dir="${_NEMOCLAW_OPENSHELL_INSTALL_DIR:-}"
  if [[ -n "$target_dir" ]]; then
    user_local_executable_directory_safe "$target_dir" \
      || fail "Unsafe prepared executable directory $UNSAFE_USER_LOCAL_EXECUTABLE_PATH. The installer left it unchanged."
    [[ -d "$target_dir" && -w "$target_dir" ]] \
      || fail "Prepared OpenShell executable directory is not writable: $target_dir"
    printf '%s\n' "$target_dir"
    return 0
  fi

  active_bin="$(command -v openshell 2>/dev/null || true)"
  if [[ "$active_bin" == /* ]]; then
    active_dir="$(dirname "$active_bin")"
    if [[ -d "$active_dir" && -w "$active_dir" ]] \
      && user_local_executable_directory_safe "$active_dir"; then
      printf '%s\n' "$active_dir"
      return 0
    elif [[ "$active_dir" == /usr/local/bin && "$mode" != upgrade && "${NEMOCLAW_NON_INTERACTIVE:-}" != 1 ]] \
      && [ -t 0 ] && user_local_executable_directory_safe "$active_dir"; then
      printf '%s\n' "$active_dir"
      return 0
    fi
  else
    target_dir=/usr/local/bin
    if [ -w "$target_dir" ]; then
      if user_local_executable_directory_safe "$target_dir"; then
        printf '%s\n' "$target_dir"
        return 0
      fi
    elif [[ "$mode" != upgrade && "${NEMOCLAW_NON_INTERACTIVE:-}" != 1 ]] && [ -t 0 ]; then
      user_local_executable_directory_safe "$target_dir" \
        || fail "Unsafe executable directory $UNSAFE_USER_LOCAL_EXECUTABLE_PATH. The installer left it unchanged."
      printf '%s\n' "$target_dir"
      return 0
    fi
  fi

  target_dir="${XDG_BIN_HOME:-$HOME/.local/bin}"
  user_local_executable_directory_safe "$target_dir" \
    || fail "Unsafe user-local executable directory $UNSAFE_USER_LOCAL_EXECUTABLE_PATH. The installer left it unchanged."
  (umask g-w,o-w && mkdir -p "$target_dir") \
    || fail "Could not create OpenShell executable directory $target_dir."
  user_local_executable_directory_safe "$target_dir" \
    || fail "Unsafe user-local executable directory $UNSAFE_USER_LOCAL_EXECUTABLE_PATH. The installer left it unchanged."
  [[ -d "$target_dir" && -w "$target_dir" ]] \
    || fail "OpenShell executable directory is not writable: $target_dir"
  printf '%s\n' "$target_dir"
}

if [[ "${1:-}" == --prepare-install-directory ]]; then
  if [[ "$(uname -s)" == Darwin && "${_NEMOCLAW_OPENSHELL_INSTALL_METHOD:-auto}" != standalone ]] \
    && command -v brew >/dev/null 2>&1; then
    exit 0
  fi
  prepare_openshell_install_directory upgrade
  exit $?
fi

OS="$(uname -s)"
ARCH="$(uname -m)"

case "$OS" in
  Darwin) OS_LABEL="macOS" ;;
  Linux) OS_LABEL="Linux" ;;
  *) fail "Unsupported OS: $OS" ;;
esac

case "$ARCH" in
  x86_64 | amd64) ARCH_LABEL="x86_64" ;;
  aarch64 | arm64) ARCH_LABEL="aarch64" ;;
  *) fail "Unsupported architecture: $ARCH" ;;
esac

info "Detected $OS_LABEL ($ARCH_LABEL)"

# Minimum version required for native messaging credential rewrite and
# round-trippable base policies: WebSocket text frames, provider-shaped
# aliases, REST request bodies, MCP/JSON-RPC L7 enforcement, and
# `policy get --base` for MCP/JSON-RPC-safe read-modify-write operations.
MIN_VERSION="0.1.14"
# Maximum version validated for this NemoClaw release. Newer OpenShell builds
# may change sandbox semantics; upgrade NemoClaw before upgrading past this.
MAX_VERSION="0.1.14"
# Pin fresh installs to this version. The TS installer normally overrides this
# via NEMOCLAW_OPENSHELL_PIN_VERSION after resolving the highest published
# OpenShell release that satisfies the blueprint's max_openshell_version
# (see #3404). The hardcoded value is the fallback for offline runs.
PIN_VERSION="$MAX_VERSION"
# Keep the base-trusted template selector aligned with the immutable release;
# the dev channel is rejected below and cannot consume it.
DEV_MIN_VERSION="0.1.14"

CHANNEL="${NEMOCLAW_OPENSHELL_CHANNEL:-auto}"
case "$CHANNEL" in
  stable | auto) ;;
  dev) fail "NemoClaw requires exact stable OpenShell $DEV_MIN_VERSION; the dev channel is not supported." ;;
  *) fail "NEMOCLAW_OPENSHELL_CHANNEL must be one of: stable, auto" ;;
esac

FORCE_INSTALL="${NEMOCLAW_OPENSHELL_FORCE_INSTALL:-0}"
case "$FORCE_INSTALL" in
  0 | 1) ;;
  *) fail "NEMOCLAW_OPENSHELL_FORCE_INSTALL must be 0 or 1." ;;
esac

HOMEBREW_TAP="nvidia/openshell"
HOMEBREW_FORMULA_NAME="openshell"
MACOS_INSTALL_METHOD="${_NEMOCLAW_OPENSHELL_INSTALL_METHOD:-auto}"
case "$MACOS_INSTALL_METHOD" in
  auto) ;;
  homebrew)
    [ "$OS" = "Darwin" ] || fail "The Homebrew OpenShell installation method is valid only on macOS."
    command -v brew >/dev/null 2>&1 \
      || fail "The selected Homebrew OpenShell installation method became unavailable before installation."
    ;;
  standalone)
    [ "$OS" = "Darwin" ] || fail "The standalone macOS OpenShell installation method is valid only on macOS."
    ! command -v brew >/dev/null 2>&1 \
      || fail "Homebrew appeared after standalone OpenShell installation was selected; refusing an ambiguous installation method."
    ;;
  *) fail "The internal macOS OpenShell installation method is invalid." ;;
esac

# Honour the TS installer's blueprint-derived env overrides. The TS layer
# passes MIN/MAX/PIN from the blueprint so a single source of truth
# (nemoclaw-blueprint/blueprint.yaml) drives the install (#3404).
#
# Validation is inlined (rather than wrapped in a helper that returns via
# $(...)) so a `fail` triggered here is not captured into the variable
# assignment. `fail` now writes to stderr (#3446 CodeRabbit), but keeping
# the validation outside of $(...) avoids relying on that.
if [ -n "${NEMOCLAW_OPENSHELL_MIN_VERSION:-}" ]; then
  if [[ "$NEMOCLAW_OPENSHELL_MIN_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    [ "$NEMOCLAW_OPENSHELL_MIN_VERSION" = "$MIN_VERSION" ] \
      || fail "NEMOCLAW_OPENSHELL_MIN_VERSION must equal immutable OpenShell $MIN_VERSION."
    MIN_VERSION="$NEMOCLAW_OPENSHELL_MIN_VERSION"
  else
    fail "NEMOCLAW_OPENSHELL_MIN_VERSION='$NEMOCLAW_OPENSHELL_MIN_VERSION' is not a valid X.Y.Z version."
  fi
fi
if [ -n "${NEMOCLAW_OPENSHELL_MAX_VERSION:-}" ]; then
  if [[ "$NEMOCLAW_OPENSHELL_MAX_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    [ "$NEMOCLAW_OPENSHELL_MAX_VERSION" = "$MAX_VERSION" ] \
      || fail "NEMOCLAW_OPENSHELL_MAX_VERSION must equal immutable OpenShell $MAX_VERSION."
    MAX_VERSION="$NEMOCLAW_OPENSHELL_MAX_VERSION"
    # Intentionally do NOT default PIN_VERSION to the overridden MAX here.
    # If the TS resolver couldn't reach GitHub (rate-limited / offline) it
    # only sets MIN/MAX, never PIN — falling through to the script's
    # hardcoded PIN_VERSION is the known-good safe path (#3446 CodeRabbit).
  else
    fail "NEMOCLAW_OPENSHELL_MAX_VERSION='$NEMOCLAW_OPENSHELL_MAX_VERSION' is not a valid X.Y.Z version."
  fi
fi
if [ -n "${NEMOCLAW_OPENSHELL_PIN_VERSION:-}" ]; then
  if [[ "$NEMOCLAW_OPENSHELL_PIN_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    [ "$NEMOCLAW_OPENSHELL_PIN_VERSION" = "$PIN_VERSION" ] \
      || fail "NEMOCLAW_OPENSHELL_PIN_VERSION must equal immutable OpenShell $PIN_VERSION."
    PIN_VERSION="$NEMOCLAW_OPENSHELL_PIN_VERSION"
  else
    fail "NEMOCLAW_OPENSHELL_PIN_VERSION='$NEMOCLAW_OPENSHELL_PIN_VERSION' is not a valid X.Y.Z version."
  fi
fi

RELEASE_TAG="v${PIN_VERSION}"

# Prove absence through searchable parents; an inaccessible or dangling path
# cannot establish that gateway state is absent.
gateway_registration_path_is_absent() {
  local current="$1"
  [[ "$current" = /* ]] || return 1
  [ ! -e "$current" ] && [ ! -L "$current" ] || return 1
  while [ "$current" != "/" ]; do
    current="${current%/*}"
    current="${current:-/}"
    if [ -e "$current" ] || [ -L "$current" ]; then
      [ -d "$current" ] && [ -r "$current" ] && [ -x "$current" ] || return 1
    fi
  done
}

legacy_openshell_state_is_absent() {
  local config="${XDG_CONFIG_HOME:-${HOME:+$HOME/.config}}"
  local system="${OPENSHELL_SYSTEM_GATEWAY_DIR-/etc/openshell}"
  ! command -v openshell >/dev/null 2>&1 || return 1
  [[ "$config" = /* && "$system" = /* && "${HOME:-}" = /* ]] || return 1
  gateway_registration_path_is_absent "$config/openshell/gateways" \
    && gateway_registration_path_is_absent "/etc/openshell/gateways" \
    && gateway_registration_path_is_absent "$system/gateways" \
    && gateway_registration_path_is_absent "$HOME/.nemoclaw/sandboxes.json" \
    && gateway_registration_path_is_absent "$HOME/.nemoclaw/gateways"
}

# Every installation entrypoint must verify legacy state before downloading or
# replacing components. The Homebrew service-control operation above remains
# available so the installed legacy gateway can still be stopped and retired.
verify_legacy_openshell_state() {
  if legacy_openshell_state_is_absent; then
    return
  fi
  command -v node >/dev/null 2>&1 || fail "Node.js is required to verify legacy OpenShell state."
  # Keep this guard in the installer: protected execution projects this file alone.
  # shellcheck disable=SC2016 # JavaScript template literals are evaluated by Node.js.
  node --input-type=module -e '
import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readSync, readdirSync, lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";

function deny(reason) {
  throw new Error(
    `Cannot replace OpenShell: ${reason}. Keep the existing gateway and sandboxes intact until an approved migration path is available. Existing components and gateway data were not changed.`,
  );
}

function query(binary, args) {
  const result = spawnSync(binary, args, {
    encoding: "utf8",
    timeout: 15_000,
    killSignal: "SIGKILL",
    maxBuffer: 1024 * 1024,
  });
  if (result.error || result.status !== 0 || result.stderr.trim()) {
    deny("the installed CLI could not verify legacy gateway state");
  }
  return result.stdout.trim();
}

function missing(error) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function readRetainedJson(descriptor, label) {
  const limit = 16 * 1024 * 1024;
  const stat = fstatSync(descriptor);
  if (!stat.isFile()) deny(`${label} is not a regular file`);
  if (stat.size > limit) deny(`${label} exceeds the ${limit} byte limit`);
  // Keep allocation bounded even if the opened file grows after fstat.
  const bytes = Buffer.alloc(limit + 1);
  let length = 0;
  while (length < bytes.length) {
    const count = readSync(descriptor, bytes, length, bytes.length - length, null);
    if (count === 0) break;
    length += count;
  }
  if (length > limit) deny(`${label} exceeds the ${limit} byte limit`);
  return JSON.parse(bytes.toString("utf8", 0, length));
}

function gatewayNames() {
  const config = process.env.XDG_CONFIG_HOME || join(process.env.HOME || "", ".config");
  const system = process.env.OPENSHELL_SYSTEM_GATEWAY_DIR ?? "/etc/openshell";
  if (!isAbsolute(config) || !isAbsolute(system))
    deny("gateway configuration paths are not absolute");
  const names = new Map();
  // An alternate root does not prove that default system registrations were retired.
  for (const root of new Set([join(config, "openshell", "gateways"), "/etc/openshell/gateways", join(system, "gateways")])) {
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch (error) {
      if (missing(error)) continue;
      deny("legacy gateway registrations could not be read");
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) deny("a legacy gateway registration is a symbolic link");
      if (!entry.isDirectory()) deny("a legacy gateway registration is not a directory");
      const metadataPath = join(root, entry.name, "metadata.json");
      // An absent record cannot prove retirement. Check and read the opened
      // file, without following a substituted symlink or blocking on a FIFO.
      const descriptor = openSync(
        metadataPath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      let metadata;
      try {
        metadata = readRetainedJson(descriptor, "legacy gateway metadata");
      } finally {
        closeSync(descriptor);
      }
      if (
        !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(entry.name) ||
        metadata?.name !== entry.name ||
        typeof metadata.gateway_endpoint !== "string" ||
        !metadata.gateway_endpoint.trim()
      ) {
        deny("legacy gateway metadata is invalid");
      }
      if (names.has(entry.name) && names.get(entry.name) !== metadata.gateway_endpoint) {
        deny("user and system legacy gateway registrations disagree");
      }
      names.set(entry.name, metadata.gateway_endpoint);
    }
  }
  return [...names.keys()];
}

function verifyRetainedNemoClawRegistry() {
  if (!isAbsolute(process.env.HOME || "")) deny("the NemoClaw state path is not absolute");
  const root = join(process.env.HOME, ".nemoclaw");
  const roots = [root];
  // Component replacement affects every gateway, including non-default ports.
  for (const directory of [root, join(root, "gateways")]) {
    try {
      if (!lstatSync(directory).isDirectory()) deny("the NemoClaw state path is not a directory");
      if (directory !== root) {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
          if (!/^\d{1,5}$/.test(entry.name) || Number(entry.name) < 1 ||
              Number(entry.name) > 65535 || Number(entry.name) === 8080) continue;
          if (!entry.isDirectory()) deny("a NemoClaw gateway state path is not a directory");
          roots.push(join(directory, entry.name));
        }
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  for (const directory of roots) {
    let descriptor;
    try {
      descriptor = openSync(join(directory, "sandboxes.json"),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (missing(error)) continue;
      throw error;
    }
    try {
      const registry = readRetainedJson(descriptor, "the NemoClaw sandbox registry");
      if (!registry || typeof registry !== "object" || Array.isArray(registry) ||
          !registry.sandboxes || typeof registry.sandboxes !== "object" || Array.isArray(registry.sandboxes)) {
        deny("the NemoClaw sandbox registry is invalid");
      }
      const names = Object.keys(registry.sandboxes);
      if (names.some((name) => !name.trim() || name.length > 512 ||
          !registry.sandboxes[name] || typeof registry.sandboxes[name] !== "object" ||
          Array.isArray(registry.sandboxes[name]) || registry.sandboxes[name].name !== name)) {
        deny("the NemoClaw sandbox registry has invalid sandbox identities");
      }
      if (names.length) {
        deny(`retained NemoClaw sandbox records at ${JSON.stringify(join(directory, "sandboxes.json"))}: ${names.map((name) => JSON.stringify(name)).join(", ")} do not prove that legacy state was retired`);
      }
    } finally {
      closeSync(descriptor);
    }
  }
}

function verify() {
  verifyRetainedNemoClawRegistry();
  // Match the component installer PATH selection, not a different CLI override.
  const binary = query("bash", ["-c", "command -v openshell || true"]);
  if (binary) {
    const version = /^openshell (\d+)\.(\d+)\.(\d+)(?:[.+-][A-Za-z0-9.+-]+)?$/.exec(
      query(binary, ["--version"]),
    );
    if (!version) deny("the installed CLI version is unknown");
  }
  // Native gateway list silently omits corrupt metadata. Inspect registrations
  // before querying each gateway, rather than trusting an empty gateway list.
  const names = gatewayNames();
  if (names.length && (!binary || process.env.OPENSHELL_GATEWAY_ENDPOINT?.trim())) {
    deny("legacy gateway inventory requires its installed CLI and recorded endpoint");
  }
  for (const name of names) {
    const inventory = JSON.parse(query(binary, ["sandbox", "list", "-g", name, "-o", "json"]));
    const sandboxes = Array.isArray(inventory)
      ? inventory
      : inventory !== null &&
        Array.isArray(inventory.sandboxes) &&
        inventory.next_page_token === ""
        ? inventory.sandboxes
        : null;
    if (!sandboxes || sandboxes.some((sandbox) =>
      typeof sandbox?.name !== "string" || !sandbox.name.trim() || sandbox.name.length > 512
    )) deny(`legacy gateway ${JSON.stringify(name)} has an invalid or incomplete sandbox inventory`);
    if (sandboxes.length) {
      deny(`legacy gateway ${JSON.stringify(name)} has sandboxes: ${sandboxes.map((sandbox) => JSON.stringify(sandbox.name)).join(", ")}`);
    }
  }
}

try {
  verify();
} catch (error) {
  console.error(
    error instanceof Error && error.message.startsWith("Cannot replace OpenShell:")
      ? error.message
      : "Cannot replace OpenShell: legacy gateway or NemoClaw registry state is unreadable. Preserve the installed CLI and recorded state before retrying.",
  );
  process.exitCode = 1;
}
'
}

# invalidState: a consumed OpenShell release asset differs from the digest
# published for the selected immutable release, or a mutable registry tag moves.
# sourceBoundary: NVIDIA/OpenShell owns the release workflow, GitHub release
# assets, and GHCR manifests; NemoClaw owns which exact artifacts it trusts.
# whyNotSourceFix: NemoClaw cannot retroactively make an upstream publication
# immutable, so it independently pins every consumed archive and supervisor.
# regressionTest: test/installer-integration/install-openshell-version-check.test.ts exercises all
# nine mappings, and scripts/check-installer-hash.sh compares them with the
# GitHub release API on every PR, main push, weekly run, and manual dispatch.
# removalCondition: remove these entries only when NemoClaw drops that
# supported release or replaces them with independently verified newer pins.
openshell_pinned_sha256() {
  local release_tag="$1" asset="$2"
  case "${release_tag}:${asset}" in
    v0.1.14:openshell-x86_64-unknown-linux-musl.tar.gz)
      printf '%s\n' "227cdf8cc2f02441002e8a4d5a85292acc2ee2dc83446233e6f14f57f64dbfbb"
      ;;
    v0.1.14:openshell-aarch64-unknown-linux-musl.tar.gz)
      printf '%s\n' "e6f350c18270e96a6eea9a1c921b2a76f4280f1ee399f7248118e21bd3b4a1f0"
      ;;
    v0.1.14:openshell-aarch64-apple-darwin.tar.gz)
      printf '%s\n' "e5dc6ef5f0548b00c24bd9d631ca327b4011140b64db2b1b277d1f3974583882"
      ;;
    v0.1.14:openshell-gateway-x86_64-unknown-linux-gnu.tar.gz)
      printf '%s\n' "dea9e6ea4c58f6e9fc67146a3da3ed5429ce4c7ffb644521da808f0fe2fcecd5"
      ;;
    v0.1.14:openshell-gateway-aarch64-unknown-linux-gnu.tar.gz)
      printf '%s\n' "b83cc5b7fdc0ffb9ac0e8482e3c809ad9ae7574437b61bec1a394e77206f7219"
      ;;
    v0.1.14:openshell-gateway-aarch64-apple-darwin.tar.gz)
      printf '%s\n' "1be952f448ad100d4a1366adef98f8b2bdefc766615dce7201dfa0b2df61486b"
      ;;
    v0.1.14:openshell-sandbox-x86_64-unknown-linux-musl.tar.gz)
      printf '%s\n' "6678b6d0df037469099d1a189f537dc07fb6868f8ce79ab0907e20e2382de079"
      ;;
    v0.1.14:openshell-sandbox-aarch64-unknown-linux-musl.tar.gz)
      printf '%s\n' "01b777375b1ac189438a3c5c85c3af51b38d6a2b0db279005619587da429bde6"
      ;;
    v0.1.14:openshell-checksums-sha256.txt)
      printf '%s\n' "60e1b2ad3ae5a634b11391588b7f7d49debebfa9d0629884d2efea0b14c80155"
      ;;
    v0.1.14:openshell-gateway-checksums-sha256.txt)
      printf '%s\n' "bd4e7f3d3b51a364f731ed8bce50dd7469a7ab1a9df03650401e80ad6794830d"
      ;;
    v0.1.14:openshell-sandbox-checksums-sha256.txt)
      printf '%s\n' "0b97d88f705c766de7b80c681933741896f3d3201a0b744ef35143a721ee0947"
      ;;
    v0.1.14:openshell.rb)
      printf '%s\n' "670886777dc6c43cfde7277b6af51c6bf5ddc99738cfd0e42e54fc7ed4ff902e"
      ;;
    v0.1.13:openshell-x86_64-unknown-linux-musl.tar.gz)
      printf '%s\n' "7ecfbee3b9f2014673ba5efe8ac3be9d702d1b030bdff99573bbf29148d9c26d"
      ;;
    v0.1.13:openshell-aarch64-unknown-linux-musl.tar.gz)
      printf '%s\n' "9efb180e0dc7df990c52410b0ca0264b941aa258efbac960289778173d77bb29"
      ;;
    v0.1.13:openshell-aarch64-apple-darwin.tar.gz)
      printf '%s\n' "59fcd2d6c13460fef7a58323ff83a5df26d0aa3a94c7b8a170594630f7c139c0"
      ;;
    v0.1.13:openshell-gateway-x86_64-unknown-linux-gnu.tar.gz)
      printf '%s\n' "db42ffe84f9e8fd83232e6b83aea72d160522a4e10cffbe75425034e921af2e9"
      ;;
    v0.1.13:openshell-gateway-aarch64-unknown-linux-gnu.tar.gz)
      printf '%s\n' "05caa64bc1880c2974aecc2b1f6202f46f5c21fa56b45bc32e1aaff12e0ac080"
      ;;
    v0.1.13:openshell-gateway-aarch64-apple-darwin.tar.gz)
      printf '%s\n' "7352803489ee67e0aa20b076cf309bad1a4257d66105c3896643cc19e2b98681"
      ;;
    v0.1.13:openshell-sandbox-x86_64-unknown-linux-musl.tar.gz)
      printf '%s\n' "188a7a124536f1424db254461b5e8da4a02502653468822a170e184b1de8d974"
      ;;
    v0.1.13:openshell-sandbox-aarch64-unknown-linux-musl.tar.gz)
      printf '%s\n' "f8c484ec04a31e670bac1162ae9000891a7e23c0b9fff3ba293c2eb3c3dbd1d4"
      ;;
    v0.1.13:openshell-checksums-sha256.txt)
      printf '%s\n' "55eccc3b1da7225d1199cad33a77fa92e62c6adf4e3456db45e4f2399097cdc7"
      ;;
    v0.1.13:openshell-gateway-checksums-sha256.txt)
      printf '%s\n' "dd56e188460fcb2c83ac9b1437a33532d5e1d7e029bd2477cabb330c9d5c3afc"
      ;;
    v0.1.13:openshell-sandbox-checksums-sha256.txt)
      printf '%s\n' "8bdd34e5eb7408fe9986a1be5625ba80cb2afd3d1f316752bf73f864913df2f2"
      ;;
    v0.1.13:openshell.rb)
      printf '%s\n' "c26df7577f378d9c279a139e315d3fe9c00597278c3155a23a2c57e5d027fac9"
      ;;
    v0.1.12:openshell-x86_64-unknown-linux-musl.tar.gz)
      printf '%s\n' "c7a405a031cd2900d04a6489980a01653b6adac003b821dba0d5cc0e46240b5d"
      ;;
    v0.1.12:openshell-aarch64-unknown-linux-musl.tar.gz)
      printf '%s\n' "8eb74835466f39ca82d053462441680704b858410eacc42a9d5d9b735ea9f6bd"
      ;;
    v0.1.12:openshell-aarch64-apple-darwin.tar.gz)
      printf '%s\n' "d0d13a5a7b8e7b6d9d2a51ea626325c5fbb4f061b01b822d45310346c2677041"
      ;;
    v0.1.12:openshell-gateway-x86_64-unknown-linux-gnu.tar.gz)
      printf '%s\n' "7bc66d05fce1f374f5d1b3a03b85ffb3feeb89a90c3caec60fed597b7577b6b5"
      ;;
    v0.1.12:openshell-gateway-aarch64-unknown-linux-gnu.tar.gz)
      printf '%s\n' "bff0f1361bcf15a30f87785aff6ae8882ed9a087662b0a57edb7fd008fdc1599"
      ;;
    v0.1.12:openshell-gateway-aarch64-apple-darwin.tar.gz)
      printf '%s\n' "5b38d9f77a8ed0eee448dea8d2266dae0f4bbc880f6769e7604bf595c93ef6cc"
      ;;
    v0.1.12:openshell-sandbox-x86_64-unknown-linux-musl.tar.gz)
      printf '%s\n' "7e6c96f67a13edbbc6f2c7e15ba449301e8279757e22c9c0bc8c94735d3a994e"
      ;;
    v0.1.12:openshell-sandbox-aarch64-unknown-linux-musl.tar.gz)
      printf '%s\n' "07843e91676a078374b538fea167e7b2617215a7fb13426b10b3329718d43314"
      ;;
    v0.1.12:openshell-checksums-sha256.txt)
      printf '%s\n' "0b520b2ba92173a9dd17dc2f56cad89ea0d35d151c275f901e6a788a07c89831"
      ;;
    v0.1.12:openshell-gateway-checksums-sha256.txt)
      printf '%s\n' "19bc031d2480688274140063fa7f09e314aa08f4bd0664adca0de1299ada5aa2"
      ;;
    v0.1.12:openshell-sandbox-checksums-sha256.txt)
      printf '%s\n' "3a222a9298b6ce80fd905bbba3bba3411f3a58d015cdab93c9ecbc7c47ddfe82"
      ;;
    v0.1.12:openshell.rb)
      printf '%s\n' "d602ed1e8642345bb9723700d2fb35ad4f2761d04c4c7dc53b807076eede28a6"
      ;;
    v0.1.12:openshell-driver-docker-x86_64-unknown-linux-gnu.tar.gz)
      printf '%s\n' "ac78851c1913aebde0fa952266f8cdd77515b67941ed3abaa165e81fd4733efc"
      ;;
    v0.1.12:openshell-driver-docker-aarch64-unknown-linux-gnu.tar.gz)
      printf '%s\n' "4e9e7d5cf543296038d632f5d9b785417246a631b7d93c766fc61215632632de"
      ;;
    v0.1.12:openshell-driver-docker-aarch64-apple-darwin.tar.gz)
      printf '%s\n' "30d916b71fd0aac722815693044cd97f6a4ed624d4dd8e75bc9c26d401ea5ca7"
      ;;
    v0.1.12:openshell-driver-podman-x86_64-unknown-linux-gnu.tar.gz)
      printf '%s\n' "e962ca10ab26b733dbbee164295d65f454513e2b256a0695e31b01300a873766"
      ;;
    v0.1.12:openshell-driver-podman-aarch64-unknown-linux-gnu.tar.gz)
      printf '%s\n' "51856d4912095fcad4e53daf86d9c9a2a0025040bb09e447266a5bead6d4266b"
      ;;
    v0.1.12:openshell-driver-podman-aarch64-apple-darwin.tar.gz)
      printf '%s\n' "b8611d0a0f9d00010eeadbe6a39670dfa96cea39d28227534ddc179ca20165dc"
      ;;
    v0.1.12:openshell-driver-vm-x86_64-unknown-linux-gnu.tar.gz)
      printf '%s\n' "df6795e74153642dfcb41b4ea385029c9eff74f82f0acfc24cdd0f340a72fa46"
      ;;
    v0.1.12:openshell-driver-vm-aarch64-unknown-linux-gnu.tar.gz)
      printf '%s\n' "be0f8bf2e8372c045631424a1254cd7f22259cb6dc2a7f4c768cd0dd2ddf9e13"
      ;;
    v0.1.12:openshell-driver-vm-aarch64-apple-darwin.tar.gz)
      printf '%s\n' "f1c11371e44e00e1597b40b822dfb88ef1939ec04836a08e0e515d2700f22788"
      ;;
    *)
      return 1
      ;;
  esac
}

openshell_checksum_line() {
  local checksum_file="$1" asset="$2"
  awk -v asset="$asset" '$2 == asset { print; found=1; exit } END { if (!found) exit 1 }' "$checksum_file"
}

# A pinned digest authenticates bytes, but it does not make extraction safe.
# Every consumed OpenShell archive must contain exactly the one regular binary
# selected by its asset name. This rejects absolute/parent paths, extra or
# duplicate members, and links/devices before tar can write anything.
validate_openshell_archive() {
  local archive="$1" expected_member="$2" members verbose
  members="$(LC_ALL=C tar -tzf "$archive")" \
    || fail "Unable to list OpenShell archive $(basename "$archive")"
  [ "$members" = "$expected_member" ] \
    || fail "Unsafe OpenShell archive $(basename "$archive"): expected exactly one member named $expected_member"
  verbose="$(LC_ALL=C tar -tvzf "$archive")" \
    || fail "Unable to inspect OpenShell archive $(basename "$archive")"
  [[ "$verbose" != *$'\n'* && "${verbose:0:1}" = "-" && "${verbose##* }" = "$expected_member" ]] \
    || fail "Unsafe OpenShell archive $(basename "$archive"): $expected_member must be one regular file"
}

version_gte() {
  # Returns 0 (true) if $1 >= $2 — portable, no sort -V (BSD compat)
  local IFS=.
  local -a a b
  read -r -a a <<<"$1"
  read -r -a b <<<"$2"
  for i in 0 1 2; do
    local ai=${a[$i]:-0} bi=${b[$i]:-0}
    if ((ai > bi)); then return 0; fi
    if ((ai < bi)); then return 1; fi
  done
  return 0
}

installed_component_path() {
  local openshell_bin="$1"
  local component_name="$2"
  local explicit_path="${3:-}"
  if [ -n "$explicit_path" ]; then
    printf '%s\n' "$explicit_path"
  else
    printf '%s/%s\n' "$(dirname "$openshell_bin")" "$component_name"
  fi
}

selected_sandbox_component_path() {
  local openshell_bin="$1"
  local explicit_path="${NEMOCLAW_OPENSHELL_SANDBOX_BIN:-}"
  # Darwin uses the VM driver and ships no standalone sandbox supervisor.
  # Ignore a leftover sibling unless the operator explicitly selected it.
  if [ "$OS" = "Darwin" ] && [ -z "$explicit_path" ]; then
    return 0
  fi
  installed_component_path "$openshell_bin" openshell-sandbox "$explicit_path"
}

canonical_file_path() {
  local target="$1"
  local link dir
  local iterations=0
  [ -n "$target" ] || return 1
  case "$target" in
    /*) ;;
    *) target="$PWD/$target" ;;
  esac
  while [ -L "$target" ]; do
    iterations=$((iterations + 1))
    [ "$iterations" -le 40 ] || return 1
    link="$(readlink "$target")" || return 1
    dir="$(cd -P "$(dirname "$target")" 2>/dev/null && pwd)" || return 1
    case "$link" in
      /*) target="$link" ;;
      *) target="$dir/$link" ;;
    esac
  done
  dir="$(cd -P "$(dirname "$target")" 2>/dev/null && pwd)" || return 1
  printf '%s/%s\n' "$dir" "$(basename "$target")"
}

component_shares_install_root() {
  local openshell_bin="$1"
  local component_bin="$2"
  local canonical_openshell canonical_component
  canonical_openshell="$(canonical_file_path "$openshell_bin")" || return 1
  canonical_component="$(canonical_file_path "$component_bin")" || return 1
  [ "$(dirname "$canonical_openshell")" = "$(dirname "$canonical_component")" ]
}

file_sha256() {
  local component_bin="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$component_bin" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$component_bin" | awk '{print $1}'
  else
    return 1
  fi
}

pinned_sandbox_build_version() {
  local digest="$1"
  case "$digest" in
    # OpenShell v0.1.13 standalone sandbox binaries.
    cfed25ebeb6162ac770a467fbb996d567a41ba520b635e9eae6c6b43a338a1c5 | c041cd69b54f7ea534265d54b2c027ffee0bcda7ba046e83a7a46b246a906be0)
      printf '%s\n' "0.1.13"
      ;;
    # OpenShell v0.1.14 standalone sandbox binaries.
    a44a2b63388450e544ac3e9bb261fb4d4aec3250e6570d789a4fb5724dd10516 | 09a8123f1d9c1720f18a270ad7534b3e97ce4989de93f32e5fa4e37f6ccfab9e)
      printf '%s\n' "0.1.14"
      ;;
    # OpenShell v0.1.12 standalone sandbox binaries.
    4f32694142b07b8e99fbe7825acb1690da14a1d388d5e945ea89259bfcfff47f | d258b6f8dda66b40d9a83daeae84c6f86634e61f6d11a45951ffde5ea74d1f86)
      printf '%s\n' "0.1.12"
      ;;
    # OpenShell v0.1.10 standalone sandbox binaries.
    31c58b2d4acadd1fd9b13033522e77b55bd80e00fe51e786579b00d9597a4900 | ccb9ad59659888333bcf9e54aeeaae129ec3d6bacc2850a8036d6ba09e060cdc)
      printf '%s\n' "0.1.10"
      ;;
    # OpenShell v0.0.72 standalone sandbox binaries. These are bind-mounted
    # into the supervisor container and can require a newer glibc than the
    # host that runs the CLI/gateway, so `--version` is not always runnable.
    f9f991a24d10772ad5d24ae27a8ea6baad8cac671695bd90fcd0355e0e0ad198 | \
      32ca44fe7d9e6d332f2a753c6b8a1a6117b7388281dad9b5274d23ffc67e216f)
      printf '%s\n' "0.0.72"
      ;;
    # OpenShell v0.0.82 standalone sandbox binaries.
    145246049bd73c60452ac3c2b4b1801663196c8e2f80575af820289c78c1cf09 | \
      76bc19b70d9f1e1e9871307045796cd39cc7b8fc4c08ffc90593cc934f36d500)
      printf '%s\n' "0.0.82"
      ;;
    # OpenShell v0.0.99 standalone sandbox binaries.
    a4b0c38ed90a6dd4b4f312ad3727824a25ec478d88d4e65d22a82377b18e6214 | \
      f60ce5b76e4dbd645f690c8519852d261c8cf6a70b5fc56db329a23d68bc7b2e)
      printf '%s\n' "0.0.99"
      ;;
    # OpenShell v0.0.101 standalone sandbox binaries.
    a2704babbb468fd0a359bfdd9844de71095b730758541b4ca8cbab77d4018920 | \
      88300e35f153123e4dc3021c537834dd6c0a09665a4a6d3974cd285d512345c4)
      printf '%s\n' "0.0.101"
      ;;
    # OpenShell v0.0.106 standalone sandbox binaries.
    019301ec8618abbed8135e8d39dde7bea47e5e92813bbc17768550de34db59f8 | \
      0031c6b257a23ecc1a2333153918324f3af0005e68abde388858d682ec646c55)
      printf '%s\n' "0.0.106"
      ;;
    # OpenShell v0.0.116 standalone sandbox binaries.
    326ee26df8f8575ba761470757a12fe5c1cdc904ba064b81946692dd0328dd40 | \
      7052a87d2b46ef52ecc0f7c64b9bac008dd3010c467881b0648045334eb0ed1d)
      printf '%s\n' "0.0.116"
      ;;
    # OpenShell v0.1.2 standalone sandbox binaries.
    5b2178f3b64a6c96eff9ed61bd7feeada4b4a4b3c68f3664e3b8f4f2b264a9b1 | \
      9b527c257e7917d11cee34075369cdfb69a57764198da6e72cc0847cb9b427aa)
      printf '%s\n' "0.1.2"
      ;;
    # OpenShell v0.1.3 standalone sandbox binaries.
    38fe063f19c72680a1bc4b0c343a3ec5b7a5cb087a627faab5b2aefd9d50d094 | \
      23147b42d31bd0b13e1a9ed7b3834b8e6075836cba0872fffa9e7d481f6dd281)
      printf '%s\n' "0.1.3"
      ;;
    # OpenShell v0.1.7 standalone sandbox binaries.
    b4ae1d60b238c84e290bcd08a962997e5c36ed04237fa59b09b5799b11363feb | \
      d13966b032b07d75c917d3fbb7471e608edfdf1f25e9d922e5aa7c779cf6ad21)
      printf '%s\n' "0.1.7"
      ;;
    # OpenShell v0.1.9 standalone sandbox binaries.
    6c3afd40f40922c9c84be19460779c951b61c6c542aaa95e4c2c8a4b0e7f48c4 | \
      72b5e97099eda1c46f5b0d9a3e2b8d1d922c5a50a7108fb89950bc9d5c3d380f)
      printf '%s\n' "0.1.9"
      ;;
    # OpenShell v0.1.5 standalone sandbox binaries.
    a048b1fd2acd78f44f50a4cf0e02cdefec691656f3941e92c5ec0e09a69990e2 | \
      65aa2a2afb96e7d1351c1d197ded7a966e20bcad68e18a58a94621a8f23769bc)
      printf '%s\n' "0.1.5"
      ;;
    *)
      return 1
      ;;
  esac
}

component_build_version() {
  local component_bin="$1"
  local component_role="${2:-component}"
  local version_output version digest
  if version_output="$("$component_bin" --version 2>/dev/null)"; then
    version="$(printf '%s\n' "$version_output" \
      | grep -oE '[0-9]+\.[0-9]+\.[0-9]+[^[:space:]]*' \
      | head -1)"
    if [ -n "$version" ]; then
      printf '%s\n' "$version"
      return 0
    fi
  fi

  # Do not infer an identity from arbitrary embedded version strings. Only the
  # exact pinned sandbox release artifacts may fall back when the host loader
  # cannot execute their version probe (for example, GLIBC_2.39 on Brev).
  [ "$component_role" = "sandbox" ] || return 1
  digest="$(file_sha256 "$component_bin")" || return 1
  pinned_sandbox_build_version "$digest"
}

component_build_versions_match() {
  local left="$1"
  local right="$2"
  local left_prefix right_prefix left_hash right_hash
  [ "$left" = "$right" ] && return 0
  case "$left:$right" in
    *+g*:*+g*) ;;
    *) return 1 ;;
  esac
  left_prefix="${left%+g*}"
  right_prefix="${right%+g*}"
  left_hash="${left##*+g}"
  right_hash="${right##*+g}"
  [ "$left_prefix" = "$right_prefix" ] || return 1
  [[ "$left_hash" =~ ^[0-9a-fA-F]{7,}$ ]] || return 1
  [[ "$right_hash" =~ ^[0-9a-fA-F]{7,}$ ]] || return 1
  case "$left_hash" in "$right_hash"*) return 0 ;; esac
  case "$right_hash" in "$left_hash"*) return 0 ;; esac
  return 1
}

component_matches_cli_build() {
  local openshell_bin="$1"
  local component_bin="$2"
  local component_role="${3:-component}"
  local openshell_version component_version
  openshell_version="$(component_build_version "$openshell_bin" cli)"
  component_version="$(component_build_version "$component_bin" "$component_role")"
  # Core 0.1.13 moved the compute drivers to a separate repository. Pair it
  # with the last official standalone driver release, never a moving dev build.
  case "$component_role:$openshell_version" in
    driver-docker:0.1.13 | driver-podman:0.1.13 | driver-vm:0.1.13 | driver-docker:0.1.14 | driver-podman:0.1.14 | driver-vm:0.1.14)
      [ "$component_version" = "0.1.12" ]
      return
      ;;
  esac
  [ -n "$openshell_version" ] && [ -n "$component_version" ] \
    && component_build_versions_match "$openshell_version" "$component_version"
}

installed_driver_component_path() {
  local openshell_bin="$1" component_name="$2" canonical prefix candidate
  canonical="$(canonical_file_path "$openshell_bin")" || return 1
  prefix="$(dirname "$(dirname "$canonical")")"
  for candidate in "$prefix/libexec/$component_name" "$prefix/libexec/openshell/$component_name" "$(dirname "$canonical")/$component_name"; do
    if [ -f "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

required_driver_bins_present() {
  local openshell_bin="${1:-$(command -v openshell 2>/dev/null || true)}"
  local gateway_bin sandbox_bin driver driver_bin
  [ -n "$openshell_bin" ] || return 1
  for driver in docker podman vm; do
    driver_bin="$(installed_driver_component_path "$openshell_bin" "openshell-driver-$driver")" || return 1
    component_matches_cli_build "$openshell_bin" "$driver_bin" "driver-$driver" || return 1
  done
  gateway_bin="$(installed_component_path "$openshell_bin" openshell-gateway "${NEMOCLAW_OPENSHELL_GATEWAY_BIN:-}")"
  sandbox_bin="$(selected_sandbox_component_path "$openshell_bin")"
  case "$OS" in
    Linux)
      [ -f "$gateway_bin" ] && [ -x "$gateway_bin" ] \
        && [ -f "$sandbox_bin" ] && [ -x "$sandbox_bin" ]
      ;;
    Darwin)
      [ -f "$gateway_bin" ] && [ -x "$gateway_bin" ]
      ;;
    *)
      return 0
      ;;
  esac
}

required_driver_bins_installed_in_dir() {
  local dir="$1" driver
  for driver in docker podman vm; do
    [ -x "$dir/openshell-driver-$driver" ] || return 1
  done
  case "$OS" in
    Linux) [ -x "$dir/openshell-gateway" ] && [ -x "$dir/openshell-sandbox" ] ;;
    Darwin) [ -x "$dir/openshell-gateway" ] ;;
    *) return 0 ;;
  esac
}

OPENSHELL_FEATURE_CHECK_ERROR=""
OPENSHELL_SANDBOX_MCP_FEATURE="allow_all_known_mcp_methods"

openshell_required_feature_strings() {
  local openshell_bin="$1"
  local gateway_bin sandbox_bin candidate seen candidate_strings binary_strings
  local -a candidates

  gateway_bin="$(installed_component_path "$openshell_bin" openshell-gateway "${NEMOCLAW_OPENSHELL_GATEWAY_BIN:-}")"
  sandbox_bin="$(selected_sandbox_component_path "$openshell_bin")"
  # Treat the CLI and its sibling release artifacts as one install. Arbitrary
  # PATH hits must not be combined into a synthetic capability set. Advanced
  # cross-prefix layouts remain available only through the explicit overrides.
  candidates=("$openshell_bin" "$gateway_bin" "$sandbox_bin")

  seen=":"
  binary_strings=""
  for candidate in "${candidates[@]}"; do
    [ -n "$candidate" ] || continue
    [ -f "$candidate" ] || continue
    case "$seen" in
      *":$candidate:"*) continue ;;
    esac
    seen="${seen}${candidate}:"
    candidate_strings="$(strings "$candidate" 2>/dev/null)" || return 1
    binary_strings="${binary_strings}
${candidate_strings}"
    if [[ "$binary_strings" == *"request-body-credential-rewrite"* ]] \
      && [[ "$binary_strings" == *"websocket-credential-rewrite"* ]] \
      && [[ "$binary_strings" == *"$OPENSHELL_SANDBOX_MCP_FEATURE"* ]]; then
      break
    fi
  done
  printf '%s\n' "$binary_strings"
}

openshell_has_required_messaging_features() {
  local openshell_bin gateway_bin sandbox_bin sandbox_strings
  OPENSHELL_FEATURE_CHECK_ERROR=""
  openshell_bin="${1:-$(command -v openshell 2>/dev/null || true)}"
  if [ -z "$openshell_bin" ]; then
    OPENSHELL_FEATURE_CHECK_ERROR="openshell binary was not found."
    return 1
  fi
  if ! command -v strings >/dev/null 2>&1; then
    OPENSHELL_FEATURE_CHECK_ERROR="'strings' is required to verify OpenShell messaging credential rewrite support. Install binutils or an equivalent package and retry."
    return 2
  fi
  gateway_bin="$(installed_component_path "$openshell_bin" openshell-gateway "${NEMOCLAW_OPENSHELL_GATEWAY_BIN:-}")"
  sandbox_bin="$(selected_sandbox_component_path "$openshell_bin")"
  if [ ! -f "$openshell_bin" ] || [ ! -r "$openshell_bin" ] || [ ! -x "$openshell_bin" ]; then
    OPENSHELL_FEATURE_CHECK_ERROR="The selected OpenShell CLI '$openshell_bin' is not a readable executable regular file."
    return 1
  fi
  if [ -n "${NEMOCLAW_OPENSHELL_GATEWAY_BIN:-}" ] \
    && { [ ! -f "$gateway_bin" ] || [ ! -r "$gateway_bin" ] || [ ! -x "$gateway_bin" ]; }; then
    OPENSHELL_FEATURE_CHECK_ERROR="The explicit OpenShell gateway binary '$gateway_bin' is missing, unreadable, or not executable."
    return 1
  fi
  if [ -n "${NEMOCLAW_OPENSHELL_SANDBOX_BIN:-}" ] \
    && { [ ! -f "$sandbox_bin" ] || [ ! -r "$sandbox_bin" ] || [ ! -x "$sandbox_bin" ]; }; then
    OPENSHELL_FEATURE_CHECK_ERROR="The explicit OpenShell sandbox binary '$sandbox_bin' is missing, unreadable, or not executable."
    return 1
  fi
  if [ -f "$gateway_bin" ] && { [ ! -r "$gateway_bin" ] || [ ! -x "$gateway_bin" ]; }; then
    OPENSHELL_FEATURE_CHECK_ERROR="The selected OpenShell gateway is not readable and executable."
    return 1
  fi
  if [ -f "$sandbox_bin" ] && { [ ! -r "$sandbox_bin" ] || [ ! -x "$sandbox_bin" ]; }; then
    OPENSHELL_FEATURE_CHECK_ERROR="The selected OpenShell sandbox is not readable and executable."
    return 1
  fi
  if [ -z "${NEMOCLAW_OPENSHELL_GATEWAY_BIN:-}" ] && [ -f "$gateway_bin" ] \
    && ! component_shares_install_root "$openshell_bin" "$gateway_bin"; then
    OPENSHELL_FEATURE_CHECK_ERROR="The selected OpenShell gateway resolves outside the active CLI install root. Use an explicit component override for a deliberate cross-prefix layout."
    return 1
  fi
  if [ -z "${NEMOCLAW_OPENSHELL_SANDBOX_BIN:-}" ] && [ -f "$sandbox_bin" ] \
    && ! component_shares_install_root "$openshell_bin" "$sandbox_bin"; then
    OPENSHELL_FEATURE_CHECK_ERROR="The selected OpenShell sandbox resolves outside the active CLI install root. Use an explicit component override for a deliberate cross-prefix layout."
    return 1
  fi
  if [ -f "$gateway_bin" ] && ! component_matches_cli_build "$openshell_bin" "$gateway_bin" gateway; then
    OPENSHELL_FEATURE_CHECK_ERROR="The selected OpenShell gateway does not match the active CLI build. Install one coherent OpenShell release."
    return 1
  fi
  if [ -f "$sandbox_bin" ] && ! component_matches_cli_build "$openshell_bin" "$sandbox_bin" sandbox; then
    OPENSHELL_FEATURE_CHECK_ERROR="The selected OpenShell sandbox does not match the active CLI build. Install one coherent OpenShell release."
    return 1
  fi

  # OpenShell #1865 has no authoritative CLI/RPC capability query yet. Scan the
  # release-coherent binary set selected beside the CLI (or by explicit
  # component overrides) and fail closed; replace this when that API exists.
  # Version alone is insufficient for moving dev builds.
  local binary_strings
  if ! binary_strings="$(openshell_required_feature_strings "$openshell_bin")"; then
    OPENSHELL_FEATURE_CHECK_ERROR="OpenShell selected binaries could not be read for capability verification."
    return 1
  fi
  if [[ "$binary_strings" != *"request-body-credential-rewrite"* ]]; then
    OPENSHELL_FEATURE_CHECK_ERROR="OpenShell installed binaries are missing request-body-credential-rewrite support."
    return 1
  fi
  if [[ "$binary_strings" != *"websocket-credential-rewrite"* ]]; then
    OPENSHELL_FEATURE_CHECK_ERROR="OpenShell installed binaries are missing websocket-credential-rewrite support."
    return 1
  fi
  if [[ "$binary_strings" != *"$OPENSHELL_SANDBOX_MCP_FEATURE"* ]]; then
    OPENSHELL_FEATURE_CHECK_ERROR="OpenShell installed binaries are missing MCP/JSON-RPC L7 policy support."
    return 1
  fi

  # OpenShell 0.1.2, 0.1.3, 0.1.5, 0.1.7, 0.1.9, 0.1.10, and 0.1.12 enforce MCP policy in their supervisor images.
  # Require a pinned sandbox digest matching the CLI, not version text alone.
  # Runtime policy verification still precedes credential/provider changes.
  if [ -z "$sandbox_bin" ] || [ ! -f "$sandbox_bin" ]; then
    # VM drivers embed a compressed supervisor, so scanning the host driver is
    # not authoritative. Docker/VM packaging can also keep the supervisor out
    # of the host filesystem entirely.
    # The MCP lifecycle's authoritative runtime check loads the exact generated
    # protocol:mcp policy with --wait and exact-matches the effective state
    # before it creates or updates any credential provider.
    return 0
  fi
  sandbox_strings="$(strings "$sandbox_bin" 2>/dev/null || true)"
  if [[ "$sandbox_strings" != *"$OPENSHELL_SANDBOX_MCP_FEATURE"* ]]; then
    local sandbox_digest sandbox_version openshell_version
    sandbox_digest="$(file_sha256 "$sandbox_bin")" || return 1
    sandbox_version="$(pinned_sandbox_build_version "$sandbox_digest")" || return 1
    openshell_version="$(component_build_version "$openshell_bin" cli)" || return 1
    case "$sandbox_version" in
      0.1.2 | 0.1.3 | 0.1.5 | 0.1.7 | 0.1.9 | 0.1.10 | 0.1.12 | 0.1.13 | 0.1.14)
        [ "$sandbox_version" = "$openshell_version" ] && return 0
        ;;
    esac
    OPENSHELL_FEATURE_CHECK_ERROR="OpenShell sandbox runtime is missing MCP/JSON-RPC L7 policy support."
    return 1
  fi
  return 0
}

validate_explicit_component_override() {
  local component_name="$1"
  local component_path="$2"
  [ -n "$component_path" ] || return 0
  if [ ! -f "$component_path" ] || [ ! -r "$component_path" ] || [ ! -x "$component_path" ]; then
    fail "The explicit OpenShell $component_name binary '$component_path' is missing, unreadable, or not executable."
  fi
}

require_openshell_messaging_features() {
  local openshell_bin="$1"
  openshell_has_required_messaging_features "$openshell_bin" \
    || fail "${OPENSHELL_FEATURE_CHECK_ERROR:-OpenShell binary is missing required messaging credential rewrite support.}"
}

macos_vm_driver_bin() {
  command -v openshell-driver-vm 2>/dev/null || true
}

macos_vm_driver_has_hypervisor_entitlement() {
  local bin="$1"
  [ "$OS" = "Darwin" ] || return 0
  [ -n "$bin" ] && [ -x "$bin" ] || return 1
  command -v codesign >/dev/null 2>&1 || return 1
  codesign -d --entitlements :- "$bin" 2>/dev/null \
    | grep -q "com.apple.security.hypervisor"
}

sign_macos_vm_driver() {
  local bin="$1"
  local use_sudo="${2:-0}"
  local entitlements

  [ "$OS" = "Darwin" ] || return 0
  [ -n "$bin" ] && [ -x "$bin" ] || return 0

  if macos_vm_driver_has_hypervisor_entitlement "$bin"; then
    return 0
  fi
  command -v codesign >/dev/null 2>&1 \
    || fail "codesign is required to prepare openshell-driver-vm for macOS Hypervisor.framework."

  entitlements="$(mktemp "${TMPDIR:-/tmp}/nemoclaw-openshell-driver-vm-entitlements.XXXXXX.plist")"
  cat >"$entitlements" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.hypervisor</key>
  <true/>
</dict>
</plist>
EOF

  info "Signing openshell-driver-vm with the macOS Hypervisor entitlement..."
  if [ "$use_sudo" = "1" ]; then
    sudo codesign --force --sign - --entitlements "$entitlements" "$bin" \
      || {
        rm -f "$entitlements"
        fail "Failed to sign openshell-driver-vm with the macOS Hypervisor entitlement."
      }
  else
    codesign --force --sign - --entitlements "$entitlements" "$bin" \
      || {
        rm -f "$entitlements"
        fail "Failed to sign openshell-driver-vm with the macOS Hypervisor entitlement."
      }
  fi
  rm -f "$entitlements"

  macos_vm_driver_has_hypervisor_entitlement "$bin" \
    || fail "openshell-driver-vm was signed but the macOS Hypervisor entitlement was not present afterward."
}

repair_existing_macos_vm_driver() {
  local bin
  [ "$OS" = "Darwin" ] || return 0
  bin="$(macos_vm_driver_bin)"
  [ -n "$bin" ] && [ -x "$bin" ] || return 1
  if macos_vm_driver_has_hypervisor_entitlement "$bin"; then
    return 0
  fi

  warn "openshell-driver-vm is missing the macOS Hypervisor entitlement — repairing..."
  if [ -w "$bin" ]; then
    sign_macos_vm_driver "$bin" 0
    return 0
  fi
  if [ "${NEMOCLAW_NON_INTERACTIVE:-}" != "1" ] && [ -t 0 ] && command -v sudo >/dev/null 2>&1; then
    sign_macos_vm_driver "$bin" 1
    return 0
  fi
  return 1
}

macos_homebrew_formula_installed() {
  local formula_info formula_operation_pin
  [ "$OS" = "Darwin" ] || return 1
  command -v brew >/dev/null 2>&1 || return 1
  formula_operation_pin="$(openshell_pinned_sha256 "$RELEASE_TAG" "openshell.rb")" \
    || return 1
  run_trusted_openshell_homebrew_operation "$formula_operation_pin" -- \
    brew list --formula "$HOMEBREW_FORMULA_NAME" >/dev/null 2>&1 \
    || return 1
  formula_info="$(run_trusted_openshell_homebrew_operation "$formula_operation_pin" -- \
    brew info --json=v2 "$HOMEBREW_FORMULA_NAME" 2>/dev/null)" \
    || return 1
  printf '%s\n' "$formula_info" \
    | grep -Eq '"tap"[[:space:]]*:[[:space:]]*"nvidia/openshell"'
}

download_openshell_formula() {
  local release_tag="$1" output="$2" output_dir
  output_dir="$(dirname "$output")"
  if command -v gh >/dev/null 2>&1; then
    if GH_PROMPT_DISABLED=1 GH_TOKEN="${GH_TOKEN:-${GITHUB_TOKEN:-}}" gh release download "$release_tag" --repo ai-openshell/openshell \
      --pattern "openshell.rb" --dir "$output_dir" --clobber 2>/dev/null; then
      [ -f "$output" ] && return 0
    fi
    warn "gh CLI formula download failed (auth may not be configured) — falling back to curl"
    rm -f "$output"
  fi
  curl --proto '=https' --tlsv1.2 -fL -sS \
    --connect-timeout 10 --max-time 30 --retry 3 --retry-delay 1 --retry-all-errors \
    "https://github.com/ai-openshell/openshell/releases/download/${release_tag}/openshell.rb" \
    -o "$output"
}

homebrew_formula_path() {
  local tap="$1" formula="$2" tap_dir formula_dir
  if ! brew tap-info "$tap" >/dev/null 2>&1; then
    info "creating local Homebrew tap ${tap}..." >&2
    brew tap-new --no-git "$tap" >/dev/null
  fi

  tap_dir="$(brew --repository "$tap" 2>/dev/null || true)"
  [ -n "$tap_dir" ] || fail "could not locate Homebrew tap ${tap}"

  formula_dir="${tap_dir}/Formula"
  mkdir -p "$formula_dir"
  printf '%s/%s.rb\n' "$formula_dir" "$formula"
}

cleanup_macos_homebrew_formula() {
  local status=$?
  trap - EXIT
  if ! rm -rf "${OPENSHELL_HOMEBREW_FORMULA_TMPDIR:-}"; then
    warn "Could not remove temporary OpenShell Homebrew formula files"
    status=1
  fi
  exit "$status"
}

select_sha_cmd() {
  if command -v sha256sum >/dev/null 2>&1; then
    SHA_CMD="sha256sum"
  elif command -v shasum >/dev/null 2>&1; then
    SHA_CMD="shasum -a 256"
  else
    fail "No SHA-256 tool available (sha256sum/shasum)"
  fi
}

# Keep the upstream filenames intact while storing the driver manifest separately.
openshell_asset_release() {
  case "$1" in
    openshell-driver-*) printf '%s\n' 'v0.1.12' ;;
    *) printf '%s\n' "$RELEASE_TAG" ;;
  esac
}

openshell_asset_upstream_name() {
  case "$1" in
    openshell-driver-checksums-sha256.txt) printf '%s\n' 'openshell-checksums-sha256.txt' ;;
    *) printf '%s\n' "$1" ;;
  esac
}

download_with_curl() {
  local name
  local -a curl_progress
  # Show a live progress bar on a terminal so the (often slow) release download
  # is not a silent gap; stay quiet (errors only) when non-interactive. (#4431)
  if [ -t 1 ] || [ -t 2 ]; then
    curl_progress=(--progress-bar)
  else
    curl_progress=(-sS)
  fi
  for name in "${ASSETS[@]}" "${CHECKSUM_FILES[@]}"; do
    curl -fL "${curl_progress[@]}" --connect-timeout 10 --retry 3 --retry-delay 2 \
      --speed-limit 1024 --speed-time 60 \
      "https://github.com/ai-openshell/openshell/releases/download/$(openshell_asset_release "$name")/$(openshell_asset_upstream_name "$name")" \
      -o "$tmpdir/$name"
  done
}

download_and_extract_openshell_assets() {
  local asset_name checksum_file checksum_line expected_sha release_sha expected_member
  local gh_ok name download_dir
  info "Downloading OpenShell release assets (this may take a minute)..."
  if command -v gh >/dev/null 2>&1; then
    gh_ok=1
    for name in "${ASSETS[@]}" "${CHECKSUM_FILES[@]}"; do
      download_dir="$tmpdir"
      if [ "$name" = "openshell-driver-checksums-sha256.txt" ]; then
        download_dir="$tmpdir/drivers"
        mkdir -p "$download_dir"
      fi
      if ! GH_PROMPT_DISABLED=1 GH_TOKEN="${GH_TOKEN:-${GITHUB_TOKEN:-}}" gh release download "$(openshell_asset_release "$name")" --repo ai-openshell/openshell \
        --pattern "$(openshell_asset_upstream_name "$name")" --dir "$download_dir" --clobber 2>/dev/null; then
        gh_ok=0
        break
      fi
      if [ "$name" = "openshell-driver-checksums-sha256.txt" ]; then
        mv "$download_dir/openshell-checksums-sha256.txt" "$tmpdir/$name"
      fi
    done
    if [ "$gh_ok" = "1" ]; then
      : # gh succeeded
    else
      warn "gh CLI download failed (auth may not be configured) — falling back to curl"
      download_with_curl
    fi
  else
    download_with_curl
  fi

  info "Verifying SHA-256 checksum..."
  select_sha_cmd
  for asset_name in "${ASSETS[@]}"; do
    case "$asset_name" in
      openshell-driver-*) checksum_file="openshell-driver-checksums-sha256.txt" ;;
      openshell-gateway-*) checksum_file="openshell-gateway-checksums-sha256.txt" ;;
      openshell-sandbox-*) checksum_file="openshell-sandbox-checksums-sha256.txt" ;;
      *) checksum_file="openshell-checksums-sha256.txt" ;;
    esac
    checksum_line="$(openshell_checksum_line "$tmpdir/$checksum_file" "$asset_name")" \
      || fail "OpenShell checksum file $checksum_file does not list $asset_name"
    expected_sha="$(openshell_pinned_sha256 "$(openshell_asset_release "$asset_name")" "$asset_name")" \
      || fail "No NemoClaw-pinned SHA-256 for OpenShell $RELEASE_TAG asset $asset_name"
    release_sha="$(printf '%s\n' "$checksum_line" | awk '{print $1}')"
    [ "$release_sha" = "$expected_sha" ] \
      || fail "OpenShell release checksum for $asset_name does not match NemoClaw-pinned $RELEASE_TAG digest"
    (cd "$tmpdir" && printf '%s\n' "$checksum_line" | $SHA_CMD -c -) \
      || fail "SHA-256 checksum verification failed for $asset_name"
  done

  for asset_name in "${ASSETS[@]}"; do
    case "$asset_name" in
      openshell-driver-docker-*) expected_member="openshell-driver-docker" ;;
      openshell-driver-podman-*) expected_member="openshell-driver-podman" ;;
      openshell-driver-vm-*) expected_member="openshell-driver-vm" ;;
      openshell-gateway-*) expected_member="openshell-gateway" ;;
      openshell-sandbox-*) expected_member="openshell-sandbox" ;;
      openshell-*) expected_member="openshell" ;;
      *) fail "No expected archive member is defined for $asset_name" ;;
    esac
    validate_openshell_archive "$tmpdir/$asset_name" "$expected_member"
  done

  for asset_name in "${ASSETS[@]}"; do
    tar xzf "$tmpdir/$asset_name" -C "$tmpdir"
  done
}

install_macos_homebrew_formula() {
  local tmpdir formula_file tap_formula_file formula_ref expected_sha actual_sha brew_prefix openshell_bin
  local formula_operation_pin homebrew_operation_status install_action
  [ "$OS" = "Darwin" ] || return 1
  [ "$ARCH_LABEL" = "aarch64" ] || fail "OpenShell ${PIN_VERSION} supports the Homebrew gateway service only on Apple Silicon macOS."
  command -v brew >/dev/null 2>&1 || fail "Homebrew is required to install the OpenShell macOS gateway service. Install Homebrew and retry."

  tmpdir="$(mktemp -d)"
  OPENSHELL_HOMEBREW_FORMULA_TMPDIR="$tmpdir"
  trap cleanup_macos_homebrew_formula EXIT
  formula_file="${tmpdir}/openshell.rb"

  info "Downloading OpenShell Homebrew formula..."
  download_openshell_formula "$RELEASE_TAG" "$formula_file" \
    || fail "failed to download OpenShell Homebrew formula for ${RELEASE_TAG}"
  chmod 0644 "$formula_file"

  expected_sha="$(openshell_pinned_sha256 "$RELEASE_TAG" "openshell.rb")" \
    || fail "No NemoClaw-pinned SHA-256 for OpenShell $RELEASE_TAG Homebrew formula"
  actual_sha="$(file_sha256 "$formula_file")" \
    || fail "No SHA-256 tool available (sha256sum/shasum)"
  [ "$actual_sha" = "$expected_sha" ] \
    || fail "OpenShell Homebrew formula checksum does not match NemoClaw-pinned $RELEASE_TAG digest"
  formula_operation_pin="$expected_sha"

  # Downloads can outlive the initial absence proof. Recheck before changing the tap.
  verify_legacy_openshell_state
  formula_ref="${HOMEBREW_TAP}/${HOMEBREW_FORMULA_NAME}"
  tap_formula_file="$(homebrew_formula_path "$HOMEBREW_TAP" "$HOMEBREW_FORMULA_NAME")"
  info "staging Homebrew formula in tap ${HOMEBREW_TAP}..."
  cp "$formula_file" "$tap_formula_file"
  chmod 0644 "$tap_formula_file"

  homebrew_operation_status=0
  run_trusted_openshell_homebrew_operation "$formula_operation_pin" -- \
    brew list --formula "$HOMEBREW_FORMULA_NAME" >/dev/null 2>&1 \
    || homebrew_operation_status=$?
  if [ "$homebrew_operation_status" = "0" ]; then
    install_action="reinstall"
    info "reinstalling OpenShell with Homebrew..."
  elif [ "$homebrew_operation_status" = "$OPENSHELL_HOMEBREW_OPERATION_FAILED" ]; then
    install_action="install"
    info "installing OpenShell with Homebrew..."
  else
    fail "OpenShell Homebrew formula verification or temporary trust setup failed (status ${homebrew_operation_status}); rerun the pinned NemoClaw installer."
  fi
  # Formula inspection can also overlap new sandbox creation.
  verify_legacy_openshell_state
  homebrew_operation_status=0
  run_trusted_openshell_homebrew_operation "$formula_operation_pin" -- \
    brew "$install_action" --formula "$formula_ref" \
    || homebrew_operation_status=$?
  [ "$homebrew_operation_status" = "0" ] \
    || fail "OpenShell Homebrew ${install_action} failed inside the temporary formula trust boundary (status ${homebrew_operation_status})."

  brew_prefix="$(brew --prefix 2>/dev/null || true)"
  openshell_bin="${brew_prefix}/bin/openshell"
  if [ -z "$brew_prefix" ] || [ ! -x "$openshell_bin" ]; then
    openshell_bin="$(command -v openshell 2>/dev/null || true)"
  fi
  if [ -z "$openshell_bin" ] || [ ! -x "$openshell_bin" ]; then
    fail "Homebrew completed but the openshell binary was not found on PATH."
  fi
  # The core formula no longer includes compute drivers. Keep the separately
  # pinned official drivers beside the real CLI, inside its owned Cellar directory.
  local driver driver_dir
  local -a ASSETS=() CHECKSUM_FILES=("openshell-driver-checksums-sha256.txt")
  for driver in docker podman vm; do
    ASSETS+=("openshell-driver-${driver}-aarch64-apple-darwin.tar.gz")
  done
  download_and_extract_openshell_assets
  driver_dir="$(dirname "$(canonical_file_path "$openshell_bin")")"
  user_local_executable_directory_safe "$driver_dir" \
    || fail "Unsafe OpenShell Homebrew driver directory $driver_dir"
  verify_legacy_openshell_state
  for driver in docker podman vm; do
    [ ! -L "$driver_dir/openshell-driver-$driver" ] \
      || fail "Refusing to replace a symlinked OpenShell driver in $driver_dir"
    install -m 755 "$tmpdir/openshell-driver-$driver" "$driver_dir/openshell-driver-$driver"
  done
  sign_macos_vm_driver "$driver_dir/openshell-driver-vm" 0
  required_driver_bins_present "$openshell_bin" \
    || fail "OpenShell Homebrew installation lacks the pinned official compute drivers"
  require_openshell_messaging_features "$openshell_bin"
  info "$("$openshell_bin" --version 2>&1 || echo openshell) installed"
  info "OpenShell Homebrew service staged; onboarding will start it after gateway validation."
  exit 0
}

validate_explicit_component_override gateway "${NEMOCLAW_OPENSHELL_GATEWAY_BIN:-}"
validate_explicit_component_override sandbox "${NEMOCLAW_OPENSHELL_SANDBOX_BIN:-}"

ACTIVE_OPENSHELL_BIN=""
if command -v openshell >/dev/null 2>&1; then
  ACTIVE_OPENSHELL_BIN="$(command -v openshell 2>/dev/null || true)"
  INSTALLED_VERSION_OUTPUT="$(openshell --version 2>&1 || true)"
  INSTALLED_VERSION="$(printf '%s\n' "$INSTALLED_VERSION_OUTPUT" | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true)"
  [ -n "$INSTALLED_VERSION" ] || INSTALLED_VERSION="0.0.0"
  if printf '%s\n' "$INSTALLED_VERSION_OUTPUT" | grep -qi 'dev'; then
    warn "OpenShell development builds are unsupported — reinstalling exact stable OpenShell ${PIN_VERSION}..."
  elif version_gte "$INSTALLED_VERSION" "$MIN_VERSION"; then
    if ! version_gte "$MAX_VERSION" "$INSTALLED_VERSION"; then
      warn "openshell $INSTALLED_VERSION is above the maximum ($MAX_VERSION) supported by this NemoClaw release — reinstalling pinned OpenShell ${PIN_VERSION}..."
    elif ! required_driver_bins_present "$ACTIVE_OPENSHELL_BIN"; then
      warn "openshell $INSTALLED_VERSION is missing Docker-driver binaries — reinstalling pinned OpenShell ${PIN_VERSION}..."
    elif ! openshell_has_required_messaging_features "$ACTIVE_OPENSHELL_BIN"; then
      fail "${OPENSHELL_FEATURE_CHECK_ERROR:-openshell $INSTALLED_VERSION is missing required messaging credential rewrite and MCP L7 policy support. Install an OpenShell build that includes provider aliases, WebSocket text rewrite, request-body credential rewrite, and MCP/JSON-RPC L7 policy enforcement.}"
    elif [ "$OS" = "Darwin" ] && command -v brew >/dev/null 2>&1 && ! macos_homebrew_formula_installed; then
      warn "NemoClaw cannot confirm the pinned Homebrew gateway formula for openshell $INSTALLED_VERSION — reinstalling pinned OpenShell ${PIN_VERSION} with Homebrew..."
    else
      if [ "$OS" = "Darwin" ] && ! command -v brew >/dev/null 2>&1; then
        warn "Homebrew is not installed; reusing the standalone OpenShell gateway without reboot persistence."
      fi
      info "openshell already installed: $INSTALLED_VERSION (>= $MIN_VERSION, <= $MAX_VERSION, messaging rewrite, MCP L7, and policy --base capable)"
      exit 0
    fi
  else
    warn "openshell $INSTALLED_VERSION is below minimum $MIN_VERSION — upgrading..."
  fi
fi

verify_legacy_openshell_state

info "Installing OpenShell from release '$RELEASE_TAG'..."

if [ "$OS" = "Darwin" ]; then
  if command -v brew >/dev/null 2>&1; then
    install_macos_homebrew_formula
  else
    warn "Homebrew is not installed; installing the standalone OpenShell gateway without reboot persistence."
  fi
fi

case "$OS" in
  Darwin)
    case "$ARCH_LABEL" in
      x86_64) ASSET="openshell-x86_64-apple-darwin.tar.gz" ;;
      aarch64) ASSET="openshell-aarch64-apple-darwin.tar.gz" ;;
    esac
    ;;
  Linux)
    case "$ARCH_LABEL" in
      x86_64) ASSET="openshell-x86_64-unknown-linux-musl.tar.gz" ;;
      aarch64) ASSET="openshell-aarch64-unknown-linux-musl.tar.gz" ;;
    esac
    ;;
esac

declare -a ASSETS=("$ASSET")
declare -a CHECKSUM_FILES=("openshell-checksums-sha256.txt" "openshell-driver-checksums-sha256.txt")
case "$OS" in
  Darwin)
    case "$ARCH_LABEL" in
      aarch64)
        ASSETS+=("openshell-gateway-aarch64-apple-darwin.tar.gz")
        CHECKSUM_FILES+=("openshell-gateway-checksums-sha256.txt")
        ;;
      x86_64)
        fail "OpenShell ${PIN_VERSION} supports the macOS Homebrew gateway service only on Apple Silicon."
        ;;
    esac
    ;;
  Linux)
    SANDBOX_LIBC="musl"
    case "$ARCH_LABEL" in
      x86_64)
        ASSETS+=("openshell-gateway-x86_64-unknown-linux-gnu.tar.gz")
        ASSETS+=("openshell-sandbox-x86_64-unknown-linux-${SANDBOX_LIBC}.tar.gz")
        ;;
      aarch64)
        ASSETS+=("openshell-gateway-aarch64-unknown-linux-gnu.tar.gz")
        ASSETS+=("openshell-sandbox-aarch64-unknown-linux-${SANDBOX_LIBC}.tar.gz")
        ;;
    esac
    CHECKSUM_FILES+=("openshell-gateway-checksums-sha256.txt")
    CHECKSUM_FILES+=("openshell-sandbox-checksums-sha256.txt")
    ;;
esac

case "$OS" in
  Darwin) DRIVER_TARGET="${ARCH_LABEL}-apple-darwin" ;;
  Linux) DRIVER_TARGET="${ARCH_LABEL}-unknown-linux-gnu" ;;
esac
for driver in docker podman vm; do
  ASSETS+=("openshell-driver-${driver}-${DRIVER_TARGET}.tar.gz")
done

tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT

download_and_extract_openshell_assets

install_bins() {
  local dir="$1"
  install -m 755 "$tmpdir/openshell" "$dir/openshell"
  if [ -x "$tmpdir/openshell-gateway" ]; then
    install -m 755 "$tmpdir/openshell-gateway" "$dir/openshell-gateway"
  fi
  if [ -x "$tmpdir/openshell-sandbox" ]; then
    install -m 755 "$tmpdir/openshell-sandbox" "$dir/openshell-sandbox"
  fi
  for driver in docker podman; do
    install -m 755 "$tmpdir/openshell-driver-$driver" "$dir/openshell-driver-$driver"
  done
  if [ -x "$tmpdir/openshell-driver-vm" ]; then
    install -m 755 "$tmpdir/openshell-driver-vm" "$dir/openshell-driver-vm"
    sign_macos_vm_driver "$dir/openshell-driver-vm" 0
  fi
}

# Recheck the prepared destination after downloads and immediately before writes.
if ! target_dir="$(prepare_openshell_install_directory)"; then
  exit 1
fi
# Revalidate after downloads and destination preparation, before replacing any binary.
verify_legacy_openshell_state
if [ -w "$target_dir" ]; then
  install_bins "$target_dir"
  if [[ "$target_dir" == "${XDG_BIN_HOME:-$HOME/.local/bin}" ]]; then
    warn "Installed openshell to $target_dir/openshell (user-local path)"
    warn "For future shells, run: export PATH=\"$target_dir:\$PATH\""
    warn "Add that export to your shell profile, or open a new shell before using openshell directly."
  fi
else
  sudo install -m 755 "$tmpdir/openshell" "$target_dir/openshell"
  if [ -x "$tmpdir/openshell-gateway" ]; then
    sudo install -m 755 "$tmpdir/openshell-gateway" "$target_dir/openshell-gateway"
  fi
  if [ -x "$tmpdir/openshell-sandbox" ]; then
    sudo install -m 755 "$tmpdir/openshell-sandbox" "$target_dir/openshell-sandbox"
  fi
  for driver in docker podman; do
    sudo install -m 755 "$tmpdir/openshell-driver-$driver" "$target_dir/openshell-driver-$driver"
  done
  if [ -x "$tmpdir/openshell-driver-vm" ]; then
    sudo install -m 755 "$tmpdir/openshell-driver-vm" "$target_dir/openshell-driver-vm"
    sign_macos_vm_driver "$target_dir/openshell-driver-vm" 1
  fi
fi

required_driver_bins_installed_in_dir "$target_dir" \
  || fail "OpenShell release '$RELEASE_TAG' did not install the required Docker-driver binaries."
require_openshell_messaging_features "$target_dir/openshell"

info "$("$target_dir/openshell" --version 2>&1 || echo openshell) installed"

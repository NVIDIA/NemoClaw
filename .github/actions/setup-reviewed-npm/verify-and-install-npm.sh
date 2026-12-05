#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "ERROR: reviewed npm identity path is required." >&2
  exit 1
fi

config_file="$1"
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=scripts/lib/npm-diagnostics.sh
source "$script_dir/../../../scripts/lib/npm-diagnostics.sh"
download_dir="$(mktemp -d "$RUNNER_TEMP/reviewed-npm.XXXXXX")"
trap 'rm -rf "$download_dir"' EXIT

IFS=$'\t' read -r version expected_integrity expected_sha256 < <(
  node --input-type=module - \
    "$config_file" \
    "$script_dir/../../../scripts/lib/reviewed-npm-audit.mts" <<'NODE'
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const [configFile, reviewedNpmAuditFile] = process.argv.slice(2);
const { parseReviewedNpmIdentityConfig } = await import(pathToFileURL(reviewedNpmAuditFile).href);
const identity = parseReviewedNpmIdentityConfig(readFileSync(configFile, "utf8"));
process.stdout.write(`${identity.npmVersion}\t${identity.npmIntegrity}\t${identity.npmArchiveSha256}\n`);
NODE
)
[ -n "$version" ]
[ -n "$expected_integrity" ]
[ -n "$expected_sha256" ]

pack_log="$download_dir/npm-pack.log"
npm_logs_dir="$download_dir/npm-logs"
(
  umask 077
  mkdir "$npm_logs_dir"
)
set +e
npm pack "npm@$version" \
  --pack-destination "$download_dir" \
  --userconfig /dev/null \
  --registry https://registry.npmjs.org/ \
  --logs-dir "$npm_logs_dir" --logs-max 1 \
  --ignore-scripts --no-audit --no-fund >"$pack_log" 2>&1
pack_status=$?
set -e
if [ "$pack_status" -ne 0 ]; then
  printf 'reviewed npm pack failed (exit %s)\n' "$pack_status" >&2
  diagnostic_log="$download_dir/npm-diagnostics.log"
  cat "$pack_log" >"$diagnostic_log"
  for debug_log in "$npm_logs_dir"/*-debug-0.log; do
    [ -f "$debug_log" ] || continue
    cat "$debug_log" >>"$diagnostic_log"
  done
  if [ -s "$diagnostic_log" ]; then
    if ! sanitize_npm_diagnostics <"$diagnostic_log" | bounded_npm_diagnostic_excerpt 3900 >&2; then
      printf 'npm pack diagnostics unavailable\n' >&2
    fi
  else
    printf 'npm pack diagnostics unavailable\n' >&2
  fi
  exit "$pack_status"
fi

archive="$download_dir/npm-$version.tgz"
actual_hashes="$download_dir/actual-hashes"
node -e '
  const fs = require("node:fs");
  const crypto = require("node:crypto");
  const archive = fs.readFileSync(process.argv[1]);
  process.stdout.write(
    crypto.createHash("sha512").update(archive).digest("base64") + "\n" +
    crypto.createHash("sha256").update(archive).digest("hex") + "\n",
  );
' "$archive" >"$actual_hashes"
IFS= read -r actual_sha512 <"$actual_hashes"
IFS= read -r actual_sha256 < <(sed -n '2p' "$actual_hashes")
actual_integrity="sha512-$actual_sha512"
if [ "$actual_integrity" != "$expected_integrity" ] || [ "$actual_sha256" != "$expected_sha256" ]; then
  echo "ERROR: npm@$version archive integrity mismatch." >&2
  exit 1
fi

if ! archive_version="$(
  cd "$download_dir"
  tar -xOf "npm-$version.tgz" package/package.json | node -e '
    const version = JSON.parse(require("node:fs").readFileSync(0, "utf8")).version;
    if (typeof version !== "string") process.exit(1);
    process.stdout.write(version);
  '
)"; then
  echo "ERROR: npm@$version archive package/package.json is missing or invalid." >&2
  exit 1
fi
if [ "$archive_version" != "$version" ]; then
  echo "ERROR: npm archive version $archive_version does not match reviewed npm@$version." >&2
  exit 1
fi

# Guarded Linux callers need this validator before global npm changes.
runner_platform="$(node -p 'process.platform')"
if [ "$runner_platform" = "linux" ]; then
  /usr/bin/python3 -I "$script_dir/../../../scripts/lib/validate-managed-archive.py" "$archive" package
fi

npm install --global "$archive" \
  --userconfig /dev/null \
  --ignore-scripts --no-audit --no-fund --offline

installed_version="$(npm --version)"
if [ "$installed_version" != "$version" ]; then
  echo "ERROR: installed npm@$installed_version does not match reviewed npm@$version." >&2
  exit 1
fi

if [ "$runner_platform" = "linux" ]; then
  node "$script_dir/../../../scripts/patch-bundled-npm-tar.mts" \
    --npm-root "$(npm root --global)/npm" --managed
fi

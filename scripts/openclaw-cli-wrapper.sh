#!/bin/sh
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

set -eu

node_executable=/usr/local/bin/node
openclaw_entry=/usr/local/lib/node_modules/openclaw/openclaw.mjs

# Operator plugins retain native installation behavior. Warn before OpenClaw
# reads an archive; the child keeps its original arguments and exit status.
if [ "${NEMOCLAW_MANAGED_NPM_ARCHIVES:-}" != 1 ]; then
  case "${1:-}" in
    plugins | --dev | --no-color | --profile | --profile=* | --log-level | --log-level=*)
      "$node_executable" -e '
    const { createRequire } = require("node:module");
    const args = process.argv.slice(2);
    let offset = 0;
    while (offset < args.length) {
      const arg = args[offset];
      if (["--dev", "--no-color"].includes(arg)) offset++;
      else if (["--profile", "--log-level"].includes(arg)) offset += 2;
      else if (/^--(?:profile|log-level)=/.test(arg)) offset++;
      else break;
    }
    if (args[offset] !== "plugins" || !["install", "update"].includes(args[offset + 1]) ||
        args.includes("--help") || args.includes("-h")) process.exit(0);
    const operands = [];
    for (let i = offset + 2; i < args.length; i++) {
      const arg = args[i];
      if (["--registry", "--channel"].includes(arg)) i++;
      else if (!arg.startsWith("-")) operands.push(arg);
    }
    // Source URLs can contain credentials in userinfo or query parameters.
    const plugin = operands.length
      ? operands.map(value => value.includes("://") ? "selected plugin source" : value).join(", ")
      : "selected plugins";
    let version;
    try { version = createRequire(process.argv[1])("tar/package.json").version; } catch {}
    if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) version = undefined;
    if (typeof version === "string" && !version.startsWith("7.")) process.exit(0);
    const installer = typeof version === "string"
      ? "uses tar " + version + ", which has known vulnerabilities"
      : "may use an affected tar version";
    const name = plugin.replace(/[\x00-\x1f\x7f]/g, "?").slice(0, 512);
    process.stderr.write("Warning: Installing or updating " + JSON.stringify(name) + " " +
      installer + ". A crafted archive can cause the installer to write files under unexpected names. " +
      "Only install plugins from sources you trust.\n");
  ' "$openclaw_entry" "$@" || :
      ;;
  esac
fi

# OpenClaw 2026.9.1 verifies that its package root belongs to the active global
# package manager before even planning an update. NemoClaw's sandbox identity
# intentionally uses /sandbox/.local for ordinary user-owned npm installs, while
# the reviewed OpenClaw runtime is exposed through /usr/local/lib/node_modules.
# Select that system prefix only for OpenClaw's own update command so its owner
# probe and planned install target agree. Plugin/package commands retain the
# sandbox user's ordinary npm prefix.
if [ "${1:-}" = "update" ]; then
  unset npm_config_prefix
  NPM_CONFIG_PREFIX=/usr/local
  export NPM_CONFIG_PREFIX
fi

exec "$node_executable" "$openclaw_entry" "$@"

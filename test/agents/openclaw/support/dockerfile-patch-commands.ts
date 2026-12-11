// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import path from "node:path";
import { shellQuote } from "../../../../src/lib/core/shell-quote.ts";

export function dockerfilePatchCommand(
  dist: string,
  nodeExecutable: string,
  repoRoot: string,
  dockerRunCommandBetween: (start: string, end: string) => string,
  runtimeCommand: string,
): string {
  const legacy = dockerRunCommandBetween(
    "# Patch OpenClaw network boundaries for OpenShell 0.1.3.",
    "# Native OpenClaw restart must reload",
  )
    .replaceAll("/usr/local/lib/node_modules/openclaw/dist", dist)

    .replaceAll(
      "/scripts/lib/patch-openclaw-archive-ingress.mts",
      shellQuote(path.join(repoRoot, "scripts/lib/patch-openclaw-archive-ingress.mts")),
    )

    .replaceAll(
      "node /usr/local/lib/nemoclaw/patch-openclaw-native-network.mts",
      `${shellQuote(nodeExecutable)} ${shellQuote(path.join(repoRoot, "scripts/lib/patch-openclaw-native-network.mts"))}`,
    )
    .replaceAll(
      "/usr/local/lib/nemoclaw/patch-openclaw-plugin-source-root.mts",
      shellQuote(path.join(repoRoot, "scripts/lib/patch-openclaw-plugin-source-root.mts")),
    )
    .replaceAll(
      "/usr/local/lib/nemoclaw/patch-openclaw-node-compile-cache.mts",
      shellQuote(path.join(repoRoot, "scripts/lib/patch-openclaw-node-compile-cache.mts")),
    )
    .replaceAll(
      "/usr/local/lib/nemoclaw/patch-openclaw-worker-proxy.mts",
      JSON.stringify(path.join(repoRoot, "scripts/lib/patch-openclaw-worker-proxy.mts")),
    )

    .replaceAll(
      "/usr/local/lib/nemoclaw/patch-openclaw-explicit-proxy.mts",
      shellQuote(path.join(repoRoot, "scripts/lib/patch-openclaw-explicit-proxy.mts")),
    )
    .replaceAll(
      "/usr/local/lib/nemoclaw/extract-semver",
      shellQuote(path.join(repoRoot, "scripts", "extract-semver.sh")),
    );
  const pairing = dockerRunCommandBetween(
    "# Keep OpenClaw 2026.9.1 scope-upgrade",
    "# Patch OpenClaw TUI unreachable-inference diagnostics",
  )
    .replaceAll("/usr/local/lib/node_modules/openclaw/dist", shellQuote(dist))
    .replaceAll(
      "node /usr/local/lib/nemoclaw/patch-openclaw-device-self-approval.mts",
      `${shellQuote(nodeExecutable)} ${shellQuote(path.join(repoRoot, "scripts/patch-openclaw-device-self-approval.mts"))}`,
    )
    .replaceAll(
      "node /usr/local/lib/nemoclaw/patch-openclaw-secondary-main-session-delete.mts",
      `${shellQuote(nodeExecutable)} ${shellQuote(path.join(repoRoot, "scripts/lib/patch-openclaw-secondary-main-session-delete.mts"))}`,
    );
  return `${legacy}\n${runtimeCommand}\n${pairing}`;
}

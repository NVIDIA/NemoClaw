// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { parseOpenShellSandboxId } from "../../../src/lib/adapters/openshell/sandbox-identity.ts";
import { hashCredential } from "../../../src/lib/security/credential-hash.ts";
import { registerSandbox, removeSandbox } from "../../../src/lib/state/registry.ts";
import { makePlan, tgBinding, tgChannel } from "../../helpers/messaging-conflict-fixtures.ts";
import type { CleanupRegistry } from "../fixtures/cleanup.ts";
import { assertExitZero, resultText } from "../fixtures/clients/command.ts";
import type { HostCliClient } from "../fixtures/clients/host.ts";
import { sandboxAccessEnv, type SandboxClient } from "../fixtures/clients/sandbox.ts";

export interface OpenClawTelegramState {
  accountPresent: boolean;
  accountEnabled: boolean;
  channelEnabled: boolean;
  channelPresent: boolean;
  credentialPresent: boolean;
  pluginEnabled: boolean;
  pluginPresent: boolean;
  gatewayCredentialReady?: boolean;
  runtimeCredentialState?: "missing" | "revision-scoped" | "unexpected";
}

export function openClawHasConfiguredTelegram(state: OpenClawTelegramState): boolean {
  return (
    state.accountPresent ||
    state.accountEnabled ||
    state.channelEnabled ||
    state.credentialPresent ||
    state.pluginEnabled
  );
}

export function telegramArtifactContainsCredential(content: string, token: string): boolean {
  // Match complete credential references, not the regex source retained in probe arguments.
  return (
    content.includes(token) ||
    /(?:openshell:resolve:env:|OPENSHELL-RESOLVE-ENV-)(?:(?:v[0-9]+|s[a-f0-9]{64})_)?[A-Z][A-Z0-9_]*/u.test(
      content,
    )
  );
}

export function registerTelegramPeer(cleanup: CleanupRegistry, token: string): string {
  // The peer needs an active registry plan for the comparison, but no polling
  // process. Only the target sandbox is created and rebuilt on this gateway.
  const peer = `e2e-telegram-peer-${randomUUID().slice(0, 8)}`;
  const plan = makePlan(peer, {
    channels: [tgChannel()],
    credentialBindings: [
      {
        ...tgBinding(hashCredential(token) ?? undefined),
        providerName: `${peer}-telegram-bridge`,
      },
    ],
  });
  registerSandbox({ name: peer, agent: "openclaw", messaging: { schemaVersion: 1, plan } });
  cleanup.add("remove Telegram peer registry fixture", async () => {
    removeSandbox(peer);
  });
  return peer;
}

export function acceptForcedTelegramRebuild(
  host: HostCliClient,
  env: NodeJS.ProcessEnv,
  redactions: string[],
  artifactName: string,
) {
  // The Ubuntu lane's script(1) gives the CLI a terminal. All channel inputs
  // are supplied above, so the only answer is to the offered rebuild.
  return host.command(
    "script",
    [
      "-qec",
      'exec "$NEMOCLAW_CLI_BIN" "$NEMOCLAW_SANDBOX_NAME" channels add telegram --force',
      "/dev/null",
    ],
    {
      artifactName,
      env: {
        ...env,
        NEMOCLAW_CLI_BIN: host.commandPath,
        NEMOCLAW_NON_INTERACTIVE: "0",
        TELEGRAM_GROUP_POLICY: "open",
      },
      redactionValues: redactions,
      stdin: { text: "y\n" },
      timeoutMs: 30 * 60_000,
    },
  );
}

export async function readSandboxId(
  sandbox: SandboxClient,
  name: string,
  artifactName: string,
): Promise<string> {
  const get = await sandbox.openshell(["sandbox", "get", name], {
    artifactName,
    env: sandboxAccessEnv(),
    timeoutMs: 120_000,
  });
  assertExitZero(get, "read OpenShell sandbox identity");
  const id = parseOpenShellSandboxId(resultText(get));
  if (!id) throw new Error("OpenShell did not return a sandbox ID");
  return id;
}

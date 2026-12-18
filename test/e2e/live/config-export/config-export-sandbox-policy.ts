// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { fingerprintOpenShellSandboxId } from "../../../../src/lib/adapters/openshell/sandbox-identity.ts";
import { load, save } from "../../../../src/lib/state/registry/persistence.ts";
import { resultText } from "../../fixtures/clients/command.ts";
import { expect, type E2ETargetFixtures } from "../../fixtures/e2e-test.ts";
import { CLI_ENTRYPOINT } from "../../fixtures/paths.ts";

export async function assertSandboxPolicyExportRefusals(
  { artifacts, cleanup, host }: Pick<E2ETargetFixtures, "artifacts" | "cleanup" | "host">,
  {
    sandboxName,
    env,
    redactionValues,
    timeoutMs,
  }: {
    sandboxName: string;
    env: NodeJS.ProcessEnv;
    redactionValues: string[];
    timeoutMs: number;
  },
): Promise<void> {
  const runNemoclaw = (
    args: string[],
    options: { artifactName: string; redactionValues: string[] },
  ) => host.command("node", [CLI_ENTRYPOINT, ...args], { env, timeoutMs, ...options });
  const exportDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-live-export-"));
  cleanup.trackDisposable("remove private config export files", () =>
    fs.rmSync(exportDirectory, { recursive: true, force: true }),
  );
  const registry = load();
  const entry = registry.sandboxes[sandboxName];
  const outputPath = path.join(exportDirectory, "config.yaml");
  const refused = await runNemoclaw(
    ["config", "export", sandboxName, "--output", outputPath, "--json"],
    { artifactName: "config-export-live-secondary-agents-refusal", redactionValues },
  );
  expect(refused.exitCode, resultText(refused)).not.toBe(0);
  expect(resultText(refused)).toContain("unsupported");
  expect(fs.existsSync(outputPath), "Secondary agents must prevent publication").toBe(false);

  const mismatchPath = path.join(exportDirectory, "must-not-exist.yaml");
  try {
    save({
      ...registry,
      sandboxes: {
        ...registry.sandboxes,
        [sandboxName]: {
          ...entry,
          lifecycleLiveIdentityFingerprint: fingerprintOpenShellSandboxId(randomUUID())!,
        },
      },
    });
    const rejected = await runNemoclaw(
      ["config", "export", sandboxName, "--output", mismatchPath],
      { artifactName: "config-export-live-identity-mismatch", redactionValues },
    );
    expect(rejected.exitCode, resultText(rejected)).not.toBe(0);
    expect(resultText(rejected)).toContain("drifted");
    expect(fs.existsSync(mismatchPath), "Identity drift must prevent publication").toBe(false);
  } finally {
    save(registry);
  }
  await artifacts.writeJson("config-export-live-evidence.json", {
    sandboxName,
    secondaryAgentExportRefused: true,
    secondaryAgentOutputWithheld: true,
    identityDriftPreventedPublication: true,
  });
}

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { encodeJson, withLegacyMessagingPlanEnvDirect } from "../../messaging-plan-test-helper";

const script = path.resolve(
  import.meta.dirname,
  "../../../src/lib/messaging/applier/build/messaging-build-applier.mts",
);

it.each(
  (["agent-install", "managed-image-capability-union"] as const).flatMap((phase) => [
    { phase, exitCode: 0, outcome: "accepts compatible Hermes dependencies" },
    { phase, exitCode: 1, outcome: "rejects a Hermes dependency conflict" },
  ]),
)("$outcome during $phase", async ({ phase, exitCode }) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hermes-package-constraints-"));
  const tracePath = path.join(tmp, "uv.trace");
  fs.writeFileSync(
    path.join(tmp, "uv"),
    [
      "#!/bin/sh",
      'printf \'%s\\n\' "$*" "$UV_OFFLINE|$UV_FIND_LINKS" > "$UV_TRACE"',
      `exit ${exitCode}`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  try {
    const env = {
      PATH: `${tmp}:${process.env.PATH || "/usr/bin:/bin"}`,
      UV_TRACE: tracePath,
      UV_OFFLINE: "true",
      UV_FIND_LINKS: "/reviewed-wheels",
      NEMOCLAW_MANAGED_IMAGE_CAPABILITY_UNION: "1",
    };
    const planEnv = await withLegacyMessagingPlanEnvDirect(
      {
        ...env,
        NEMOCLAW_MESSAGING_CHANNELS_B64: encodeJson(["teams"]),
        NEMOCLAW_TEAMS_CONFIG_B64: encodeJson({
          appId: "test-teams-app-id",
          tenantId: "test-teams-tenant-id",
          allowedUsers: ["00000000-0000-0000-0000-000000000001"],
          webhookPort: "3978",
        }),
      },
      "hermes",
    );
    const result = spawnSync("node", [script, "--agent", "hermes", "--phase", phase], {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        ...env,
        NEMOCLAW_MESSAGING_PLAN_B64:
          phase === "agent-install" ? planEnv.NEMOCLAW_MESSAGING_PLAN_B64 : "",
      },
    });
    expect(result.status, result.stderr).toBe(exitCode === 0 ? 0 : 2);
    const trace = fs.readFileSync(tracePath, "utf8");
    expect(trace).toContain(
      "--constraint /usr/local/share/nemoclaw/hermes-messaging-constraints.txt --",
    );
    expect(trace).toContain("microsoft-teams-apps==2.0.13.4");
    expect(trace).toContain("true|/reviewed-wheels");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

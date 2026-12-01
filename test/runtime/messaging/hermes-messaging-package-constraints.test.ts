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
    { phase, exitCode: 0, outcome: "continues after a successful uv install" },
    { phase, exitCode: 1, outcome: "propagates a failed uv install" },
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

const constraintGenerator = path.resolve(
  import.meta.dirname,
  "../../../agents/hermes/messaging-constraints.py",
);

it.each(["2.12.0", "9.8.7"])(
  "derives messaging constraints from installed HTTP metadata at %s",
  (version) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hermes-http-metadata-"));
    try {
      const httpxMetadata = path.join(tmp, `httpx2-${version}.dist-info`);
      const httpcoreMetadata = path.join(tmp, `httpcore2-${version}.dist-info`);
      fs.mkdirSync(httpxMetadata);
      fs.mkdirSync(httpcoreMetadata);
      fs.writeFileSync(path.join(httpxMetadata, "METADATA"), `Name: httpx2\nVersion: ${version}\n`);
      fs.writeFileSync(
        path.join(httpcoreMetadata, "METADATA"),
        `Name: httpcore2\nVersion: ${version}\n`,
      );
      const result = spawnSync("python3", [constraintGenerator], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, PYTHONPATH: tmp },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(`httpx2==${version}\nhttpcore2==${version}\n`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);

it("fails before emitting constraints when HTTP metadata is missing", () => {
  const result = spawnSync("python3", ["-S", constraintGenerator], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  expect(result.status).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("PackageNotFoundError");
});

// This offline resolver contract requires uv, which Hermes images already supply.
it.skipIf(spawnSync("uv", ["--version"]).status !== 0).each([
  { version: "2.12.0", expectedStatus: 0, outcome: "accepts matching HTTP dependencies" },
  { version: "2.16.2", expectedStatus: 1, outcome: "rejects conflicting HTTP dependencies" },
])("uv $outcome with generated constraints", ({ version, expectedStatus }) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hermes-http-resolver-"));
  try {
    const fixture = spawnSync(
      "python3",
      [
        "-c",
        [
          "import pathlib, sys, zipfile",
          "root = pathlib.Path(sys.argv[1])",
          "for name in ('httpx2', 'httpcore2'):",
          "    metadata = root / f'{name}-2.12.0.dist-info'",
          "    metadata.mkdir()",
          "    (metadata / 'METADATA').write_text(f'Name: {name}\\nVersion: 2.12.0\\n')",
          "    for version in ('2.12.0', '2.16.2'):",
          "        with zipfile.ZipFile(root / f'{name}-{version}-py3-none-any.whl', 'w') as wheel:",
          "            wheel.writestr(f'{name}-{version}.dist-info/METADATA', f'Metadata-Version: 2.1\\nName: {name}\\nVersion: {version}\\n')",
          "            wheel.writestr(f'{name}-{version}.dist-info/WHEEL', 'Wheel-Version: 1.0\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n')",
        ].join("\n"),
        tmp,
      ],
      { encoding: "utf8" },
    );
    expect(fixture.status, fixture.stderr).toBe(0);
    const generated = spawnSync("python3", [constraintGenerator], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, PYTHONPATH: tmp },
    });
    expect(generated.status, generated.stderr).toBe(0);
    const constraints = path.join(tmp, "constraints.txt");
    fs.writeFileSync(constraints, generated.stdout);
    const requirements = path.join(tmp, "requirements.in");
    fs.writeFileSync(requirements, `httpx2==${version}\nhttpcore2==${version}\n`);
    const result = spawnSync(
      "uv",
      [
        "--no-config",
        "pip",
        "compile",
        "--offline",
        "--no-index",
        "--no-cache",
        "--no-python-downloads",
        "--find-links",
        tmp,
        "--constraint",
        constraints,
        requirements,
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(result.status, result.stderr).toBe(expectedStatus);
    expect(result.stderr).not.toContain("Failed to download");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

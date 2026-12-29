// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeTavilyEgressPreload } from "../fixtures/tavily-backend.ts";
import { tavilyExportOutcome } from "../live/tavily-search-export-helpers.ts";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function preloadFixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tavily-export-"));
  directories.push(directory);
  const real = path.join(directory, "real-openshell");
  fs.writeFileSync(
    real,
    `#!${process.execPath}\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)));\n`,
    { mode: 0o700 },
  );
  return { directory, real, preload: writeTavilyEgressPreload(directory, real) };
}

function runWithPreload(preload: string, binary: string, args: string[]) {
  return spawnSync(
    process.execPath,
    [
      "--require",
      preload,
      "--input-type=module",
      "-e",
      `import { spawn } from "node:child_process";
const child = spawn(process.argv[1], JSON.parse(process.argv[2]), { stdio: "inherit" });
child.on("close", code => process.exit(code ?? 91));`,
      binary,
      JSON.stringify(args),
    ],
    { encoding: "utf8" },
  );
}

describe("Tavily optional egress probe preload", () => {
  it.each([
    [
      "OpenClaw curl",
      [
        "sh",
        "-lc",
        "'curl' '-sS' '--compressed' '--max-time' '20' '-X' 'POST' 'https://api.tavily.com/search'",
      ],
    ],
    [
      "Hermes Python",
      [
        "/opt/hermes/.venv/bin/python",
        "-I",
        "-c",
        "httpx.post('https://api.tavily.com/search', json={})",
      ],
    ],
  ])("refuses the %s probe without running it", (_label, command) => {
    const { directory, real, preload } = preloadFixture();
    const result = runWithPreload(preload, real, [
      "sandbox",
      "exec",
      "--name",
      "test",
      "--",
      ...command,
    ]);
    expect({
      status: result.status,
      blocked: fs.readFileSync(path.join(directory, "tavily-egress-blocked"), "utf8"),
    }).toEqual({ status: 69, blocked: "blocked\n" });
  });

  it.each([
    ["version", ["--version"]],
    ["creation", ["sandbox", "create", "--name", "test"]],
    [
      "configuration",
      ["sandbox", "exec", "--name", "test", "--", "cat", "/sandbox/.hermes/config.yaml"],
    ],
  ])("delegates %s to real OpenShell", (_label, args) => {
    const { real, preload } = preloadFixture();
    const result = runWithPreload(preload, real, args);
    expect({ status: result.status, args: JSON.parse(result.stdout) }).toEqual({
      status: 0,
      args,
    });
  });
});

describe("Tavily config export outcome", () => {
  const uid = "0b0f6c8e-7c1d-4f0e-9a51-6f7c2d3e4a5b";
  const integration = [
    "  integrations:",
    "    tavily-search:",
    "      kind: api",
    "      endpoints: [https://api.tavily.com]",
    "      credential: { env: TAVILY_API_KEY }",
  ];
  const openClawYaml = [
    "metadata:",
    `  uid: ${uid}`,
    "spec:",
    ...integration,
    "  sandboxes:",
    "    e2e-tavily-oc:",
    "      driverConfig:",
    "        docker:",
    `          mounts: [{ type: volume, source: openclaw-plugins-${uid}, target: /sandbox/plugins, read_only: true }]`,
    "      harness:",
    "        settings:",
    "          plugins: { external: { paths: [/sandbox/plugins/tavily], entries: { tavily: { enabled: true } } } }",
    "      agent:",
    "        integrationRefs: [tavily-search]",
    "",
  ].join("\n");
  const hermesYaml = [
    "metadata:",
    `  uid: ${uid}`,
    "spec:",
    ...integration,
    "  sandboxes:",
    "    e2e-tavily-hm:",
    "      harness:",
    "        kind: hermes",
    "      agent:",
    "        integrationRefs: [tavily-search]",
    "",
  ].join("\n");
  const tavily = {
    kind: "api",
    endpoints: ["https://api.tavily.com"],
    credential: { env: "TAVILY_API_KEY" },
  };

  it("reads the OpenClaw integration, plugin, and plugin volume", () => {
    expect(
      tavilyExportOutcome(
        { exitCode: 0, stdout: openClawYaml, stderr: "" },
        "e2e-tavily-oc",
        "synthetic-key",
      ),
    ).toEqual({
      exported: true,
      integration: tavily,
      integrationRefs: ["tavily-search"],
      plugins: {
        external: { paths: ["/sandbox/plugins/tavily"], entries: { tavily: { enabled: true } } },
      },
      mounts: [
        {
          type: "volume",
          source: `openclaw-plugins-${uid}`,
          target: "/sandbox/plugins",
          read_only: true,
        },
      ],
      pluginVolume: `openclaw-plugins-${uid}`,
      keyInOutput: false,
    });
  });

  it("reads a Hermes export without plugin settings or mounts", () => {
    expect(
      tavilyExportOutcome(
        { exitCode: 0, stdout: hermesYaml, stderr: "" },
        "e2e-tavily-hm",
        "synthetic-key",
      ),
    ).toEqual({
      exported: true,
      integration: tavily,
      integrationRefs: ["tavily-search"],
      plugins: undefined,
      mounts: undefined,
      pluginVolume: `openclaw-plugins-${uid}`,
      keyInOutput: false,
    });
  });

  it("reports a Podman refusal and counts a raw or runner-redacted key as a leak", () => {
    const refusal =
      "Config export failed (unsupported).\nspec.sandboxes[].runtime.provider (unsupported): V1alpha1 export currently supports the Docker runtime; Podman compatibility is deferred.";
    expect([
      tavilyExportOutcome({ exitCode: 2, stdout: "", stderr: refusal }, "e2e-tavily-oc", "k-123"),
      tavilyExportOutcome({ exitCode: 2, stdout: "", stderr: "k-123" }, "e2e-tavily-oc", "k-123")
        .keyInOutput,
      tavilyExportOutcome(
        { exitCode: 2, stdout: "", stderr: "[REDACTED]" },
        "e2e-tavily-oc",
        "k-123",
      ).keyInOutput,
    ]).toEqual([{ exported: false, podmanRefusal: true, keyInOutput: false }, true, true]);
  });
});

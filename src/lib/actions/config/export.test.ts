// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  buildExportConfig: vi.fn(),
  renderCanonicalNemoClawConfig: vi.fn(),
  exportOmissions: vi.fn(),
}));
vi.mock("../../domain/config/export-omissions", () => ({
  exportOmissions: mocks.exportOmissions,
}));

vi.mock("../../config/canonical", () => ({
  renderCanonicalNemoClawConfig: mocks.renderCanonicalNemoClawConfig,
}));
vi.mock("../../domain/config/export-document", () => ({
  buildExportConfig: mocks.buildExportConfig,
  exportFabricAdapter: () => "nvidia.fabric.openclaw",
}));
import { Check } from "typebox/value";
import { runConfigExport, ConfigExportResultSchema, type ConfigExportDependencies } from "./export";

import {
  parseNemoClawConfigDocumentName,
  parseNemoClawConfigDocumentUid,
} from "../../config/model";

const alphaDocumentName = parseNemoClawConfigDocumentName("alpha");
const teamDocumentName = parseNemoClawConfigDocumentName("team");
const documentUid = parseNemoClawConfigDocumentUid("123e4567-e89b-42d3-a456-426614174000");

function dependencies(): ConfigExportDependencies {
  // The source port differs from the config port so the header's source is observable.
  const observation = { sandboxName: "alpha", gateway: { port: 18080 } } as never;
  const config = {
    kind: "NemoClawConfig",
    spec: { gateway: { target: { docker: { port: 19090 } } } },
  } as never;
  mocks.exportOmissions.mockReset().mockReturnValue([]);
  mocks.buildExportConfig.mockReset().mockReturnValue(config);
  mocks.renderCanonicalNemoClawConfig.mockReset().mockReturnValue({
    yaml: "kind: NemoClawConfig\n",
    documentDigest: "sha256:" + "a".repeat(64),
    specDigest: "sha256:" + "b".repeat(64),
  });
  return {
    observe: vi.fn(async () => ({ ok: true, source: observation, attempts: 1 }) as const),
    createDocumentUid: vi.fn(() => documentUid),
    publish: vi.fn(() => ({ ok: true, outputPath: "/tmp/alpha.yaml" }) as const),
    writeStdout: vi.fn(async () => undefined),
  };
}

describe("runConfigExport", () => {
  it("reports the gateway port written in the exported config", async () => {
    const deps = dependencies();
    await runConfigExport(
      { sandboxName: "alpha", documentName: alphaDocumentName, target: { kind: "stdout" } },
      deps,
    );
    expect(deps.writeStdout).toHaveBeenCalledWith(
      expect.stringContaining('# gateway endpoint="http://127.0.0.1:19090" port=19090: '),
    );
  });

  it("writes canonical YAML for a stdout target", async () => {
    const deps = dependencies();
    await expect(
      runConfigExport(
        { sandboxName: "alpha", documentName: alphaDocumentName, target: { kind: "stdout" } },
        deps,
      ),
    ).resolves.toEqual({ ok: true, omissions: [], completion: { kind: "stdout" } });
    expect(deps.writeStdout).toHaveBeenCalledWith(
      expect.stringMatching(/^# nemoclaw-export-report: 1\n[\s\S]*kind: NemoClawConfig\n$/),
    );
    expect(deps.publish).not.toHaveBeenCalled();
  });

  it("publishes a file and returns the versioned result", async () => {
    const deps = dependencies();
    await expect(
      runConfigExport(
        {
          sandboxName: "alpha",
          documentName: teamDocumentName,
          target: { kind: "file", outputPath: "/tmp/alpha.yaml", force: true },
        },
        deps,
      ),
    ).resolves.toEqual({
      ok: true,
      omissions: [],
      completion: {
        kind: "file",
        result: {
          version: 1,
          status: "succeeded",
          sourceSandbox: "alpha",
          outputPath: "/tmp/alpha.yaml",
          documentDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
          specDigest: "sha256:" + "b".repeat(64),
        },
      },
    });
    expect(mocks.buildExportConfig).toHaveBeenCalledWith(expect.anything(), {
      documentName: "team",
      documentUid: "123e4567-e89b-42d3-a456-426614174000",
    });
    expect(deps.publish).toHaveBeenCalledWith(
      "/tmp/alpha.yaml",
      expect.stringMatching(/^# nemoclaw-export-report: 1\n[\s\S]*kind: NemoClawConfig\n$/),
      true,
    );
  });

  it.each([
    { version: 2 },
    { status: "failed" },
    { sourceSandbox: "invalid sandbox" },
    { outputPath: "" },
    { outputPath: "relative.yaml" },
    { documentDigest: "sha256:document" },
    { specDigest: "sha256:" + "a".repeat(64) + "\n" },
    { unexpected: "extra" },
  ])("rejects a malformed JSON result: %j", (invalid) => {
    expect(
      Check(ConfigExportResultSchema, {
        version: 1,
        status: "succeeded",
        sourceSandbox: "alpha",
        outputPath: "/tmp/alpha.yaml",
        documentDigest: "sha256:" + "a".repeat(64),
        specDigest: "sha256:" + "b".repeat(64),
        ...invalid,
      }),
    ).toBe(false);
  });

  it("returns a stdout failure without exposing the rejected write error", async () => {
    const canary = "CANARY: stdout failure";
    const deps = {
      ...dependencies(),
      writeStdout: vi.fn(async () => {
        throw new Error(canary);
      }),
    };

    const outcome = await runConfigExport(
      { sandboxName: "alpha", documentName: alphaDocumentName, target: { kind: "stdout" } },
      deps,
    );

    expect(outcome).toEqual({
      ok: false,
      failure: {
        kind: "output",
        target: "stdout",
        category: "unsafe-output",
      },
    });
    expect(JSON.stringify(outcome)).not.toContain(canary);
  });

  it.each([
    { kind: "stdout" },
    { kind: "file", outputPath: "/tmp/alpha.yaml", force: false },
    { kind: "file", outputPath: "/tmp/alpha.yaml", force: true },
  ] as const)(
    "returns an observation failure without rendering or writing $kind",
    async (target) => {
      const deps = dependencies();
      const finding = {
        field: "source.registry",
        category: "not-found",
        diagnostic: "The sandbox was not found.",
      } as const;
      vi.mocked(deps.observe).mockResolvedValue({
        ok: false,
        findings: [finding],
        attempts: 1,
      });

      await expect(
        runConfigExport({ sandboxName: "alpha", documentName: alphaDocumentName, target }, deps),
      ).resolves.toEqual({
        ok: false,
        failure: { kind: "observation", findings: [finding], attempts: 1 },
      });
      expect(mocks.buildExportConfig).not.toHaveBeenCalled();
      expect(mocks.renderCanonicalNemoClawConfig).not.toHaveBeenCalled();
      expect(deps.writeStdout).not.toHaveBeenCalled();
      expect(deps.publish).not.toHaveBeenCalled();
    },
  );

  it.each([
    { publication: "not-published", stagingCleanup: "complete" },
    {
      publication: "published",
      durability: "unknown",
      location: "confirmed",
      stagingCleanup: "complete",
    },
  ] as const)(
    "passes through a $publication output failure without reclassifying it",
    async (fileState) => {
      const deps = dependencies();
      const failure = { category: "unsafe-output", fileState, stagingReference: null } as const;
      vi.mocked(deps.publish).mockReturnValue({ ok: false, failure });

      await expect(
        runConfigExport(
          {
            sandboxName: "alpha",
            documentName: alphaDocumentName,
            target: { kind: "file", outputPath: "/tmp/alpha.yaml", force: false },
          },
          deps,
        ),
      ).resolves.toEqual({
        ok: false,
        failure: { kind: "output", target: "file", ...failure },
      });
      expect(deps.writeStdout).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      label: "default latest release selection",
      v1Release: undefined,
      latestRelease: "v0.1.1",
      expectedRelease: "v0.1.1",
    },
    {
      label: "unknown latest release fallback",
      v1Release: undefined,
      latestRelease: undefined,
      expectedRelease: "latest",
    },
    {
      label: "explicit v0.1.0",
      v1Release: "v0.1.0",
      latestRelease: "v0.1.1",
      expectedRelease: "v0.1.0",
    },
  ] as const)(
    "refuses a source with restricted MCP API rules on $label before writing YAML",
    async ({ v1Release, latestRelease, expectedRelease }) => {
      const mcpRulesSource = {
        sandboxName: "alpha",
        agent: "openclaw",
        gateway: { port: 18080 },
        agentTooling: {
          mcp: {
            servers: [
              {
                kind: "remote",
                name: "bookings",
                credential: {
                  env: "BOOKINGS_API_KEY",
                  integrationName: "mcp-bookings",
                  sandboxEnv: "BOOKINGS_API_KEY",
                  authStyle: "bearer",
                  headerName: "Authorization",
                  endpointOrigin: "https://bookings.example.com",
                  rules: [{ allow: { method: "POST", path: "/mcp" } }],
                },
              },
            ],
            omittedServers: [],
          },
        },
      } as never;
      const lookupV1ImagePin = vi.fn(
        async () =>
          ({
            kind: "pinned",
            reference: "ghcr.io/nvidia/nemoclaw/v1/openclaw@sha256:" + "f".repeat(64),
          }) as const,
      );
      const deps = {
        ...dependencies(),
        lookupV1ImagePin,
        latestV1Release: async () => latestRelease,
      };
      vi.mocked(deps.observe).mockResolvedValue({
        ok: true,
        source: mcpRulesSource,
        attempts: 1,
      });

      const outcome = await runConfigExport(
        {
          sandboxName: "alpha",
          documentName: alphaDocumentName,
          target: { kind: "stdout" },
          v1Release,
        },
        deps,
      );
      expect(outcome).toEqual({
        ok: false,
        failure: {
          kind: "release-integration",
          release: expectedRelease,
          field: "spec.sandboxes[].agent.mcp.servers",
        },
      });
      expect(mocks.buildExportConfig).not.toHaveBeenCalled();
      expect(deps.writeStdout).not.toHaveBeenCalled();
      expect(deps.publish).not.toHaveBeenCalled();
    },
  );
});

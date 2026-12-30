// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxEntry } from "../../state/registry/types";
import { dockerContainerInspectFormat, inspectDockerSandboxIdentities } from "../docker/inspect";
import { readBuiltSandboxSettings } from "./live-export-sandbox-settings";
import { entry } from "./live-export-source-test-fixture";

vi.mock("../docker/inspect", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../docker/inspect")>()),
  dockerContainerInspectFormat: vi.fn(),
  inspectDockerSandboxIdentities: vi.fn(),
}));

const container = (id: string, sandboxId: string) => ({
  id,
  managedBy: "openshell",
  workspace: "default",
  sandboxId,
});
const local = {
  ...entry,
  imageTag: "nemoclaw-sandbox-local:alpha-1",
  workload: {
    schemaVersion: 1,
    kind: "legacy-dockerfile",
    reference: "nemoclaw-sandbox-local:alpha-1",
    shared: false,
  },
} satisfies SandboxEntry;
const read = (source: SandboxEntry) =>
  readBuiltSandboxSettings(source, "sandbox-1", Date.now() + 30_000);

describe("settings of a locally built sandbox (#15307)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(inspectDockerSandboxIdentities).mockReturnValue({
      status: "observed",
      rows: [container("a".repeat(64), "stale"), container("b".repeat(64), "sandbox-1")],
      malformedRows: 0,
    });
    vi.mocked(dockerContainerInspectFormat).mockReturnValue("");
  });

  it("reads the settings from the container of this sandbox", () => {
    vi.mocked(dockerContainerInspectFormat).mockReturnValue(
      '"NEMOCLAW_CONTEXT_WINDOW=262144"\n"NEMOCLAW_EXTRA_AGENTS_JSON_B64=W10="\n',
    );
    expect(read(local)).toEqual({
      builtSettings: {
        NEMOCLAW_CONTEXT_WINDOW: "262144",
        NEMOCLAW_EXTRA_AGENTS_JSON_B64: "W10=",
      },
    });
    const [format, id] = vi.mocked(dockerContainerInspectFormat).mock.calls[0]!;
    expect(id).toBe("b".repeat(64));
    // Docker filters the names, so a credential in the container is never printed.
    expect(format).toContain('eq (index (split . "=") 0) "NEMOCLAW_PROXY_HOST"');
  });

  it("asks only for the settings that the agent has", () => {
    expect(read({ ...local, agent: "hermes" })).toEqual({ builtSettings: {} });
    const [format] = vi.mocked(dockerContainerInspectFormat).mock.calls[0]!;
    expect(format).toContain("NEMOCLAW_CONTEXT_WINDOW");
    expect(format).not.toContain("NEMOCLAW_AGENT_TIMEOUT");
  });

  it.each([
    ["a published image", entry],
    ["a custom image", { ...local, fromDockerfile: "/tmp/Dockerfile" }],
  ])("does not read Docker for %s", (_case, source) => {
    expect(read(source)).toEqual({});
    expect(inspectDockerSandboxIdentities).not.toHaveBeenCalled();
    expect(dockerContainerInspectFormat).not.toHaveBeenCalled();
  });

  it.each([
    ["the container is missing", { status: "observed", rows: [], malformedRows: 0 }],
    ["Docker cannot be read", { status: "probe-failed", detail: "denied" }],
  ] as const)("fails when %s", (_case, observation) => {
    vi.mocked(inspectDockerSandboxIdentities).mockReturnValue(
      observation as ReturnType<typeof inspectDockerSandboxIdentities>,
    );
    expect(() => read(local)).toThrow("could not be found");
  });

  it("refuses a variable that it did not ask for", () => {
    vi.mocked(dockerContainerInspectFormat).mockReturnValue('"OPENAI_API_KEY=canary"\n');
    expect(() => read(local)).toThrow("unexpected sandbox setting");
  });
});

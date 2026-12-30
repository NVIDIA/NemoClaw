// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import type { ManagedStartupProfileBuilderInput } from "../../onboard/managed-startup/profile-builder";
import type { SandboxEntry } from "../../state/registry/types";
import type { BuiltSandboxSettings, ObservedExportSnapshot } from "./export-evidence";
import { messagingSnapshot } from "./export-messaging-test-fixture";
import {
  braveSnapshot,
  dcodeImageRef,
  dcodeProfileInput,
  dcodeSnapshot,
  hermesImageRef,
  hermesProfileInput,
  hermesSnapshot,
  imageRef,
  managedWorkload,
  profileInput,
  snapshot,
  tavilySnapshot,
  verify,
} from "./export-source-test-fixture";

const LOCAL_IMAGE = "nemoclaw-sandbox-local:alpha-1798604054365";
const LOCAL_WORKLOAD = {
  schemaVersion: 1,
  kind: "legacy-dockerfile",
  reference: LOCAL_IMAGE,
  shared: false,
} as const;

/** The same sandbox, with an image that Classic built on the user's machine. */
function locallyBuilt(
  published: ObservedExportSnapshot,
  builtSettings: BuiltSandboxSettings = {},
  registry: Partial<SandboxEntry> = {},
): ObservedExportSnapshot {
  return {
    ...published,
    registry: {
      ...published.registry,
      imageTag: LOCAL_IMAGE,
      workload: LOCAL_WORKLOAD,
      ...registry,
    },
    sandbox: { ...published.sandbox, imageRef: LOCAL_IMAGE },
    builtSettings,
  };
}

function published(
  base: ObservedExportSnapshot,
  input: ManagedStartupProfileBuilderInput,
  reference: string,
  registry: Partial<SandboxEntry> = {},
): ObservedExportSnapshot {
  return {
    ...base,
    registry: { ...base.registry, ...registry, workload: managedWorkload(input, reference) },
  };
}

function expectSameExport(local: ObservedExportSnapshot, reference: ObservedExportSnapshot) {
  const expected = verify(reference);
  expect(expected).toMatchObject({ kind: "verified" });
  expect(verify(local)).toEqual(expected);
}

const openClawSettings = {
  NEMOCLAW_AGENT_HEARTBEAT_EVERY: "30m",
  NEMOCLAW_AGENT_TIMEOUT: "900",
  NEMOCLAW_CONTEXT_WINDOW: "65536",
  NEMOCLAW_EXTRA_AGENTS_JSON_B64: "W10=",
  NEMOCLAW_INFERENCE_INPUTS: "text",
  NEMOCLAW_MAX_TOKENS: "8192",
  NEMOCLAW_OPENCLAW_OTEL: "1",
  NEMOCLAW_OPENCLAW_OTEL_ENDPOINT: "http://host.openshell.internal:4318",
  NEMOCLAW_OPENCLAW_OTEL_SAMPLE_RATE: "0.5",
  NEMOCLAW_OPENCLAW_OTEL_SERVICE_NAME: "research-assistant",
  NEMOCLAW_PROXY_HOST: "10.201.0.1",
  NEMOCLAW_PROXY_PORT: "3129",
  NEMOCLAW_REASONING: "true",
  NEMOCLAW_REASONING_EFFORT: "high",
};

describe("export of a sandbox with a locally built image (#15307)", () => {
  it.each([
    ["OpenClaw", snapshot],
    ["OpenClaw with Brave search", braveSnapshot],
    ["Hermes", hermesSnapshot],
    ["Hermes with Tavily search", () => tavilySnapshot("hermes")],
    ["Deep Agents", dcodeSnapshot],
    ["OpenClaw with a channel", () => messagingSnapshot("openclaw", [{ id: "telegram" }])],
    ["Hermes with a channel", () => messagingSnapshot("hermes", [{ id: "telegram" }])],
  ])("exports %s the same as with the published image", (_case, source) => {
    expectSameExport(locallyBuilt(source()), source());
  });

  it("exports a sandbox that an older release created without an image record", () => {
    expectSameExport(locallyBuilt(snapshot(), {}, { workload: undefined }), snapshot());
  });

  it("keeps the settings that the OpenClaw image was built with", () => {
    const reference = published(
      snapshot(),
      profileInput({ environment: openClawSettings }),
      imageRef,
    );
    expectSameExport(locallyBuilt(snapshot(), openClawSettings), reference);
    expect(verify(reference)).toMatchObject({
      source: {
        execution: { timeoutSeconds: 900, heartbeatEvery: "30m" },
        inference: { overrides: { maxTokens: 8192 } },
        observability: { otlp: { serviceName: "research-assistant" } },
        proxy: { host: "10.201.0.1", port: 3129 },
      },
    });
  });

  it("keeps a remote OpenClaw dashboard", () => {
    const registry = { dashboardPort: 19_000, dashboardRemoteBindPrepared: true };
    const input = profileInput({
      dashboard: {
        agent: "openclaw",
        mode: "remote",
        url: "http://127.0.0.1:19000",
        port: 19_000,
        bindAddress: "0.0.0.0",
        wslExposure: false,
      },
    });
    const reference = published(snapshot(), input, imageRef, registry);
    expectSameExport(locallyBuilt(snapshot(), {}, registry), reference);
  });

  it("keeps an enabled Hermes dashboard", () => {
    const registry = {
      dashboardPort: 9119,
      hermesDashboardEnabled: true,
      hermesDashboardPort: 9119,
      hermesDashboardInternalPort: 19_119,
      hermesDashboardTui: true,
    };
    const input: ManagedStartupProfileBuilderInput = {
      ...hermesProfileInput(),
      dashboard: {
        agent: "hermes",
        mode: "loopback-forwarded",
        url: "http://127.0.0.1:9119",
        browserUrl: "http://127.0.0.1:9119",
        publicPort: 9119,
        internalPort: 19_119,
        tuiEnabled: true,
      },
    };
    const reference = published(hermesSnapshot(), input, hermesImageRef, registry);
    expectSameExport(locallyBuilt(hermesSnapshot(), {}, registry), reference);
  });

  it.each([
    [
      "secondary agents",
      {
        NEMOCLAW_EXTRA_AGENTS_JSON_B64: Buffer.from(
          JSON.stringify([{ id: "researcher", tools: { allow: ["read"] } }]),
        ).toString("base64"),
      },
      "spec.sandboxes[].agent",
    ],
    [
      "image input",
      { NEMOCLAW_INFERENCE_INPUTS: "text,image" },
      "source.workload.startupProfile.inference.inputModalities",
    ],
    ["an unreadable setting", { NEMOCLAW_AGENT_TIMEOUT: "soon" }, "source.workload"],
  ])("still stops for %s", (_case, settings, field) => {
    expect(verify(locallyBuilt(snapshot(), settings))).toMatchObject({
      kind: "rejected",
      findings: [{ field }],
    });
  });

  it("stops for a Deep Agents reasoning effort that v1 cannot keep, as a published image does", () => {
    const environment = { NEMOCLAW_REASONING_EFFORT: "high" };
    const reference = published(dcodeSnapshot(), dcodeProfileInput({ environment }), dcodeImageRef);
    const expected = verify(reference);
    expect(expected).toMatchObject({ kind: "rejected" });
    expect(verify(locallyBuilt(dcodeSnapshot(), environment))).toEqual(expected);
  });

  it("does not guess the settings when they were not read", () => {
    const { builtSettings: _unread, ...source } = locallyBuilt(snapshot());
    expect(verify(source)).toMatchObject({
      kind: "rejected",
      findings: [{ field: "source.workload", category: "missing-provenance" }],
    });
  });

  it.each([
    ["Dockerfile", { fromDockerfile: "/tmp/Dockerfile" }],
    [
      "image",
      {
        imageTag: `registry.example/agent@sha256:${"e".repeat(64)}`,
        workload: {
          schemaVersion: 1,
          kind: "external-image",
          reference: `registry.example/agent@sha256:${"e".repeat(64)}`,
          platform: "linux/arm64",
          runtimeImageContentId: `sha256:${"f".repeat(64)}`,
          shared: true,
        },
      },
    ],
  ])("stops for the user's own %s, because v1 would not run it", (_case, registry) => {
    const result = verify(locallyBuilt(snapshot(), {}, registry as Partial<SandboxEntry>));
    expect(result).toMatchObject({
      kind: "rejected",
      findings: expect.arrayContaining([
        expect.objectContaining({
          field: "spec.sandboxes[].runtime.image",
          diagnostic: expect.stringContaining("custom image"),
        }),
      ]),
    });
    expect(JSON.stringify(result)).not.toMatch(/rebuild/iu);
  });
});

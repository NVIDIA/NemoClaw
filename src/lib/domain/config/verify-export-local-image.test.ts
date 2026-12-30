// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import type { SandboxEntry } from "../../state/registry/types";
import type { ObservedExportSnapshot, VerifiedExportSource } from "./export-evidence";
import { messagingSnapshot } from "./export-messaging-test-fixture";
import {
  braveSnapshot,
  dcodeSnapshot,
  hermesSnapshot,
  snapshot,
  verify,
} from "./export-source-test-fixture";

/** The same sandbox with another image, as `nemoclaw` records it in the registry. */
function withImage(source: ObservedExportSnapshot, workload: object | undefined) {
  const imageTag = "nemoclaw-sandbox-local:alpha-1798604054365";
  const registry = { ...source.registry, imageTag, workload: workload as SandboxEntry["workload"] };
  return { ...source, registry, sandbox: { ...source.sandbox, imageRef: imageTag } };
}

function verifiedSource(source: ObservedExportSnapshot): VerifiedExportSource {
  const result = verify(source);
  expect(result).toMatchObject({ kind: "verified" });
  return (result as Extract<typeof result, { kind: "verified" }>).source;
}

/** The YAML does not hold the Hermes interfaces, and a local image does not record them. */
const HERMES = { interfaces: undefined };

describe.each([
  ["a recorded local build", { kind: "legacy-dockerfile" }],
  ["no recorded image kind", undefined],
])("export of a sandbox with %s (#15307)", (_image, workload) => {
  it.each([
    ["OpenClaw", snapshot, {}],
    ["OpenClaw with Brave search", braveSnapshot, {}],
    ["OpenClaw with a channel", () => messagingSnapshot("openclaw", [{ id: "telegram" }]), {}],
    ["Hermes", hermesSnapshot, HERMES],
    ["Hermes with a channel", () => messagingSnapshot("hermes", [{ id: "telegram" }]), HERMES],
    ["Deep Agents", dcodeSnapshot, {}],
  ])("exports %s without a rebuild", (_label, source, notInYaml) => {
    const { execution: _unknown, inference, ...same } = verifiedSource(source());
    const { overrides: _tuning, ...route } = inference as typeof inference & { overrides?: object };
    expect(verifiedSource(withImage(source(), workload))).toEqual({
      ...same,
      ...notInYaml,
      inference: route,
      locallyBuilt: true,
    });
  });
});

describe("export of a sandbox with a custom image (#15307)", () => {
  it("stops, because v1 would not run it", () => {
    expect(verify(withImage(snapshot(), { kind: "external-image" }))).toMatchObject({
      kind: "rejected",
      findings: [{ category: "unsupported", diagnostic: expect.stringContaining("custom image") }],
    });
  });
});

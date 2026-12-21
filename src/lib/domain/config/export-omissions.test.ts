// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { exportSnapshots } from "../../actions/config/export-test-fixture";
import {
  braveSnapshot,
  dcodeSnapshot,
  hermesSnapshot,
  proxySnapshot,
  sandboxId,
  snapshot,
  tavilySnapshot,
  tunedSnapshot,
} from "./export-source-test-fixture";

async function exportedOmissions(source: Parameters<typeof exportSnapshots>[0][number]) {
  const result = await exportSnapshots([source]);
  expect(result.outcome.ok).toBe(true);
  return (
    result.outcome as unknown as {
      omissions: { field: string; kind: string; message: string }[];
    }
  ).omissions;
}

async function omittedFields(source: Parameters<typeof exportSnapshots>[0][number]) {
  return (await exportedOmissions(source)).map(({ field }) => field);
}

describe("export omissions (#14580)", () => {
  it("reports each tuned setting v1 cannot represent, once per field", async () => {
    expect(await omittedFields(tunedSnapshot())).toEqual([
      "tools.disclosure",
      "inference.contextWindow",
      "inference.reasoning",
      "inference.reasoningEffort",
      "execution.heartbeatEvery",
      "image.ref",
      "network.policy.explicit.filesystem_policy",
      "network.policy.explicit.process",
      "network_policies[].binaries",
    ]);
  });

  it("reports the managed proxy", async () => {
    expect(await omittedFields(proxySnapshot())).toContain("proxy");
  });

  it("reports the placeholder image for OpenClaw and exports its loopback dashboard (#15438)", async () => {
    const fields = await omittedFields(snapshot());
    expect(fields).toContain("image.ref");
    expect(fields).not.toContain("interfaces");
  });

  it("reports the placeholder image and unexported interfaces for Hermes", async () => {
    expect(await omittedFields(hermesSnapshot())).toEqual(
      expect.arrayContaining(["interfaces", "image.ref"]),
    );
  });

  it.each([
    { provider: "brave", source: braveSnapshot, label: "Brave" },
    { provider: "tavily", source: () => tavilySnapshot("openclaw"), label: "Tavily" },
  ])(
    "flags the OpenClaw $provider plugin volume and the unpinned provider for review (#15388)",
    async ({ provider, source, label }) => {
      const search = (await exportedOmissions(source())).filter(({ field }) =>
        field.startsWith("webSearch"),
      );
      expect(search.map(({ field, kind }) => [field, kind])).toEqual([
        ["webSearch", "review"],
        ["webSearch.provider", "review"],
      ]);
      expect(search[0]!.message).toContain(
        `${label} search plugin, so the export loads it from the openclaw-search-plugins-${sandboxId} volume at /sandbox/plugins/${provider}`,
      );
      expect(search[0]!.message).toContain(`@openclaw/${provider}-plugin`);
      expect(search[1]!.message).toContain("tools.web.search.provider");
      expect(search[1]!.message).toContain(`Keep ${label} the agent's only search key`);
    },
  );

  it("needs no search review for Hermes, whose Tavily client ships in its image (#15388)", async () => {
    const fields = await omittedFields(tavilySnapshot("hermes"));
    expect(fields.filter((field) => field.startsWith("webSearch"))).toEqual([]);
  });

  it("stays quiet about fields a Deep Agents source does not have", async () => {
    const fields = await omittedFields(dcodeSnapshot());
    expect(fields).not.toContain("interfaces");
    // Its image ships no Fabric adapter either.
    expect(fields).toContain("image.ref");
  });
});

describe("export omissions for always-reported settings (#14580)", () => {
  it("warns about tuning and tool disclosure even when v0 holds its own defaults", async () => {
    const fields = await omittedFields(snapshot());
    expect(fields).toEqual(
      expect.arrayContaining([
        "tools.disclosure",
        "inference.contextWindow",
        "inference.reasoning",
        "inference.reasoningEffort",
      ]),
    );
    expect(fields).not.toContain("interfaces");
    expect(fields).not.toContain("execution.heartbeatEvery");
    expect(fields).not.toContain("proxy");
  });
});

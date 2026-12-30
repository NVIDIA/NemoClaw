// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { exportSnapshots } from "../../actions/config/export-test-fixture";
import {
  braveSnapshot,
  dcodeSnapshot,
  entry,
  hermesSnapshot,
  proxySnapshot,
  sandboxId,
  snapshot,
  tavilySnapshot,
  tunedSnapshot,
} from "./export-source-test-fixture";
import { parseNemoClawConfigDocumentUid } from "../../config/model";
import type { VerifiedExportSource } from "./export-evidence";
import { llamaCppInference } from "./export-llama-cpp-test-fixture";
import { exportMessaging } from "./export-messaging-document";
import { exportOmissions } from "./export-omissions";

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

  it.each([
    { agent: "OpenClaw", source: snapshot },
    { agent: "Hermes", source: hermesSnapshot },
  ])(
    "reports the placeholder image without interface omissions for default $agent (#15438)",
    async ({ source }) => {
      const fields = await omittedFields(source());
      expect(fields).toContain("image.ref");
      expect(fields).not.toContain("interfaces");
    },
  );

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
        `${label} search plugin, so the export loads it from the openclaw-plugins-${sandboxId} volume at /sandbox/plugins/${provider}`,
      );
      expect(search[0]!.message).toContain(
        `put @openclaw/${provider}-plugin at the image's OpenClaw version in the volume's ${provider} folder`,
      );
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
  it("warns about tuning defaults without reporting exported interfaces or tool disclosure", async () => {
    const fields = await omittedFields(snapshot());
    expect(fields).toEqual(
      expect.arrayContaining([
        "inference.contextWindow",
        "inference.reasoning",
        "inference.reasoningEffort",
      ]),
    );
    expect(fields).not.toContain("tools.disclosure");
    expect(fields).not.toContain("interfaces");
    expect(fields).not.toContain("execution.heartbeatEvery");
    expect(fields).not.toContain("proxy");
  });
});

describe("read-only host mount omissions (#15309)", () => {
  const hostMounts = [
    {
      source: "/srv/project",
      target: "/sandbox/project",
      readOnly: true as const,
      sourceIdentity: { device: "64768", inode: "1234" },
    },
  ];

  it.each([
    { agent: "OpenClaw", source: () => snapshot({ registry: entry({ hostMounts }) }) },
    { agent: "Hermes", source: () => hermesSnapshot({ hostMounts }) },
  ])("reports each $agent mount and keeps it out of the YAML", async ({ source }) => {
    const { outcome, writeStdout } = await exportSnapshots([source()]);
    expect(outcome.ok).toBe(true);
    const contents = writeStdout.mock.calls[0]![0];

    expect(contents.split("\n")).toContainEqual(
      '# omitted hostMounts value=[{"source":"/srv/project","target":"/sandbox/project","readOnly":true}]: hostMounts is not included in the exported YAML: by default, OpenShell mounts only approved volumes or PVCs into a v1 sandbox, not host directories. Ask the platform operator for storage that holds these files, mounted read-only at each target.',
    );
    const body = JSON.stringify(YAML.parse(contents));
    expect(body).not.toContain("/srv/project");
    expect(body).not.toContain("/sandbox/project");
    expect(contents).not.toContain("64768");
  });

  it("reports no mounts for a sandbox without them", async () => {
    expect(await omittedFields(snapshot())).not.toContain("hostMounts");
  });
});

describe("managed llama.cpp omissions (#15307)", () => {
  const uid = parseNemoClawConfigDocumentUid("018f47e2-9d93-7d15-9c41-3ecf70b2550f");
  const llamaCppSource = (...args: Parameters<typeof llamaCppInference>) =>
    ({
      sandboxName: "alpha",
      agent: "openclaw",
      runtime: { provider: "docker", imageRef: `nvcr.io/nvidia/nemoclaw@sha256:${"a".repeat(64)}` },
      gateway: { name: "nemoclaw", port: 8080 },
      inference: llamaCppInference(...args),
      policy: { version: 1, network_policies: {} },
    }) as unknown as VerifiedExportSource;
  const omissionsFor = (source: VerifiedExportSource, llamaCppImage: boolean) =>
    exportOmissions(source, uid, exportMessaging(source), {
      agentImage: true,
      ollamaProxyImage: false,
      vllmImage: false,
      llamaCppImage,
    }).filter(({ field }) => field.startsWith("services."));

  it("reports the capped context, the GPU requirements and budget, and the unmapped limits", () => {
    const { serving } = llamaCppInference();
    expect(omissionsFor(llamaCppSource(), true)).toEqual([
      {
        field: "services.llama-cpp.serving.contextTokens",
        kind: "changed",
        before: "262144",
        after: "131072",
        message: "The v1 export caps contextTokens at 131072.",
      },
      {
        field: "services.llama-cpp.hardware",
        kind: "review",
        message: expect.stringContaining("GPU 0"),
        value: serving.hardware,
      },
      {
        field: "services.llama-cpp.memory.gpuMemoryGiB",
        kind: "review",
        message: expect.stringContaining("2 GiB runtime reserve"),
        value: 24,
      },
      {
        field: "services.llama-cpp.resources",
        kind: "omitted",
        message: expect.stringContaining("no writable-storage or PID limit"),
        value: { writableStorageBytes: 42_949_672_960, pidsLimit: 256 },
      },
    ]);
  });

  it("asks for a GPU index review when the export selects a GPU device", () => {
    expect(omissionsFor(llamaCppSource({}, { gpuDevices: ["0"] }), true)).toContainEqual({
      field: "services.llama-cpp.container.gpuDevices",
      kind: "review",
      message: "Verify the GPU index on the destination host.",
      value: ["0"],
    });
  });

  it("reports a container memory limit that v1 rounds up to whole GiB", () => {
    const resources = { memoryBytes: 48 * 2 ** 30 + 1, writableStorageBytes: 1, pidsLimit: 1 };
    expect(omissionsFor(llamaCppSource({}, { resources }), true)).toContainEqual({
      field: "services.llama-cpp.container.memoryLimitGiB",
      kind: "changed",
      before: String(48 * 2 ** 30 + 1),
      after: "49",
      message: "v1 sets the container memory limit in whole GiB, so the export rounds it up.",
    });
  });

  it("reports no cap for a context within the v1 limit", () => {
    expect(
      omissionsFor(llamaCppSource({ contextTokens: 131_072 }), true).map(({ field }) => field),
    ).not.toContain("services.llama-cpp.serving.contextTokens");
  });

  it("reports the placeholder image when the release has no llama.cpp pin", () => {
    expect(omissionsFor(llamaCppSource(), false)).toContainEqual({
      field: "services.llama-cpp.image",
      kind: "placeholder",
      message: expect.stringContaining("no published llama.cpp image pin"),
    });
  });
});

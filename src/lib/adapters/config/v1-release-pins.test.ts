// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { V1_RELEASE_PINS as olderRelease } from "../../../../test/fixtures/v1-config-consumer/v0.1.0-agent-image-pins";
import { V1_RELEASE_PINS } from "../../../../test/fixtures/v1-config-consumer/v0.1.1-image-pins";
import { exportSnapshots } from "../../actions/config/export-test-fixture";
import type { ImmutableImageReference } from "../../config/model";
import type { V1Alpha1Export } from "../../config/v1alpha1-export";
import { V1_IMAGE_REF_PLACEHOLDER } from "../../domain/config/export-document";
import {
  braveSnapshot,
  hermesSnapshot,
  snapshot as openclawSnapshot,
  tavilySnapshot,
} from "../../domain/config/export-source-test-fixture";
import { lookupV1ImagePins } from "./v1-release-pins";

const release = V1_RELEASE_PINS.release;
const latestV1Release = async () => release;
const adapter = "nvidia.fabric.hermes";
const { reference } = V1_RELEASE_PINS.agentImages[0]!;
const snapshot = hermesSnapshot();
const pinsUrl = `https://github.com/NVIDIA/NemoClaw/releases/download/${release}/version-pins.json`;
const exportCases = [
  { agent: "Hermes", source: hermesSnapshot, pin: V1_RELEASE_PINS.agentImages[0]! },
  { agent: "OpenClaw", source: openclawSnapshot, pin: V1_RELEASE_PINS.agentImages[1]! },
];

afterEach(() => vi.unstubAllGlobals());

describe("web search exports by release (#15388)", () => {
  // No supported release parses the `kind: api` rules that #15365 added to v1.
  it.each(
    [
      { search: "OpenClaw Brave", source: braveSnapshot },
      { search: "Hermes Tavily", source: () => tavilySnapshot("hermes") },
    ].flatMap((testCase) => [
      { ...testCase, selection: "default", v1Release: undefined },
      { ...testCase, selection: "explicit", v1Release: release },
    ]),
  )(
    "refuses $search search for the $selection release before writing",
    async ({ source, v1Release }) => {
      const lookup = vi.fn(
        async () =>
          ({
            agent: { kind: "pinned", reference: reference as ImmutableImageReference },
            vllm: { kind: "no-suitable-pin" },
          }) as const,
      );
      const exported = await exportSnapshots([source()], undefined, undefined, {
        v1Release,
        lookupV1ImagePins: lookup,
        latestV1Release,
      });
      expect(exported.outcome).toEqual({
        ok: false,
        failure: { kind: "release-integration", release, field: "source.webSearch" },
      });
      expect(exported.writeStdout).not.toHaveBeenCalled();
    },
  );
});

describe("Classic export release image pins", () => {
  it.each(
    exportCases.flatMap((testCase) => [
      { ...testCase, selection: "automatic", v1Release: undefined },
      { ...testCase, selection: "explicit", v1Release: release },
    ]),
  )(
    "exports the published $agent image with $selection release selection",
    async ({ source, pin, v1Release }) => {
      const asset = "https://release-assets.githubusercontent.com/pins";
      const fetchPins = vi
        .fn()
        .mockResolvedValueOnce(Response.redirect(asset, 302))
        .mockResolvedValueOnce(Response.json(V1_RELEASE_PINS));
      vi.stubGlobal("fetch", fetchPins);
      const exported = await exportSnapshots([source()], undefined, undefined, {
        v1Release,
        lookupV1ImagePins,
        latestV1Release,
      });
      expect(exported.outcome.ok).toBe(true);
      const raw = exported.writeStdout.mock.calls[0]![0];
      const document = parse(raw) as V1Alpha1Export;
      expect(document.spec.sandboxes.alpha).toMatchObject({
        harness: { kind: pin.adapters[0] },
        image: { ref: pin.reference },
      });
      expect(raw).toContain(`# release tag="${release}"\n`);
      expect(raw).not.toContain("# placeholder image.ref");
      expect(fetchPins.mock.calls).toEqual([
        [pinsUrl, expect.objectContaining({ credentials: "omit", redirect: "manual" })],
        [asset, expect.objectContaining({ credentials: "omit", redirect: "manual" })],
      ]);
    },
  );

  it.each([
    { kind: "asset-unavailable", response: () => new Response(null, { status: 404 }) },
    {
      kind: "no-suitable-pin",
      response: () =>
        Response.json({ ...V1_RELEASE_PINS, agentImages: V1_RELEASE_PINS.agentImages.slice(1) }),
    },
  ])(
    "keeps the placeholder on default lookup failure and refuses explicit lookup with $kind",
    async ({ kind, response }) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => response()),
      );
      const fallback = await exportSnapshots([snapshot], undefined, undefined, {
        lookupV1ImagePins,
        latestV1Release,
      });
      const raw = fallback.writeStdout.mock.calls[0]![0];
      expect((parse(raw) as V1Alpha1Export).spec.sandboxes.alpha?.image.ref).toBe(
        V1_IMAGE_REF_PLACEHOLDER,
      );
      expect(raw).toContain("# placeholder image.ref");
      expect(raw).toContain("version-pins.json");
      expect(raw).not.toContain("# release");

      const refused = await exportSnapshots(
        [snapshot],
        { kind: "file", outputPath: "/tmp/alpha.yaml", force: true },
        undefined,
        { v1Release: release, lookupV1ImagePins },
      );
      expect(refused.outcome).toEqual({
        ok: false,
        failure: { kind: "release-image", release, adapter, category: kind },
      });
      expect(refused.writeStdout).not.toHaveBeenCalled();
      expect(refused.publish).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["wrong release", { ...V1_RELEASE_PINS, release: "v0.1.0" }],
    [
      "mutable image",
      {
        release,
        agentImages: [
          { adapters: [adapter], reference: "ghcr.io/nvidia/nemoclaw/v1/hermes:latest" },
        ],
      },
    ],
    [
      "foreign registry",
      {
        release,
        agentImages: [
          { adapters: [adapter], reference: reference.replace("ghcr.io", "example.com") },
        ],
      },
    ],
    [
      "multiple matches",
      {
        release,
        agentImages: [
          { adapters: [adapter], reference },
          { adapters: [adapter], reference: reference.replace("/hermes@", "/other@") },
        ],
      },
    ],
  ])("rejects pins with %s", async (_label, pins) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(pins)));
    await expect(lookupV1ImagePins(release, adapter)).resolves.toMatchObject({
      agent: { kind: "no-suitable-pin" },
    });
  });

  it.each([
    ["mismatched version", { ...V1_RELEASE_PINS.components.vllm, version: "v0.1.0" }],
    ["mutable image", { version: release, image: "ghcr.io/nvidia/nemoclaw/v1/vllm:latest" }],
    ["different image", { version: release, image: reference }],
  ])("refuses a vLLM pin with %s", async (_label, vllm) => {
    const pins = { ...V1_RELEASE_PINS, components: { vllm } };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(pins)));
    await expect(lookupV1ImagePins(release, adapter)).resolves.toEqual({
      agent: { kind: "pinned", reference },
      vllm: { kind: "no-suitable-pin" },
    });
  });

  const ollamaProxy = olderRelease.components["ollama-proxy"].image;
  it.each([
    ["the published image", ollamaProxy, { ollamaProxyReference: ollamaProxy }],
    ["a mutable image", "ghcr.io/nvidia/nemoclaw/v1/ollama-proxy:latest", {}],
    ["a foreign registry", ollamaProxy.replace("ghcr.io", "example.com"), {}],
    ["another image", ollamaProxy.replace("/ollama-proxy@", "/ollama@"), {}],
  ])("reads the ollama-proxy pin only from %s", async (_label, image, expected) => {
    const pins = { ...V1_RELEASE_PINS, components: { "ollama-proxy": { image } } };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(pins)));
    await expect(lookupV1ImagePins(release, adapter)).resolves.toEqual({
      agent: { kind: "pinned", reference, ...expected },
      vllm: { kind: "no-suitable-pin" },
    });
  });

  it("does not follow redirects to other origins", async () => {
    const fetchPins = vi.fn().mockResolvedValue(Response.redirect("https://example.com/pins", 302));
    vi.stubGlobal("fetch", fetchPins);
    await expect(lookupV1ImagePins(release, adapter)).resolves.toEqual({
      agent: { kind: "asset-unavailable" },
      vllm: { kind: "asset-unavailable" },
    });
    expect(fetchPins).toHaveBeenCalledTimes(1);
  });

  it("rejects release pins above the byte limit", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("a".repeat(1024 * 1024 + 1))));
    await expect(lookupV1ImagePins(release, adapter)).resolves.toEqual({
      agent: { kind: "asset-unavailable" },
      vllm: { kind: "asset-unavailable" },
    });
  });
});

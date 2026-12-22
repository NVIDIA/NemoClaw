// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { V1_IMAGE_REF_PLACEHOLDER } from "../../../src/lib/domain/config/export-document.ts";
import {
  expectedExportImageRef,
  type ReleasePinSource,
} from "../fixtures/config-export-image-evidence.ts";

const HERMES = "ghcr.io/nvidia/nemoclaw/v1/hermes@sha256:" + "a".repeat(64);

function source(latest: string): ReleasePinSource {
  return {
    latestStableRelease: async () => latest,
    releasePins: async (release) => ({
      release,
      agentImages: [{ adapters: ["nvidia.fabric.hermes"], reference: HERMES }],
    }),
  };
}

describe("expectedExportImageRef", () => {
  it("expects the placeholder when the export names no release", async () => {
    await expect(
      expectedExportImageRef("kind: x\n", "nvidia.fabric.hermes", source("v9.9.9")),
    ).resolves.toBe(V1_IMAGE_REF_PLACEHOLDER);
  });

  it("returns the adapter image published by the latest stable release", async () => {
    const raw = '# release tag="v0.1.1"\nkind: x\n';
    await expect(
      expectedExportImageRef(raw, "nvidia.fabric.hermes", source("v0.1.1")),
    ).resolves.toBe(HERMES);
  });

  it("rejects an export that names a release other than the latest stable one", async () => {
    const raw = '# release tag="v0.1.0"\nkind: x\n';
    await expect(
      expectedExportImageRef(raw, "nvidia.fabric.hermes", source("v0.1.1")),
    ).rejects.toThrow("reported release v0.1.0, but the latest stable release is v0.1.1");
  });

  it("rejects a release line that is not a stable tag", async () => {
    await expect(
      expectedExportImageRef('# release tag="main"\n', "nvidia.fabric.hermes", source("v0.1.1")),
    ).rejects.toThrow("not a stable release tag");
  });

  it("rejects an adapter the release does not publish", async () => {
    const raw = '# release tag="v0.1.1"\n';
    await expect(
      expectedExportImageRef(raw, "nvidia.fabric.openclaw", source("v0.1.1")),
    ).rejects.toThrow("No published pin matches");
  });
});

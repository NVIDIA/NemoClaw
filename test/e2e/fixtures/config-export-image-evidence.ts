// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { V1_IMAGE_REF_PLACEHOLDER } from "../../../src/lib/domain/config/export-document.ts";
import { V1_RELEASE_PINS as olderRelease } from "../../fixtures/v1-config-consumer/v0.1.0-agent-image-pins.ts";
import { V1_RELEASE_PINS as latestRelease } from "../../fixtures/v1-config-consumer/v0.1.1-image-pins.ts";

export function expectedExportImageRef(raw: string, adapter: string): string {
  const lines = raw.split("\n");
  const releaseLine = lines.find((line) => line.startsWith("# release "));
  if (releaseLine === undefined) return V1_IMAGE_REF_PLACEHOLDER;
  const pins = [latestRelease, olderRelease].find(
    ({ release }) => releaseLine === `# release tag="${release}"`,
  );
  if (pins === undefined) {
    throw new Error("The config export reported an unqualified Agent Configs release.");
  }
  if (lines.some((line) => line.startsWith("# placeholder image.ref:"))) {
    return V1_IMAGE_REF_PLACEHOLDER;
  }
  const pin = pins.agentImages.find(({ adapters }) => adapters.includes(adapter));
  if (pin === undefined) throw new Error("No published pin matches the expected Fabric adapter.");
  return pin.reference;
}

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { V1_IMAGE_REF_PLACEHOLDER } from "../../../src/lib/domain/config/export-document.ts";
import { V1_RELEASE_PINS } from "../../fixtures/v1-config-consumer/v0.1.0-agent-image-pins.ts";

export function expectedExportImageRef(raw: string, adapter: string): string {
  const releaseLine = raw.split("\n").find((line) => line.startsWith("# release "));
  if (releaseLine === undefined) return V1_IMAGE_REF_PLACEHOLDER;
  if (releaseLine !== `# release tag="${V1_RELEASE_PINS.release}"`) {
    throw new Error("The config export reported an unqualified Agent Configs release.");
  }
  const pin = V1_RELEASE_PINS.agentImages.find(({ adapters }) => adapters.includes(adapter));
  if (pin === undefined) throw new Error("No published pin matches the expected Fabric adapter.");
  return pin.reference;
}

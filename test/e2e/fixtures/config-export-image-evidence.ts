// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { V1_RELEASE_PINS } from "../../fixtures/v1-config-consumer/v0.1.0-agent-image-pins.ts";

export const QUALIFIED_CONFIG_EXPORT_RELEASE = V1_RELEASE_PINS.release;

export const expectedWebSearchReleaseRefusal = `Config export failed for Agent Configs release "${QUALIFIED_CONFIG_EXPORT_RELEASE}". source.webSearch: this release can't read the kind: api rules that the exported web search integration uses.`;

export function expectedExportImageRef(raw: string, adapter: string): string {
  const releaseLines = raw.split("\n").filter((line) => line.startsWith("# release "));
  if (
    releaseLines.length !== 1 ||
    releaseLines[0] !== `# release tag="${QUALIFIED_CONFIG_EXPORT_RELEASE}"`
  ) {
    throw new Error("The config export reported an unqualified Agent Configs release.");
  }
  const pin = V1_RELEASE_PINS.agentImages.find(({ adapters }) => adapters.includes(adapter));
  if (pin === undefined) throw new Error("No published pin matches the expected Fabric adapter.");
  return pin.reference;
}

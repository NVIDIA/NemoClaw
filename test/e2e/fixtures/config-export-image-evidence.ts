// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { V1_RELEASE_PINS } from "../../fixtures/v1-config-consumer/v0.1.0-agent-image-pins.ts";

const RELEASES = "https://github.com/NVIDIA/NemoClaw/releases";
const LATEST_RELEASE_LOCATION =
  /^https:\/\/github\.com\/NVIDIA\/NemoClaw\/releases\/tag\/(v\d+\.\d+\.\d+)$/u;
const RELEASE_HEADER = /^# release tag="(v\d+\.\d+\.\d+)"$/u;
const LOOKUP_ATTEMPTS = 3;
const LOOKUP_TIMEOUT_MS = 15_000;

export interface ReleasePins {
  readonly release: string;
  readonly agentImages: readonly {
    readonly adapters: readonly string[];
    readonly reference: string;
  }[];
}

/** Where the test learns which release is latest and what images it publishes. */
export interface ReleasePinSource {
  latestStableRelease(): Promise<string>;
  releasePins(release: string): Promise<ReleasePins>;
}

async function withRetries<T>(what: string, attempt: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let index = 0; index < LOOKUP_ATTEMPTS; index += 1) {
    try {
      return await attempt();
    } catch (error) {
      lastError = error;
      if (index + 1 < LOOKUP_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
  const reason = lastError instanceof Error ? lastError.message : String(lastError);
  // Not an export defect: the test could not read the release metadata from GitHub.
  throw new Error(
    `Release lookup unavailable (test infrastructure, not the export): ${what}: ${reason}`,
  );
}

/**
 * Reads GitHub directly instead of the product's lookup, so a defect in that lookup cannot make
 * the expected value agree with a wrong export.
 */
export const githubReleasePinSource: ReleasePinSource = {
  latestStableRelease: () =>
    withRetries("latest stable release", async () => {
      const response = await fetch(`${RELEASES}/latest`, {
        method: "HEAD",
        redirect: "manual",
        credentials: "omit",
        signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      });
      await response.body?.cancel();
      const tag = LATEST_RELEASE_LOCATION.exec(response.headers.get("location") ?? "")?.[1];
      if (response.status !== 302 || tag === undefined) {
        throw new Error(`unexpected redirect (HTTP ${response.status})`);
      }
      return tag;
    }),
  releasePins: (release) =>
    withRetries(`version-pins.json for ${release}`, async () => {
      const response = await fetch(`${RELEASES}/download/${release}/version-pins.json`, {
        credentials: "omit",
        signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const pins = (await response.json()) as Partial<ReleasePins>;
      if (pins.release !== release || !Array.isArray(pins.agentImages)) {
        throw new Error("unexpected version-pins.json shape");
      }
      return pins as ReleasePins;
    }),
};

/**
 * Check a default-version export against independently observed latest stable release pins.
 * A missing or ambiguous release header cannot qualify a released agent image.
 */
export async function expectedExportImageRef(
  raw: string,
  adapter: string,
  source: ReleasePinSource = githubReleasePinSource,
): Promise<string> {
  const releaseLines = raw.split("\n").filter((line) => line.startsWith("# release "));
  if (releaseLines.length !== 1) {
    throw new Error("The config export must report exactly one Agent Configs release.");
  }
  const releaseLine = releaseLines[0]!;
  const release = RELEASE_HEADER.exec(releaseLine)?.[1];
  if (release === undefined) {
    throw new Error("The config export reported a release line that is not a stable release tag.");
  }
  const latest = await source.latestStableRelease();
  if (release !== latest) {
    throw new Error(
      `The config export reported release ${release}, but the latest stable release is ${latest}.`,
    );
  }
  const pins = await source.releasePins(release);
  const pin = pins.agentImages.find(({ adapters }) => adapters.includes(adapter));
  if (pin === undefined) throw new Error("No published pin matches the expected Fabric adapter.");
  return pin.reference;
}

export const QUALIFIED_CONFIG_EXPORT_RELEASE = V1_RELEASE_PINS.release;

export const expectedWebSearchReleaseRefusal = `Config export failed for Agent Configs release "${QUALIFIED_CONFIG_EXPORT_RELEASE}". source.webSearch: this release can't read the kind: api rules that the exported web search integration uses.`;

export function expectedQualifiedExportImageRef(raw: string, adapter: string): string {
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

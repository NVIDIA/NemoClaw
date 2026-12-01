// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import os from "node:os";
import path from "node:path";

import { DEFAULT_GATEWAY_PORT } from "../../../src/lib/core/ports.ts";
import {
  isShippedManagedImageAgent,
  MANAGED_IMAGE_PLATFORMS,
  managedImagePlatformForNodeArchitecture,
  type ManagedImageContractV1,
  type ManagedImagePlatform,
  type ShippedManagedImageAgent,
} from "../../../src/lib/onboard/managed-image/contract.ts";
import { readManagedWorkloadAuthority } from "../../../src/lib/onboard/workload/authority.ts";
import {
  installedManagedImageCatalogRevision,
  liveE2eManagedImageCatalog,
  readLiveE2eManagedImageCatalogContracts,
} from "../../../src/lib/onboard/workload/preparation.ts";
import { readConfigFile } from "../../../src/lib/state/config-io.ts";
import { parseSandboxRegistryEntries } from "../../../src/lib/state/registry-normalization.ts";
import { cloneSandboxWorkloadReceipt } from "../../../src/lib/state/registry/workload.ts";
import { nemoclawStateRoot } from "../../../src/lib/state/state-root.ts";
import { parseManagedImageCohortReceipt } from "../../../tools/e2e/managed-image-cohort-contract.mts";

const REVISION_PATTERN = /^[0-9a-f]{40}$/u;

function readCandidateCatalog(
  environment: NodeJS.ProcessEnv,
): ReadonlyMap<ShippedManagedImageAgent, ManagedImageContractV1> {
  const selected = liveE2eManagedImageCatalog(environment);
  if (!selected) {
    throw new Error("stock onboarding requires a selected candidate managed-image catalog");
  }

  try {
    return readLiveE2eManagedImageCatalogContracts(selected);
  } catch {
    throw new Error("stock onboarding candidate managed-image catalog is invalid");
  }
}

function selectedManagedImageRevision(environment: NodeJS.ProcessEnv): string {
  const revision = environment.E2E_MANAGED_IMAGE_REVISION?.trim() ?? "";
  if (revision) {
    if (!REVISION_PATTERN.test(revision)) {
      throw new Error("stock onboarding requires one exact managed-image cohort revision");
    }
    return revision;
  }
  const catalog = liveE2eManagedImageCatalog(environment);
  if (!catalog) {
    throw new Error("stock onboarding requires one exact managed-image cohort revision");
  }
  return catalog.revision;
}

export function checkStandaloneSparkCatalogRevision(
  environment: NodeJS.ProcessEnv,
  rootDir: string,
): void {
  if (environment.GITHUB_ACTIONS === "true") return;
  const installed = installedManagedImageCatalogRevision(environment, rootDir);
  const selected = selectedManagedImageRevision(environment);
  requireMatchingManagedImageRevision(
    installed,
    selected,
    `Standalone Spark installer catalog revision does not match the selected cohort: expected ${selected}, got ${installed ?? "the release catalog"}.`,
  );
}

function requireMatchingManagedImageRevision(
  observed: string | null,
  selected: string,
  message: string,
): void {
  if (observed !== selected) throw new Error(message);
}

interface SelectedManagedImageAuthority {
  readonly platform: ManagedImagePlatform;
  readonly reference: string;
  readonly release: string | null;
  readonly sourceCohort: string;
  readonly sourceRevision: string;
}

function selectedManagedImageAuthority(options: {
  readonly environment: NodeJS.ProcessEnv;
  readonly expectedAgent: ShippedManagedImageAgent;
  readonly platform: unknown;
}): SelectedManagedImageAuthority {
  const revision = options.environment.E2E_MANAGED_IMAGE_REVISION?.trim() ?? "";
  const rawReceipt = options.environment.E2E_MANAGED_IMAGE_COHORT_RECEIPT ?? "";
  if (!revision) {
    if (rawReceipt) {
      throw new Error(
        "stock onboarding requires the complete selected managed-image cohort receipt",
      );
    }
    if (
      typeof options.platform !== "string" ||
      !(MANAGED_IMAGE_PLATFORMS as readonly string[]).includes(options.platform)
    ) {
      throw new Error("stock onboarding candidate managed-image catalog is invalid");
    }
    const contract = readCandidateCatalog(options.environment).get(options.expectedAgent);
    if (!contract || contract.platform !== options.platform) {
      throw new Error("stock onboarding must use the exact agent image from the selected cohort");
    }
    return {
      platform: contract.platform,
      reference: contract.reference,
      release: contract.source.release,
      sourceCohort: contract.source.cohort,
      sourceRevision: contract.source.revision,
    };
  }
  const receipt = parseManagedImageCohortReceipt(rawReceipt, revision);
  if (
    typeof options.platform !== "string" ||
    !(MANAGED_IMAGE_PLATFORMS as readonly string[]).includes(options.platform)
  ) {
    throw new Error("stock onboarding selected managed-image cohort receipt is invalid");
  }
  const platform = options.platform as ManagedImagePlatform;
  return {
    platform,
    reference: receipt.images[options.expectedAgent][platform],
    release: null,
    sourceCohort: receipt.cohort,
    sourceRevision: revision,
  };
}

/** Resolve the selected E2E image from its candidate catalog or publication receipt. */
export function selectedE2eManagedImageReference(options: {
  readonly environment: NodeJS.ProcessEnv;
  readonly expectedAgent: ShippedManagedImageAgent;
  readonly nodeArchitecture?: string;
}): string {
  const nodeArchitecture = options.nodeArchitecture ?? process.arch;
  const platform = managedImagePlatformForNodeArchitecture(nodeArchitecture);
  if (platform === null) {
    throw new Error(
      `selected E2E managed image does not support host architecture '${nodeArchitecture}'`,
    );
  }
  return selectedManagedImageAuthority({ ...options, platform }).reference;
}

export function assertManagedImageReceiptMatchesSelectedCohort(options: {
  readonly environment: NodeJS.ProcessEnv;
  readonly expectedAgent: ShippedManagedImageAgent;
  readonly workload?: Record<string, unknown>;
}): void {
  const selected = selectedManagedImageAuthority({
    environment: options.environment,
    expectedAgent: options.expectedAgent,
    platform: options.workload?.platform,
  });
  if (
    options.workload?.kind !== "managed-image" ||
    options.workload.reference !== selected.reference ||
    (selected.release !== null && options.workload.release !== selected.release) ||
    options.workload.sourceRevision !== selected.sourceRevision ||
    options.workload.sourceCohort !== selected.sourceCohort
  ) {
    throw new Error("stock onboarding must use the exact agent image from the selected cohort");
  }
}

export interface StockManagedImageReceiptEvidence {
  readonly platform: ManagedImagePlatform;
  readonly agent: string;
  readonly reference: string;
  readonly sourceCohort: string;
  readonly sourceRevision: string;
}

function gatewayPort(environment: NodeJS.ProcessEnv): number {
  const raw = environment.NEMOCLAW_GATEWAY_PORT?.trim();
  if (!raw) return DEFAULT_GATEWAY_PORT;
  if (!/^[1-9][0-9]{0,4}$/u.test(raw)) {
    throw new Error("stock managed-image receipt assertion requires a valid gateway port");
  }
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port > 65_535) {
    throw new Error("stock managed-image receipt assertion requires a valid gateway port");
  }
  return port;
}

/** Assert the durable receipt before an E2E test begins post-onboarding probes. */
export function assertStockManagedImageReceipt(options: {
  readonly environment?: NodeJS.ProcessEnv;
  readonly expectedAgent?: string;
  readonly expectedPlatform?: ManagedImagePlatform;
  readonly sandboxName: string;
}): StockManagedImageReceiptEvidence | null {
  const environment = options.environment ?? process.env;
  const revision = selectedManagedImageRevision(environment);
  const home = environment.HOME?.trim() || os.homedir();
  const registryPath = path.join(
    nemoclawStateRoot(home, gatewayPort(environment)),
    "sandboxes.json",
  );
  const registry = readConfigFile<unknown>(registryPath, { sandboxes: {} });
  const sandboxes =
    registry && typeof registry === "object" && !Array.isArray(registry)
      ? (registry as { sandboxes?: unknown }).sandboxes
      : undefined;
  const entry = parseSandboxRegistryEntries(sandboxes).find(
    ([name]) => name === options.sandboxName,
  )?.[1];
  if (!entry) {
    throw new Error(`stock sandbox '${options.sandboxName}' is missing from the durable registry`);
  }
  const authority = readManagedWorkloadAuthority(entry);
  if (!authority) {
    const receipt = cloneSandboxWorkloadReceipt(entry.workload);
    throw new Error(
      `stock sandbox '${options.sandboxName}' must record a managed-image receipt, got '${receipt?.kind ?? "missing"}'`,
    );
  }
  requireMatchingManagedImageRevision(
    authority.receipt.sourceRevision,
    revision,
    `stock sandbox '${options.sandboxName}' managed-image revision does not match the selected cohort`,
  );
  if (options.expectedPlatform && authority.contract.platform !== options.expectedPlatform) {
    throw new Error(
      `stock sandbox '${options.sandboxName}' must use a ${options.expectedPlatform} managed image`,
    );
  }
  if (options.expectedAgent && authority.agent !== options.expectedAgent) {
    throw new Error(`stock sandbox '${options.sandboxName}' managed-image agent does not match`);
  }
  if (isShippedManagedImageAgent(authority.agent)) {
    assertManagedImageReceiptMatchesSelectedCohort({
      environment,
      expectedAgent: authority.agent,
      workload: authority.receipt as unknown as Record<string, unknown>,
    });
  }
  return {
    agent: authority.agent,
    platform: authority.contract.platform,
    reference: authority.receipt.reference,
    sourceCohort: authority.receipt.sourceCohort,
    sourceRevision: authority.receipt.sourceRevision,
  };
}

export function shouldAssertStockManagedImageReceipt(
  command: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
): boolean {
  const selectedRevision = environment.E2E_MANAGED_IMAGE_REVISION?.trim();
  const selectedCatalog = selectedRevision ? null : liveE2eManagedImageCatalog(environment);
  if (!selectedRevision && !selectedCatalog) return false;
  const selectedAgent = environment.NEMOCLAW_AGENT?.trim();
  if (selectedAgent && !isShippedManagedImageAgent(selectedAgent)) return false;
  if (environment.NEMOCLAW_FROM_DOCKERFILE?.trim()) return false;
  const executable = path.basename(command);
  let onboardArgumentIndex = -1;
  if (executable === "nemoclaw" || executable === "nemoclaw.js") {
    onboardArgumentIndex = args[0] === "onboard" ? 0 : -1;
  }
  if (executable === "node" || executable === "nodejs") {
    onboardArgumentIndex =
      path.basename(args[0] ?? "") === "nemoclaw.js" && args[1] === "onboard" ? 1 : -1;
  }
  if (onboardArgumentIndex < 0) return false;
  const onboardArguments = args.slice(onboardArgumentIndex + 1);
  if (onboardArguments.some((argument) => argument === "--help" || argument === "-h")) {
    return false;
  }
  return !onboardArguments.some(
    (argument) => argument === "--from" || argument.startsWith("--from="),
  );
}

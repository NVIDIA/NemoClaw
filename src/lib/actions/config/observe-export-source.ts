// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { isDeepStrictEqual } from "node:util";
import YAML from "yaml";
import { sortCanonicalMappings } from "../../config/canonical-mapping";
import { cloneAndDeepFreeze } from "../../core/immutable";
import type {
  CanonicalExportPolicy,
  ExportFinding,
  ExportSourceFailureCategory,
  ExportSourceVerificationResult,
  ExportSnapshotReader,
  ExportSnapshotReadStage,
  NonEmptyExportFindings,
  ObservedExportPolicy,
  ObservedExportSnapshot,
  QualifiedExportPolicy,
  QualifiedExportSnapshot,
  RawExportSnapshot,
  VerifiedExportSource,
} from "../../domain/config/export-evidence";
import {
  parseOpenShellPolicy,
  stripProviderComposedPolicies,
} from "../../adapters/openshell/policy-boundary";
import { v1VllmHardware } from "../../domain/config/export-vllm-hardware";
import { verifyAgentTooling } from "../../domain/config/verify-agent-tooling";
import { verifyExportSource } from "../../domain/config/verify-export-source";
import {
  isSandboxPolicyCredentialFree,
  parseAndValidateSandboxPolicy,
} from "../../policy/sandbox-policy-validation";

export type ExportObservationResult =
  | {
      readonly ok: true;
      readonly source: VerifiedExportSource;
      readonly attempts: 1 | 2;
      readonly corporateCaOmitted?: true;
    }
  | {
      readonly ok: false;
      readonly findings: NonEmptyExportFindings;
      readonly attempts: 1 | 2;
    };

type ObservationAttempt = Readonly<{ kind: "changed" }> | ExportSourceVerificationResult;

function finding(
  field: string,
  category: ExportSourceFailureCategory,
  diagnostic: string,
): ExportFinding {
  return { field, category, diagnostic };
}

/** Prove canonical policy representation before data enters the domain verifier. */
function canonicalizeEffectivePolicy(document: string): CanonicalExportPolicy {
  if (!isSandboxPolicyCredentialFree(document)) {
    throw new Error("Effective policy must be credential-free.");
  }
  // OpenShell builds each `_provider_*` entry from an attached provider profile, such as Brave's
  // `access: read-write`, which the shipped schema rejects. The export omits those entries, so only
  // the rest of the policy must satisfy the schema.
  parseAndValidateSandboxPolicy(stripProviderComposedPolicies(document));
  const parsed = parseOpenShellPolicy(document).policy;
  const canonical = YAML.stringify(sortCanonicalMappings(parsed), {
    lineWidth: 0,
    sortMapEntries: true,
  });
  const reparsed = parseOpenShellPolicy(canonical).policy;
  if (!isDeepStrictEqual(parsed, reparsed)) {
    throw new Error("Effective policy cannot be represented losslessly.");
  }
  return cloneAndDeepFreeze(sortCanonicalMappings(reparsed)) as CanonicalExportPolicy;
}

export function qualifyEffectivePolicy(observed: ObservedExportPolicy): QualifiedExportPolicy {
  const identity = { sandboxId: observed.sandboxId, revision: observed.revision };
  try {
    return {
      ...identity,
      kind: "verified",
      canonical: canonicalizeEffectivePolicy(observed.document),
    };
  } catch {
    return { ...identity, kind: "not-representable" };
  }
}

function qualifySnapshot(observed: ObservedExportSnapshot): QualifiedExportSnapshot {
  return { ...observed, policy: qualifyEffectivePolicy(observed.policy) };
}

const LIVE_READ_SOURCE_LABELS = {
  registry: "sandbox registry",
  "gateway-binding": "registered gateway binding",
  "sandbox-inventory": "live sandbox inventory",
  "sandbox-identity": "live sandbox identity",
  "sandbox-settings": "settings in the sandbox container",
  "inference-route": "live gateway inference route",
  "provider-metadata": "live inference provider metadata",
  "web-search-provider": "live web-search provider metadata",
  "mcp-providers": "live tool provider metadata",
  "agent-tooling": "live agent skills and tool configuration",
  "managed-serving": "managed serving runtime",
  "ollama-serving": "live Ollama daemon and proxy mapping",
  "effective-policy": "effective OpenShell policy",
} satisfies Readonly<Record<ExportSnapshotReadStage, string>>;

function failedLiveRead({
  stage,
  unsupported,
}: Omit<Extract<RawExportSnapshot, { kind: "read-failed" }>, "kind">): ObservationAttempt {
  return {
    kind: "rejected",
    findings: [
      unsupported === undefined
        ? finding(
            "source.live",
            "live-verification-failed",
            `The ${LIVE_READ_SOURCE_LABELS[stage]} could not be read or verified.`,
          )
        : finding("source.live", "unsupported", unsupported),
    ],
  };
}

async function observeAttempt(
  sandboxName: string,
  reader: ExportSnapshotReader,
): Promise<ObservationAttempt> {
  const observed = cloneAndDeepFreeze(await reader.read(sandboxName));
  if (observed.kind === "read-failed") return failedLiveRead(observed);
  const confirmed = cloneAndDeepFreeze(await reader.read(sandboxName));
  if (confirmed.kind === "read-failed") return failedLiveRead(confirmed);
  if (!isDeepStrictEqual(observed, confirmed)) return { kind: "changed" };
  if (observed.kind === "not-found") {
    if (observed.sandboxName !== sandboxName) {
      return {
        kind: "rejected",
        findings: [
          finding(
            "source.sandbox.name",
            "live-verification-failed",
            "The observed source identity does not match the requested sandbox.",
          ),
        ],
      };
    }
    return {
      kind: "rejected",
      findings: [finding("source.registry", "not-found", "The source sandbox is not registered.")],
    };
  }
  const { managedServing } = observed.inference;
  const machine = managedServing && v1VllmHardware(managedServing.serving);
  if (machine && "unsupported" in machine) {
    return failedLiveRead({ stage: "managed-serving", unsupported: machine.unsupported });
  }
  const qualified = qualifySnapshot(observed);
  return verifyExportSource(sandboxName, qualified, verifyAgentTooling(qualified));
}

/** Compare two complete snapshots and retry the pair once when they differ. */
export async function observeStableExportSource(
  sandboxName: string,
  reader: ExportSnapshotReader,
): Promise<ExportObservationResult> {
  for (const attempts of [1, 2] as const) {
    const outcome = await observeAttempt(sandboxName, reader);
    if (outcome.kind === "changed") {
      if (attempts === 1) continue;
      return {
        ok: false,
        findings: [
          finding(
            "source",
            "unstable-source",
            "Source state changed during both complete observation attempts.",
          ),
        ],
        attempts,
      };
    }
    if (outcome.kind === "verified") {
      const { kind: _kind, ...verified } = outcome;
      return { ok: true, ...verified, attempts };
    }
    return { ok: false, findings: outcome.findings, attempts };
  }
  throw new Error("unreachable");
}

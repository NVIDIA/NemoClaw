// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import type * as TypeBoxModule from "typebox" with { "resolution-mode": "import" };
import {
  SandboxNameSchema,
  type NemoClawConfigDocumentName,
  type NemoClawConfigDocumentUid,
} from "../../config/model";
import { renderCanonicalNemoClawConfig } from "../../config/canonical";
import type {
  NonEmptyExportFindings,
  VerifiedExportSource,
} from "../../domain/config/export-evidence";
import type { V1Alpha1FabricHarnessKind } from "../../config/v1alpha1-export";
import { buildExportConfig, exportFabricAdapter } from "../../domain/config/export-document";
import { exportOmissions, type ExportOmission } from "../../domain/config/export-omissions";
import { renderExportReportHeader } from "../../domain/config/export-report";
import type { V1ImagePin, V1ImagePins } from "../../adapters/config/v1-release-pins";
import type {
  YamlExportFailure,
  YamlExportPublication,
} from "../../adapters/fs/config-export-file";
import type { ExportObservationResult } from "./observe-export-source";

const { Type } = require("typebox") as typeof TypeBoxModule;

export const CONFIG_EXPORT_RESULT_VERSION = 1 as const;
// Web search exports write `kind: api` integrations with REST `rules`, which v1 added in
// NVIDIA/NemoClaw#15365. List each supported release whose parser reads them.
const V1_RELEASES_WITH_API_RULES: readonly string[] = [];

export type ConfigExportTarget =
  | { readonly kind: "stdout" }
  | { readonly kind: "file"; readonly outputPath: string; readonly force: boolean };

export interface ConfigExportRequest {
  readonly sandboxName: string;
  readonly documentName: NemoClawConfigDocumentName;
  readonly target: ConfigExportTarget;
  readonly v1Release?: string;
}

const DigestSchema = Type.String({ pattern: "^sha256:[0-9a-f]{64}$(?![\\s\\S])" });
export const ConfigExportResultSchema = Type.Object(
  {
    version: Type.Literal(CONFIG_EXPORT_RESULT_VERSION),
    status: Type.Literal("succeeded"),
    sourceSandbox: SandboxNameSchema,
    outputPath: Type.String({ pattern: "^/" }),
    documentDigest: DigestSchema,
    specDigest: DigestSchema,
  },
  { additionalProperties: false },
);
export type ConfigExportResult = Readonly<
  TypeBoxModule.Type.Static<typeof ConfigExportResultSchema>
>;

export interface ConfigExportDependencies {
  readonly observe: (sandboxName: string) => Promise<ExportObservationResult>;
  readonly lookupV1ImagePins?: (
    release: string,
    adapter: V1Alpha1FabricHarnessKind,
  ) => Promise<V1ImagePins>;
  readonly latestV1Release?: () => Promise<string | undefined>;
  readonly createDocumentUid: () => NemoClawConfigDocumentUid;
  readonly publish: (path: string, contents: string, force: boolean) => YamlExportPublication;
  readonly writeStdout: (contents: string) => Promise<void>;
}

export type ConfigExportCompletion =
  | { readonly kind: "stdout" }
  | { readonly kind: "file"; readonly result: ConfigExportResult };

export type ConfigExportFailure =
  | {
      readonly kind: "observation";
      readonly findings: NonEmptyExportFindings;
      readonly attempts: 1 | 2;
    }
  | {
      readonly kind: "release-image";
      readonly release: string;
      readonly adapter: V1Alpha1FabricHarnessKind;
      readonly category: Exclude<V1ImagePin["kind"], "pinned">;
    }
  | {
      readonly kind: "release-vllm-image";
      readonly release: string;
      readonly category: Exclude<V1ImagePin["kind"], "pinned">;
    }
  | { readonly kind: "release-integration"; readonly release: string; readonly field: string }
  | { readonly kind: "output"; readonly target: "stdout"; readonly category: "unsafe-output" }
  | ({ readonly kind: "output"; readonly target: "file" } & YamlExportFailure);

export type ConfigExportOutcome =
  | {
      readonly ok: true;
      readonly completion: ConfigExportCompletion;
      readonly corporateCaOmitted?: true;
      readonly omissions: readonly ExportOmission[];
    }
  | { readonly ok: false; readonly failure: ConfigExportFailure };

type ExportImageRefs = {
  readonly agentImageRef?: string;
  readonly ollamaProxyImageRef?: string;
  readonly vllmImageRef?: string;
};

type ReleaseImageFailure = Extract<
  ConfigExportFailure,
  { kind: "release-image" | "release-vllm-image" }
>;

type ResolvedReleaseImages = {
  readonly kind: "resolved";
  readonly release?: string;
  readonly images: ExportImageRefs;
};

function missingReleaseImage(
  release: string,
  adapter: V1Alpha1FabricHarnessKind,
  pins: V1ImagePins,
  includeVllm: boolean,
): ReleaseImageFailure | undefined {
  if (pins.agent.kind !== "pinned") {
    return { kind: "release-image", release, adapter, category: pins.agent.kind };
  }
  if (includeVllm && pins.vllm.kind !== "pinned") {
    return { kind: "release-vllm-image", release, category: pins.vllm.kind };
  }
  return undefined;
}

function selectedReleaseImages(
  release: string,
  pins: V1ImagePins,
  includeVllm: boolean,
): ResolvedReleaseImages {
  const agent = pins.agent.kind === "pinned" ? pins.agent : undefined;
  const vllmImageRef = includeVllm && pins.vllm.kind === "pinned" ? pins.vllm.reference : undefined;
  return {
    kind: "resolved",
    release: agent || vllmImageRef ? release : undefined,
    images: {
      agentImageRef: agent?.reference,
      ollamaProxyImageRef: agent?.ollamaProxyReference,
      vllmImageRef,
    },
  };
}

/** The requested release, or the latest published one when release pins are looked up. */
async function targetV1Release(
  requestedRelease: string | undefined,
  dependencies: ConfigExportDependencies,
): Promise<string | undefined> {
  if (requestedRelease !== undefined || dependencies.lookupV1ImagePins === undefined) {
    return requestedRelease;
  }
  return dependencies.latestV1Release?.();
}

async function resolveV1ExportImages(
  source: VerifiedExportSource,
  requestedRelease: string | undefined,
  release: string | undefined,
  lookup: ConfigExportDependencies["lookupV1ImagePins"],
): Promise<ResolvedReleaseImages | ReleaseImageFailure> {
  if (release === undefined) return { kind: "resolved", images: {} };

  const adapter = exportFabricAdapter(source.agent);
  const unavailable = { kind: "asset-unavailable" } as const;
  const pins = (await lookup?.(release, adapter)) ?? { agent: unavailable, vllm: unavailable };
  const includeVllm = "serving" in source.inference && source.inference.serving.backend === "vllm";
  const failure =
    requestedRelease === undefined
      ? undefined
      : missingReleaseImage(release, adapter, pins, includeVllm);
  return failure ?? selectedReleaseImages(release, pins, includeVllm);
}

/**
 * A release whose parser predates `kind: api` rules rejects a web search export. The export
 * targets the requested release, or the latest published one when it looks up release image pins.
 */
function webSearchReleaseFailure(
  source: VerifiedExportSource,
  targetRelease: string | undefined,
  lookup: ConfigExportDependencies["lookupV1ImagePins"],
): Extract<ConfigExportFailure, { kind: "release-integration" }> | undefined {
  if (source.webSearch === undefined) return undefined;
  if (lookup === undefined && targetRelease === undefined) return undefined;
  // Without a known latest release, still refuse rather than guess.
  const release = targetRelease ?? "latest";
  if (V1_RELEASES_WITH_API_RULES.includes(release)) return undefined;
  return { kind: "release-integration", release, field: "source.webSearch" };
}

async function writeExport(
  request: ConfigExportRequest,
  dependencies: ConfigExportDependencies,
  yaml: string,
  specDigest: string,
): Promise<ConfigExportCompletion | Extract<ConfigExportFailure, { kind: "output" }>> {
  if (request.target.kind === "stdout") {
    try {
      await dependencies.writeStdout(yaml);
      return { kind: "stdout" };
    } catch {
      return { kind: "output", target: "stdout", category: "unsafe-output" };
    }
  }

  const { outputPath, force } = request.target;
  const published = dependencies.publish(outputPath, yaml, force);
  if (!published.ok) return { kind: "output", target: "file", ...published.failure };

  return {
    kind: "file",
    result: {
      version: CONFIG_EXPORT_RESULT_VERSION,
      status: "succeeded",
      sourceSandbox: request.sandboxName,
      outputPath: published.outputPath,
      documentDigest: "sha256:" + createHash("sha256").update(yaml, "utf8").digest("hex"),
      specDigest,
    },
  };
}

export async function runConfigExport(
  request: ConfigExportRequest,
  dependencies: ConfigExportDependencies,
): Promise<ConfigExportOutcome> {
  const observation = await dependencies.observe(request.sandboxName);
  if (!observation.ok) {
    return {
      ok: false,
      failure: {
        kind: "observation",
        findings: observation.findings,
        attempts: observation.attempts,
      },
    };
  }
  const lookup = dependencies.lookupV1ImagePins;
  const release = await targetV1Release(request.v1Release, dependencies);
  const image = await resolveV1ExportImages(observation.source, request.v1Release, release, lookup);
  if (image.kind !== "resolved") return { ok: false, failure: image };
  const unreadable = webSearchReleaseFailure(observation.source, release, lookup);
  if (unreadable) return { ok: false, failure: unreadable };
  const documentUid = dependencies.createDocumentUid();
  const config = buildExportConfig(observation.source, {
    documentName: request.documentName,
    documentUid,
    ...image.images,
  });
  const rendered = renderCanonicalNemoClawConfig(config);
  const omissions = exportOmissions(observation.source, documentUid, {
    agentImage: image.images.agentImageRef !== undefined,
    ollamaProxyImage: image.images.ollamaProxyImageRef !== undefined,
    vllmImage: image.images.vllmImageRef !== undefined,
  });
  // Only documentDigest covers the report comments. specDigest covers the configuration.
  const yaml =
    renderExportReportHeader(omissions, config.spec.gateway.target.docker.port, image.release) +
    rendered.yaml;
  const output = await writeExport(request, dependencies, yaml, rendered.specDigest);
  if (output.kind === "output") return { ok: false, failure: output };
  return {
    ok: true,
    ...(observation.corporateCaOmitted ? { corporateCaOmitted: true } : {}),
    omissions,
    completion: output,
  };
}

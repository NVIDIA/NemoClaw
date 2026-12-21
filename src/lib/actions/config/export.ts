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
import type { ExportTerminalChoice } from "../../domain/config/export-interfaces";
import { exportOmissions, type ExportOmission } from "../../domain/config/export-omissions";
import { renderExportReportHeader } from "../../domain/config/export-report";
import type { V1ImagePin } from "../../adapters/config/v1-release-pins";
import type {
  YamlExportFailure,
  YamlExportPublication,
} from "../../adapters/fs/config-export-file";
import type { ExportObservationResult } from "./observe-export-source";

const { Type } = require("typebox") as typeof TypeBoxModule;

export const CONFIG_EXPORT_RESULT_VERSION = 1 as const;
// Add a release after its parser accepts the exported configuration. List the latest first.
const SUPPORTED_V1_RELEASES = ["v0.1.0"] as const;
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
  readonly terminal?: ExportTerminalChoice;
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
  readonly lookupV1ImagePin?: (
    release: string,
    adapter: V1Alpha1FabricHarnessKind,
  ) => Promise<V1ImagePin>;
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
      readonly category: Exclude<V1ImagePin["kind"], "pinned"> | "unsupported-release";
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

async function resolveV1ExportImage(
  agent: VerifiedExportSource["agent"],
  requestedRelease: string | undefined,
  lookup: ConfigExportDependencies["lookupV1ImagePin"],
): Promise<
  | { readonly kind: "pinned"; readonly release: string; readonly reference: string }
  | Extract<ConfigExportFailure, { kind: "release-image" }>
  | undefined
> {
  if (lookup === undefined && requestedRelease === undefined) return undefined;

  const release = requestedRelease ?? SUPPORTED_V1_RELEASES[0];
  const adapter = exportFabricAdapter(agent);
  if (!SUPPORTED_V1_RELEASES.some((supported) => supported === release)) {
    return { kind: "release-image", release, adapter, category: "unsupported-release" };
  }

  const pin = (await lookup?.(release, adapter)) ?? { kind: "asset-unavailable" as const };
  if (pin.kind === "pinned") return { ...pin, release };
  if (requestedRelease === undefined) return undefined;
  return { kind: "release-image", release, adapter, category: pin.kind };
}

/**
 * A release whose parser predates `kind: api` rules rejects a web search export. The export
 * targets the requested release, or the default one when it looks up release image pins.
 */
function webSearchReleaseFailure(
  source: VerifiedExportSource,
  requestedRelease: string | undefined,
  lookup: ConfigExportDependencies["lookupV1ImagePin"],
): Extract<ConfigExportFailure, { kind: "release-integration" }> | undefined {
  if (source.webSearch === undefined) return undefined;
  if (lookup === undefined && requestedRelease === undefined) return undefined;
  const release = requestedRelease ?? SUPPORTED_V1_RELEASES[0];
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

function resolveInterfaceOptions(
  request: ConfigExportRequest,
  lookup: ConfigExportDependencies["lookupV1ImagePin"],
): { readonly v1Release?: string; readonly terminal?: ExportTerminalChoice } | undefined {
  const targetRelease =
    request.v1Release !== undefined || lookup !== undefined
      ? (request.v1Release ?? SUPPORTED_V1_RELEASES[0])
      : undefined;
  if (targetRelease === undefined && request.terminal === undefined) return undefined;
  return {
    ...(targetRelease === undefined ? {} : { v1Release: targetRelease }),
    ...(request.terminal === undefined ? {} : { terminal: request.terminal }),
  };
}

function renderExportArtifact(
  source: VerifiedExportSource,
  request: ConfigExportRequest,
  documentUid: NemoClawConfigDocumentUid,
  image: { readonly release: string; readonly reference: string } | undefined,
  lookup: ConfigExportDependencies["lookupV1ImagePin"],
) {
  const interfaceOptions = resolveInterfaceOptions(request, lookup);
  const config = buildExportConfig(source, {
    documentName: request.documentName,
    documentUid,
    ...(image === undefined ? {} : { agentImageRef: image.reference }),
    ...(interfaceOptions ?? {}),
  });
  const rendered = renderCanonicalNemoClawConfig(config);
  const omissions =
    interfaceOptions === undefined
      ? exportOmissions(source, documentUid, image !== undefined)
      : exportOmissions(source, documentUid, image !== undefined, interfaceOptions);
  // Only documentDigest covers the report comments. specDigest covers the configuration.
  const yaml =
    renderExportReportHeader(omissions, config.spec.gateway.target.docker.port, image?.release) +
    rendered.yaml;
  return { yaml, specDigest: rendered.specDigest, omissions };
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
  const image = await resolveV1ExportImage(
    observation.source.agent,
    request.v1Release,
    dependencies.lookupV1ImagePin,
  );
  if (image?.kind === "release-image") return { ok: false, failure: image };
  const unreadable = webSearchReleaseFailure(
    observation.source,
    request.v1Release,
    dependencies.lookupV1ImagePin,
  );
  if (unreadable) return { ok: false, failure: unreadable };
  const artifact = renderExportArtifact(
    observation.source,
    request,
    dependencies.createDocumentUid(),
    image,
    dependencies.lookupV1ImagePin,
  );
  const output = await writeExport(request, dependencies, artifact.yaml, artifact.specDigest);
  if (output.kind === "output") return { ok: false, failure: output };
  return {
    ok: true,
    ...(observation.corporateCaOmitted ? { corporateCaOmitted: true } : {}),
    omissions: artifact.omissions,
    completion: output,
  };
}

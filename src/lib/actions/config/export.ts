// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import path from "node:path";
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
import { exportMessaging } from "../../domain/config/export-messaging-document";
import { exportOmissions, type ExportOmission } from "../../domain/config/export-omissions";
import { renderExportReportHeader } from "../../domain/config/export-report";
import { MINIMUM_V1_RELEASE, meetsMinimumV1Release } from "../../domain/config/v1-release";
import type { V1ImagePin } from "../../adapters/config/v1-release-pins";
import type {
  YamlExportFailure,
  YamlExportPublication,
} from "../../adapters/fs/config-export-file";
import {
  defaultExportSkillsDir,
  type ExportSandboxSkillsFailureCategory,
  type ExportSandboxSkillsOutcome,
  type ExportSandboxSkillsRequest,
} from "./export-skills";
import type { ExportObservationResult } from "./observe-export-source";

const { Type } = require("typebox") as typeof TypeBoxModule;

export const CONFIG_EXPORT_RESULT_VERSION = 1 as const;

export type ConfigExportTarget =
  | { readonly kind: "stdout" }
  | { readonly kind: "file"; readonly outputPath: string; readonly force: boolean };

export interface ConfigExportRequest {
  readonly sandboxName: string;
  readonly documentName: NemoClawConfigDocumentName;
  readonly target: ConfigExportTarget;
  readonly v1Release?: string;
  readonly skillsDir?: string;
}

const DigestSchema = Type.String({ pattern: "^sha256:[0-9a-f]{64}$(?![\\s\\S])" });
export const ConfigExportResultSchema = Type.Object(
  {
    version: Type.Literal(CONFIG_EXPORT_RESULT_VERSION),
    status: Type.Literal("succeeded"),
    sourceSandbox: SandboxNameSchema,
    outputPath: Type.String({ pattern: "^/" }),
    skillsDir: Type.Optional(Type.String({ pattern: "^/" })),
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
  readonly latestV1Release?: () => Promise<string | undefined>;
  readonly createDocumentUid: () => NemoClawConfigDocumentUid;
  readonly publish: (path: string, contents: string, force: boolean) => YamlExportPublication;
  readonly writeStdout: (contents: string) => Promise<void>;
  readonly exportSkills?: (
    request: ExportSandboxSkillsRequest,
  ) => Promise<ExportSandboxSkillsOutcome>;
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
  | { readonly kind: "release-version"; readonly release: string; readonly minimumRelease: string }
  | {
      readonly kind: "skills-export";
      readonly category: "skills-dir-required" | ExportSandboxSkillsFailureCategory;
      readonly detail?: string;
    }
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

type PinnedReleaseImages = Extract<V1ImagePin, { kind: "pinned" }> & { readonly release: string };

/** The image references for the document, and which ones the report no longer lists. */
function releaseImages(image: PinnedReleaseImages | undefined) {
  return {
    refs: {
      ...(image === undefined ? {} : { agentImageRef: image.reference }),
      ...(image?.ollamaProxyReference === undefined
        ? {}
        : { ollamaProxyImageRef: image.ollamaProxyReference }),
    },
    pins: {
      agentImage: image !== undefined,
      ollamaProxyImage: image?.ollamaProxyReference !== undefined,
    },
  };
}

/** The requested release, or the latest published one when release pins are looked up. */
async function targetV1Release(
  requestedRelease: string | undefined,
  dependencies: ConfigExportDependencies,
): Promise<string | undefined> {
  if (requestedRelease !== undefined || dependencies.lookupV1ImagePin === undefined) {
    return requestedRelease;
  }
  return dependencies.latestV1Release?.();
}

async function resolveV1ExportImage(
  agent: VerifiedExportSource["agent"],
  requestedRelease: string | undefined,
  release: string | undefined,
  lookup: ConfigExportDependencies["lookupV1ImagePin"],
): Promise<
  PinnedReleaseImages | Extract<ConfigExportFailure, { kind: "release-image" }> | undefined
> {
  if (release === undefined) return undefined;
  const adapter = exportFabricAdapter(agent);
  const pin = (await lookup?.(release, adapter)) ?? { kind: "asset-unavailable" as const };
  if (pin.kind === "pinned") return { ...pin, release };
  if (requestedRelease === undefined) return undefined;
  return { kind: "release-image", release, adapter, category: pin.kind };
}

type SkillsExportStepResult =
  | Readonly<{
      ok: true;
      skillsDir?: string;
      commit?: () => void;
      cleanupOnAbort?: () => void;
    }>
  | Readonly<{ ok: false; failure: Extract<ConfigExportFailure, { kind: "skills-export" }> }>;

function resolveTargetSkillsDir(request: ConfigExportRequest): string | undefined {
  if (request.skillsDir !== undefined) return path.resolve(request.skillsDir);
  if (request.target.kind === "file") return defaultExportSkillsDir(request.target.outputPath);
  return undefined;
}

function skillsDirOverlapsOutput(skillsDir: string, target: ConfigExportTarget): boolean {
  if (target.kind !== "file") return false;
  const resolvedOutput = path.resolve(target.outputPath);
  return resolvedOutput === skillsDir || resolvedOutput.startsWith(`${skillsDir}${path.sep}`);
}

async function exportVerifiedSkills(
  request: ConfigExportRequest,
  source: VerifiedExportSource,
  dependencies: ConfigExportDependencies,
): Promise<SkillsExportStepResult> {
  if (source.agent === "langchain-deepagents-code") return { ok: true };
  const enabledSkills = source.agentTooling?.skills.enabledSkills ?? [];
  if (enabledSkills.length === 0) return { ok: true };
  const skillsDir = resolveTargetSkillsDir(request);
  if (!skillsDir) {
    return {
      ok: false,
      failure: {
        kind: "skills-export",
        category: "skills-dir-required",
        detail:
          "This sandbox has enabled skills to copy. Pass --skills-dir <dir> with --output -, or use --output <file> to write skills alongside the YAML.",
      },
    };
  }
  if (skillsDirOverlapsOutput(skillsDir, request.target)) {
    return {
      ok: false,
      failure: {
        kind: "skills-export",
        category: "unsafe-output",
        detail: "The exported skills directory cannot equal or contain the YAML --output path.",
      },
    };
  }
  if (!dependencies.exportSkills) {
    return {
      ok: false,
      failure: {
        kind: "skills-export",
        category: "download-failed",
        detail: "Skills export handler is not configured.",
      },
    };
  }
  const exported = await dependencies.exportSkills({
    sandboxName: request.sandboxName,
    skills: enabledSkills.map((entry) => ({ name: entry.name, path: entry.path })),
    skillsDir,
    force: request.target.kind === "file" ? request.target.force : false,
  });
  if (!exported.ok) {
    return {
      ok: false,
      failure: { kind: "skills-export", category: exported.category, detail: exported.detail },
    };
  }
  return {
    ok: true,
    skillsDir: exported.skillsDir,
    commit: exported.commit,
    cleanupOnAbort: exported.cleanupOnAbort,
  };
}

async function writeExport(
  request: ConfigExportRequest,
  dependencies: ConfigExportDependencies,
  yaml: string,
  specDigest: string,
  skillsDir: string | undefined,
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
      ...(skillsDir !== undefined ? { skillsDir } : {}),
      documentDigest: "sha256:" + createHash("sha256").update(yaml, "utf8").digest("hex"),
      specDigest,
    },
  };
}

function renderExportPayload(
  request: ConfigExportRequest,
  source: VerifiedExportSource,
  image: PinnedReleaseImages | undefined,
  dependencies: ConfigExportDependencies,
  skillsDir: string | undefined,
) {
  const documentUid = dependencies.createDocumentUid();
  const images = releaseImages(image);
  // The YAML and the report read this one mapping of the channels.
  const messaging = exportMessaging(source);
  const config = buildExportConfig(
    source,
    { documentName: request.documentName, documentUid, ...images.refs },
    messaging,
  );
  const rendered = renderCanonicalNemoClawConfig(config);
  const omissions = exportOmissions(source, documentUid, messaging, images.pins, skillsDir);
  // Only documentDigest covers the report comments. specDigest covers the configuration.
  const yaml =
    renderExportReportHeader(omissions, config.spec.gateway.target.docker.port, image?.release) +
    rendered.yaml;
  return { yaml, specDigest: rendered.specDigest, omissions };
}

function finalizeSkillsPublication(
  output: ConfigExportCompletion | Extract<ConfigExportFailure, { kind: "output" }>,
  skillsStep: Extract<SkillsExportStepResult, { ok: true }>,
  corporateCaOmitted: boolean | undefined,
  omissions: readonly ExportOmission[],
): ConfigExportOutcome {
  if (output.kind === "output") {
    skillsStep.cleanupOnAbort?.();
    return { ok: false, failure: output };
  }
  skillsStep.commit?.();
  return {
    ok: true,
    ...(corporateCaOmitted ? { corporateCaOmitted: true } : {}),
    omissions,
    completion: output,
  };
}

export async function runConfigExport(
  request: ConfigExportRequest,
  dependencies: ConfigExportDependencies,
): Promise<ConfigExportOutcome> {
  const release = await targetV1Release(request.v1Release, dependencies);
  if (release !== undefined && !meetsMinimumV1Release(release)) {
    return {
      ok: false,
      failure: { kind: "release-version", release, minimumRelease: MINIMUM_V1_RELEASE },
    };
  }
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
    release,
    dependencies.lookupV1ImagePin,
  );
  if (image?.kind === "release-image") return { ok: false, failure: image };
  const skillsStep = await exportVerifiedSkills(request, observation.source, dependencies);
  if (!skillsStep.ok) return { ok: false, failure: skillsStep.failure };
  const payload = renderExportPayload(
    request,
    observation.source,
    image,
    dependencies,
    skillsStep.skillsDir,
  );
  const output = await writeExport(
    request,
    dependencies,
    payload.yaml,
    payload.specDigest,
    skillsStep.skillsDir,
  );
  return finalizeSkillsPublication(
    output,
    skillsStep,
    observation.corporateCaOmitted,
    payload.omissions,
  );
}

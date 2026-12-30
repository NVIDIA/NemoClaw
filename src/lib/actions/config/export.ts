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
import type { V1ImagePin, V1ImagePins } from "../../adapters/config/v1-release-pins";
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
  readonly lookupV1ImagePins?: (
    release: string,
    adapter: V1Alpha1FabricHarnessKind,
  ) => Promise<V1ImagePins>;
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
  | {
      readonly kind: "release-vllm-image";
      readonly release: string;
      readonly category: Exclude<V1ImagePin["kind"], "pinned">;
    }
  | {
      readonly kind: "release-llama-cpp-image";
      readonly release: string;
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

type ExportImageRefs = {
  readonly agentImageRef?: string;
  readonly ollamaProxyImageRef?: string;
  readonly vllmImageRef?: string;
  readonly llamaCppImageRef?: string;
};

type ReleaseImageFailure = Extract<
  ConfigExportFailure,
  { kind: "release-image" | "release-vllm-image" | "release-llama-cpp-image" }
>;

/** The managed model service whose image the release must also pin. */
type ManagedServiceImage = "vllm" | "llamaCpp" | undefined;

function managedServiceImage(source: VerifiedExportSource): ManagedServiceImage {
  if (!("serving" in source.inference)) return undefined;
  const { backend } = source.inference.serving;
  return backend === "vllm" || backend === "llamaCpp" ? backend : undefined;
}

type ResolvedReleaseImages = {
  readonly kind: "resolved";
  readonly release?: string;
  readonly images: ExportImageRefs;
};

function missingReleaseImage(
  release: string,
  adapter: V1Alpha1FabricHarnessKind,
  pins: V1ImagePins,
  service: ManagedServiceImage,
): ReleaseImageFailure | undefined {
  if (pins.agent.kind !== "pinned") {
    return { kind: "release-image", release, adapter, category: pins.agent.kind };
  }
  if (service === "vllm" && pins.vllm.kind !== "pinned") {
    return { kind: "release-vllm-image", release, category: pins.vllm.kind };
  }
  if (service === "llamaCpp" && pins.llamaCpp.kind !== "pinned") {
    return { kind: "release-llama-cpp-image", release, category: pins.llamaCpp.kind };
  }
  return undefined;
}

function selectedReleaseImages(
  release: string,
  pins: V1ImagePins,
  service: ManagedServiceImage,
): ResolvedReleaseImages {
  const agent = pins.agent.kind === "pinned" ? pins.agent : undefined;
  const serviceImages = selectedServiceImage(pins, service);
  return {
    kind: "resolved",
    release: agent || Object.keys(serviceImages).length > 0 ? release : undefined,
    images: {
      agentImageRef: agent?.reference,
      ollamaProxyImageRef: agent?.ollamaProxyReference,
      ...serviceImages,
    },
  };
}

/** The managed service's pinned image, under the identity field the document reads. */
function selectedServiceImage(
  pins: V1ImagePins,
  service: ManagedServiceImage,
): Pick<ExportImageRefs, "vllmImageRef" | "llamaCppImageRef"> {
  if (service === "vllm" && pins.vllm.kind === "pinned") {
    return { vllmImageRef: pins.vllm.reference };
  }
  if (service === "llamaCpp" && pins.llamaCpp.kind === "pinned") {
    return { llamaCppImageRef: pins.llamaCpp.reference };
  }
  return {};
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
  const pins = (await lookup?.(release, adapter)) ?? {
    agent: unavailable,
    vllm: unavailable,
    llamaCpp: unavailable,
  };
  const service = managedServiceImage(source);
  const failure =
    requestedRelease === undefined
      ? undefined
      : missingReleaseImage(release, adapter, pins, service);
  return failure ?? selectedReleaseImages(release, pins, service);
}

type SkillsExportStepResult =
  | Readonly<{ ok: true; skillsDir?: string; cleanupOnAbort?: () => void }>
  | Readonly<{ ok: false; failure: Extract<ConfigExportFailure, { kind: "skills-export" }> }>;

function resolveTargetSkillsDir(request: ConfigExportRequest): string | undefined {
  if (request.skillsDir !== undefined) return path.resolve(request.skillsDir);
  return request.target.kind === "file"
    ? defaultExportSkillsDir(request.target.outputPath)
    : undefined;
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
  });
  return exported.ok
    ? { ok: true, skillsDir: exported.skillsDir, cleanupOnAbort: exported.cleanupOnAbort }
    : {
        ok: false,
        failure: { kind: "skills-export", category: exported.category, detail: exported.detail },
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

/** Which release images the document carries, so the report lists only the missing ones. */
function exportImagePins(images: ExportImageRefs) {
  return {
    agentImage: images.agentImageRef !== undefined,
    ollamaProxyImage: images.ollamaProxyImageRef !== undefined,
    vllmImage: images.vllmImageRef !== undefined,
    llamaCppImage: images.llamaCppImageRef !== undefined,
  };
}

function renderExportPayload(
  request: ConfigExportRequest,
  source: VerifiedExportSource,
  image: ResolvedReleaseImages,
  dependencies: ConfigExportDependencies,
  skillsDir: string | undefined,
) {
  const documentUid = dependencies.createDocumentUid();
  // The YAML and the report read this one mapping of the channels.
  const messaging = exportMessaging(source);
  const config = buildExportConfig(
    source,
    { documentName: request.documentName, documentUid, ...image.images },
    messaging,
  );
  const rendered = renderCanonicalNemoClawConfig(config);
  const pins = exportImagePins(image.images);
  const omissions = exportOmissions(source, documentUid, messaging, pins, skillsDir);
  // Only documentDigest covers the report comments. specDigest covers the configuration.
  const yaml =
    renderExportReportHeader(omissions, config.spec.gateway.target.docker.port, image.release) +
    rendered.yaml;
  return { yaml, specDigest: rendered.specDigest, omissions };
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
  const image = await resolveV1ExportImages(
    observation.source,
    request.v1Release,
    release,
    dependencies.lookupV1ImagePins,
  );
  if (image.kind !== "resolved") return { ok: false, failure: image };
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
  if (output.kind === "output") {
    skillsStep.cleanupOnAbort?.();
    return { ok: false, failure: output };
  }
  return {
    ok: true,
    ...(observation.corporateCaOmitted ? { corporateCaOmitted: true } : {}),
    omissions: payload.omissions,
    completion: output,
  };
}

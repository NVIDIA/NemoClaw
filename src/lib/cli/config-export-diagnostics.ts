// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { ConfigExportFailure } from "../actions/config/export";
import type {
  YamlExportFailure,
  YamlExportFailureKind,
  YamlExportFileState,
} from "../adapters/fs/config-export-file";

function fileDiagnostic(category: YamlExportFailureKind, fileState: YamlExportFileState): string {
  switch (fileState.publication) {
    case "unknown":
      return fileState.stagingCleanup === "incomplete"
        ? "The export publication state and staging cleanup could not be confirmed."
        : "The export may have been written, but its publication state could not be confirmed.";
    case "not-published":
      if (fileState.stagingCleanup === "incomplete") {
        return "The export was not published, and its staging file could not be removed.";
      }
      return category === "output-conflict"
        ? "The output path already exists."
        : "The output path could not be published safely.";
    case "published":
      return publishedDiagnostic(fileState);
    default:
      fileState satisfies never;
      throw new Error("Unexpected export publication state");
  }
}

function publishedDiagnostic(
  fileState: Extract<YamlExportFileState, { publication: "published" }>,
): string {
  const concerns = [
    ...(fileState.durability === "unknown" ? ["filesystem durability"] : []),
    ...(fileState.location === "unknown" ? ["the final output location"] : []),
    ...(fileState.stagingCleanup === "incomplete" ? ["staging cleanup"] : []),
  ];
  return concerns.length > 0
    ? `The export was written, but ${concerns.join(", ")} could not be confirmed.`
    : "The export was written, but output finalization failed.";
}

function stagingDiagnostic(failure: YamlExportFailure): string {
  if (failure.fileState.stagingCleanup !== "incomplete") return "";
  const reference = failure.stagingReference;
  if (reference === null) {
    return " The staging identity is unavailable. Do not remove files by name alone.";
  }
  return (
    ` Staging file: ${reference.name}; device ${reference.fileDevice}, inode ${reference.fileInode}.` +
    ` Original output directory: device ${reference.directoryDevice}, inode ${reference.directoryInode}.` +
    " Locate that directory, which may have moved. Before manual removal, verify both identities and that the staging entry is a regular file." +
    " Do not remove the requested output file."
  );
}

function serviceImageFailure(
  service: string,
  failure: Extract<ConfigExportFailure, { kind: "release-vllm-image" | "release-llama-cpp-image" }>,
): string {
  const reason =
    failure.category === "asset-unavailable"
      ? "Could not read version-pins.json."
      : `version-pins.json has no suitable published ${service} image pin.`;
  return `Config export failed for the ${service} service on Agent Configs release ${JSON.stringify(failure.release)}. ${reason}`;
}

export function formatConfigExportFailure(failure: ConfigExportFailure): string {
  if (failure.kind === "observation") {
    const categories = [...new Set(failure.findings.map(({ category }) => category))];
    return [
      `Config export failed (${categories.join(", ")}).`,
      ...failure.findings.map(
        ({ field, category, diagnostic }) => `${field} (${category}): ${diagnostic}`,
      ),
    ].join("\n");
  }
  if (failure.kind === "release-image") {
    const reasons = {
      "asset-unavailable": "Could not read version-pins.json.",
      "no-suitable-pin": "version-pins.json has no suitable published image pin for this adapter.",
    };
    return `Config export failed for Agent Configs release ${JSON.stringify(failure.release)} and adapter ${failure.adapter}. ${reasons[failure.category]}`;
  }
  if (failure.kind === "release-vllm-image") return serviceImageFailure("vLLM", failure);
  if (failure.kind === "release-llama-cpp-image") return serviceImageFailure("llama.cpp", failure);
  if (failure.kind === "release-version") {
    return `Config export failed for Agent Configs release ${JSON.stringify(failure.release)}. Export requires Agent Configs release ${failure.minimumRelease} or newer.`;
  }
  if (failure.kind === "skills-export") {
    const detail = failure.detail ?? "Exporting sandbox skills failed.";
    return `Config export failed (${failure.category}): ${detail}`;
  }
  const diagnostic =
    failure.target === "stdout"
      ? "The export could not be written to stdout."
      : fileDiagnostic(failure.category, failure.fileState) + stagingDiagnostic(failure);
  return `Config export failed (${failure.category}): ${diagnostic}`;
}

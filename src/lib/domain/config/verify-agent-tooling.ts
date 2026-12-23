// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { ExportFinding, QualifiedExportSnapshot } from "./export-evidence";
import type {
  ObservedExportAgentTooling,
  VerifiedExportAgentTooling,
} from "./export-tooling-evidence";

function hasNonEmptySkills(skills: VerifiedExportAgentTooling["skills"]): boolean {
  return (
    skills.enabledSkills.length > 0 ||
    skills.configuredFolders.length > 0 ||
    skills.unresolvedDirectories.length > 0 ||
    skills.disabledSkills.length > 0 ||
    skills.bundled !== undefined ||
    skills.unsupportedBundledReason !== undefined
  );
}

export interface AgentToolingVerification {
  readonly verified?: VerifiedExportAgentTooling;
  readonly findings: readonly ExportFinding[];
}

function projectObservedSkills(
  skills: ObservedExportAgentTooling["skills"],
): VerifiedExportAgentTooling["skills"] {
  return {
    enabledSkills: skills.enabledSkills
      .map((entry) => ({
        name: entry.name,
        path: entry.path,
        files: [...entry.files].sort(),
      }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    configuredFolders: [...new Set(skills.configuredFolders)].sort(),
    unresolvedDirectories: [...skills.unresolvedDirectories].sort((a, b) =>
      `${a.field}:${a.path}`.localeCompare(`${b.field}:${b.path}`),
    ),
    disabledSkills: [...skills.disabledSkills].sort((a, b) =>
      `${a.field}:${a.name}`.localeCompare(`${b.field}:${b.name}`),
    ),
    ...(skills.bundled
      ? {
          bundled: {
            ...(skills.bundled.enabled !== undefined ? { enabled: skills.bundled.enabled } : {}),
            ...(skills.bundled.include ? { include: [...skills.bundled.include].sort() } : {}),
            ...(skills.bundled.exclude ? { exclude: [...skills.bundled.exclude].sort() } : {}),
          },
        }
      : {}),
    ...(skills.unsupportedBundledReason
      ? { unsupportedBundledReason: skills.unsupportedBundledReason }
      : {}),
  };
}

export function verifyAgentTooling(snapshot: QualifiedExportSnapshot): AgentToolingVerification {
  const observed = snapshot.agentTooling;
  if (!observed) return { findings: [] };
  const candidate: VerifiedExportAgentTooling = {
    skills: projectObservedSkills(observed.skills),
  };
  return {
    findings: [],
    ...(hasNonEmptySkills(candidate.skills) ? { verified: candidate } : {}),
  };
}

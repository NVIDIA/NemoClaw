// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { ExportFinding, QualifiedExportSnapshot } from "./export-evidence";
import type {
  ObservedExportAgentTooling,
  VerifiedExportAgentTooling,
} from "./export-tooling-evidence";

const SAFE_EXPORT_SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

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

function hasDuplicateValidSkillName(
  skills: ObservedExportAgentTooling["skills"]["enabledSkills"],
): boolean {
  const seenNames = new Set<string>();
  for (const entry of skills) {
    if (!SAFE_EXPORT_SKILL_NAME_RE.test(entry.name)) continue;
    if (seenNames.has(entry.name)) return true;
    seenNames.add(entry.name);
  }
  return false;
}

function validateEnabledSkills(
  skills: ObservedExportAgentTooling["skills"]["enabledSkills"],
): ExportFinding[] {
  const findings: ExportFinding[] = [];
  if (skills.some((entry) => !SAFE_EXPORT_SKILL_NAME_RE.test(entry.name))) {
    findings.push({
      field: "spec.sandboxes[].agent.skills",
      category: "unsupported",
      diagnostic:
        "Enabled skill names must be single safe directory identifiers (letters, digits, '.', '_', or '-') to export into a shared skills folder.",
    });
  }
  if (hasDuplicateValidSkillName(skills)) {
    findings.push({
      field: "spec.sandboxes[].agent.skills",
      category: "ambiguous",
      diagnostic:
        "Multiple enabled skills share the same name; rename or disable duplicates before exporting.",
    });
  }
  return findings;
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
      .sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path)),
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
  if (snapshot.registry?.agent === "langchain-deepagents-code") {
    return { findings: [] };
  }
  const observed = snapshot.agentTooling;
  if (!observed) return { findings: [] };
  const findings = validateEnabledSkills(observed.skills.enabledSkills);
  if (findings.length > 0) return { findings };
  const candidate: VerifiedExportAgentTooling = {
    skills: projectObservedSkills(observed.skills),
  };
  return {
    findings: [],
    ...(hasNonEmptySkills(candidate.skills) ? { verified: candidate } : {}),
  };
}

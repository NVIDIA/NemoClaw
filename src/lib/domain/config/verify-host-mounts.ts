// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import path from "node:path";

import { hasUnsafeHostMountTerminalText } from "../../state/registry/host-mount";
import type { VerifiedExportHostMount } from "./export-evidence";

const SANDBOX_MOUNT_PREFIX = "/sandbox/";

function hasValidPaths(source: string, target: string): boolean {
  if (hasUnsafeHostMountTerminalText(source) || hasUnsafeHostMountTerminalText(target)) {
    return false;
  }
  return (
    path.posix.isAbsolute(source) &&
    path.posix.normalize(target) === target &&
    target.startsWith(SANDBOX_MOUNT_PREFIX)
  );
}

function verifiedHostMount(candidate: unknown): VerifiedExportHostMount | null {
  if (typeof candidate !== "object" || candidate === null) return null;
  const { source, target, readOnly } = candidate as Record<string, unknown>;
  if (typeof source !== "string" || typeof target !== "string" || readOnly !== true) return null;
  return hasValidPaths(source, target) ? { source, target, readOnly: true } : null;
}

/**
 * Check retained read-only host mounts again, without reading the host, because the registry is
 * user-editable and the export report repeats both paths. Applies the onboarding rules that need no
 * filesystem access. Returns `null` when the retained declarations are invalid.
 */
export function verifiedHostMounts(value: unknown): readonly VerifiedExportHostMount[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const mounts: VerifiedExportHostMount[] = [];
  for (const candidate of value) {
    const mount = verifiedHostMount(candidate);
    if (mount === null) return null;
    mounts.push(mount);
  }
  const unique = (key: "source" | "target") => new Set(mounts.map((mount) => mount[key])).size;
  return unique("source") === mounts.length && unique("target") === mounts.length ? mounts : null;
}

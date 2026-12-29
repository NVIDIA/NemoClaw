// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";

import type { SandboxHostMount } from "./types";

const SANDBOX_MOUNT_PREFIX = "/sandbox/";
const UNSAFE_TERMINAL_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export function hasUnsafeHostMountTerminalText(value: string): boolean {
  return UNSAFE_TERMINAL_TEXT.test(value);
}

function isAbsoluteHostMountSource(source: string): boolean {
  return path.isAbsolute(source);
}

function isNormalizedSandboxMountTarget(target: string): boolean {
  // `/sandbox/` normalizes to itself, so require a directory below the sandbox root.
  return (
    path.posix.normalize(target) === target &&
    target.startsWith(SANDBOX_MOUNT_PREFIX) &&
    target !== SANDBOX_MOUNT_PREFIX
  );
}

function failHostMount(value: string, detail: string, cause?: unknown): never {
  throw new Error(
    `Invalid --host-mount '${value}': ${detail}`,
    cause === undefined ? undefined : { cause },
  );
}

function failUnreadableHostMountSource(value: string, source: string, error: unknown): never {
  failHostMount(
    value,
    `host directory is not usable: ${source}. ${error instanceof Error ? error.message : String(error)}`,
    error,
  );
}

function assertNoSymlinkComponents(source: string, original: string): void {
  const parsed = path.parse(source);
  let current = parsed.root;
  for (const segment of source.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      failUnreadableHostMountSource(original, source, error);
    }
    if (stat.isSymbolicLink()) {
      failHostMount(original, `host path must not contain symlinks: ${current}`);
    }
  }
}

export function parseReadOnlyHostMount(value: string): SandboxHostMount {
  if (hasUnsafeHostMountTerminalText(value)) {
    throw new Error("Invalid --host-mount: paths must not contain terminal control characters");
  }
  const separator = value.lastIndexOf(":/sandbox/");
  if (separator <= 0) {
    failHostMount(value, "expected HOST_DIRECTORY:/sandbox/DIRECTORY");
  }
  const requestedSource = value.slice(0, separator);
  const requestedTarget = value.slice(separator + 1);
  if (!isAbsoluteHostMountSource(requestedSource)) {
    failHostMount(value, "host directory must be an absolute path");
  }
  const source = path.resolve(requestedSource);
  assertNoSymlinkComponents(source, value);
  let sourceStat: fs.BigIntStats;
  try {
    sourceStat = fs.statSync(source, { bigint: true });
  } catch (error) {
    failUnreadableHostMountSource(value, source, error);
  }
  if (!sourceStat.isDirectory()) {
    failHostMount(value, `host path must be a directory: ${source}`);
  }

  if (!isNormalizedSandboxMountTarget(requestedTarget)) {
    failHostMount(value, "sandbox directory must be a normalized absolute path below /sandbox");
  }
  return {
    source,
    target: requestedTarget,
    readOnly: true,
    sourceIdentity: { device: sourceStat.dev.toString(), inode: sourceStat.ino.toString() },
  };
}

export function parseReadOnlyHostMounts(values: readonly string[]): SandboxHostMount[] {
  const mounts = values.map(parseReadOnlyHostMount);
  const sources = new Set<string>();
  const targets = new Set<string>();
  for (const mount of mounts) {
    if (sources.has(mount.source)) {
      throw new Error(`Duplicate --host-mount host directory: ${mount.source}`);
    }
    if (targets.has(mount.target)) {
      throw new Error(`Duplicate --host-mount sandbox directory: ${mount.target}`);
    }
    sources.add(mount.source);
    targets.add(mount.target);
  }
  return mounts;
}

/** Validate user-editable durable state again before it can drive a sandbox. */
export function normalizePersistedSandboxHostMounts(value: unknown): SandboxHostMount[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error("Persisted host mount state must be an array; repair the local state first.");
  }
  const declarations = value.map((candidate) => {
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      typeof (candidate as Record<string, unknown>).source !== "string" ||
      typeof (candidate as Record<string, unknown>).target !== "string" ||
      (candidate as Record<string, unknown>).readOnly !== true
    ) {
      throw new Error(
        "Persisted state contains an invalid read-only host mount; repair the local state first.",
      );
    }
    const mount = candidate as unknown as SandboxHostMount;
    return `${mount.source}:${mount.target}`;
  });
  try {
    return parseReadOnlyHostMounts(declarations);
  } catch (error) {
    throw new Error(
      `Persisted state contains an invalid read-only host mount; repair the local state first. ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/** A read-only host mount declaration without the source identity that onboarding captures. */
export type ReadOnlyHostMountDeclaration = Pick<SandboxHostMount, "source" | "target" | "readOnly">;

function retainedHostMountDeclaration(candidate: unknown): ReadOnlyHostMountDeclaration | null {
  if (typeof candidate !== "object" || candidate === null) return null;
  const { source, target, readOnly } = candidate as Record<string, unknown>;
  if (typeof source !== "string" || typeof target !== "string" || readOnly !== true) return null;
  if (hasUnsafeHostMountTerminalText(source) || hasUnsafeHostMountTerminalText(target)) return null;
  // Onboarding stores the resolved host directory, so any other spelling was edited by hand.
  const stored = isAbsoluteHostMountSource(source) && path.resolve(source) === source;
  return stored && isNormalizedSandboxMountTarget(target) ? { source, target, readOnly } : null;
}

/**
 * Check retained read-only host mounts with onboarding's declaration rules, without reading the
 * host, for readers that must not touch host state, such as config export. The host directory
 * must be in the resolved form that onboarding stores. Host existence, symbolic links, and source
 * identity stay with onboarding. Returns `null` when any declaration is invalid.
 */
export function retainedReadOnlyHostMountDeclarations(
  value: unknown,
): ReadOnlyHostMountDeclaration[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const mounts: ReadOnlyHostMountDeclaration[] = [];
  for (const candidate of value) {
    const mount = retainedHostMountDeclaration(candidate);
    if (mount === null) return null;
    mounts.push(mount);
  }
  const unique = (key: "source" | "target") => new Set(mounts.map((mount) => mount[key])).size;
  return unique("source") === mounts.length && unique("target") === mounts.length ? mounts : null;
}

function canonicalHostMounts(mounts: readonly SandboxHostMount[]): string {
  return JSON.stringify(
    mounts
      .map(({ source, target }) => ({ source, target, readOnly: true as const }))
      .sort((left, right) => {
        const leftKey = `${left.source}\0${left.target}`;
        const rightKey = `${right.source}\0${right.target}`;
        return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
      }),
  );
}

/** Revalidate both declarations before deciding whether a live sandbox can be reused. */
export function persistedSandboxHostMountsEqual(left: unknown, right: unknown): boolean {
  return (
    canonicalHostMounts(normalizePersistedSandboxHostMounts(left)) ===
    canonicalHostMounts(normalizePersistedSandboxHostMounts(right))
  );
}

/** Revalidate path safety and the captured inode immediately before sandbox creation. */
export function verifyReadOnlyHostMountSources(
  mounts: readonly SandboxHostMount[] | undefined,
): void {
  for (const mount of mounts ?? []) {
    const expected = mount.sourceIdentity;
    if (!expected) {
      throw new Error(
        `Read-only host mount source identity is missing for ${mount.source}; validate the mount again.`,
      );
    }
    let current: SandboxHostMount;
    try {
      [current] = normalizePersistedSandboxHostMounts([mount]);
    } catch (error) {
      throw new Error(`Read-only host mount source changed after validation: ${mount.source}`, {
        cause: error,
      });
    }
    if (
      current.sourceIdentity?.device !== expected.device ||
      current.sourceIdentity.inode !== expected.inode
    ) {
      throw new Error(`Read-only host mount source changed after validation: ${mount.source}`);
    }
  }
}

export function cloneSandboxHostMounts(
  mounts: readonly SandboxHostMount[] | undefined,
): SandboxHostMount[] {
  return (mounts ?? []).map(({ source, target, sourceIdentity }) => ({
    source,
    target,
    readOnly: true,
    ...(sourceIdentity ? { sourceIdentity: { ...sourceIdentity } } : {}),
  }));
}

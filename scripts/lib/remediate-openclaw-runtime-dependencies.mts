#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createRequire } from "node:module";
import { existsSync, lstatSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { patchBundledNpmPromzard } from "./patch-bundled-npm-promzard.mts";
import { patchBundledNpmTar } from "../patch-bundled-npm-tar.mts";
import { patchNpmArchiveIngress } from "./patch-npm-archive-ingress.mts";
import {
  MANAGED_TAR_INTEGRITY,
  MANAGED_TAR_TARBALL,
  MANAGED_TAR_VERSION,
  verifyManagedTar8Package,
} from "./managed-tar8.mts";
import {
  readJsonObject,
  rewriteRegularFile,
  rejectUnsafePackageTree,
  requireRealDirectory,
} from "./bundled-npm-package.mts";
import {
  FIXED_UNDICI_INTEGRITY,
  FIXED_UNDICI_TARBALL,
  FIXED_UNDICI_VERSION,
  patchBundledNpmUndiciFromRegistry,
} from "./patch-bundled-npm-undici.mts";

import {
  patchOpenClaw105PluginDependencies,
  PLUGIN_SECURITY_REPLACEMENTS,
} from "./openclaw-npm-remediation.mts";

type LockEntry = Record<string, unknown>;

function writeUnchangedJsonObject(filename: string, expected: string, updated: object): void {
  rewriteRegularFile(filename, "OpenClaw remediation metadata", (original) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(original);
    } catch {
      throw new Error("OpenClaw remediation metadata changed before writing");
    }
    if (JSON.stringify(parsed) !== expected)
      throw new Error("OpenClaw remediation metadata changed before writing");
    return `${JSON.stringify(updated, null, 2)}\n`;
  });
}

export { patchOpenClawManagedPluginOverrides } from "./patch-openclaw-dependency-overrides.mts";
import { patchOpenClawManagedPluginOverrides } from "./patch-openclaw-dependency-overrides.mts";

function remediatePluginDependencies(
  root: string,
  packages: Record<string, LockEntry>,
  updateLock: boolean,
): void {
  for (const name of ["discord", "googlechat", "slack", "whatsapp"]) {
    const location = `node_modules/@openclaw/${name}`;
    if (packages[location]?.version !== "2026.10.5") continue;
    const dependencies: Record<string, keyof typeof PLUGIN_SECURITY_REPLACEMENTS> =
      name === "whatsapp"
        ? { [`${location}/node_modules/baileys/node_modules/ws`]: "ws" }
        : { [`${location}/node_modules/zod`]: "zod" };
    if (name === "discord") dependencies[`${location}/node_modules/ws`] = "ws";
    if (name !== "googlechat" && name !== "whatsapp")
      dependencies[`${location}/node_modules/undici`] = "undici";
    if (name === "discord")
      dependencies[`${location}/node_modules/@discord/embedded-app-sdk/node_modules/zod`] = "zod";
    if (name === "slack") {
      const body = `${location}/node_modules/@slack/bolt/node_modules/body-parser`;
      dependencies[body] = "body-parser";
      dependencies[`${body}/node_modules/content-type`] = "content-type";
      dependencies[`${body}/node_modules/qs`] = "qs";
    }
    if (!updateLock) {
      for (const [dependency, key] of Object.entries(dependencies)) {
        const identity = PLUGIN_SECURITY_REPLACEMENTS[key];
        if (
          packages[dependency]?.version !== identity.version ||
          packages[dependency]?.integrity !== identity.integrity
        ) {
          throw new Error(`Plugin security remediation lock identity has drifted: ${dependency}`);
        }
      }
    }
    patchOpenClaw105PluginDependencies(join(root, location), root);
    if (updateLock) {
      packages[location].dependencies = readJsonObject(
        join(root, location, "package.json"),
        "Remediated plugin",
      ).dependencies;
      for (const [dependency, key] of Object.entries(dependencies)) {
        const identity = PLUGIN_SECURITY_REPLACEMENTS[key];
        const installed = readJsonObject(
          join(root, dependency, "package.json"),
          "Remediated plugin dependency",
        );
        const entry: LockEntry = {
          version: identity.version,
          resolved: identity.tarball,
          integrity: identity.integrity,
          license: installed.license,
        };
        for (const field of [
          "dependencies",
          "optionalDependencies",
          "peerDependencies",
          "peerDependenciesMeta",
          "engines",
          "bin",
        ]) {
          if (installed[field] !== undefined) entry[field] = installed[field];
        }
        packages[dependency] = entry;
      }
      if (name === "discord") {
        const sdk = packages[`${location}/node_modules/@discord/embedded-app-sdk`];
        sdk.dependencies = readJsonObject(
          join(root, location, "node_modules/@discord/embedded-app-sdk/package.json"),
          "Discord SDK",
        ).dependencies;
      }
    }
  }
}

function verifyMigrationHttpClient(root: string): void {
  const requireFromConsumer = createRequire(join(root, "node_modules", "openclaw", "package.json"));
  const resolved = requireFromConsumer.resolve("undici/package.json");
  if (resolved !== join(root, "node_modules", "undici", "package.json")) {
    throw new Error("OpenClaw migration did not resolve the reviewed HTTP client");
  }
  const installed = readJsonObject(resolved, "OpenClaw migration HTTP client");
  if (installed.name !== "undici" || installed.version !== "8.12.3") {
    throw new Error("OpenClaw migration HTTP client identity mismatch");
  }
}

function removeMigrationHttpClientBackup(backup: string): void {
  requireRealDirectory(dirname(backup), "OpenClaw bundled dependency directory");
  requireRealDirectory(backup, "OpenClaw migration HTTP client backup");
  const manifest = readJsonObject(join(backup, "package.json"), "OpenClaw HTTP client backup");
  if (manifest.name !== "undici" || manifest.version !== "8.10.2") {
    throw new Error(`OpenClaw HTTP client backup identity has drifted: ${backup}`);
  }
  rejectUnsafePackageTree(backup, "OpenClaw migration HTTP client backup");
  try {
    rmSync(backup, { recursive: true });
  } catch (error) {
    throw new Error(`OpenClaw HTTP client backup cleanup failed; retained at ${backup}`, {
      cause: error,
    });
  }
}

/** Apply the reviewed runtime recipe before checking the final installed lock. */
export function remediateOpenClawRuntimeDependencies(
  directory: string,
  options: Readonly<{ updateLock?: boolean }> = {},
): void {
  const root = requireRealDirectory(directory, "OpenClaw runtime root");
  requireRealDirectory(join(root, "node_modules"), "OpenClaw runtime node_modules");
  const lockfile = join(root, "package-lock.json");
  const lock = readJsonObject(lockfile, "OpenClaw runtime lock");
  const originalLock = JSON.stringify(lock);
  if (!lock.packages || typeof lock.packages !== "object" || Array.isArray(lock.packages)) {
    throw new Error("OpenClaw runtime lock has no packages map");
  }
  const packages = lock.packages as Record<string, LockEntry>;
  const npm = packages["node_modules/npm"];
  const npmUndiciLocation = "node_modules/npm/node_modules/undici";
  const npmUndici = packages[npmUndiciLocation];
  if (npm !== undefined) {
    if (
      npm.version !== "12.2.1" ||
      !npmUndici ||
      (npmUndici.version !== FIXED_UNDICI_VERSION &&
        !(options.updateLock && npmUndici.version === "6.29.0"))
    ) {
      throw new Error("OpenClaw runtime npm remediation lock identity has drifted");
    }
    patchBundledNpmPromzard(join(root, "node_modules", "npm"));
    patchBundledNpmUndiciFromRegistry(join(root, "node_modules", "npm"));
    if (options.updateLock) {
      npmUndici.version = FIXED_UNDICI_VERSION;
      npmUndici.resolved = FIXED_UNDICI_TARBALL;
      npmUndici.integrity = FIXED_UNDICI_INTEGRITY;
      delete npmUndici.inBundle;
    }
    if (packages["node_modules/tar"]?.version === MANAGED_TAR_VERSION) {
      const location = "node_modules/npm/node_modules/tar";
      const installed = packages[location];
      if (
        !installed ||
        (installed.version !== MANAGED_TAR_VERSION &&
          !(options.updateLock && installed.version === "7.5.22"))
      )
        throw new Error("OpenClaw private npm tar lock identity has drifted");
      const npmRoot = join(root, "node_modules/npm");
      // The image calls this after its offline npm ci; reuse that verified input.
      const replacementRoot = requireRealDirectory(
        join(root, "node_modules/tar"),
        "OpenClaw managed tar root",
      );
      verifyManagedTar8Package(replacementRoot);
      patchBundledNpmTar({ npmRoot, replacementRoot, managed: true });
      patchNpmArchiveIngress(npmRoot);
      if (options.updateLock) {
        packages[location] = {
          version: MANAGED_TAR_VERSION,
          resolved: MANAGED_TAR_TARBALL,
          integrity: MANAGED_TAR_INTEGRITY,
          license: "BlueOak-1.0.0",
          engines: { node: ">=22" },
        };
        npm.bundleDependencies = readJsonObject(
          join(npmRoot, "package.json"),
          "Managed npm",
        ).bundleDependencies;
        for (const name of ["@isaacs/fs-minipass", "chownr", "yallist"]) {
          const orphan = `${"node_modules/npm/node_modules/"}${name}`;
          for (const [location, entry] of Object.entries(packages)) {
            if (
              !location.startsWith("node_modules/npm/") ||
              location === orphan ||
              !Object.hasOwn((entry.dependencies ?? {}) as object, name)
            )
              continue;
            const resolved = createRequire(join(root, location, "package.json")).resolve(
              `${name}/package.json`,
            );
            if (dirname(resolved) === join(root, orphan))
              throw new Error(`Removed tar dependency is still referenced: ${name}`);
          }
          delete packages[orphan];
          rmSync(join(npmRoot, "node_modules", name), { recursive: true, force: true });
        }
        npm.dependencies = readJsonObject(
          join(npmRoot, "package.json"),
          "Managed npm",
        ).dependencies;
      }
    }
  }

  const legacyUndiciLocation = "node_modules/openclaw/node_modules/undici";
  if (packages["node_modules/openclaw"]?.version === "2026.9.7") {
    const replacement = packages["node_modules/undici"];
    if (replacement?.version !== "8.12.3") {
      throw new Error("OpenClaw migration runtime requires reviewed undici@8.12.3");
    }
    const legacy = packages[legacyUndiciLocation];
    if (legacy !== undefined && !(options.updateLock && legacy.version === "8.10.2")) {
      throw new Error("OpenClaw migration runtime retains an unremediated bundled HTTP client");
    }
    const destination = join(root, legacyUndiciLocation);
    requireRealDirectory(join(root, "node_modules", "openclaw"), "OpenClaw migration package");
    requireRealDirectory(join(root, "node_modules", "undici"), "OpenClaw replacement HTTP client");
    const consumer = join(root, "node_modules", "openclaw", "package.json");
    const owner = readJsonObject(consumer, "OpenClaw migration package");
    if (owner.name !== "openclaw" || owner.version !== "2026.9.7") {
      throw new Error("OpenClaw migration package identity has drifted");
    }
    const backup = join(dirname(destination), ".undici-security-remediation-backup");
    if (existsSync(destination) || lstatSync(destination, { throwIfNoEntry: false })) {
      requireRealDirectory(destination, "OpenClaw bundled undici");
      const bundled = readJsonObject(join(destination, "package.json"), "OpenClaw bundled undici");
      if (bundled.name !== "undici" || bundled.version !== "8.10.2") {
        throw new Error("OpenClaw migration bundled undici identity has drifted");
      }
      rejectUnsafePackageTree(destination, "OpenClaw migration bundled HTTP client");
      if (lstatSync(backup, { throwIfNoEntry: false })) {
        throw new Error(`OpenClaw migration undici recovery directory already exists: ${backup}`);
      }
      renameSync(destination, backup);
      try {
        verifyMigrationHttpClient(root);
      } catch (error) {
        try {
          renameSync(backup, destination);
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            `OpenClaw HTTP client recovery retained at ${backup}`,
          );
        }
        throw error;
      }
      removeMigrationHttpClientBackup(backup);
    } else {
      verifyMigrationHttpClient(root);
      if (lstatSync(backup, { throwIfNoEntry: false })) removeMigrationHttpClientBackup(backup);
    }
    if (options.updateLock) delete packages[legacyUndiciLocation];
  }
  if (packages["node_modules/openclaw"])
    patchOpenClawManagedPluginOverrides(join(root, "node_modules/openclaw"));
  if (packages["node_modules/openclaw"]?.version === "2026.10.5") {
    const ownerFile = join(root, "node_modules/openclaw/package.json");
    const owner = readJsonObject(ownerFile, "OpenClaw runtime owner");
    const originalOwner = JSON.stringify(owner);
    const dependencies = owner.dependencies as Record<string, unknown>;
    if (dependencies?.undici !== "8.11.2" && dependencies?.undici !== "8.12.3")
      throw new Error("OpenClaw HTTP dependency declaration has drifted");
    dependencies.undici = "8.12.3";
    if (dependencies.npm !== "12.2.0" && dependencies.npm !== "12.2.1")
      throw new Error("OpenClaw npm dependency declaration has drifted");
    dependencies.npm = "12.2.1";
    writeUnchangedJsonObject(ownerFile, originalOwner, owner);
    if (options.updateLock) packages["node_modules/openclaw"].dependencies = dependencies;
  }
  if (
    packages["node_modules/tar"]?.version === MANAGED_TAR_VERSION &&
    packages["node_modules/openclaw"]
  ) {
    const ownerFile = join(root, "node_modules/openclaw/package.json");
    const owner = readJsonObject(ownerFile, "OpenClaw tar migration owner");
    const originalOwner = JSON.stringify(owner);
    const dependencies = owner.dependencies as Record<string, unknown>;
    if (dependencies?.tar !== "7.5.22" && dependencies?.tar !== MANAGED_TAR_VERSION)
      throw new Error("OpenClaw tar dependency declaration has drifted");
    dependencies.tar = MANAGED_TAR_VERSION;
    writeUnchangedJsonObject(ownerFile, originalOwner, owner);
    if (options.updateLock) packages["node_modules/openclaw"].dependencies = dependencies;
  }
  remediatePluginDependencies(root, packages, options.updateLock === true);
  if (options.updateLock) writeUnchangedJsonObject(lockfile, originalLock, lock);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--prefix" || !args[1]) {
    throw new Error("Expected --prefix <installed OpenClaw runtime directory>");
  }
  remediateOpenClawRuntimeDependencies(args[1]);
}

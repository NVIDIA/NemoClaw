#!/usr/bin/env node

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  cpSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  jsonObject as record,
  readJsonObject as readJson,
  rejectUnsafePackageTree,
  requireRealDirectory as realDirectory,
} from "./lib/bundled-npm-package.mts";
import {
  MANAGED_TAR_INTEGRITY,
  MANAGED_TAR_TARBALL,
  MANAGED_TAR_VERSION,
  verifyManagedTar8Package,
} from "./lib/managed-tar8.mts";

export const FIXED_TAR_VERSION = "7.5.21";
export const FIXED_TAR_INTEGRITY =
  "sha512-XdhtCvlMywwxpCW8YEq3lOXBJpUPTR2OHHcwLPO3HwsJqOHa2Ok/oJ7ruGzp+JrKoRPVCzJwAdEjqLW/vNRPHA==";
export const FIXED_TAR_TARBALL = "https://registry.npmjs.org/tar/-/tar-7.5.21.tgz";
export const MINIMUM_SAFE_TAR_VERSION = "7.5.21";
export const BUNDLED_NPM_TAR_COMMAND_TIMEOUT_MS = 15 * 60_000;

function replacementIdentity(managed: boolean) {
  return managed
    ? {
        version: MANAGED_TAR_VERSION,
        integrity: MANAGED_TAR_INTEGRITY,
        tarball: MANAGED_TAR_TARBALL,
      }
    : { version: FIXED_TAR_VERSION, integrity: FIXED_TAR_INTEGRITY, tarball: FIXED_TAR_TARBALL };
}

/**
 * Source boundary for this private npm-tree remediation. The pinned upstream
 * Node images below bundle npm releases whose private tar copies are below the
 * safe floor, so changing NemoClaw's application lockfiles cannot fix them.
 * Remove this patch only after every pinned base changes and an unpatched build
 * from each replacement reports no tar copy below MINIMUM_SAFE_TAR_VERSION.
 * The Dockerfile contract test forces that review whenever either pin changes.
 */
export const NODE_BASES_REQUIRING_BUNDLED_NPM_TAR_PATCH = [
  "node:24.22.1-trixie-slim@sha256:43b9ba1142b8dcf33fa8f922ca1be85714adc444e0586c7cf7726daaeabc1bea",
] as const;

function parseVersion(version: unknown, label: string): readonly [number, number, number] {
  if (typeof version !== "string") throw new Error(`${label} must be an exact semver version`);
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.exec(version);
  if (!match) throw new Error(`${label} must be an exact semver version: ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function versionAtLeast(version: unknown, minimum: string, label: string): boolean {
  const observed = parseVersion(version, label);
  const required = parseVersion(minimum, "minimum tar version");
  for (let index = 0; index < observed.length; index += 1) {
    if (observed[index] !== required[index]) return observed[index]! > required[index]!;
  }
  return true;
}

export type BundledNpmTarState = Readonly<{
  npmVersion: string;
  state: "affected" | "fixed";
  tarVersion: string;
}>;

export function inspectBundledNpmTar(npmRoot: string, managed = false): BundledNpmTarState {
  const root = realDirectory(npmRoot, "npm package root");
  const manifest = readJson(join(root, "package.json"), "npm package manifest");
  const npmVersion = typeof manifest.version === "string" ? manifest.version : "";
  const [npmMajor] = parseVersion(npmVersion, "npm version");
  const dependencies = record(manifest.dependencies, "npm package dependencies");
  const tarRange = dependencies.tar;
  const bundleDependencies = manifest.bundleDependencies;
  if (
    manifest.name !== "npm" ||
    (npmMajor !== 10 && npmMajor !== 11 && npmMajor !== 12) ||
    typeof tarRange !== "string" ||
    (!/^\^7\.5\.(0|[1-9]\d*)$/u.test(tarRange) && tarRange !== MANAGED_TAR_VERSION) ||
    !Array.isArray(bundleDependencies) ||
    bundleDependencies.filter((dependency) => dependency === "tar").length !== 1
  ) {
    throw new Error(
      `npm package identity or bundled tar layout has drifted: ${JSON.stringify({ npmVersion, tarRange })}`,
    );
  }
  if (managed && !["12.0.2", "12.2.1"].includes(npmVersion))
    throw new Error("Unreviewed npm version for the tar 8 migration");

  const installedTar = readJson(
    join(root, "node_modules", "tar", "package.json"),
    "npm bundled tar manifest",
  );
  if (installedTar.name !== "tar") throw new Error("npm bundled tar package identity has drifted");
  const tarVersion = typeof installedTar.version === "string" ? installedTar.version : "";
  parseVersion(tarVersion, "npm bundled tar version");
  if (managed && tarVersion === MANAGED_TAR_VERSION) {
    const installedRoot = realDirectory(join(root, "node_modules", "tar"), "npm bundled tar root");
    rejectUnsafePackageTree(installedRoot, "npm bundled tar package");
    verifyManagedTar8Package(installedRoot);
  }
  return {
    npmVersion,
    state: (
      managed
        ? tarVersion === MANAGED_TAR_VERSION
        : versionAtLeast(tarVersion, MINIMUM_SAFE_TAR_VERSION, "npm bundled tar version")
    )
      ? "fixed"
      : "affected",
    tarVersion,
  };
}

export function verifyBundledNpmTar(npmRoot: string, managed = false): BundledNpmTarState {
  const inspected = inspectBundledNpmTar(npmRoot, managed);
  if (inspected.state !== "fixed") {
    throw new Error(
      `npm@${inspected.npmVersion} bundles affected tar@${inspected.tarVersion}; expected >=${managed ? MANAGED_TAR_VERSION : MINIMUM_SAFE_TAR_VERSION}`,
    );
  }
  return inspected;
}

export function patchBundledNpmTar(options: {
  npmRoot: string;
  replacementRoot: string;
  managed?: boolean;
}): BundledNpmTarState {
  const identity = replacementIdentity(options.managed === true);
  const npmRoot = realDirectory(options.npmRoot, "npm package root");
  const replacementRoot = realDirectory(options.replacementRoot, "replacement tar root");
  rejectUnsafePackageTree(replacementRoot, "replacement tar package");
  const replacement = readJson(join(replacementRoot, "package.json"), "replacement tar manifest");
  if (replacement.name !== "tar" || replacement.version !== identity.version) {
    throw new Error(`replacement package must be tar@${identity.version}`);
  }

  const current = inspectBundledNpmTar(npmRoot, options.managed);
  const livePath = join(npmRoot, "node_modules", "tar");
  if (current.state === "fixed") {
    chmodSync(realDirectory(livePath, "npm bundled tar root"), 0o755);
    return current;
  }
  const transactionId = `${process.pid}-${randomBytes(8).toString("hex")}`;
  const stagingRoot = mkdtempSync(join(dirname(livePath), ".tar.nemoclaw-stage-"));
  const stagedPath = join(stagingRoot, "replacement");
  const backupPath = `${livePath}.nemoclaw-backup-${transactionId}`;
  let rollbackRequired = false;
  try {
    cpSync(replacementRoot, stagedPath, { dereference: false, recursive: true });
    // The transaction stays private; its installed package must be readable by the sandbox.
    chmodSync(stagedPath, 0o755);
    cpSync(livePath, backupPath, {
      dereference: false,
      errorOnExist: true,
      force: false,
      preserveTimestamps: true,
      recursive: true,
    });
    rollbackRequired = true;
    rmSync(livePath, { recursive: true });
    renameSync(stagedPath, livePath);
    const fixed = verifyBundledNpmTar(npmRoot, options.managed);
    if (fixed.tarVersion !== identity.version) {
      throw new Error(`npm bundled tar replacement did not reach tar@${identity.version}`);
    }
    rollbackRequired = false;
    rmSync(backupPath, { force: true, recursive: true });
    return fixed;
  } catch (error) {
    if (rollbackRequired) {
      rmSync(livePath, { force: true, recursive: true });
      renameSync(backupPath, livePath);
    }
    throw error;
  } finally {
    rmSync(stagingRoot, { force: true, recursive: true });
  }
}

export type BundledNpmTarCommandRunner = (command: string, args: readonly string[]) => void;

function run(command: string, args: readonly string[]): void {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    // The registry download permits one initial 120-second attempt plus five
    // retries and their delays. Keep the parent process alive for that complete
    // bounded curl policy while retaining one command-wide kill boundary.
    timeout: BUNDLED_NPM_TAR_COMMAND_TIMEOUT_MS,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} failed: ${`${result.stdout ?? ""}${result.stderr ?? ""}`.trim()}`);
  }
}

type PreparedReplacement = Readonly<{
  cleanup: () => void;
  replacementRoot: string;
}>;

export type BundledNpmTarRegistryDependencies = Readonly<{
  commandRunner?: BundledNpmTarCommandRunner;
  prepareReplacement?: (commandRunner: BundledNpmTarCommandRunner) => PreparedReplacement;
  managed?: boolean;
}>;

function prepareFixedTarReplacementFromArchive(
  archivePath: string,
  commandRunner: BundledNpmTarCommandRunner,
  managed = false,
): PreparedReplacement {
  const identity = replacementIdentity(managed);
  if (!isAbsolute(archivePath)) {
    throw new Error("npm bundled tar replacement archive path must be absolute");
  }
  const rootDirectory = mkdtempSync(join(tmpdir(), "nemoclaw-npm-tar-bootstrap-"));
  const verifiedArchivePath = join(rootDirectory, `tar-${identity.version}.tgz`);
  const replacementRoot = join(rootDirectory, "replacement");
  try {
    const archiveDescriptor = openSync(archivePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    let archiveBytes: Buffer;
    try {
      if (!fstatSync(archiveDescriptor).isFile()) {
        throw new Error("npm bundled tar replacement download must be a real file");
      }
      archiveBytes = readFileSync(archiveDescriptor);
    } finally {
      closeSync(archiveDescriptor);
    }
    const actualIntegrity = `sha512-${createHash("sha512").update(archiveBytes).digest("base64")}`;
    if (actualIntegrity !== identity.integrity) {
      throw new Error(
        `npm bundled tar replacement integrity mismatch\nExpected: ${identity.integrity}\nActual:   ${actualIntegrity}`,
      );
    }

    writeFileSync(verifiedArchivePath, archiveBytes, { flag: "wx", mode: 0o600 });
    mkdirSync(replacementRoot, { mode: 0o700 });
    commandRunner("tar", [
      "--extract",
      "--gzip",
      "--file",
      verifiedArchivePath,
      "--directory",
      replacementRoot,
      "--strip-components=1",
      "--no-same-owner",
      "--no-same-permissions",
    ]);
    return {
      cleanup: () => rmSync(rootDirectory, { force: true, recursive: true }),
      replacementRoot,
    };
  } catch (error) {
    rmSync(rootDirectory, { force: true, recursive: true });
    throw error;
  }
}

function prepareFixedTarReplacement(
  commandRunner: BundledNpmTarCommandRunner,
  managed = false,
): PreparedReplacement {
  const identity = replacementIdentity(managed);
  const rootDirectory = mkdtempSync(join(tmpdir(), "nemoclaw-npm-tar-download-"));
  const archivePath = join(rootDirectory, `tar-${identity.version}.tgz`);
  try {
    commandRunner("curl", [
      "--proto",
      "=https",
      "--tlsv1.2",
      "--fail",
      "--silent",
      "--show-error",
      "--retry",
      "5",
      "--retry-all-errors",
      "--retry-delay",
      "2",
      "--connect-timeout",
      "15",
      "--max-time",
      "120",
      "--output",
      archivePath,
      identity.tarball,
    ]);
    const prepared = prepareFixedTarReplacementFromArchive(archivePath, commandRunner, managed);
    return {
      cleanup: () => {
        prepared.cleanup();
        rmSync(rootDirectory, { force: true, recursive: true });
      },
      replacementRoot: prepared.replacementRoot,
    };
  } catch (error) {
    rmSync(rootDirectory, { force: true, recursive: true });
    throw error;
  }
}

function patchBundledNpmTarWithPreparedReplacement(
  npmRoot: string,
  commandRunner: BundledNpmTarCommandRunner,
  prepareReplacement: () => PreparedReplacement,
  managed = false,
): BundledNpmTarState {
  const current = inspectBundledNpmTar(npmRoot, managed);
  if (current.state === "fixed") {
    chmodSync(realDirectory(join(npmRoot, "node_modules", "tar"), "npm bundled tar root"), 0o755);
    commandRunner("npm", ["--version"]);
    commandRunner("npx", ["--version"]);
    return current;
  }
  const prepared = prepareReplacement();
  try {
    const result = patchBundledNpmTar({
      npmRoot,
      replacementRoot: prepared.replacementRoot,
      managed,
    });
    commandRunner("npm", ["--version"]);
    commandRunner("npx", ["--version"]);
    return result;
  } finally {
    prepared.cleanup();
  }
}

export function patchBundledNpmTarFromRegistry(
  npmRoot: string,
  dependencies: BundledNpmTarRegistryDependencies = {},
): BundledNpmTarState {
  const commandRunner = dependencies.commandRunner ?? run;
  return patchBundledNpmTarWithPreparedReplacement(
    npmRoot,
    commandRunner,
    () =>
      dependencies.prepareReplacement
        ? dependencies.prepareReplacement(commandRunner)
        : prepareFixedTarReplacement(commandRunner, dependencies.managed),
    dependencies.managed,
  );
}

export function patchBundledNpmTarFromArchive(
  npmRoot: string,
  archivePath: string,
  commandRunner: BundledNpmTarCommandRunner = run,
  managed = false,
): BundledNpmTarState {
  return patchBundledNpmTarWithPreparedReplacement(
    npmRoot,
    commandRunner,
    () => prepareFixedTarReplacementFromArchive(archivePath, commandRunner, managed),
    managed,
  );
}

function argument(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value || value.startsWith("--")) throw new Error(`${name} is required`);
  return value;
}

function optionalArgument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  return value;
}

function isMainModule(): boolean {
  return process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;
}

if (isMainModule()) {
  try {
    const npmRoot = argument("--npm-root");
    const archivePath = optionalArgument("--archive");
    const managed = process.argv.includes("--managed");
    const result = archivePath
      ? patchBundledNpmTarFromArchive(npmRoot, archivePath, run, managed)
      : patchBundledNpmTarFromRegistry(npmRoot, { managed });
    if (managed) {
      const { patchNpmArchiveIngress } = await import("./lib/patch-npm-archive-ingress.mts");
      patchNpmArchiveIngress(npmRoot);
    }
    if (archivePath) rmSync(archivePath);
    process.stdout.write(
      `Verified npm@${result.npmVersion} bundled tar@${result.tarVersion} (minimum ${managed ? MANAGED_TAR_VERSION : MINIMUM_SAFE_TAR_VERSION})\n`,
    );
  } catch (error) {
    console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

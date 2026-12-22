#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { remediateReviewedOpenClawPluginArchive } from "./lib/openclaw-npm-remediation.mts";
import { requireRealDirectory, rejectUnsafePackageTree } from "./lib/bundled-npm-package.mts";
import { remediateOpenClawRuntimeDependencies } from "./lib/remediate-openclaw-runtime-dependencies.mts";
import {
  canonicalAuditReceipt,
  createAuditReceipt,
  isReviewedLockedGraphReplacement,
} from "./lib/npm-audit-receipt.mts";
import { resolvePathWithinRoot } from "./lib/repository-input-path.mts";
import {
  packReviewedNpmArchive,
  verifyInstalledNpmLock,
  verifyReviewedNpmLock,
  verifyReviewedNpmLockPackages,
} from "./lib/reviewed-npm-archive.mts";
import {
  type AuditPolicyResult,
  type ReviewedNpmIdentity,
  NPM_AUDIT_REGISTRY,
  assertExceptionGraphs,
  parseReviewedNpmIdentityConfig,
  readAuditExceptionRegistry,
  runReviewedNpmAudit,
  type Severity,
} from "./lib/reviewed-npm-audit.mts";

type ReviewedPackage = Readonly<{
  integrity: string;
  label: string;
  packageSpec: string;
  tarballUrl: string;
}>;
type LockedGraphIdentity = ReviewedPackage &
  Readonly<{ lockSha256: string; exceptionFile?: string }>;
type SourceRegistryPackage = ReviewedPackage & Readonly<{ artifactName: string }>;
type PackageWithoutIntegrity = Readonly<{
  label: string;
  packageSpec: string;
  tarballUrl: string;
}>;
type LockedGraph = LockedGraphIdentity &
  Readonly<{
    directory: string;
    id: string;
    inputValidation?: "wechat-runtime";
    installMode?: "legacy-peer-deps";
    lockSha256: string;
    replacement?: LockedGraphIdentity;
    severityThreshold?: Severity;
    signatureAudit?: "retry-download-failures";
  }>;
type AuditConfig = Readonly<{
  archivePackages: readonly ReviewedPackage[];
  archiveGraphId: string;
  archiveTarVersion: "8.1.0";
  artifactDirectory: string;
  exceptionFile: string;
  lockedGraphs: readonly LockedGraph[];
  nodeVersion: string;
  npmArchiveSha256: string;
  npmIntegrity: string;
  npmVersion: string;
  registryOrigin: string;
  schemaVersion: 2;
  severityThreshold: Severity;
  sourceNestedShrinkwrapPackages: readonly string[];
  sourceRegistryPackage: SourceRegistryPackage;
  sourceRegistryPackageReplacement?: SourceRegistryPackage;
  sourceRegistryPackagesWithoutIntegrity: readonly PackageWithoutIntegrity[];
}>;
type ReviewedAuditReport = Readonly<{
  label: string;
  result: AuditPolicyResult;
  threshold?: Severity;
}>;

const TRUSTED_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let targetRepoRoot: string | undefined;
let auditStage = "configuration";
const SEVERITIES: readonly Severity[] = ["info", "low", "moderate", "high", "critical"];
export const NPM_AUDIT_SIGNATURE_ARGV = [
  "audit",
  "signatures",
  `--registry=${NPM_AUDIT_REGISTRY}`,
  "--omit=dev",
] as const;
const SEMVER_NUMERIC_IDENTIFIER = String.raw`(?:0|[1-9][0-9]*)`;
const SEMVER_PRERELEASE_IDENTIFIER = String.raw`(?:${SEMVER_NUMERIC_IDENTIFIER}|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)`;
const EXACT_NPM_PACKAGE_SPEC = new RegExp(
  String.raw`^(?:@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*)@${SEMVER_NUMERIC_IDENTIFIER}\.${SEMVER_NUMERIC_IDENTIFIER}\.${SEMVER_NUMERIC_IDENTIFIER}(?:-${SEMVER_PRERELEASE_IDENTIFIER}(?:\.${SEMVER_PRERELEASE_IDENTIFIER})*)?$`,
);
const SOURCE_GRAPH = {
  id: "nemoclaw-cli",
  label: "NemoClaw CLI locked production graph",
} as const;

function isSourceRegistryPackage(value: unknown): value is SourceRegistryPackage {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Partial<SourceRegistryPackage>;
  return (
    typeof candidate.artifactName === "string" &&
    /^[a-z0-9][a-z0-9._-]*\.tgz$/.test(candidate.artifactName) &&
    typeof candidate.label === "string" &&
    candidate.label.length > 0 &&
    typeof candidate.packageSpec === "string" &&
    EXACT_NPM_PACKAGE_SPEC.test(candidate.packageSpec) &&
    typeof candidate.integrity === "string" &&
    candidate.integrity.length > 0 &&
    typeof candidate.tarballUrl === "string" &&
    candidate.tarballUrl.length > 0
  );
}

function isLockedGraphIdentity(value: unknown): value is LockedGraphIdentity {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Partial<LockedGraphIdentity>;
  return (
    typeof candidate.label === "string" &&
    candidate.label.length > 0 &&
    typeof candidate.packageSpec === "string" &&
    EXACT_NPM_PACKAGE_SPEC.test(candidate.packageSpec) &&
    typeof candidate.integrity === "string" &&
    candidate.integrity.length > 0 &&
    typeof candidate.tarballUrl === "string" &&
    candidate.tarballUrl.length > 0 &&
    typeof candidate.lockSha256 === "string" &&
    /^[0-9a-f]{64}$/.test(candidate.lockSha256) &&
    (candidate.exceptionFile === undefined ||
      (typeof candidate.exceptionFile === "string" && candidate.exceptionFile.length > 0))
  );
}

function exactPackageName(packageSpec: string): string {
  const separator = packageSpec.lastIndexOf("@");
  return packageSpec.slice(0, separator);
}
const OPENCLAW_DOMEXCEPTION_ALIAS = {
  actualName: "@nolyfill/domexception",
  aliasPackagePath: "node_modules/openclaw/node_modules/node-domexception",
  actualPackagePath: "node_modules/openclaw/node_modules/@nolyfill/domexception",
  integrity:
    "sha512-tlc/FcYIv5i8RYsl2iDil4A0gOihaas1R5jPcIC4Zw3GhjKsVilw90aHcVlhZPTBLGBzd379S+VcnsDjd9ChiA==",
  requesterPackagePath: "node_modules/openclaw/node_modules/fetch-blob",
  requestedRange: "^1.0.0",
  resolved: "https://registry.npmjs.org/@nolyfill/domexception/-/domexception-1.0.28.tgz",
  version: "1.0.28",
} as const;

export { resolvePathWithinRoot } from "./lib/repository-input-path.mts";

export function resolveTrustedAuditConfigPath(trustedRoot: string): string {
  return resolvePathWithinRoot(
    trustedRoot,
    "ci/reviewed-npm-audit.json",
    "trusted npm audit configuration",
  );
}

function trustedRepositoryPath(relativePath: string, label: string): string {
  return resolvePathWithinRoot(TRUSTED_REPO_ROOT, relativePath, label);
}

function targetRepositoryPath(relativePath: string, label: string): string {
  targetRepoRoot ??= fs.realpathSync(
    path.resolve(process.env.NEMOCLAW_REVIEWED_NPM_AUDIT_TARGET_ROOT ?? TRUSTED_REPO_ROOT),
  );
  return resolvePathWithinRoot(targetRepoRoot, relativePath, label);
}

function graphCacheFile(graphId: string): string | undefined {
  const configuredDirectory = process.env.NEMOCLAW_REVIEWED_NPM_AUDIT_CACHE_DIR;
  if (!configuredDirectory) return undefined;
  if (!path.isAbsolute(configuredDirectory)) {
    throw new Error("npm audit cache directory must be absolute");
  }
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(graphId)) {
    throw new Error(`npm audit cache graph ID is unsafe: ${graphId}`);
  }
  const directory = path.resolve(configuredDirectory);
  let current = path.parse(directory).root;
  for (const component of path.relative(current, directory).split(path.sep)) {
    if (!component) continue;
    current = path.join(current, component);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) throw new Error("npm audit cache directory must exist");
    if (stat.isSymbolicLink()) {
      throw new Error("npm audit cache directory must not contain symbolic links");
    }
  }
  if (!fs.statSync(directory).isDirectory()) {
    throw new Error("npm audit cache directory must be a directory");
  }
  return path.join(directory, `${graphId}.json`);
}

function run(command: string, args: readonly string[], cwd: string) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf-8",
    env: { ...process.env, NPM_CONFIG_UPDATE_NOTIFIER: "false" },
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result;
}

export function parseAuditConfig(contents: string): AuditConfig {
  const parsed = JSON.parse(contents) as AuditConfig;
  const reviewedNpmIdentity = parseReviewedNpmIdentityConfig(contents);
  if (
    parsed.schemaVersion !== 2 ||
    !SEVERITIES.includes(parsed.severityThreshold) ||
    typeof parsed.archiveGraphId !== "string" ||
    !parsed.archiveGraphId ||
    parsed.archiveTarVersion !== "8.1.0" ||
    typeof parsed.exceptionFile !== "string" ||
    !parsed.exceptionFile ||
    !Array.isArray(parsed.archivePackages) ||
    !Array.isArray(parsed.lockedGraphs) ||
    !Array.isArray(parsed.sourceNestedShrinkwrapPackages) ||
    parsed.sourceNestedShrinkwrapPackages.some(
      (packageSpec) => typeof packageSpec !== "string" || !EXACT_NPM_PACKAGE_SPEC.test(packageSpec),
    ) ||
    new Set(parsed.sourceNestedShrinkwrapPackages).size !==
      parsed.sourceNestedShrinkwrapPackages.length ||
    !Array.isArray(parsed.sourceRegistryPackagesWithoutIntegrity) ||
    parsed.sourceRegistryPackagesWithoutIntegrity.some(
      (reviewed) =>
        typeof reviewed.label !== "string" ||
        !reviewed.label ||
        typeof reviewed.packageSpec !== "string" ||
        !EXACT_NPM_PACKAGE_SPEC.test(reviewed.packageSpec) ||
        typeof reviewed.tarballUrl !== "string" ||
        !reviewed.tarballUrl,
    ) ||
    new Set(parsed.sourceRegistryPackagesWithoutIntegrity.map(({ packageSpec }) => packageSpec))
      .size !== parsed.sourceRegistryPackagesWithoutIntegrity.length ||
    !isSourceRegistryPackage(parsed.sourceRegistryPackage) ||
    (parsed.sourceRegistryPackageReplacement !== undefined &&
      (!isSourceRegistryPackage(parsed.sourceRegistryPackageReplacement) ||
        exactPackageName(parsed.sourceRegistryPackageReplacement.packageSpec) !==
          exactPackageName(parsed.sourceRegistryPackage.packageSpec) ||
        parsed.sourceRegistryPackageReplacement.packageSpec ===
          parsed.sourceRegistryPackage.packageSpec ||
        parsed.sourceRegistryPackageReplacement.artifactName ===
          parsed.sourceRegistryPackage.artifactName)) ||
    parsed.lockedGraphs.some(
      (graph) =>
        typeof graph.id !== "string" ||
        !graph.id ||
        typeof graph.directory !== "string" ||
        !graph.directory ||
        typeof graph.lockSha256 !== "string" ||
        !/^[0-9a-f]{64}$/.test(graph.lockSha256) ||
        (graph.inputValidation !== undefined && graph.inputValidation !== "wechat-runtime") ||
        (graph.installMode !== undefined && graph.installMode !== "legacy-peer-deps") ||
        (graph.severityThreshold !== undefined && !SEVERITIES.includes(graph.severityThreshold)) ||
        (graph.signatureAudit !== undefined &&
          graph.signatureAudit !== "retry-download-failures") ||
        (graph.inputValidation === "wechat-runtime" &&
          (graph.id !== "wechat-runtime" ||
            graph.installMode !== "legacy-peer-deps" ||
            graph.severityThreshold !== "low" ||
            graph.signatureAudit !== "retry-download-failures")) ||
        (graph.inputValidation !== "wechat-runtime" &&
          (graph.installMode !== undefined ||
            graph.severityThreshold !== undefined ||
            graph.signatureAudit !== undefined)) ||
        (graph.replacement !== undefined &&
          (!isLockedGraphIdentity(graph.replacement) ||
            !isReviewedLockedGraphReplacement(graph, graph.replacement))),
    ) ||
    new Set(parsed.lockedGraphs.map(({ id }) => id)).size !== parsed.lockedGraphs.length
  ) {
    throw new Error("ci/reviewed-npm-audit.json is invalid");
  }
  return { ...parsed, ...reviewedNpmIdentity };
}

export function readTrustedAuditConfig(): AuditConfig {
  return parseAuditConfig(
    fs.readFileSync(resolveTrustedAuditConfigPath(TRUSTED_REPO_ROOT), "utf-8"),
  );
}

export function reviewedArchiveGraphManifest(archiveTarVersion: unknown) {
  if (archiveTarVersion !== "8.1.0") {
    throw new Error("reviewed archive graph tar version must be exactly 8.1.0");
  }
  return {
    name: "nemoclaw-reviewed-production-graph",
    overrides: {
      "@modelcontextprotocol/sdk": "1.32.0",
      "@azure/msal-node": "7.1.0",
      "body-parser": "2.4.0",
      // npm bundles its private HTTP client; the installed recipe below
      // replaces that copy before this graph is audited.
      npm: { ".": "12.2.1", undici: "6.29.1" },
      "proxy-addr": "2.0.8",
      tar: archiveTarVersion,
      ws: "8.23.0",
      zod: "4.6.6",
      "undici@>=8.0.0 <8.12.3": "8.12.3",
      "undici@>=7.18.0 <7.30.1": "7.30.1",
    },
    private: true,
    version: "1.0.0",
  } as const;
}

export function stageReviewedArchiveForInstall(
  graphDirectory: string,
  archivePath: string,
  index: number,
): string {
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new Error("reviewed archive install index must be a non-negative integer");
  }
  const filename = path.basename(archivePath);
  if (!filename.endsWith(".tgz") || filename === ".tgz") {
    throw new Error(`reviewed archive install filename is invalid: ${filename}`);
  }
  const relativeArchivePath = path.join("reviewed-archives", `${index}-${filename}`);
  const archiveDirectory = path.join(graphDirectory, "reviewed-archives");
  fs.mkdirSync(archiveDirectory, { recursive: true });
  fs.copyFileSync(archivePath, path.join(graphDirectory, relativeArchivePath));
  return `.${path.sep}${relativeArchivePath}`;
}

function materializeArchiveGraph(
  packages: readonly ReviewedPackage[],
  tempRoot: string,
  archiveTarVersion: "8.1.0",
): string {
  const graphDirectory = path.join(tempRoot, "reviewed-archive-graph");
  fs.mkdirSync(graphDirectory);
  fs.writeFileSync(
    path.join(graphDirectory, "package.json"),
    `${JSON.stringify(reviewedArchiveGraphManifest(archiveTarVersion), null, 2)}\n`,
  );
  const archives = packages.map((reviewed, index) => {
    const archive = packReviewedNpmArchive({
      expectedIntegrity: reviewed.integrity,
      label: reviewed.label,
      packageSpec: reviewed.packageSpec,
      tarballUrl: reviewed.tarballUrl,
      tempDirectory: tempRoot,
    });
    const remediated = remediateReviewedOpenClawPluginArchive({
      archivePath: archive.archivePath,
      packageSpec: reviewed.packageSpec,
      workingDirectory: archive.rootDirectory,
    });
    return stageReviewedArchiveForInstall(graphDirectory, remediated.archivePath, index);
  });
  run(
    "npm",
    ["install", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund", ...archives],
    graphDirectory,
  );
  remediateOpenClawRuntimeDependencies(graphDirectory, { updateLock: true });
  return graphDirectory;
}

export function validateWechatRuntimeInputs(
  packageFile: string,
  lockFile: string,
  registryOrigin: string,
): void {
  const manifest = readJsonObject(packageFile, "WeChat runtime package manifest");
  const lock = readJsonObject(lockFile, "WeChat runtime lockfile");
  const dependencies = manifest.dependencies as Record<string, unknown> | undefined;
  const names = dependencies ? Object.keys(dependencies) : [];
  if (names.length !== 1 || names[0] !== "@tencent-weixin/openclaw-weixin") {
    throw new Error(
      "WeChat runtime package manifest must contain exactly the reviewed plugin dependency",
    );
  }
  const version = dependencies?.[names[0]!];
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error("WeChat runtime dependency must use an exact numeric version");
  }
  if (lock.lockfileVersion !== 3) throw new Error("WeChat runtime lockfileVersion must be 3");
  const packages = lock.packages as Record<string, any> | undefined;
  const plugin = packages?.["node_modules/@tencent-weixin/openclaw-weixin"];
  if (packages?.[""]?.dependencies?.[names[0]!] !== version || plugin?.version !== version) {
    throw new Error("WeChat runtime package and lock identities do not match");
  }
  if (typeof plugin.integrity !== "string" || !plugin.integrity.startsWith("sha512-")) {
    throw new Error("WeChat runtime plugin lock entry must carry sha512 integrity");
  }
  if (typeof plugin.peerDependencies?.openclaw !== "string" || !plugin.peerDependencies.openclaw) {
    throw new Error("WeChat runtime plugin lock entry must declare its OpenClaw peer range");
  }
  const expectedOrigin = new URL(registryOrigin).origin;
  for (const [location, record] of Object.entries(packages ?? {})) {
    if (!location.startsWith("node_modules/")) continue;
    if (typeof record.version !== "string" || typeof record.integrity !== "string") {
      throw new Error(`locked package lacks version or integrity: ${location}`);
    }
    let resolved: URL;
    try {
      resolved = new URL(record.resolved);
    } catch {
      throw new Error(`locked package has an invalid resolved URL: ${location}`);
    }
    if (resolved.origin !== expectedOrigin || resolved.username || resolved.password) {
      throw new Error(
        `locked package must resolve from the reviewed npm registry origin: ${location}`,
      );
    }
  }
}

function materializeLockedGraph(
  graph: LockedGraph,
  tempRoot: string,
  registryOrigin: string,
): Readonly<{ directory: string; identity: LockedGraphIdentity }> {
  const sourcePackage = targetRepositoryPath(
    path.join(graph.directory, "package.json"),
    `${graph.label} package manifest`,
  );
  const sourceLock = targetRepositoryPath(
    path.join(graph.directory, "package-lock.json"),
    `${graph.label} lockfile`,
  );
  if (graph.inputValidation === "wechat-runtime") {
    for (const npmrc of [
      targetRepositoryPath(".npmrc", "target npm config"),
      targetRepositoryPath(path.join(graph.directory, ".npmrc"), "runtime npm config"),
    ]) {
      if (
        fs.existsSync(npmrc) ||
        fs.lstatSync(npmrc, { throwIfNoEntry: false })?.isSymbolicLink()
      ) {
        throw new Error(`WeChat runtime audit refuses target-controlled npm config: ${npmrc}`);
      }
    }
    validateWechatRuntimeInputs(sourcePackage, sourceLock, registryOrigin);
  }
  const reviewedIdentity = selectReviewedLockedGraphIdentity(sourceLock, graph);
  const expectedLockSha256 = reviewedIdentity.lockSha256;
  verifyReviewedNpmLock({
    expectedIntegrity: reviewedIdentity.integrity,
    expectedLockSha256,
    label: reviewedIdentity.label,
    lockfilePath: sourceLock,
    packageSpec: reviewedIdentity.packageSpec,
    registryOrigin,
    tarballUrl: reviewedIdentity.tarballUrl,
  });
  const destination = path.join(tempRoot, `locked-${path.basename(graph.directory)}`);
  fs.mkdirSync(destination);
  fs.copyFileSync(sourcePackage, path.join(destination, "package.json"));
  fs.copyFileSync(sourceLock, path.join(destination, "package-lock.json"));
  const installArgs = ["ci", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund"];
  if (graph.installMode === "legacy-peer-deps") installArgs.push("--legacy-peer-deps");
  run("npm", installArgs, destination);
  remediateOpenClawRuntimeDependencies(destination);
  materializeReviewedAuditTar(destination);
  verifyMaterializedLockedGraph({
    destination,
    expectedLockSha256,
    label: reviewedIdentity.label,
  });
  return { directory: destination, identity: reviewedIdentity };
}

export function selectReviewedLockedGraphIdentity(
  lockfilePath: string,
  graph: LockedGraph,
): LockedGraphIdentity {
  const actual = createHash("sha256").update(fs.readFileSync(lockfilePath)).digest("hex");
  if (actual === graph.lockSha256) {
    return {
      integrity: graph.integrity,
      label: graph.label,
      lockSha256: actual,
      packageSpec: graph.packageSpec,
      tarballUrl: graph.tarballUrl,
    };
  }
  if (actual === graph.replacement?.lockSha256) return graph.replacement;
  const reviewedDigests = [graph.lockSha256, graph.replacement?.lockSha256].filter(
    (digest): digest is string => digest !== undefined,
  );
  throw new Error(
    `${graph.label} lock SHA-256 mismatch\nExpected one of: ${reviewedDigests.join(", ")}\nActual:          ${actual}`,
  );
}

export function reviewedLockedGraphExceptionFile(
  identity: LockedGraphIdentity,
  fallback: string,
): string {
  return identity.exceptionFile === undefined
    ? fallback
    : trustedRepositoryPath(identity.exceptionFile, "reviewed replacement audit exception policy");
}

/** Model the shipped tar package in a disposable audit graph; never run its npm callers. */
export function materializeReviewedAuditTar(directory: string): void {
  const lock = readJsonObject(path.join(directory, "package-lock.json"), "Audit graph lock");
  const npm = lock.packages?.["node_modules/npm"];
  const tar = lock.packages?.["node_modules/npm/node_modules/tar"];
  if (tar?.version !== "8.1.0") return;
  const integrity =
    "sha512-0QsCa04wk0hddEWM4hSNMtgewhgvFTW+KzMKJzsSIGO2/snEWyaD9s72p9Is8SXHvbd6sxjInzzT39/yxOWTTw==";
  const tarballUrl = "https://registry.npmjs.org/tar/-/tar-8.1.0.tgz";
  if (npm?.version !== "12.2.1" || tar.integrity !== integrity || tar.resolved !== tarballUrl) {
    throw new Error("Reviewed audit npm-private tar identity has drifted");
  }
  const npmRoot = requireRealDirectory(path.join(directory, "node_modules/npm"), "Audit npm root");
  const npmManifest = readJsonObject(path.join(npmRoot, "package.json"), "Audit npm manifest");
  if (npmManifest.name !== "npm" || npmManifest.version !== "12.2.1") {
    throw new Error("Reviewed audit npm package identity has drifted");
  }
  const destination = requireRealDirectory(
    path.join(npmRoot, "node_modules/tar"),
    "Audit tar root",
  );
  const current = readJsonObject(path.join(destination, "package.json"), "Audit tar manifest");
  if (current.name !== "tar" || !["7.5.22", "8.1.0"].includes(current.version)) {
    throw new Error("Reviewed audit bundled tar identity has drifted");
  }
  rejectUnsafePackageTree(destination, "Audit tar package");
  if (current.version === "8.1.0") return;
  const archive = packReviewedNpmArchive({
    packageSpec: "tar@8.1.0",
    expectedIntegrity: integrity,
    tarballUrl,
    label: "Reviewed audit tar 8.1.0",
  });
  try {
    const replacement = path.join(archive.rootDirectory, "replacement");
    fs.mkdirSync(replacement, { mode: 0o700 });
    run(
      "tar",
      [
        "--extract",
        "--gzip",
        "--file",
        archive.archivePath,
        "--directory",
        replacement,
        "--strip-components=1",
        "--no-same-owner",
        "--no-same-permissions",
      ],
      directory,
    );
    rejectUnsafePackageTree(replacement, "Reviewed audit tar replacement");
    const manifest = readJsonObject(
      path.join(replacement, "package.json"),
      "Reviewed audit tar replacement",
    );
    if (manifest.name !== "tar" || manifest.version !== "8.1.0") {
      throw new Error("Reviewed audit replacement must be tar@8.1.0");
    }
    // The outer materializer owns and removes this entire private graph on any failure.
    fs.rmSync(destination, { recursive: true });
    fs.cpSync(replacement, destination, { recursive: true, errorOnExist: true, force: false });
  } finally {
    fs.rmSync(archive.rootDirectory, { recursive: true, force: true });
  }
}

export function verifyMaterializedLockedGraph({
  destination,
  expectedLockSha256,
  label,
}: Readonly<{
  destination: string;
  expectedLockSha256: string;
  label: string;
}>): readonly string[] {
  const lockfilePath = path.join(destination, "package-lock.json");
  return verifyInstalledNpmLock({
    expectedLockSha256,
    installRoot: destination,
    label,
    lockfilePath,
    omitDev: true,
  });
}

function readJsonObject(file: string, label: string): Record<string, any> {
  const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed as Record<string, any>;
}

function assertRegularFile(file: string, label: string): void {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular file`);
  }
}

function installProductionSourceDependencies(directory: string): void {
  run("npm", ["ci", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund"], directory);
}

export function materializeSourceGraph(
  sourcePackage: string,
  sourceLock: string,
  destination: string,
  registryOrigin: string,
  installProductionDependencies: (directory: string) => void = installProductionSourceDependencies,
  sourceRegistryPackage?: ReviewedPackage,
  sourceNestedShrinkwrapPackages: readonly string[] = [],
  sourceRegistryPackagesWithoutIntegrity: readonly PackageWithoutIntegrity[] = [],
  sourceRegistryPackageReplacements: readonly ReviewedPackage[] = [],
): string {
  assertRegularFile(sourcePackage, "NemoClaw CLI package manifest");
  assertRegularFile(sourceLock, "NemoClaw CLI lockfile");
  const reviewedSourcePackages = [
    sourceRegistryPackage,
    ...sourceRegistryPackageReplacements,
  ].filter((reviewed): reviewed is ReviewedPackage => reviewed !== undefined);
  const lockedPackages = verifyReviewedNpmLockPackages({
    allowedNestedShrinkwrapPackages: sourceNestedShrinkwrapPackages,
    lockfilePath: sourceLock,
    omitDev: true,
    registryOrigin,
    reviewedRegistryPackages: reviewedSourcePackages.map((reviewed) => ({
      expectedIntegrity: reviewed.integrity,
      label: reviewed.label,
      packageSpec: reviewed.packageSpec,
      tarballUrl: reviewed.tarballUrl,
    })),
    reviewedPackagesWithoutIntegrity: sourceRegistryPackagesWithoutIntegrity,
  });
  if (
    reviewedSourcePackages.filter(({ packageSpec }) => lockedPackages.includes(packageSpec))
      .length > 1
  ) {
    throw new Error("reviewed npm lock uses conflicting OpenShell SDK identities");
  }
  const lockSha256 = createHash("sha256").update(fs.readFileSync(sourceLock)).digest("hex");
  fs.mkdirSync(destination);
  fs.copyFileSync(sourcePackage, path.join(destination, "package.json"));
  const installedLock = path.join(destination, "package-lock.json");
  fs.copyFileSync(sourceLock, installedLock);
  installProductionDependencies(destination);
  verifyInstalledNpmLock({
    expectedLockSha256: lockSha256,
    installRoot: destination,
    label: SOURCE_GRAPH.label,
    lockfilePath: installedLock,
    omitDev: true,
  });
  return destination;
}

export function normalizeOpenClawSignatureAlias(directory: string): void {
  const {
    actualName,
    actualPackagePath,
    aliasPackagePath,
    integrity,
    requesterPackagePath,
    requestedRange,
    resolved,
    version,
  } = OPENCLAW_DOMEXCEPTION_ALIAS;
  const lockfile = path.join(directory, "package-lock.json");
  assertRegularFile(lockfile, "OpenClaw signature-audit lock");
  const lock = readJsonObject(lockfile, "OpenClaw signature-audit lock");
  if (typeof lock.packages !== "object" || lock.packages === null || Array.isArray(lock.packages)) {
    throw new Error("OpenClaw signature-audit alias lock identity drifted");
  }
  const packages = lock.packages as Record<string, any>;
  if (!packages[aliasPackagePath]) return;

  const aliasDirectory = path.join(directory, aliasPackagePath);
  const actualDirectory = path.join(directory, actualPackagePath);
  const aliasManifestFile = path.join(aliasDirectory, "package.json");
  const requesterManifestFile = path.join(directory, requesterPackagePath, "package.json");
  for (const [file, label] of [
    [aliasManifestFile, "OpenClaw aliased package manifest"],
    [requesterManifestFile, "OpenClaw alias requester manifest"],
  ] as const) {
    assertRegularFile(file, label);
  }
  if (fs.existsSync(actualDirectory)) {
    throw new Error(`OpenClaw signature-audit destination already exists: ${actualPackagePath}`);
  }

  const aliasEntry = packages?.[aliasPackagePath];
  const requesterEntry = packages?.[requesterPackagePath];
  if (
    !packages ||
    !aliasEntry ||
    aliasEntry.name !== actualName ||
    aliasEntry.version !== version ||
    aliasEntry.resolved !== resolved ||
    aliasEntry.integrity !== integrity ||
    packages[actualPackagePath] ||
    requesterEntry?.dependencies?.["node-domexception"] !== requestedRange ||
    requesterEntry.dependencies[actualName] !== undefined
  ) {
    throw new Error("OpenClaw signature-audit alias lock identity drifted");
  }
  const aliasManifest = readJsonObject(aliasManifestFile, "OpenClaw aliased package manifest");
  const requesterManifest = readJsonObject(
    requesterManifestFile,
    "OpenClaw alias requester manifest",
  );
  if (
    aliasManifest.name !== actualName ||
    aliasManifest.version !== version ||
    requesterManifest.dependencies?.["node-domexception"] !== requestedRange ||
    requesterManifest.dependencies?.[actualName] !== undefined
  ) {
    throw new Error("OpenClaw signature-audit installed alias identity drifted");
  }

  packages[actualPackagePath] = aliasEntry;
  delete packages[aliasPackagePath];
  delete requesterEntry.dependencies["node-domexception"];
  requesterEntry.dependencies[actualName] = version;
  delete requesterManifest.dependencies["node-domexception"];
  requesterManifest.dependencies[actualName] = version;
  fs.mkdirSync(path.dirname(actualDirectory), { recursive: true });
  fs.renameSync(aliasDirectory, actualDirectory);
  fs.writeFileSync(lockfile, `${JSON.stringify(lock, null, 2)}\n`);
  fs.writeFileSync(requesterManifestFile, `${JSON.stringify(requesterManifest, null, 2)}\n`);
}

type CommandResult = Readonly<{
  status: number | null;
  stdout: string;
  stderr: string;
}>;

export function verifySignaturesWithReviewedRetry(
  directory: string,
  evidenceFile: string,
  runner: (directory: string) => CommandResult = (cwd) => {
    const result = spawnSync("npm", NPM_AUDIT_SIGNATURE_ARGV, {
      cwd,
      encoding: "utf-8",
      env: { ...process.env, NPM_CONFIG_UPDATE_NOTIFIER: "false" },
    });
    if (result.error) throw result.error;
    return {
      status: result.status,
      stderr: result.stderr,
      stdout: result.stdout,
    };
  },
): void {
  const evidence: string[] = [];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const result = runner(directory);
    const output = `attempt=${attempt} status=${result.status ?? "signal"}\n${result.stdout}${result.stderr}`;
    evidence.push(output);
    fs.writeFileSync(evidenceFile, evidence.join("\n"));
    if (result.status === 0) return;
    if (!output.includes("npm error Failed to download") || attempt === 3) {
      throw new Error(
        `npm audit signatures failed after ${attempt} attempt(s): ${result.stderr || result.stdout}`,
      );
    }
    evidence.push(`retrying transient signature download after attempt ${attempt}\n`);
  }
}

function assertTreeReadOnly(root: string): void {
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop()!;
    const stat = fs.lstatSync(current);
    if ((stat.mode & 0o222) !== 0)
      throw new Error(`trusted npm cache entry remained writable: ${current}`);
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(current)) pending.push(path.join(current, child));
    }
  }
}

function makeTreeOwnerWritable(root: string): void {
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop()!;
    const stat = fs.lstatSync(current);
    fs.chmodSync(current, stat.isDirectory() ? 0o700 : 0o600);
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(current)) pending.push(path.join(current, child));
    }
  }
}

function verifyWechatInstallCacheBoundary(
  identity: LockedGraphIdentity,
  tempRoot: string,
  registryOrigin: string,
): void {
  const trustedCache = path.join(tempRoot, "wechat-trusted-cache");
  const installCache = path.join(tempRoot, "wechat-install-cache");
  const packDirectory = path.join(tempRoot, "wechat-pack");
  fs.mkdirSync(trustedCache);
  fs.mkdirSync(installCache);
  fs.mkdirSync(packDirectory);
  const env = {
    ...process.env,
    NPM_CONFIG_CACHE: trustedCache,
    NPM_CONFIG_REGISTRY: registryOrigin,
    NPM_CONFIG_USERCONFIG: "/dev/null",
  };
  const cache = spawnSync("npm", ["cache", "add", identity.packageSpec], {
    encoding: "utf-8",
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (cache.error) throw cache.error;
  if (cache.status !== 0) throw new Error(`npm cache add failed: ${cache.stderr || cache.stdout}`);
  try {
    fs.chmodSync(trustedCache, 0o555);
    for (const entry of fs.readdirSync(trustedCache, { recursive: true })) {
      fs.chmodSync(
        path.join(trustedCache, entry.toString()),
        fs.lstatSync(path.join(trustedCache, entry.toString())).isDirectory() ? 0o555 : 0o444,
      );
    }
    assertTreeReadOnly(trustedCache);
    fs.cpSync(trustedCache, installCache, { recursive: true, force: true });
    makeTreeOwnerWritable(installCache);
    packReviewedNpmArchive({
      env: {
        ...env,
        NPM_CONFIG_CACHE: installCache,
        NPM_CONFIG_OFFLINE: "true",
      },
      expectedIntegrity: identity.integrity,
      label: identity.label,
      packageSpec: identity.packageSpec,
      tarballUrl: identity.tarballUrl,
      tempDirectory: packDirectory,
    });
    assertTreeReadOnly(trustedCache);
  } finally {
    makeTreeOwnerWritable(trustedCache);
  }
}

const PROMZARD_ADVISORY = "GHSA-fc4x-77cm-c82f";
const PATCHED_PROMZARD_SHA256 = "7f04d238f6aae0dd0c7b70a932b681ca16a9530f3b2eb2dcf73edf4816a41f48";

function verifyPromzardAuditNodes(directory: string, reportFile: string): void {
  const report = readJsonObject(reportFile, "OpenClaw npm audit report");
  const vulnerabilities = report.vulnerabilities as Record<string, { nodes?: unknown }> | undefined;
  const nodes = vulnerabilities?.promzard?.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) {
    throw new Error("promzard audit exception requires reported dependency paths");
  }
  for (const node of nodes) {
    if (typeof node !== "string") {
      throw new Error("promzard audit exception requires canonical dependency paths");
    }
    let current = fs.realpathSync(directory);
    for (const component of node.split("/")) {
      if (!component || component === "." || component === "..") {
        throw new Error("promzard audit exception requires canonical dependency paths");
      }
      current = path.join(current, component);
      if (!fs.lstatSync(current).isDirectory()) {
        throw new Error("promzard audit exception requires real dependency directories");
      }
    }
    const read = (relative: string): Buffer => {
      const filename = path.join(current, relative);
      if (!fs.lstatSync(path.dirname(filename)).isDirectory()) {
        throw new Error("promzard audit exception requires a real source directory");
      }
      const descriptor = fs.openSync(
        filename,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      );
      try {
        const stat = fs.fstatSync(descriptor);
        if (!stat.isFile() || stat.size > 64 * 1024) {
          throw new Error("promzard audit exception requires bounded regular files");
        }
        return fs.readFileSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
    };
    const manifest = JSON.parse(read("package.json").toString("utf8"));
    const digest = createHash("sha256").update(read("lib/index.js")).digest("hex");
    if (
      manifest.name !== "promzard" ||
      manifest.version !== "4.0.0" ||
      manifest.main !== "lib/index.js" ||
      digest !== PATCHED_PROMZARD_SHA256
    ) {
      throw new Error("promzard audit exception requires the reviewed context-validation patch");
    }
  }
}

export function runAuditWithVerifiedPromzard(
  options: Parameters<typeof runReviewedNpmAudit>[0] & Readonly<{ reportFile: string }>,
): AuditPolicyResult {
  const registry = readAuditExceptionRegistry(options.exceptionFile);
  const exception = registry.policy.exceptions.find(
    (entry) => entry.graph === options.graph && entry.advisory === PROMZARD_ADVISORY,
  );
  if (!exception) return runReviewedNpmAudit(options);
  if (
    exception.decision !== "not-affected" ||
    exception.package !== "promzard" ||
    exception.installedVersion !== "4.0.0" ||
    exception.severity !== "high"
  ) {
    throw new Error("promzard audit exception requires the reviewed not-affected decision");
  }

  const { resultFile, cacheFile: configuredCache, ...auditOptions } = options;
  const cacheFile = configuredCache ?? process.env.NEMOCLAW_NPM_AUDIT_CACHE_FILE;
  // A policy update must fetch fresh advisory data before it publishes evidence.
  const result = runReviewedNpmAudit({
    ...auditOptions,
    cacheFile: cacheFile && `${cacheFile}.${registry.sha256}.json`,
  });
  if (
    result.exceptionPolicySha256 !== registry.sha256 ||
    !result.acceptedAdvisories.includes(PROMZARD_ADVISORY)
  ) {
    throw new Error("promzard audit exception changed during verification");
  }
  verifyPromzardAuditNodes(options.directory, options.reportFile);
  if (resultFile) fs.writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

function auditLockedGraph(
  graph: LockedGraph,
  index: number,
  config: AuditConfig,
  tempRoot: string,
  exceptionFile: string,
  artifactDirectory: string,
) {
  const { directory, identity } = materializeLockedGraph(graph, tempRoot, config.registryOrigin);
  const result = runAuditWithVerifiedPromzard({
    cacheFile: graphCacheFile(graph.id),
    directory,
    exceptionFile: reviewedLockedGraphExceptionFile(identity, exceptionFile),
    graph: graph.id,
    provenance: lockedGraphAuditProvenance(
      identity,
      process.version,
      config.npmVersion,
      config.npmIntegrity,
    ),
    reviewedNpmIdentity: config,
    reportFile: path.join(artifactDirectory, `locked-graph-${index + 1}.json`),
    resultFile: path.join(artifactDirectory, `${graph.id}.policy.json`),
    threshold: graph.severityThreshold ?? config.severityThreshold,
    throwOnBlock: false,
  });
  if (graph.id === "openclaw-runtime") {
    normalizeOpenClawSignatureAlias(directory);
  }
  if (graph.signatureAudit === "retry-download-failures") {
    verifySignaturesWithReviewedRetry(
      directory,
      path.join(artifactDirectory, `locked-graph-${index + 1}-signatures.txt`),
    );
  } else {
    run("npm", NPM_AUDIT_SIGNATURE_ARGV, directory);
  }
  if (graph.inputValidation === "wechat-runtime") {
    verifyWechatInstallCacheBoundary(identity, tempRoot, config.registryOrigin);
  }
  return { identity, result };
}

function lockedGraphAuditProvenance(
  identity: LockedGraphIdentity,
  nodeVersion: string,
  npmVersion: string,
  npmIntegrity: string,
) {
  return {
    label: identity.label,
    nodeVersion,
    npmIntegrity,
    npmVersion,
    packageSpecs: [identity.packageSpec],
  };
}

function auditSourceGraph(
  config: AuditConfig,
  tempRoot: string,
  exceptionFile: string,
  artifactDirectory: string,
) {
  const sourcePackage = targetRepositoryPath("package.json", "NemoClaw CLI package manifest");
  const sourceLock = targetRepositoryPath("package-lock.json", "NemoClaw CLI lockfile");
  const sourceManifest = readJsonObject(sourcePackage, "NemoClaw CLI package manifest");
  if (typeof sourceManifest.name !== "string" || typeof sourceManifest.version !== "string") {
    throw new Error("NemoClaw CLI package manifest must declare its name and version");
  }
  const directory = materializeSourceGraph(
    sourcePackage,
    sourceLock,
    path.join(tempRoot, "source-graph"),
    config.registryOrigin,
    installProductionSourceDependencies,
    config.sourceRegistryPackage,
    config.sourceNestedShrinkwrapPackages,
    config.sourceRegistryPackagesWithoutIntegrity,
    config.sourceRegistryPackageReplacement ? [config.sourceRegistryPackageReplacement] : [],
  );
  return auditMaterializedSourceGraph({
    directory,
    exceptionFile,
    artifactDirectory,
    reviewedNpmIdentity: config,
    packageSpec: `${sourceManifest.name}@${sourceManifest.version}`,
    threshold: config.severityThreshold,
  });
}

export function auditMaterializedSourceGraph(
  options: Readonly<{
    artifactDirectory: string;
    directory: string;
    exceptionFile: string;
    packageSpec: string;
    reviewedNpmIdentity: ReviewedNpmIdentity;
    threshold: Severity;
  }>,
  dependencies: Readonly<{
    runAudit?: typeof runReviewedNpmAudit;
    verifySignatures?: (directory: string) => void;
  }> = {},
): AuditPolicyResult {
  const result = (dependencies.runAudit ?? runReviewedNpmAudit)({
    cacheFile: graphCacheFile(SOURCE_GRAPH.id),
    directory: options.directory,
    exceptionFile: options.exceptionFile,
    graph: SOURCE_GRAPH.id,
    provenance: {
      label: SOURCE_GRAPH.label,
      nodeVersion: process.version,
      npmIntegrity: options.reviewedNpmIdentity.npmIntegrity,
      npmVersion: options.reviewedNpmIdentity.npmVersion,
      packageSpecs: [options.packageSpec],
    },
    reviewedNpmIdentity: options.reviewedNpmIdentity,
    reportFile: path.join(options.artifactDirectory, "source-graph.json"),
    resultFile: path.join(options.artifactDirectory, "source-graph-policy.json"),
    threshold: options.threshold,
    throwOnBlock: false,
  });
  (
    dependencies.verifySignatures ??
    ((directory) => run("npm", NPM_AUDIT_SIGNATURE_ARGV, directory))
  )(options.directory);
  return result;
}

export function emitAuditReceipt(
  options: Readonly<{
    artifactDirectory: string;
    expectedLockSha256?: string;
    graphId: string;
    reviewedNpmIdentity: ReviewedNpmIdentity;
    packageJsonFile: string;
    packageLockFile: string;
    preserveInputs?: boolean;
    rawReportFile: string;
    registryOrigin: string;
    result: AuditPolicyResult;
    threshold: Severity;
  }>,
): string {
  if (
    options.result.status === "blocked" ||
    options.result.unacceptedBlockingAdvisories.length > 0
  ) {
    throw new Error(`cannot emit receipt for blocked graph ${options.graphId}`);
  }
  const provenanceFile = options.rawReportFile.replace(/\.json$/, ".provenance.json");
  const provenance = readJsonObject(provenanceFile, `${options.graphId} audit provenance`);
  const cache = provenance.cache as Record<string, unknown> | undefined;
  const run = provenance.run as Record<string, unknown> | undefined;
  const createdAt = cache?.createdAt ?? run?.startedAt;
  if (typeof createdAt !== "string") {
    throw new Error(`${options.graphId} audit provenance lacks evidence creation time`);
  }
  const packageLock = fs.readFileSync(options.packageLockFile);
  if (
    options.expectedLockSha256 !== undefined &&
    createHash("sha256").update(packageLock).digest("hex") !== options.expectedLockSha256
  ) {
    throw new Error(`${options.graphId} receipt lock does not match its reviewed identity`);
  }
  const receipt = createAuditReceipt({
    acceptedAdvisoryIds: options.result.acceptedAdvisories,
    createdAt: new Date(createdAt),
    blockingAdvisoryIds: options.result.unacceptedBlockingAdvisories.map(
      ({ advisory }) => advisory,
    ),
    exceptionPolicySha256: options.result.exceptionPolicySha256,
    graphId: options.graphId,
    reviewedNpmIdentity: options.reviewedNpmIdentity,
    packageJson: fs.readFileSync(options.packageJsonFile),
    packageLock,
    rawResponse: fs.readFileSync(options.rawReportFile),
    registryOrigin: options.registryOrigin,
    severityThreshold: options.threshold,
  });
  const receiptFile = path.join(options.artifactDirectory, `${options.graphId}.receipt.json`);
  const transportRawFile = path.join(options.artifactDirectory, `${options.graphId}.raw.json`);
  fs.copyFileSync(options.rawReportFile, transportRawFile);
  fs.chmodSync(transportRawFile, 0o600);
  if (options.preserveInputs) {
    for (const [source, suffix] of [
      [options.packageJsonFile, "package.json"],
      [options.packageLockFile, "package-lock.json"],
    ] as const) {
      const destination = path.join(options.artifactDirectory, `${options.graphId}.${suffix}`);
      fs.copyFileSync(source, destination);
      fs.chmodSync(destination, 0o600);
    }
  }
  fs.writeFileSync(receiptFile, canonicalAuditReceipt(receipt), {
    mode: 0o600,
  });
  return receiptFile;
}

export function assertReviewedAuditReportsPass(
  reports: readonly ReviewedAuditReport[],
  threshold: Severity,
): void {
  const failures = reports
    .filter(({ result }) => result.unacceptedBlockingAdvisories.length > 0)
    .map(
      ({ label, result, threshold: reportThreshold }) =>
        `${label}: ${result.unacceptedBlockingAdvisories.length} unaccepted at or above ${reportThreshold ?? threshold}`,
    );
  if (failures.length > 0) throw new Error(`npm audit threshold failed\n${failures.join("\n")}`);
}

export function auditReviewedNpmGraphs(config: AuditConfig): void {
  auditStage = "node-version";
  const expectedNode = `v${config.nodeVersion}`;
  if (process.version !== expectedNode) {
    throw new Error(`npm audit requires Node ${expectedNode}; running ${process.version}`);
  }
  auditStage = "artifact-path";
  const artifactDirectory = targetRepositoryPath(
    process.env.NEMOCLAW_REVIEWED_NPM_AUDIT_REPORT_DIR ?? config.artifactDirectory,
    "audit artifact directory",
  );
  auditStage = "exception-registry";
  const exceptionFile = trustedRepositoryPath(config.exceptionFile, "npm audit exception file");
  const exceptionRegistry = readAuditExceptionRegistry(exceptionFile);
  auditStage = "exception-graphs";
  assertExceptionGraphs(
    exceptionRegistry.policy,
    new Set([
      SOURCE_GRAPH.id,
      config.archiveGraphId,
      ...config.lockedGraphs.map((graph) => graph.id),
    ]),
  );
  auditStage = "report-directory";
  fs.rmSync(artifactDirectory, { recursive: true, force: true });
  fs.mkdirSync(artifactDirectory, { recursive: true });
  auditStage = "npm-version";
  const npmVersion = run("npm", ["--version"], TRUSTED_REPO_ROOT).stdout.trim();
  if (npmVersion !== config.npmVersion) {
    throw new Error(`npm audit requires npm ${config.npmVersion}; running npm ${npmVersion}`);
  }
  auditStage = "temporary-directory";
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-reviewed-npm-audit-"));
  try {
    auditStage = "source-graph";
    const sourceResult = auditSourceGraph(config, tempRoot, exceptionFile, artifactDirectory);
    auditStage = "archive-materialization";
    const archiveDirectory = materializeArchiveGraph(
      config.archivePackages,
      tempRoot,
      config.archiveTarVersion,
    );
    auditStage = "archive-audit";
    const archiveResult = runAuditWithVerifiedPromzard({
      cacheFile: graphCacheFile(config.archiveGraphId),
      directory: archiveDirectory,
      exceptionFile,
      graph: config.archiveGraphId,
      provenance: {
        label: "reviewed archive graph",
        nodeVersion: process.version,
        npmIntegrity: config.npmIntegrity,
        npmVersion,
        packageSpecs: config.archivePackages.map((reviewed) => reviewed.packageSpec),
      },
      reviewedNpmIdentity: config,
      reportFile: path.join(artifactDirectory, "reviewed-archive-graph.json"),
      resultFile: path.join(artifactDirectory, "reviewed-archive-graph-policy.json"),
      threshold: config.severityThreshold,
      throwOnBlock: false,
    });
    auditStage = "locked-graphs";
    const lockedAudits = config.lockedGraphs.map((graph, index) =>
      auditLockedGraph(graph, index, config, tempRoot, exceptionFile, artifactDirectory),
    );
    const reports = [
      { label: SOURCE_GRAPH.label, result: sourceResult },
      { label: "reviewed archive graph", result: archiveResult },
      ...config.lockedGraphs.map((graph, index) => ({
        label: lockedAudits[index]!.identity.label,
        threshold: graph.severityThreshold ?? config.severityThreshold,
        result: lockedAudits[index]!.result,
      })),
    ];
    auditStage = "audit-policy";
    assertReviewedAuditReportsPass(reports, config.severityThreshold);

    auditStage = "receipts";
    emitAuditReceipt({
      artifactDirectory,
      graphId: SOURCE_GRAPH.id,
      reviewedNpmIdentity: config,
      packageJsonFile: targetRepositoryPath("package.json", "NemoClaw CLI package manifest"),
      packageLockFile: targetRepositoryPath("package-lock.json", "NemoClaw CLI lockfile"),
      rawReportFile: path.join(artifactDirectory, "source-graph.json"),
      registryOrigin: NPM_AUDIT_REGISTRY,
      result: sourceResult,
      threshold: config.severityThreshold,
    });
    emitAuditReceipt({
      artifactDirectory,
      graphId: config.archiveGraphId,
      reviewedNpmIdentity: config,
      packageJsonFile: path.join(archiveDirectory, "package.json"),
      packageLockFile: path.join(archiveDirectory, "package-lock.json"),
      preserveInputs: true,
      rawReportFile: path.join(artifactDirectory, "reviewed-archive-graph.json"),
      registryOrigin: NPM_AUDIT_REGISTRY,
      result: archiveResult,
      threshold: config.severityThreshold,
    });
    config.lockedGraphs.forEach((graph, index) => {
      emitAuditReceipt({
        artifactDirectory,
        expectedLockSha256: lockedAudits[index]!.identity.lockSha256,
        graphId: graph.id,
        reviewedNpmIdentity: config,
        packageJsonFile: targetRepositoryPath(
          path.join(graph.directory, "package.json"),
          `${graph.label} package manifest`,
        ),
        packageLockFile: targetRepositoryPath(
          path.join(graph.directory, "package-lock.json"),
          `${graph.label} lockfile`,
        ),
        rawReportFile: path.join(artifactDirectory, `locked-graph-${index + 1}.json`),
        registryOrigin: NPM_AUDIT_REGISTRY,
        result: lockedAudits[index]!.result,
        threshold: graph.severityThreshold ?? config.severityThreshold,
      });
    });
  } finally {
    const failedStage = auditStage;
    auditStage = "cleanup";
    makeTreeOwnerWritable(tempRoot);
    fs.rmSync(tempRoot, { recursive: true, force: true });
    auditStage = failedStage;
  }
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  let invokedPath: string;
  try {
    invokedPath = fs.realpathSync.native(path.resolve(process.argv[1]));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  return fs.realpathSync.native(fileURLToPath(import.meta.url)) === invokedPath;
}

function fatalAuditDiagnostic(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (message.startsWith("npm audit requires npm ")) {
    return "Reviewed npm audit requires its configured npm version.";
  }
  if (message.includes(" npm pack failed")) {
    return "Reviewed npm audit could not pack a reviewed archive.";
  }
  if (message.includes("refuses target-controlled npm config")) {
    return "Reviewed npm audit refused target-controlled npm configuration.";
  }
  if (message.includes("locked package must resolve from the reviewed npm registry origin")) {
    return "Reviewed npm audit rejected a package outside the reviewed npm registry.";
  }
  return "Reviewed npm audit failed.";
}

export function reportReviewedAuditFailure(error: unknown, stage = auditStage): never {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const category =
    typeof code === "string" &&
    ["ENOENT", "EACCES", "EPERM", "ENOTDIR", "EEXIST", "EROFS", "ENOSPC"].includes(code)
      ? code
      : error instanceof SyntaxError
        ? "invalid-json"
        : "rejected";
  console.error(`${fatalAuditDiagnostic(error)} [stage=${stage}; category=${category}]`);
  process.exit(1);
}

if (isMainModule()) {
  try {
    auditReviewedNpmGraphs(readTrustedAuditConfig());
  } catch (error) {
    reportReviewedAuditFailure(error);
  }
}

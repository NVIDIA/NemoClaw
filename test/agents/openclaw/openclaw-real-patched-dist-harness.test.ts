// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { qualifyArchiveCallers } from "../../helpers/openclaw-archive-caller-qualification";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";
import { interruptMetadataWrite } from "../../support/metadata-write-faults";
import { reviewedArchiveGraphManifest } from "../../../scripts/audit-reviewed-npm-graph.mts";

import { patchOpenClawContainerRestart } from "../../../scripts/lib/patch-openclaw-container-restart.mts";
import { verifyInstalledNpmLock } from "../../../scripts/lib/reviewed-npm-archive.mts";
import { remediateOpenClawRuntimeDependencies } from "../../../scripts/lib/remediate-openclaw-runtime-dependencies.mts";
import {
  buildConfig,
  buildManagedInferenceSafeguardCompaction,
} from "../../../scripts/generate-openclaw-config.mts";
import { baseOpenClawGenerationEnv } from "../../helpers/openclaw-env-fixture";
import { proveRealOpenClawAgentOwnership } from "../../helpers/openclaw-real-agent-ownership-proof";
import { runRealOpenClawDisabledSearchProof } from "../../helpers/openclaw-real-disabled-search-proof";
import { runRealOpenClawAgentReloadProof } from "../../helpers/openclaw-real-agent-reload-proof";
import { runRealOpenClawCompactionRetryProof } from "../../helpers/openclaw-real-compaction-retry-proof";
import { runRealOpenClawDeviceSelfApprovalProof } from "../../helpers/openclaw-real-device-self-approval-proof";
import { runRealOpenClawInstallPathProof } from "../../helpers/openclaw-real-install-path-proof";
import {
  runRealOpenClawMcpStartRetryProof,
  runMcpStartRetryScenarios,
} from "../../helpers/openclaw-real-mcp-start-retry-proof";
import { runRealOpenClawWorkerProxyProof } from "../../helpers/openclaw-real-worker-proxy-proof";
import {
  prepareRealOpenClawWorkerDirectory,
  proveRealOpenClawWorkerArchiveSelection,
} from "../../helpers/openclaw-real-worker-directory";

import { patchOpenClawAgentMessageInput } from "../../../scripts/lib/patch-openclaw-agent-message-input.mts";

const REPO_ROOT = path.join(import.meta.dirname, "../../..");
const DOCKERFILE = path.join(REPO_ROOT, "Dockerfile");
const PATCH_OPENCLAW_ISSUE_4434_DIAGNOSTICS = path.join(
  REPO_ROOT,
  "scripts",
  "patch-openclaw-issue-4434-diagnostics.mts",
);
const PATCH_OPENCLAW_SHARED_STATE_PERMISSIONS = path.join(
  REPO_ROOT,
  "scripts",
  "patch-openclaw-shared-state-permissions.mts",
);
const PATCH_OPENCLAW_MCP_RELIABILITY = path.join(
  REPO_ROOT,
  "scripts",
  "patch-openclaw-mcp-reliability.mts",
);
const PATCH_OPENCLAW_MANAGED_TRANSPORT_DIAGNOSTICS = path.join(
  REPO_ROOT,
  "scripts",
  "patch-openclaw-managed-transport-diagnostics.mts",
);
const PATCH_OPENCLAW_TOOL_CATALOG = path.join(
  REPO_ROOT,
  "scripts",
  "patch-openclaw-tool-catalog.mts",
);
const PATCH_OPENCLAW_NPM12_PACK_JSON = path.join(
  REPO_ROOT,
  "scripts",
  "lib",
  "patch-openclaw-npm12-pack-json.mts",
);
const OPENCLAW_VERSION_EXTRACTOR = path.join(REPO_ROOT, "scripts", "extract-semver.sh");
const REAL_OPENCLAW_NODE_ENV = "NEMOCLAW_REAL_OPENCLAW_NODE";
const REVIEWED_RUNTIME = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "ci", "reviewed-npm-audit.json"), "utf8"),
) as { nodeVersion: string; npmVersion: string };
const REVIEWED_NODE_VERSION = REVIEWED_RUNTIME.nodeVersion;
const REVIEWED_NPM_VERSION = REVIEWED_RUNTIME.npmVersion;
// Focused patch scripts also scan the full generated dist. APFS cold-cache
// reads can exceed one minute, so keep them bounded without using unit-fixture
// timings as the real-artifact limit.
const PATCH_COMMAND_TIMEOUT_MS = 120_000;
// The 2026.10.5 distribution contains over 8,000 JavaScript modules. Repeated
// cold APFS scans exceeded five minutes locally; keep the Linux CI deadline
// unchanged while bounding the macOS artifact proof independently.
const DOCKERFILE_PATCH_TIMEOUT_MS = process.platform === "darwin" ? 600_000 : 300_000;
const REAL_DIST_TIMEOUT_MS = process.platform === "darwin" ? 1_200_000 : 600_000;

function readRequiredDockerArg(name: string): string {
  const match = fs
    .readFileSync(DOCKERFILE, "utf-8")
    .match(new RegExp(`^ARG ${name}=([^\\s]+)`, "m"));
  return match?.[1] ?? runtimeMismatch("missing", "pinned", `Dockerfile ARG ${name}`);
}

function dockerRunCommandBetween(startMarker: string, endMarker: string): string {
  const dockerfile = fs.readFileSync(DOCKERFILE, "utf-8");
  const start = dockerfile.indexOf(startMarker);
  const end = dockerfile.indexOf(endMarker, start);
  const runIndex = dockerfile.indexOf("RUN ", start);
  start >= 0 || runtimeMismatch(String(start), ">= 0", startMarker);
  end > start || runtimeMismatch(String(end), `> ${start}`, endMarker);
  runIndex >= start || runtimeMismatch(String(runIndex), `>= ${start}`, `RUN after ${startMarker}`);
  runIndex < end || runtimeMismatch(String(runIndex), `< ${end}`, `RUN before ${endMarker}`);
  return dockerfile
    .slice(runIndex, end)
    .trim()
    .replace(/^RUN\s+/, "")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n")
    .replace(/\\\n/g, " ")
    .replace(/\\\s*$/, "");
}

function createSedWrapper(tmp: string): string {
  const fakeBin = path.join(tmp, "bin");
  fs.mkdirSync(fakeBin);
  const sedWrapper = path.join(fakeBin, "sed");
  fs.writeFileSync(
    sedWrapper,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      'if [ "${1:-}" = "-i" ]; then',
      "  extended=0",
      '  if [ "${2:-}" = "-E" ]; then',
      "    extended=1",
      "    expr=$3",
      "    shift 3",
      "  else",
      "    expr=$2",
      "    shift 2",
      "  fi",
      '  for file in "$@"; do',
      '    tmp=$(mktemp "$file.nemoclaw-sed.XXXXXX")',
      '    if [ "$extended" = "1" ]; then',
      '      /usr/bin/sed -E "$expr" "$file" > "$tmp"',
      "    else",
      '      /usr/bin/sed "$expr" "$file" > "$tmp"',
      "    fi",
      '    mv "$tmp" "$file"',
      "  done",
      "  exit 0",
      "fi",
      'exec /usr/bin/sed "$@"',
    ].join("\n"),
    { mode: 0o755 },
  );
  return fakeBin;
}

function sha512SriContent(value: string | Buffer): string {
  return `sha512-${crypto.createHash("sha512").update(value).digest("base64")}`;
}

function sha512Sri(file: string): string {
  return sha512SriContent(fs.readFileSync(file));
}

function nativeStateAdmissionSource(file: string): string {
  const source = fs.readFileSync(file, "utf-8");
  return (
    source.match(
      /^function assertNoRetiredRuntimeStateFiles\(stateDir, env = process.env, homedir = os.homedir\) \{\n[\s\S]*?^\}/mu,
    )?.[0] ?? runtimeMismatch("missing", "one complete native retired-state admission guard", file)
  );
}

function runtimeMismatch(actual: string, expected: string, label: string): never {
  throw new Error(`${label}: expected ${expected}, got ${actual}`);
}

function requireRuntimeEqual(actual: string, expected: string, label: string): void {
  actual === expected || runtimeMismatch(actual, expected, label);
}

function requireRuntimeIncludes(actual: string, expected: string, label: string): void {
  actual.includes(expected) || runtimeMismatch(actual, `text containing ${expected}`, label);
}

function requireSpawnSuccess(
  result: { status: number | null; stdout?: string | null; stderr?: string | null },
  label: string,
): void {
  const detail = String(result.stderr || result.stdout || "").trim();
  requireRuntimeEqual(String(result.status), "0", detail ? `${label}: ${detail}` : label);
}

interface RealOpenClawNodeRuntime {
  executable: string;
  version: string;
}

function resolveRealOpenClawNodeRuntime(
  env: NodeJS.ProcessEnv = process.env,
): RealOpenClawNodeRuntime {
  const configured = env[REAL_OPENCLAW_NODE_ENV]?.trim();
  const executable = configured || process.execPath;
  path.isAbsolute(executable) ||
    runtimeMismatch(executable, "an absolute path", REAL_OPENCLAW_NODE_ENV);

  let executableStat: fs.Stats;
  try {
    executableStat = fs.statSync(executable);
    fs.accessSync(executable, fs.constants.X_OK);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    runtimeMismatch(detail, "an executable regular file", REAL_OPENCLAW_NODE_ENV);
  }
  executableStat.isFile() ||
    runtimeMismatch(executable, "an executable regular file", REAL_OPENCLAW_NODE_ENV);

  const versionProbe = spawnSync(executable, ["--version"], {
    encoding: "utf-8",
    timeout: 10_000,
  });
  requireSpawnSuccess(versionProbe, `probe ${REAL_OPENCLAW_NODE_ENV}`);
  const version = versionProbe.stdout.trim();
  version.match(/^v(\d+)\.(\d+)\.(\d+)$/u) ??
    runtimeMismatch(version, "a stable Node version", REAL_OPENCLAW_NODE_ENV);
  const reviewedVersion = `v${REVIEWED_NODE_VERSION}`;
  version === reviewedVersion ||
    runtimeMismatch(
      version,
      `Node ${REVIEWED_NODE_VERSION} (the reviewed CI and Dockerfile runtime)`,
      REAL_OPENCLAW_NODE_ENV,
    );

  return { executable, version };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function dockerfileRuntimePatchCommand(dist: string): string {
  return dockerRunCommandBetween(
    "# Native OpenClaw restart must reload",
    "# Keep OpenClaw 2026.9.1 scope-upgrade",
  )
    .replaceAll("/usr/local/lib/node_modules/openclaw/dist", shellQuote(dist))
    .replaceAll(
      "/usr/local/lib/nemoclaw/patch-openclaw-",
      path.join(REPO_ROOT, "scripts", "lib", "patch-openclaw-"),
    );
}

function dockerfilePatchCommand(dist: string): string {
  const legacy = dockerRunCommandBetween(
    "# Patch OpenClaw media fetch for proxy-only sandbox",
    "# Native OpenClaw restart must reload",
  )
    .replaceAll("/usr/local/lib/node_modules/openclaw/dist", dist)

    .replaceAll(
      "/scripts/lib/patch-openclaw-archive-ingress.mts",
      shellQuote(path.join(REPO_ROOT, "scripts/lib/patch-openclaw-archive-ingress.mts")),
    )

    .replaceAll(
      "/usr/local/lib/nemoclaw/patch-openclaw-plugin-source-root.mts",
      shellQuote(path.join(REPO_ROOT, "scripts/lib/patch-openclaw-plugin-source-root.mts")),
    )
    .replaceAll(
      "/usr/local/lib/nemoclaw/patch-openclaw-node-compile-cache.mts",
      shellQuote(path.join(REPO_ROOT, "scripts/lib/patch-openclaw-node-compile-cache.mts")),
    )
    .replaceAll(
      "/usr/local/lib/nemoclaw/patch-openclaw-worker-proxy.mts",
      JSON.stringify(path.join(REPO_ROOT, "scripts/lib/patch-openclaw-worker-proxy.mts")),
    )

    .replaceAll(
      "/usr/local/lib/nemoclaw/patch-openclaw-explicit-proxy.mts",
      shellQuote(path.join(REPO_ROOT, "scripts/lib/patch-openclaw-explicit-proxy.mts")),
    )
    .replaceAll("/usr/local/lib/nemoclaw/extract-semver", shellQuote(OPENCLAW_VERSION_EXTRACTOR));
  return `${legacy}\n${dockerfileRuntimePatchCommand(dist)}`;
}

function runDockerfilePatchBlock(dist: string, tmp: string, version: string) {
  const command = dockerfilePatchCommand(dist);
  const scriptPath = path.join(tmp, "patch-openclaw-dist.sh");
  fs.writeFileSync(
    scriptPath,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      `openclaw() { case "\${1:-}" in --version) printf 'OpenClaw ${version}\\n';; *) return 127;; esac; }`,
      command,
    ].join("\n"),
    { mode: 0o700 },
  );
  const fakeBin = createSedWrapper(tmp);
  return spawnSync("bash", [scriptPath], {
    encoding: "utf-8",
    env: { ...process.env, TMPDIR: tmp, PATH: `${fakeBin}:${process.env.PATH || ""}` },
    timeout: DOCKERFILE_PATCH_TIMEOUT_MS,
  });
}

function grepRealDist(dist: string, needle: string) {
  return spawnSync(
    "bash",
    [
      "-lc",
      `grep -RIlF --include='*.js' --include='*.mjs' ${shellQuote(needle)} ${shellQuote(dist)}`,
    ],
    {
      encoding: "utf-8",
      timeout: PATCH_COMMAND_TIMEOUT_MS,
    },
  );
}

interface PackCommandResult {
  status: number | null;
  stdout: string | null;
  stderr: string | null;
}

type PackReviewedTarball = (tarballUrl: string, destination: string) => PackCommandResult;

interface RealNpmPackMetadataResult {
  ok: boolean;
  error?: string;
  tarballName?: string;
  metadata?: {
    name?: string;
    version?: string;
    integrity?: string;
  };
}

type ResolveRealNpmPackArchiveMetadata = (params: {
  archivePath: string;
  timeoutMs: number;
}) => Promise<RealNpmPackMetadataResult>;

function requirePackMetadata(
  result: RealNpmPackMetadataResult,
  expected: { filename: string; integrity: string; name: string; version: string },
  label: string,
): void {
  result.ok ||
    runtimeMismatch(
      result.error ?? "metadata resolution failed",
      "successful archive metadata",
      label,
    );
  requireRuntimeEqual(
    JSON.stringify({
      filename: result.tarballName ?? "missing",
      integrity: result.metadata?.integrity ?? "missing",
      name: result.metadata?.name ?? "missing",
      version: result.metadata?.version ?? "missing",
    }),
    JSON.stringify(expected),
    label,
  );
}

function packReviewedTarball(tarballUrl: string, destination: string): PackCommandResult {
  const runPack = () =>
    spawnSync(
      "npm",
      ["pack", tarballUrl, "--allow-remote=all", "--pack-destination", destination, "--silent"],
      {
        encoding: "utf-8",
        timeout: 90000,
      },
    );
  const first = runPack();
  return first.status === 0 ? first : runPack();
}

function verifyTarExtractionCallers(executable: string, runtime: string): void {
  const proof = path.join(REPO_ROOT, "test/helpers/openclaw-tar-extraction-proof.mts");
  requireSpawnSuccess(
    spawnSync(executable, [proof, runtime], { encoding: "utf8", timeout: 40_000 }),
    "exercise published tar callers with a valid archive and a broken hard link",
  );
}

function materializeReviewedTarball(
  tarballUrl: string,
  destination: string,
  expectedIntegrity: string,
  packTarball: PackReviewedTarball = packReviewedTarball,
): string {
  const pack = packTarball(tarballUrl, destination);
  requireSpawnSuccess(pack, "npm pack reviewed OpenClaw tarball");

  const reportedFilenames = (pack.stdout ?? "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  reportedFilenames.length === 1 ||
    runtimeMismatch(
      String(reportedFilenames.length),
      "exactly one archive",
      "npm pack reviewed OpenClaw tarball archive count",
    );

  const filename = reportedFilenames[0] as string;
  const filenameParts = filename.split(/[\\/]+/);
  const unsafeFilename =
    path.isAbsolute(filename) ||
    filename === "." ||
    filename === ".." ||
    filename.includes("/") ||
    filename.includes("\\") ||
    filenameParts.includes("..") ||
    filenameParts.includes("");
  !unsafeFilename ||
    runtimeMismatch(
      filename,
      "one safe archive filename",
      "npm pack reviewed OpenClaw tarball unsafe archive filename",
    );

  const packRoot = path.resolve(destination);
  const tarballPath = path.resolve(packRoot, filename);
  tarballPath.startsWith(`${packRoot}${path.sep}`) ||
    runtimeMismatch(tarballPath, `path under ${packRoot}`, "OpenClaw tarball path");
  fs.existsSync(tarballPath) || runtimeMismatch("missing", "present", tarballPath);
  requireRuntimeEqual(sha512Sri(tarballPath), expectedIntegrity, "OpenClaw tarball SRI");
  return tarballPath;
}

it("bounds reload-proof diagnostics while retaining the final gateway error", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "reload-diagnostics-"));
  try {
    fs.writeFileSync(
      path.join(root, "openclaw.mjs"),
      'process.stdout.write("x".repeat(128 * 1024), () => process.stderr.write("final-gateway-error", () => process.exit(1)));',
    );
    const error = await runRealOpenClawAgentReloadProof({
      dist: path.join(root, "dist"),
      nodeExecutable: process.execPath,
      gatewayConfig: { reload: { mode: "hybrid" } },
    }).catch((error: Error) => error);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("final-gateway-error");
    expect(message.length).toBeLessThanOrEqual(64 * 1024 + "gateway did not start: ".length);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("OpenClaw real patched-dist materialization guard", () => {
  it("applies the Dockerfile runtime patch selection before auditing the distribution", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-runtime-patch-"));
    const dist = path.join(tmp, "dist");
    fs.mkdirSync(path.join(dist, "cli"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ version: "2026.10.5" }));
    fs.copyFileSync(
      path.join(import.meta.dirname, "fixtures/agent-message-input-10.5.js.txt"),
      path.join(dist, "agent-via-gateway-fixture.mjs"),
    );
    fs.copyFileSync(
      path.join(import.meta.dirname, "fixtures/gateway-container-restart-10.5.js.txt"),
      path.join(dist, "cli/gateway-lifecycle.runtime.js"),
    );
    fs.copyFileSync(
      path.join(import.meta.dirname, "fixtures/gateway-proxy-signal-handlers-10.5.js.txt"),
      path.join(dist, "cli/run-main.js"),
    );
    fs.copyFileSync(
      path.join(import.meta.dirname, "fixtures/gateway-state-snapshot-admission-10.5.js.txt"),
      path.join(dist, "openclaw-state-db-readonly-fixture.mjs"),
    );
    fs.writeFileSync(
      path.join(dist, "lifecycle-fixture.js"),
      `async function runSafeGatewayRestart(opts, target) {
\tconst result = await callGatewayCli({
\t\tmethod: "gateway.restart.request",
\t\tparams,
\t});
\treturn result;
}`,
    );
    try {
      expect(() => patchOpenClawAgentMessageInput(dist, true)).toThrow("patch is missing");
      const result = spawnSync("bash", ["-c", dockerfileRuntimePatchCommand(dist)], {
        encoding: "utf8",
        timeout: PATCH_COMMAND_TIMEOUT_MS,
      });
      requireSpawnSuccess(result, "apply Dockerfile runtime patches to parser fixtures");
      expect(() => patchOpenClawAgentMessageInput(dist, true)).not.toThrow();
      expect(() => patchOpenClawContainerRestart(dist, true)).not.toThrow();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("maps container-only patch helpers to their repository fixtures", () => {
    const command = dockerfilePatchCommand("/tmp/reviewed-openclaw-dist");

    expect(command).not.toContain("/usr/local/lib/nemoclaw/extract-semver");
    expect(command).toContain(shellQuote(OPENCLAW_VERSION_EXTRACTOR));
    expect(command).toContain("for patch in container-restart agent-message-input");
    expect(command).not.toContain("/usr/local/lib/nemoclaw/patch-openclaw-");
    expect(command).toContain(path.join(REPO_ROOT, "scripts", "lib", "patch-openclaw-"));
  });

  // source-shape-contract: security -- The real artifact harness must reject every Node runtime except the exact version reviewed for CI and production images
  it("rejects an unsupported explicit real-dist Node runtime before OpenClaw starts", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-openclaw-node-runtime-"));
    try {
      const fakeNode = path.join(tmp, "node");
      fs.writeFileSync(fakeNode, "#!/bin/sh\nprintf 'v22.22.2\\n'\n", { mode: 0o700 });

      expect(() => resolveRealOpenClawNodeRuntime({ [REAL_OPENCLAW_NODE_ENV]: fakeNode })).toThrow(
        `Node ${REVIEWED_NODE_VERSION}`,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // source-shape-contract: security -- The real artifact harness must accept the exact reviewed Node runtime before downloading or executing OpenClaw artifacts
  it("accepts an explicit absolute Node runtime in the reviewed production lane", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-openclaw-node-runtime-"));
    try {
      const fakeNode = path.join(tmp, "node");
      fs.writeFileSync(fakeNode, `#!/bin/sh\nprintf 'v${REVIEWED_NODE_VERSION}\\n'\n`, {
        mode: 0o700,
      });

      expect(resolveRealOpenClawNodeRuntime({ [REAL_OPENCLAW_NODE_ENV]: fakeNode })).toEqual({
        executable: fakeNode,
        version: `v${REVIEWED_NODE_VERSION}`,
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects drifted tarball integrity before install can start", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-openclaw-drifted-dist-"));
    let installStarted = false;
    try {
      const fakePack: PackReviewedTarball = (_tarballUrl, destination) => {
        const filename = "openclaw-drifted.tgz";
        fs.writeFileSync(path.join(destination, filename), "drifted tarball");
        return {
          status: 0,
          stdout: filename,
          stderr: "",
        };
      };

      let failure: unknown;
      try {
        materializeReviewedTarball(
          "https://registry.npmjs.org/openclaw/-/openclaw-drifted.tgz",
          tmp,
          "sha512-reviewed-integrity",
          fakePack,
        );
        installStarted = true;
      } catch (caught) {
        failure = caught;
      }

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toMatch(/OpenClaw tarball SRI/);
      expect(installStarted).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects an unsafe reported tarball filename before install can start", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-openclaw-unsafe-dist-"));
    let installStarted = false;
    try {
      const fakePack: PackReviewedTarball = () => ({
        status: 0,
        stdout: "../package.tgz",
        stderr: "",
      });

      let failure: unknown;
      try {
        materializeReviewedTarball(
          "https://registry.npmjs.org/openclaw/-/openclaw-unsafe.tgz",
          tmp,
          "sha512-reviewed-integrity",
          fakePack,
        );
        installStarted = true;
      } catch (caught) {
        failure = caught;
      }

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toMatch(/unsafe archive filename/);
      expect(installStarted).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

it.skipIf(!process.env.NEMOCLAW_REAL_OPENCLAW_PROOF_DIST)(
  "the minimum supported OpenClaw caller blocks disabled search and substitute execution",
  async () => {
    await runRealOpenClawDisabledSearchProof({
      dist: process.env.NEMOCLAW_REAL_OPENCLAW_PROOF_DIST!,
      compatibilityMinimum: true,
    });
  },
);

describe.skipIf(process.env.NEMOCLAW_REAL_OPENCLAW_DIST_HARNESS !== "1")(
  "OpenClaw real patched-dist harness",
  () => {
    it.each(["openclaw-migration-2026.9.5-runtime", "openclaw-migration-2026.9.7-runtime"])(
      "%s completes archive extraction and rejects a broken hard link before writing",
      (graph) => {
        const runtime = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-tar-migration-"));
        try {
          const source = path.join(REPO_ROOT, "agents/openclaw", graph);
          fs.copyFileSync(path.join(source, "package.json"), path.join(runtime, "package.json"));
          fs.copyFileSync(
            path.join(source, "package-lock.json"),
            path.join(runtime, "package-lock.json"),
          );
          requireSpawnSuccess(
            spawnSync("npm", ["ci", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund"], {
              cwd: runtime,
              encoding: "utf8",
              timeout: PATCH_COMMAND_TIMEOUT_MS,
            }),
            "install the reviewed migration lock without scripts",
          );
          verifyTarExtractionCallers(resolveRealOpenClawNodeRuntime().executable, runtime);
        } finally {
          fs.rmSync(runtime, { recursive: true, force: true });
        }
      },
      REAL_DIST_TIMEOUT_MS,
    );

    // source-shape-contract: compatibility -- Exact installed plugin manifest bytes must survive interrupted remediation before retrying the real messaging consumers.
    it.each(["discord", "googlechat", "slack"])(
      "runs npm and messaging consumers after retrying an interrupted %s manifest write",
      (plugin) => {
        const nodeRuntime = resolveRealOpenClawNodeRuntime();
        const policy = JSON.parse(
          fs.readFileSync(path.join(REPO_ROOT, "ci/reviewed-npm-audit.json"), "utf8"),
        ) as {
          archiveTarVersion: string;
          archivePackages: Array<{ packageSpec: string; tarballUrl: string; integrity: string }>;
        };
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-openclaw105-consumers-"));
        try {
          const archives = [
            "openclaw@2026.10.5",
            "@openclaw/discord@2026.10.5",
            "@openclaw/googlechat@2026.10.5",
            "@openclaw/slack@2026.10.5",
          ].map((spec) => {
            const reviewed = policy.archivePackages.filter((entry) => entry.packageSpec === spec);
            requireRuntimeEqual(
              String(reviewed.length),
              "1",
              `unique reviewed archive for ${spec}`,
            );
            return materializeReviewedTarball(reviewed[0].tarballUrl, tmp, reviewed[0].integrity);
          });
          const runtime = path.join(tmp, "runtime");
          fs.mkdirSync(runtime);
          fs.writeFileSync(
            path.join(runtime, "package.json"),
            JSON.stringify(reviewedArchiveGraphManifest(policy.archiveTarVersion)),
          );
          const install = spawnSync(
            "npm",
            [
              "install",
              "--prefix",
              runtime,
              "--allow-file=all",
              "--ignore-scripts",
              "--omit=dev",
              "--no-audit",
              "--no-fund",
              ...archives,
            ],
            { encoding: "utf8", maxBuffer: 10 * 1024 * 1024, timeout: PATCH_COMMAND_TIMEOUT_MS },
          );
          requireSpawnSuccess(install, "install reviewed 2026.10.5 consumer graph without scripts");
          const manifest = path.join(runtime, "node_modules", "@openclaw", plugin, "package.json");
          const original = fs.readFileSync(manifest);
          const failure = interruptMetadataWrite(
            `"name": "@openclaw/${plugin}"`,
            (contents) => contents.indexOf('"zod": "4.6.6"') + '"zod": "4.6.6"'.length,
          );
          try {
            expect(() =>
              remediateOpenClawRuntimeDependencies(runtime, { updateLock: true }),
            ).toThrow("injected partial metadata write failure");
            const observed = fs.openSync(manifest, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
            try {
              expect(fs.readFileSync(observed)).toEqual(original);
            } finally {
              fs.closeSync(observed);
            }
          } finally {
            failure.mockRestore();
          }
          remediateOpenClawRuntimeDependencies(runtime, { updateLock: true });
          const npmResult = spawnSync(
            nodeRuntime.executable,
            [path.join(runtime, "node_modules/npm/bin/npm-cli.js"), "--version"],
            { encoding: "utf8", timeout: PATCH_COMMAND_TIMEOUT_MS },
          );
          requireSpawnSuccess(npmResult, "run remediated npm");
          expect(npmResult.stdout.trim()).toBe("12.2.1");
          const npxResult = spawnSync(
            nodeRuntime.executable,
            [path.join(runtime, "node_modules/npm/bin/npx-cli.js"), "--version"],
            { encoding: "utf8", timeout: PATCH_COMMAND_TIMEOUT_MS },
          );
          requireSpawnSuccess(npxResult, "run remediated npx");
          expect(npxResult.stdout.trim()).toBe("12.2.1");
          const consumer = spawnSync(
            nodeRuntime.executable,
            [
              "--input-type=module",
              "-e",
              String.raw`
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
const sdkRoot = path.join(process.argv[1], "node_modules/@openclaw/discord/node_modules/@discord/embedded-app-sdk");
const require = createRequire(path.join(sdkRoot, "package.json"));
assert.equal(require("zod/package.json").version, "4.6.6");
for (const sdk of [await import(pathToFileURL(path.join(sdkRoot, "output/index.mjs")).href), require(path.join(sdkRoot, "output/index.cjs"))]) {
  assert.ok(Object.keys(sdk.Commands).length > 0);
  assert.deepEqual(sdk.Responses.OpenExternalLinkResponse.parse({}), { opened: null });
  assert.deepEqual(sdk.Responses.OpenExternalLinkResponse.parse({ opened: true }), { opened: true });
}
`,
              runtime,
            ],
            { encoding: "utf8", timeout: PATCH_COMMAND_TIMEOUT_MS },
          );
          requireSpawnSuccess(
            consumer,
            "parse Discord SDK responses through remediated Zod in both module formats",
          );
          const messagingConsumer = spawnSync(
            nodeRuntime.executable,
            [
              "--input-type=module",
              "-e",
              String.raw`
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
const pluginRoot = path.join(process.argv[1], "node_modules/@openclaw");
const googleRoot = path.join(pluginRoot, "googlechat");
const googleRequire = createRequire(path.join(googleRoot, "package.json"));
assert.equal(googleRequire.resolve("zod/package.json"), path.join(googleRoot, "node_modules/zod/package.json"));
assert.equal(googleRequire("zod/package.json").version, "4.6.6");
const { googlechatPlugin } = await import(pathToFileURL(path.join(googleRoot, "dist/channel-plugin-api.js")).href);
const syntheticAccount = { client_email: "fixture@example.invalid", project_id: "fixture-project" };
const account = googlechatPlugin.config.resolveAccount({ channels: { googlechat: { serviceAccount: JSON.stringify(syntheticAccount) } } }, "default");
assert.deepEqual(account.credentials, syntheticAccount);
assert.equal(account.credentialSource, "inline");
const invalid = googlechatPlugin.config.resolveAccount({ channels: { googlechat: { serviceAccount: "[]" } } }, "default");
assert.equal(invalid.credentials, undefined);
assert.equal(invalid.credentialSource, "none");
const slackRoot = path.join(pluginRoot, "slack");
const slackRequire = createRequire(path.join(slackRoot, "package.json"));
assert.equal(slackRequire("zod/package.json").version, "4.6.6");
assert.equal(slackRequire("undici/package.json").version, "8.12.3");
const boltRoot = path.join(slackRoot, "node_modules/@slack/bolt");
const boltRequire = createRequire(path.join(boltRoot, "package.json"));
const expressRequire = createRequire(boltRequire.resolve("express"));
const bodyManifest = expressRequire.resolve("body-parser/package.json");
assert.equal(bodyManifest, path.join(boltRoot, "node_modules/body-parser/package.json"));
assert.equal(expressRequire("body-parser/package.json").version, "2.4.0");
const bodyRequire = createRequire(bodyManifest);
assert.equal(bodyRequire("qs/package.json").version, "6.16.1");
const contentTypeRoot = path.join(path.dirname(bodyManifest), "node_modules/content-type");
assert.equal(bodyRequire.resolve("content-type"), path.join(contentTypeRoot, "dist/index.js"));
assert.equal(bodyRequire(path.join(contentTypeRoot, "package.json")).version, "2.1.0");
const { ExpressReceiver } = slackRequire("@slack/bolt");
const receiver = new ExpressReceiver({ signingSecret: "synthetic-local-test-secret" });
const express = boltRequire("express");
receiver.app.post("/parser-proof", express.urlencoded({ extended: true }), (req, res) => res.json(req.body));
receiver.app.post("/json-proof", express.json(), (req, res) => res.json(req.body));
receiver.app.use((error, _req, res, _next) => res.status(error.status).json({ type: error.type }));
const server = createServer(receiver.app);
try {
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const origin = "http://127.0.0.1:" + server.address().port;
  const form = await fetch(origin + "/parser-proof", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "event[type]=message&event[text]=hello+world" });
  assert.equal(form.status, 200);
  assert.deepEqual(await form.json(), { event: { type: "message", text: "hello world" } });
  const json = await fetch(origin + "/json-proof", { method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify({ text: "hello" }) });
  assert.equal(json.status, 200);
  assert.deepEqual(await json.json(), { text: "hello" });
  const invalidJson = await fetch(origin + "/json-proof", { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
  assert.equal(invalidJson.status, 400);
  assert.deepEqual(await invalidJson.json(), { type: "entity.parse.failed" });
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
`,
              runtime,
            ],
            { encoding: "utf8", timeout: PATCH_COMMAND_TIMEOUT_MS },
          );
          requireSpawnSuccess(
            messagingConsumer,
            "resolve Google Chat accounts and parse Slack Bolt requests through remediated dependencies",
          );
        } finally {
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      },
      600000,
    );

    it(
      "materializes the reviewed tarball and applies NemoClaw's Dockerfile OpenClaw patches",
      async () => {
        const nodeRuntime = resolveRealOpenClawNodeRuntime();
        console.info(
          `OpenClaw real patched-dist Node runtime: ${nodeRuntime.version} (${nodeRuntime.executable})`,
        );
        const npmVersion = spawnSync("npm", ["--version"], {
          encoding: "utf-8",
          timeout: 10_000,
        });
        requireSpawnSuccess(npmVersion, "probe reviewed npm runtime");
        requireRuntimeEqual(
          npmVersion.stdout.trim(),
          REVIEWED_NPM_VERSION,
          "OpenClaw real patched-dist npm runtime",
        );
        const version = readRequiredDockerArg("OPENCLAW_VERSION");
        const integrity = readRequiredDockerArg("OPENCLAW_2026_10_5_INTEGRITY");
        const tarballUrl = readRequiredDockerArg("OPENCLAW_2026_10_5_TARBALL");
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-openclaw-real-dist-"));
        try {
          const tarballPath = materializeReviewedTarball(tarballUrl, tmp, integrity);

          const runtimeRoot = path.join(tmp, "runtime");
          fs.mkdirSync(runtimeRoot);
          fs.copyFileSync(
            path.join(REPO_ROOT, "agents/openclaw/openclaw-runtime/package.json"),
            path.join(runtimeRoot, "package.json"),
          );
          fs.copyFileSync(
            path.join(REPO_ROOT, "agents/openclaw/openclaw-runtime/package-lock.json"),
            path.join(runtimeRoot, "package-lock.json"),
          );
          const install = spawnSync(
            "npm",
            [
              "ci",
              "--prefix",
              runtimeRoot,
              "--ignore-scripts",
              "--omit=dev",
              "--no-audit",
              "--no-fund",
            ],
            {
              encoding: "utf-8",
              env: { ...process.env, NPM_CONFIG_CACHE: path.join(tmp, "npm-cache") },
              maxBuffer: 10 * 1024 * 1024,
              timeout: PATCH_COMMAND_TIMEOUT_MS,
            },
          );
          requireSpawnSuccess(install, "install reviewed OpenClaw runtime lock without scripts");
          remediateOpenClawRuntimeDependencies(runtimeRoot);
          const lockfilePath = path.join(runtimeRoot, "package-lock.json");
          const expectedLockSha256 = crypto
            .createHash("sha256")
            .update(fs.readFileSync(lockfilePath))
            .digest("hex");
          const verifyRuntimeGraph = () =>
            verifyInstalledNpmLock({
              installRoot: runtimeRoot,
              lockfilePath,
              expectedLockSha256,
              label: "real artifact harness runtime",
              omitDev: true,
            });
          verifyRuntimeGraph();

          verifyTarExtractionCallers(nodeRuntime.executable, runtimeRoot);
          const dist = path.join(runtimeRoot, "node_modules", "openclaw", "dist");
          fs.statSync(dist).isDirectory() || runtimeMismatch("not a directory", "directory", dist);

          const dockerPatch = runDockerfilePatchBlock(dist, tmp, version);
          requireSpawnSuccess(dockerPatch, "apply Dockerfile OpenClaw patches");
          qualifyArchiveCallers(nodeRuntime.executable, runtimeRoot);
          requireRuntimeIncludes(
            dockerPatch.stdout,
            `Patch 2 applied to OpenClaw ${version}`,
            "Patch 2",
          );
          requireRuntimeIncludes(
            dockerPatch.stdout,
            `Patch 2b applied to OpenClaw ${version}`,
            "Patch 2b",
          );
          requireRuntimeIncludes(
            dockerPatch.stdout,
            `Patch 4 applied to OpenClaw ${version}`,
            "Patch 4",
          );
          requireRuntimeIncludes(
            dockerPatch.stdout,
            `Patch 6 applied to OpenClaw ${version}`,
            "Patch 6",
          );
          const toolCatalogPatch = spawnSync(
            nodeRuntime.executable,
            [PATCH_OPENCLAW_TOOL_CATALOG, dist],
            { encoding: "utf-8", timeout: PATCH_COMMAND_TIMEOUT_MS },
          );
          requireSpawnSuccess(
            toolCatalogPatch,
            "apply managed llama.cpp compact tool catalog patch",
          );
          requireRuntimeIncludes(
            toolCatalogPatch.stdout,
            "OpenClaw compact tool catalog patched-native-llamacpp",
            "managed llama.cpp compact tool catalog patch output",
          );
          [
            "nemoclaw: validated OpenShell explicit proxy",
            "nemoclaw: OpenShell host gateway for web_fetch trusted env proxy",
            "nemoclaw: route unconfigured strict fetch through sandbox egress proxy",
            'mode: "trusted_env_proxy", auditContext: "cron-model-provider-preflight"',
            "nemoclaw llama.cpp compact native tool catalog (#11105)",
            "nemoclaw llama.cpp JSON-string tool-call input (#11105)",
          ].forEach((marker) => {
            const grep = grepRealDist(dist, marker);
            requireSpawnSuccess(grep, `find real-dist marker ${marker}`);
            grep.stdout.trim().length > 0 || runtimeMismatch("empty", "non-empty", marker);
          });

          const npm12Patch = spawnSync(
            nodeRuntime.executable,
            [PATCH_OPENCLAW_NPM12_PACK_JSON, dist, version],
            { encoding: "utf-8", timeout: PATCH_COMMAND_TIMEOUT_MS },
          );
          requireSpawnSuccess(npm12Patch, "apply npm 12 pack JSON compatibility patch");
          requireRuntimeIncludes(
            npm12Patch.stdout,
            "OpenClaw npm 12 pack JSON parser already-patched",
            "npm 12 pack JSON patch output",
          );
          const npm12PatchAudit = spawnSync(
            nodeRuntime.executable,
            [PATCH_OPENCLAW_NPM12_PACK_JSON, dist, version],
            { encoding: "utf-8", timeout: PATCH_COMMAND_TIMEOUT_MS },
          );
          requireSpawnSuccess(npm12PatchAudit, "audit npm 12 pack JSON compatibility patch");
          requireRuntimeIncludes(
            npm12PatchAudit.stdout,
            "OpenClaw npm 12 pack JSON parser already-patched",
            "npm 12 pack JSON patch idempotence",
          );

          const npm12ParserTargets = fs
            .readdirSync(dist)
            .filter((file) => /^install-source-utils-[A-Za-z0-9_-]+\.m?js$/u.test(file))
            .map((file) => path.join(dist, file))
            .filter((file) =>
              fs.readFileSync(file, "utf-8").includes("resolveNpmJsonEntries(parsed)"),
            );
          requireRuntimeEqual(
            String(npm12ParserTargets.length),
            "1",
            "npm 12 pack JSON real parser target count",
          );
          const realParserModule = (await import(
            `${pathToFileURL(npm12ParserTargets[0] as string).href}?nemoclaw-npm12-proof=1`
          )) as Record<string, unknown>;
          const realMetadataResolvers = Object.values(realParserModule).filter(
            (value): value is ResolveRealNpmPackArchiveMetadata =>
              typeof value === "function" && value.name === "resolveNpmPackArchiveMetadata",
          );
          requireRuntimeEqual(
            String(realMetadataResolvers.length),
            "1",
            "npm 12 pack JSON real metadata resolver count",
          );
          const resolveRealMetadata = realMetadataResolvers[0] as ResolveRealNpmPackArchiveMetadata;
          requirePackMetadata(
            await resolveRealMetadata({
              archivePath: tarballPath,
              timeoutMs: PATCH_COMMAND_TIMEOUT_MS,
            }),
            {
              filename: path.basename(tarballPath),
              integrity,
              name: "openclaw",
              version,
            },
            "npm 12 pack JSON real parser",
          );
          const fakeNpmBin = path.join(tmp, "npm-pack-shape-bin");
          fs.mkdirSync(fakeNpmBin);
          const fakeNpm = path.join(fakeNpmBin, "npm");
          const previousPath = process.env.PATH ?? "";
          const sentinelFilename = "npm12-shape-probe.tgz";
          const sentinelIntegrity = `sha512-${Buffer.alloc(64, 12).toString("base64")}`;
          const sentinelVersion = "0.0.0-npm12-shape-probe";
          const expectedMetadata = {
            filename: sentinelFilename,
            id: `openclaw@${sentinelVersion}`,
            integrity: sentinelIntegrity,
            name: "openclaw",
            version: sentinelVersion,
          };
          const expectedResult = {
            filename: sentinelFilename,
            integrity: sentinelIntegrity,
            name: "openclaw",
            version: sentinelVersion,
          };
          const resolveFixtureMetadata = async (output: unknown) => {
            fs.writeFileSync(
              fakeNpm,
              `#!/bin/sh\nprintf '%s\\n' ${shellQuote(JSON.stringify(output))}\n`,
              { mode: 0o700 },
            );
            return resolveRealMetadata({
              archivePath: tarballPath,
              timeoutMs: PATCH_COMMAND_TIMEOUT_MS,
            });
          };
          try {
            process.env.PATH = `${fakeNpmBin}:${previousPath}`;
            requirePackMetadata(
              await resolveFixtureMetadata([expectedMetadata]),
              expectedResult,
              "npm 12 pack JSON real parser array compatibility",
            );
            requirePackMetadata(
              await resolveFixtureMetadata(expectedMetadata),
              expectedResult,
              "npm 12 pack JSON real parser direct object compatibility",
            );
            requirePackMetadata(
              await resolveFixtureMetadata({ openclaw: expectedMetadata }),
              expectedResult,
              "npm 12 pack JSON real parser keyed object compatibility",
            );
          } finally {
            process.env.PATH = previousPath;
          }

          patchOpenClawAgentMessageInput(dist, true);

          patchOpenClawContainerRestart(dist);
          patchOpenClawContainerRestart(dist, true);

          const issue4434Patch = spawnSync(
            nodeRuntime.executable,
            [PATCH_OPENCLAW_ISSUE_4434_DIAGNOSTICS, dist],
            {
              encoding: "utf-8",
              timeout: PATCH_COMMAND_TIMEOUT_MS,
            },
          );
          requireSpawnSuccess(issue4434Patch, "apply #4434 diagnostics patch");
          requireRuntimeIncludes(
            issue4434Patch.stdout,
            "patched OpenClaw #4434 diagnostics",
            "#4434 patch output",
          );

          const issue4434Audit = spawnSync(
            nodeRuntime.executable,
            [PATCH_OPENCLAW_ISSUE_4434_DIAGNOSTICS, "--audit", dist],
            {
              encoding: "utf-8",
              timeout: PATCH_COMMAND_TIMEOUT_MS,
            },
          );
          requireSpawnSuccess(issue4434Audit, "audit #4434 diagnostics patch");
          requireRuntimeIncludes(
            issue4434Audit.stdout,
            "assistant error formatter:",
            "#4434 assistant error formatter audit",
          );
          requireRuntimeIncludes(
            issue4434Audit.stdout,
            "issue-4434-diagnostics: already-applied",
            "#4434 patch state audit",
          );

          const stateMigrationTargets = fs
            .readdirSync(dist)
            .filter((file) => /^state-migrations[.-].+\.m?js$/.test(file))
            .map((file) => path.join(dist, file))
            .filter((file) =>
              fs
                .readFileSync(file, "utf-8")
                .includes(
                  "function assertNoRetiredRuntimeStateFiles(stateDir, env = process.env, homedir = os.homedir) {",
                ),
            );
          requireRuntimeEqual(
            String(stateMigrationTargets.length),
            "1",
            "native retired-state admission target count",
          );
          const stateMigrationIntegrity = stateMigrationTargets.map((file) =>
            sha512SriContent(nativeStateAdmissionSource(file)),
          );

          const sharedStatePatch = spawnSync(
            nodeRuntime.executable,
            [PATCH_OPENCLAW_SHARED_STATE_PERMISSIONS, dist],
            { encoding: "utf-8", timeout: PATCH_COMMAND_TIMEOUT_MS },
          );
          requireSpawnSuccess(sharedStatePatch, "apply shared-state permission patch");
          requireRuntimeIncludes(
            sharedStatePatch.stdout,
            "SQLite state permissions patched",
            "shared-state patch output",
          );

          const sharedStateAudit = spawnSync(
            nodeRuntime.executable,
            [PATCH_OPENCLAW_SHARED_STATE_PERMISSIONS, dist],
            { encoding: "utf-8", timeout: PATCH_COMMAND_TIMEOUT_MS },
          );
          requireSpawnSuccess(sharedStateAudit, "audit shared-state permission patch");
          requireRuntimeIncludes(
            sharedStateAudit.stdout,
            "SQLite state permissions already-patched",
            "shared-state patch idempotence",
          );

          const webhookPatch = path.join(
            REPO_ROOT,
            "scripts",
            "lib",
            "patch-openclaw-webhook-completion.mts",
          );
          requireSpawnSuccess(
            spawnSync(nodeRuntime.executable, [webhookPatch, dist], {
              encoding: "utf8",
              timeout: PATCH_COMMAND_TIMEOUT_MS,
            }),
            "apply native webhook completion after shared-state patches",
          );
          requireSpawnSuccess(
            spawnSync(nodeRuntime.executable, [webhookPatch, "--audit", dist], {
              encoding: "utf8",
              timeout: PATCH_COMMAND_TIMEOUT_MS,
            }),
            "audit native webhook completion after shared-state patches",
          );

          const sharedStateTargets = fs
            .readdirSync(dist)
            .filter((file) => /^openclaw-state-db-.+\.m?js$/.test(file))
            .map((file) => path.join(dist, file))
            .filter((file) =>
              fs
                .readFileSync(file, "utf-8")
                .includes("/* nemoclaw: group-shared OpenClaw state */"),
            );
          requireRuntimeEqual(
            String(sharedStateTargets.length),
            "1",
            "shared-state patch target count",
          );
          const agentStateTargets = fs
            .readdirSync(dist)
            .filter((file) => /^openclaw-agent-db-.+\.m?js$/.test(file))
            .map((file) => path.join(dist, file))
            .filter((file) =>
              fs
                .readFileSync(file, "utf-8")
                .includes("/* nemoclaw: group-shared OpenClaw agent state */"),
            );
          requireRuntimeEqual(
            String(agentStateTargets.length),
            "1",
            "per-agent state patch target count",
          );
          const privateStoreTargets = fs
            .readdirSync(dist)
            .filter((file) => /^secret-file-.+\.m?js$/.test(file))
            .map((file) => path.join(dist, file))
            .filter((file) => {
              const source = fs.readFileSync(file, "utf-8");
              return (
                (source.includes("const PRIVATE_SECRET_DIR_MODE = 448;") &&
                  source.includes("const PRIVATE_SECRET_FILE_MODE = 384;")) ||
                (source.includes('from "@openclaw/fs-safe/secret";') &&
                  source.includes("PRIVATE_SECRET_DIR_MODE") &&
                  source.includes("PRIVATE_SECRET_FILE_MODE") &&
                  (source.includes("writeSecretFileAtomic as writePrivateSecretFileAtomic") ||
                    (source.includes("async function writePrivateSecretFileAtomic(params) {") &&
                      source.includes("await tightenSecretDirectoryModes(params);") &&
                      source.includes("await writeSecretFileAtomic(params);"))))
              );
            });
          requireRuntimeEqual(
            String(privateStoreTargets.length),
            "1",
            "owner-only private-store target count",
          );
          requireRuntimeEqual(
            String(
              privateStoreTargets.some((file) =>
                fs
                  .readFileSync(file, "utf-8")
                  .includes("/* nemoclaw: group-shared OpenClaw private store */"),
              ),
            ),
            "false",
            "generic private-store sharing marker",
          );
          stateMigrationTargets.forEach((file, index) => {
            requireRuntimeEqual(
              sha512SriContent(nativeStateAdmissionSource(file)),
              stateMigrationIntegrity[index],
              "native retired-state admission remains unchanged",
            );
          });
          const fileStoreTargets = fs
            .readdirSync(dist)
            .filter((file) => /^(?:file-store|private-file-store)-.+\.m?js$/.test(file))
            .map((file) => path.join(dist, file))
            .filter((file) => {
              const source = fs.readFileSync(file, "utf-8");
              return (
                (source.includes("function fileStore(options) {") &&
                  source.includes("function fileStoreSync(options) {") &&
                  source.includes("const dirMode = options.dirMode ?? 448;") &&
                  source.includes("const mode = options.mode ?? 384;")) ||
                (source.includes(
                  'import { fileStore, fileStoreSync } from "@openclaw/fs-safe/store";',
                ) &&
                  source.includes("function privateFileStore(rootDir) {") &&
                  source.includes("function privateFileStoreSync(rootDir) {") &&
                  source.split("private: true").length === 3)
              );
            });
          requireRuntimeEqual(
            String(fileStoreTargets.length),
            "1",
            "owner-only file-store defaults target count",
          );
          requireRuntimeEqual(
            String(
              fileStoreTargets.some((file) =>
                fs
                  .readFileSync(file, "utf-8")
                  .includes("/* nemoclaw: group-shared OpenClaw file-store defaults */"),
              ),
            ),
            "false",
            "generic file-store sharing marker",
          );
          const modelsConfigTargets = fs
            .readdirSync(dist)
            .filter((file) => /^models-config-.+\.m?js$/.test(file))
            .map((file) => path.join(dist, file))
            .filter((file) =>
              fs
                .readFileSync(file, "utf-8")
                .includes("/* nemoclaw: group-shared OpenClaw models file */"),
            );
          requireRuntimeEqual(
            String(modelsConfigTargets.length),
            "1",
            "generated models file mode patch target count",
          );
          [
            ...sharedStateTargets,
            ...agentStateTargets,
            ...privateStoreTargets,
            ...stateMigrationTargets,
            ...fileStoreTargets,
            ...modelsConfigTargets,
          ].forEach((target) => {
            const syntax = spawnSync(nodeRuntime.executable, ["--check", target], {
              encoding: "utf-8",
              timeout: PATCH_COMMAND_TIMEOUT_MS,
            });
            requireSpawnSuccess(syntax, `validate reviewed OpenClaw dist syntax: ${target}`);
          });

          // These proofs use the already-installed reviewed runtime lock.
          // Keep the graph unchanged through every native behavioral proof.
          const mcpNpxPatch = spawnSync(
            nodeRuntime.executable,
            [path.join(REPO_ROOT, "scripts", "patch-openclaw-mcp-npx.mts"), dist],
            { encoding: "utf-8", timeout: PATCH_COMMAND_TIMEOUT_MS },
          );
          requireSpawnSuccess(mcpNpxPatch, "apply MCP npx normalization to the real distribution");
          const transportDiagnosticsPatch = spawnSync(
            nodeRuntime.executable,
            [PATCH_OPENCLAW_MANAGED_TRANSPORT_DIAGNOSTICS, dist],
            { encoding: "utf-8", timeout: PATCH_COMMAND_TIMEOUT_MS },
          );
          requireSpawnSuccess(
            transportDiagnosticsPatch,
            "apply managed transport diagnostics patch",
          );
          const transportDiagnosticsAudit = spawnSync(
            nodeRuntime.executable,
            [PATCH_OPENCLAW_MANAGED_TRANSPORT_DIAGNOSTICS, "--audit", dist],
            { encoding: "utf-8", timeout: PATCH_COMMAND_TIMEOUT_MS },
          );
          requireSpawnSuccess(
            transportDiagnosticsAudit,
            "audit managed transport diagnostics patch",
          );

          runRealOpenClawMcpStartRetryProof({
            dist,
            nodeExecutable: nodeRuntime.executable,
            patchScript: PATCH_OPENCLAW_MCP_RELIABILITY,
            timeoutMs: PATCH_COMMAND_TIMEOUT_MS,
          });

          await runRealOpenClawDisabledSearchProof({ dist });

          runRealOpenClawCompactionRetryProof({
            dist,
            nodeExecutable: nodeRuntime.executable,
            compaction: buildManagedInferenceSafeguardCompaction(
              "inference",
              "vllm-local",
              "https://inference.local/v1",
              "vllm.n1x.single.qwen3-6-35b-a3b-nvfp4",
              32768,
              4096,
            ),
            timeoutMs: PATCH_COMMAND_TIMEOUT_MS,
          });

          proveRealOpenClawAgentOwnership(dist, nodeRuntime.executable);

          await runRealOpenClawAgentReloadProof({
            gatewayConfig: buildConfig(baseOpenClawGenerationEnv()).gateway,
            dist,
            nodeExecutable: nodeRuntime.executable,
          });

          runRealOpenClawInstallPathProof({
            dist,
            nodeExecutable: nodeRuntime.executable,
            timeoutMs: PATCH_COMMAND_TIMEOUT_MS,
            tmp,
          });

          const workerStage = prepareRealOpenClawWorkerDirectory({
            dist,
            tmp,
            timeoutMs: PATCH_COMMAND_TIMEOUT_MS,
          });
          requireRuntimeEqual(
            String(workerStage.archived),
            "true",
            "10.5 publishes its worker graph as an archive",
          );
          const archivedWorkerDirectory = workerStage.directory;
          proveRealOpenClawWorkerArchiveSelection({
            dist,
            tmp,
            timeoutMs: PATCH_COMMAND_TIMEOUT_MS,
            nodeExecutable: nodeRuntime.executable,
          });
          runMcpStartRetryScenarios({
            dist,
            nodeExecutable: nodeRuntime.executable,
            timeoutMs: PATCH_COMMAND_TIMEOUT_MS,
            archivedWorkerDirectory,
            graph: "embedded",
          });
          runMcpStartRetryScenarios({
            dist,
            nodeExecutable: nodeRuntime.executable,
            timeoutMs: PATCH_COMMAND_TIMEOUT_MS,
            archivedWorkerDirectory,
            graph: "split",
          });
          await runRealOpenClawDeviceSelfApprovalProof({
            dist,
            archivedWorkerDirectory,
            nodeExecutable: nodeRuntime.executable,
            patchScript: path.join(REPO_ROOT, "scripts", "patch-openclaw-device-self-approval.mts"),
            timeoutMs: PATCH_COMMAND_TIMEOUT_MS,
            tmp,
            version,
          });
          runRealOpenClawWorkerProxyProof({
            dist,
            archivedWorkerDirectory,
            nodeExecutable: nodeRuntime.executable,
            timeoutMs: PATCH_COMMAND_TIMEOUT_MS,
            tmp,
          });
          const worker = path.join(
            workerStage.directory,
            workerStage.archived ? "sqlite-store.worker.mjs" : "worker.mjs",
          );
          const workerSource = fs.readFileSync(worker, "utf8");
          requireRuntimeIncludes(
            workerSource,
            "/* nemoclaw: worker media proxy */",
            "reviewed worker proxy patch",
          );
          requireRuntimeIncludes(
            workerSource,
            "/* nemoclaw: worker explicit proxy */",
            "reviewed worker proxy patch",
          );
          requireRuntimeIncludes(
            workerSource,
            "return fetchWithSsrFGuard(Zt?withTrustedEnvProxyGuardedFetchMode(Dn):withStrictGuardedFetchMode(Dn))",
            "native worker fetch retains the caller's host policy",
          );
          requireRuntimeEqual(
            String(workerSource.includes("const hostGatewayPolicy=")),
            "false",
            "worker fetch must not add implicit host admission",
          );
          requireRuntimeIncludes(
            workerSource,
            "/* nemoclaw: worker strict proxy */",
            "reviewed worker proxy patch",
          );
          requireRuntimeIncludes(
            workerSource,
            "/* nemoclaw: worker cron proxy */",
            "reviewed worker proxy patch",
          );
          requireRuntimeIncludes(
            workerSource,
            "/* nemoclaw: worker handshake timeout */",
            "reviewed worker proxy patch",
          );
          const syntaxFailures = workerStage.modifiedModules
            .map((module) => ({
              module,
              result: spawnSync(nodeRuntime.executable, ["--check", module], {
                encoding: "utf8",
                timeout: PATCH_COMMAND_TIMEOUT_MS,
              }),
            }))
            .filter(({ result }) => result.status !== 0);
          requireRuntimeEqual(
            JSON.stringify(syntaxFailures),
            "[]",
            "all modified worker modules parse",
          );
          requireSpawnSuccess(
            spawnSync(
              "python3",
              [
                path.join(REPO_ROOT, "test/helpers/openclaw-backup-roundtrip.py"),
                nodeRuntime.executable,
                dist,
              ],
              { encoding: "utf8", timeout: REAL_DIST_TIMEOUT_MS },
            ),
            "verify and restore a sample backup",
          );
          verifyRuntimeGraph();
        } finally {
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      },
      REAL_DIST_TIMEOUT_MS,
    );
  },
);

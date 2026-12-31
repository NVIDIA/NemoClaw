// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { vi } from "vitest";
import {
  extractInstallerPins,
  readOpenShellTrustRegistry,
  validateInstallerSources,
} from "../../scripts/checks/extract-installer-pins.mts";
import {
  CANDIDATE_OPENSHELL_SOURCES,
  CANDIDATE_OPENSHELL_TRUST_PATH,
} from "../../tools/e2e/candidate-openshell-trust.mts";
import {
  parseOpenShellTrustRegistry,
  openShellReleaseOrigins,
} from "../../scripts/checks/openshell-trust-data.mts";
import {
  V017_ASSET_DIGESTS,
  OPENSHELL_V0111_ASSET_DIGESTS,
  PINNED_OPEN_SHELL_V0110_SHA256,
} from "./openshell-release-fixtures";
import {
  copyTrustedInstallerVerifier,
  installerReleaseTemplate,
} from "./openshell-installer-template";

export const identity = { prNumber: 123, candidateSha: "a".repeat(40), baseSha: "b".repeat(40) };
export const version = "9.8.7";

export function fixture(selectedVersion = version) {
  const sources = Object.fromEntries(
    Object.entries(CANDIDATE_OPENSHELL_SOURCES).map(([key, path]) => [
      key,
      readFileSync(new URL(`../../${path}`, import.meta.url), "utf8"),
    ]),
  ) as Record<keyof typeof CANDIDATE_OPENSHELL_SOURCES, string>;
  const current = validateInstallerSources(sources);
  const registry = readOpenShellTrustRegistry();
  const historical = ["0.1.7", "0.1.10", "0.1.11", "0.1.12", "0.1.13"].includes(selectedVersion)
    ? registry.releases.find((entry) => entry.version === selectedVersion)
    : undefined;
  const release = structuredClone(
    historical ??
      current.installerReleases.find((entry) => entry.version === current.releaseVersion)!,
  );
  // The registry stores revocations globally; resolved releases carry a derived copy.
  delete release.revokedTemplateSha256;
  const prior = current.releaseVersion;
  release.version = selectedVersion;
  release.formula.url = `https://github.com/${openShellReleaseOrigins(selectedVersion).repository}/releases/download/v${selectedVersion}/openshell.rb`;
  release.supervisor!.image = openShellReleaseOrigins(selectedVersion).supervisor;
  if (!historical) release.sandboxBuilds = [{ required: false, sha256: "f".repeat(64) }];
  sources.blueprintSource = sources.blueprintSource.replaceAll(
    `"${prior}"`,
    `"${selectedVersion}"`,
  );
  if (historical && selectedVersion === "0.1.13") {
    // Keep the split-driver layout and avoid duplicating the retained release table.
    sources.installerSource = sources.installerSource.replace(
      /^    v0\.1\.13:[^\n]+\)\n      printf [^\n]+\n      ;;\n/gm,
      "",
    );
  } else if (historical) {
    sources.installerSource = installerReleaseTemplate(
      sources.installerSource,
      ["0.1.11", "0.1.12"].includes(selectedVersion) ? "0.1.12" : "0.1.10",
    );
    if (!["0.1.11", "0.1.12"].includes(selectedVersion))
      sources.installerSource = sources.installerSource.replace(
        /^    v[0-9.]+:openshell-driver-[^\n]+\)\n      printf [^\n]+\n      ;;\n/gm,
        "",
      );
  }
  sources.installerSource = sources.installerSource
    .replaceAll(`v${prior}:`, `v${selectedVersion}:`)
    .replaceAll(`MIN_VERSION="${prior}"`, `MIN_VERSION="${selectedVersion}"`)
    .replaceAll(`MAX_VERSION="${prior}"`, `MAX_VERSION="${selectedVersion}"`)
    .replace(
      '  case "$digest" in',
      historical
        ? '  case "$digest" in'
        : `  case "$digest" in\n    ${"f".repeat(64)})\n      printf '%s\\n' "${selectedVersion}"\n      ;;`,
    );
  if (historical) {
    const missingBuilds = release.sandboxBuilds.filter(
      ({ sha256 }) => !sources.installerSource.includes(sha256),
    );
    if (missingBuilds.length) {
      sources.installerSource = sources.installerSource.replace(
        '  case "$digest" in',
        `  case "$digest" in\n    ${missingBuilds.map(({ sha256 }) => sha256).join(" | ")})\n      printf '%s\\n' "${selectedVersion}"\n      ;;`,
      );
    }
  }
  sources.brevInstallerSource = sources.brevInstallerSource
    .replaceAll(`v${prior}:`, `v${selectedVersion}:`)
    .replaceAll(`OPENSHELL_VERSION="v${prior}"`, `OPENSHELL_VERSION="v${selectedVersion}"`);
  const supervisorHeader =
    "const OPENSHELL_SUPERVISOR_MANIFEST_DIGESTS: Readonly<Record<string, string>> = {\n";
  sources.supervisorRuntimeSource = sources.supervisorRuntimeSource
    .replace(
      supervisorHeader,
      historical
        ? supervisorHeader
        : `${supervisorHeader}  "${selectedVersion}": "${release.supervisor!.manifestDigest}",\n`,
    )
    .replace(
      `QUALIFIED_STABLE_OPENSHELL_VERSION = "${prior}"`,
      `QUALIFIED_STABLE_OPENSHELL_VERSION = "${selectedVersion}"`,
    );
  if (historical) {
    // Keep immutable historical artifacts; admit only this synthetic source template.
    const v0110 = PINNED_OPEN_SHELL_V0110_SHA256;
    const historicalDigests =
      selectedVersion === "0.1.11"
        ? OPENSHELL_V0111_ASSET_DIGESTS
        : ["0.1.12", "0.1.13"].includes(selectedVersion)
          ? new Map(
              extractInstallerPins(
                readFileSync(
                  new URL("../../scripts/install-openshell.sh", import.meta.url),
                  "utf8",
                ),
                { functionName: "openshell_pinned_sha256", sourceLabel: "historical fixture" },
              )
                .filter((pin) => pin.releaseVersion === selectedVersion)
                .map((pin) => [pin.asset, pin.sha256]),
            )
          : selectedVersion === "0.1.7"
            ? V017_ASSET_DIGESTS
            : new Map([
                ["openshell-x86_64-unknown-linux-musl.tar.gz", v0110.cliLinuxX64],
                ["openshell-aarch64-unknown-linux-musl.tar.gz", v0110.cliLinuxArm64],
                ["openshell-aarch64-apple-darwin.tar.gz", v0110.cliDarwinArm64],
                ["openshell-gateway-x86_64-unknown-linux-gnu.tar.gz", v0110.gatewayLinuxX64],
                ["openshell-gateway-aarch64-unknown-linux-gnu.tar.gz", v0110.gatewayLinuxArm64],
                ["openshell-gateway-aarch64-apple-darwin.tar.gz", v0110.gatewayDarwinArm64],
                ["openshell-sandbox-x86_64-unknown-linux-musl.tar.gz", v0110.sandboxLinuxX64],
                ["openshell-sandbox-aarch64-unknown-linux-musl.tar.gz", v0110.sandboxLinuxArm64],
                ["openshell.rb", v0110.formula],
                ...release.manifests.map(
                  ({ asset, sha256 }) => [asset, sha256] as [string, string],
                ),
              ]);
    // Bind each historical pin by asset; multiple release tables can share a digest.
    const historicalPins = (source: string) =>
      source.replace(
        /(^    v[0-9.]+:([^\n)]+)\)\n      printf [^\n]* ")[a-f0-9]{64}("\n      ;;)/gm,
        (_match, prefix: string, asset: string, suffix: string) => {
          if (!prefix.startsWith(`    v${selectedVersion}:`)) return _match;
          const digest = historicalDigests.get(asset);
          if (!digest) throw new Error(`Missing historical fixture digest: ${asset}`);
          return `${prefix}${digest}${suffix}`;
        },
      );
    sources.installerSource = historicalPins(sources.installerSource);
    sources.brevInstallerSource = historicalPins(sources.brevInstallerSource);
    release.installerTemplateSha256 = [
      ...new Set([
        ...release.installerTemplateSha256,
        ...(selectedVersion === "0.1.13"
          ? current.installerReleases.find((entry) => entry.version === current.releaseVersion)!
              .installerTemplateSha256
          : []),
        ...registry.releases.find((entry) => entry.version === "0.1.10")!.installerTemplateSha256,
        ...registry.releases.find((entry) => entry.version === "0.1.12")!.installerTemplateSha256,
      ]),
    ];
    release.brevTemplateSha256 = [
      ...new Set([
        ...release.brevTemplateSha256,
        ...current.installerReleases.find((entry) => entry.version === current.releaseVersion)!
          .brevTemplateSha256,
      ]),
    ];
  }
  const normalizedSupervisor = sources.supervisorRuntimeSource.replace(
    /(?<=const OPENSHELL_SUPERVISOR_MANIFEST_DIGESTS: Readonly<Record<string, string>> = \{\n)[\s\S]*?(?=\n\};)/u,
    "<normalized-supervisor-manifest-pins>",
  );
  release.supervisor!.runtimeTemplateSha256 = [
    ...new Set([
      ...release.supervisor!.runtimeTemplateSha256,
      createHash("sha256").update(normalizedSupervisor).digest("hex"),
    ]),
  ];
  const files: Record<string, string> = Object.fromEntries(
    Object.entries(CANDIDATE_OPENSHELL_SOURCES).map(([key, path]) => [
      path,
      sources[key as keyof typeof sources],
    ]),
  );
  files[CANDIDATE_OPENSHELL_TRUST_PATH] = JSON.stringify({
    ...registry,
    releases: [
      ...registry.releases.filter((entry) => !historical || entry.version !== selectedVersion),
      release,
    ],
  });
  const repository = { full_name: "NVIDIA/NemoClaw" };
  const approvals = [
    {
      id: 50,
      user: { type: "User", login: "reviewer" },
      submitted_at: "2026-10-14T00:00:00Z",
      state: "APPROVED",
      commit_id: identity.candidateSha,
    },
  ];
  const routes: Record<string, unknown> = {
    "/repos/NVIDIA/NemoClaw/pulls/123": {
      number: 123,
      state: "open",
      user: { login: "author" },
      head: { sha: identity.candidateSha, repo: repository },
      base: { sha: identity.baseSha, ref: "main", repo: repository },
    },
    "/repos/NVIDIA/NemoClaw/pulls/123/reviews?per_page=100&page=1": approvals,
    "/repos/NVIDIA/NemoClaw/collaborators/reviewer/permission": { role_name: "maintain" },
  };
  const request = vi.fn(async (path: string): Promise<unknown> => {
    if (
      path ===
      `/repos/NVIDIA/NemoClaw/compare/${identity.baseSha}...${identity.candidateSha}?per_page=1`
    )
      return {
        status: "ahead",
        base_commit: { sha: identity.baseSha },
        merge_base_commit: { sha: identity.baseSha },
        files: [],
      };
    const sourcePath = new URL(path, "https://api.github.com").pathname.replace(
      "/repos/NVIDIA/NemoClaw/contents/",
      "",
    );
    const content = files[sourcePath];
    if (sourcePath === "ci")
      return Object.keys(files)
        .filter((path) => path.startsWith("ci/"))
        .map((path) => ({ path, type: "file" }));
    return content === undefined
      ? routes[path]
      : {
          type: "file",
          path: sourcePath,
          encoding: "base64",
          size: Buffer.byteLength(content),
          content: Buffer.from(content).toString("base64"),
        };
  });
  return { files, sources, release, approvals, request };
}

export function runCoveredRegistry(
  consumer: "installer" | "version",
  scenario:
    | "older"
    | "empty"
    | "absent"
    | "absent-revoked"
    | "absent-untrusted"
    | "symlink"
    | "revoked"
    | "new-template"
    | "changed-artifact",
  temporaryRoots: string[],
) {
  const f = fixture();
  const root = mkdtempSync(join(tmpdir(), "older-candidate-trust-"));
  temporaryRoots.push(root);
  const trusted = join(root, "trusted");
  const candidate = join(root, "candidate");
  copyTrustedInstallerVerifier(new URL("../../", import.meta.url).pathname, trusted);
  const oldRegistry = parseOpenShellTrustRegistry(f.files[CANDIDATE_OPENSHELL_TRUST_PATH]!);
  const nextRelease = {
    ...structuredClone(f.release),
    version: "9.8.8",
    formula: {
      ...f.release.formula,
      url: "https://github.com/NVIDIA/OpenShell/releases/download/v9.8.8/openshell.rb",
    },
  };
  writeFileSync(
    join(trusted, CANDIDATE_OPENSHELL_TRUST_PATH),
    JSON.stringify({
      ...oldRegistry,
      releases: scenario === "absent-untrusted" ? [] : [...oldRegistry.releases, nextRelease],
      revokedTemplateSha256: scenario.endsWith("revoked")
        ? [...new Set([...oldRegistry.revokedTemplateSha256, ...f.release.installerTemplateSha256])]
        : scenario === "absent-untrusted"
          ? []
          : oldRegistry.revokedTemplateSha256,
    }),
  );
  const candidateRegistry = structuredClone(oldRegistry);
  const candidateRelease = candidateRegistry.releases.find((entry) => entry.version === version)!;
  if (scenario === "empty") candidateRegistry.releases = [];
  if (scenario === "new-template") candidateRelease.installerTemplateSha256 = ["0".repeat(64)];
  if (scenario === "changed-artifact") candidateRelease.formula.sha256 = "0".repeat(64);
  f.files[CANDIDATE_OPENSHELL_TRUST_PATH] = JSON.stringify(candidateRegistry);
  Object.entries(f.files).forEach(([path, source]) => {
    mkdirSync(dirname(join(candidate, path)), { recursive: true });
    writeFileSync(join(candidate, path), source);
  });
  if (scenario.startsWith("absent") || scenario === "symlink")
    rmSync(join(candidate, CANDIDATE_OPENSHELL_TRUST_PATH));
  if (scenario === "symlink")
    symlinkSync("missing.json", join(candidate, CANDIDATE_OPENSHELL_TRUST_PATH));
  // Exercise both real consumers against a distinct trusted checkout. Approval reads
  // fail so an older candidate cannot pass by accidentally obtaining fresh admission.
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { readFileSync, readdirSync } from 'node:fs';
       import { verifyCandidateInstallerTrust } from ${JSON.stringify(pathToFileURL(join(trusted, "tools/e2e/candidate-openshell-trust.mts")).href)};
       import { candidateOpenShellVersion } from ${JSON.stringify(pathToFileURL(join(trusted, "tools/e2e/candidate-openshell-version.mts")).href)};
       const identity = ${JSON.stringify(identity)};
       const root = ${JSON.stringify(candidate)};
       const request = async (url) => {
         const parsed = new URL(url, 'https://api.github.com');
         if (!parsed.pathname.startsWith('/repos/NVIDIA/NemoClaw/contents/'))
           throw new Error('fresh approval required');
         const path = parsed.pathname.slice('/repos/NVIDIA/NemoClaw/contents/'.length);
         if (path === 'ci') return readdirSync(root + '/ci', { withFileTypes: true }).map(entry => ({ path: 'ci/' + entry.name, type: entry.isFile() ? 'file' : 'symlink' }));
         const content = readFileSync(root + '/' + path);
         return { type: 'file', path, encoding: 'base64', size: content.length, content: content.toString('base64') };
       };
       const selected = ${JSON.stringify(consumer)} === 'installer'
         ? (await verifyCandidateInstallerTrust(root, identity, request)).releaseVersion
         : await candidateOpenShellVersion('NVIDIA/NemoClaw', identity.candidateSha, request, identity);
       process.stdout.write(selected);`,
    ],
    { cwd: candidate, encoding: "utf8" },
  );
}

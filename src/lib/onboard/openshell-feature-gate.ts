// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { OPENSHELL_MCP_POLICY_CAPABILITY_MARKER } from "../adapters/openshell/runtime-capabilities";

/**
 * Installation-integrity preflight shared by onboarding and install repair.
 *
 * This stays separate from either caller because it validates the selected
 * host-visible OpenShell component set, rejects mixed or stale installations,
 * and is also the single migration point for a future native capability
 * command. Supervisor artifacts that are not host-visible remain subject to
 * authoritative runtime policy verification. This gate does not authorize MCP
 * mutations.
 */

export const REQUIRED_OPENSHELL_MCP_FEATURES = [
  "request-body-credential-rewrite",
  "websocket-credential-rewrite",
  OPENSHELL_MCP_POLICY_CAPABILITY_MARKER,
] as const;

export const REQUIRED_OPENSHELL_SANDBOX_MCP_FEATURE = OPENSHELL_MCP_POLICY_CAPABILITY_MARKER;

function canonicalExecutableFile(candidate: string): string | null {
  try {
    const canonical = fs.realpathSync(candidate);
    if (!fs.statSync(canonical).isFile()) return null;
    fs.accessSync(canonical, fs.constants.R_OK | fs.constants.X_OK);
    return canonical;
  } catch {
    return null;
  }
}

function pathEntryExists(candidate: string): boolean {
  try {
    fs.lstatSync(candidate);
    return true;
  } catch {
    return false;
  }
}

const PINNED_SANDBOX_BUILD_VERSIONS = new Map<string, string>([
  // OpenShell v0.0.72 standalone sandbox binaries. The Docker driver only
  // bind-mounts these into the supervisor container, so the host may be too
  // old to execute `--version` (the release requires GLIBC_2.39).
  ["f9f991a24d10772ad5d24ae27a8ea6baad8cac671695bd90fcd0355e0e0ad198", "0.0.72"],
  ["32ca44fe7d9e6d332f2a753c6b8a1a6117b7388281dad9b5274d23ffc67e216f", "0.0.72"],
  // OpenShell v0.0.82 standalone sandbox binaries.
  ["145246049bd73c60452ac3c2b4b1801663196c8e2f80575af820289c78c1cf09", "0.0.82"],
  ["76bc19b70d9f1e1e9871307045796cd39cc7b8fc4c08ffc90593cc934f36d500", "0.0.82"],
  // OpenShell v0.0.99 standalone sandbox binaries.
  ["a4b0c38ed90a6dd4b4f312ad3727824a25ec478d88d4e65d22a82377b18e6214", "0.0.99"],
  ["f60ce5b76e4dbd645f690c8519852d261c8cf6a70b5fc56db329a23d68bc7b2e", "0.0.99"],
  // OpenShell v0.0.101 standalone sandbox binaries.
  ["a2704babbb468fd0a359bfdd9844de71095b730758541b4ca8cbab77d4018920", "0.0.101"],
  ["88300e35f153123e4dc3021c537834dd6c0a09665a4a6d3974cd285d512345c4", "0.0.101"],
  // OpenShell v0.0.106 standalone sandbox binaries.
  ["019301ec8618abbed8135e8d39dde7bea47e5e92813bbc17768550de34db59f8", "0.0.106"],
  ["0031c6b257a23ecc1a2333153918324f3af0005e68abde388858d682ec646c55", "0.0.106"],
  // OpenShell v0.0.116 standalone sandbox binaries.
  ["326ee26df8f8575ba761470757a12fe5c1cdc904ba064b81946692dd0328dd40", "0.0.116"],
  ["7052a87d2b46ef52ecc0f7c64b9bac008dd3010c467881b0648045334eb0ed1d", "0.0.116"],
  // OpenShell v0.1.2 standalone sandbox binaries.
  ["5b2178f3b64a6c96eff9ed61bd7feeada4b4a4b3c68f3664e3b8f4f2b264a9b1", "0.1.2"],
  ["9b527c257e7917d11cee34075369cdfb69a57764198da6e72cc0847cb9b427aa", "0.1.2"],
  // OpenShell v0.1.3 standalone sandbox binaries.
  ["38fe063f19c72680a1bc4b0c343a3ec5b7a5cb087a627faab5b2aefd9d50d094", "0.1.3"],
  ["23147b42d31bd0b13e1a9ed7b3834b8e6075836cba0872fffa9e7d481f6dd281", "0.1.3"],
  // OpenShell v0.1.5 standalone sandbox binaries.
  ["a048b1fd2acd78f44f50a4cf0e02cdefec691656f3941e92c5ec0e09a69990e2", "0.1.5"],
  ["65aa2a2afb96e7d1351c1d197ded7a966e20bcad68e18a58a94621a8f23769bc", "0.1.5"],
  // OpenShell v0.1.7 standalone sandbox binaries.
  ["b4ae1d60b238c84e290bcd08a962997e5c36ed04237fa59b09b5799b11363feb", "0.1.7"],
  ["d13966b032b07d75c917d3fbb7471e608edfdf1f25e9d922e5aa7c779cf6ad21", "0.1.7"],
  // OpenShell v0.1.12 standalone sandbox binaries.
  ["4f32694142b07b8e99fbe7825acb1690da14a1d388d5e945ea89259bfcfff47f", "0.1.12"],
  ["d258b6f8dda66b40d9a83daeae84c6f86634e61f6d11a45951ffde5ea74d1f86", "0.1.12"],
  // OpenShell v0.1.13 standalone sandbox binaries.
  ["cfed25ebeb6162ac770a467fbb996d567a41ba520b635e9eae6c6b43a338a1c5", "0.1.13"],
  ["c041cd69b54f7ea534265d54b2c027ffee0bcda7ba046e83a7a46b246a906be0", "0.1.13"],
  // OpenShell v0.1.14 standalone sandbox binaries.
  ["a44a2b63388450e544ac3e9bb261fb4d4aec3250e6570d789a4fb5724dd10516", "0.1.14"],
  ["09a8123f1d9c1720f18a270ad7534b3e97ce4989de93f32e5fa4e37f6ccfab9e", "0.1.14"],
  // OpenShell v0.1.10 standalone sandbox binaries.
  ["31c58b2d4acadd1fd9b13033522e77b55bd80e00fe51e786579b00d9597a4900", "0.1.10"],
  ["ccb9ad59659888333bcf9e54aeeaae129ec3d6bacc2850a8036d6ba09e060cdc", "0.1.10"],
  // OpenShell v0.1.9 standalone sandbox binaries.
  ["6c3afd40f40922c9c84be19460779c951b61c6c542aaa95e4c2c8a4b0e7f48c4", "0.1.9"],
  ["72b5e97099eda1c46f5b0d9a3e2b8d1d922c5a50a7108fb89950bc9d5c3d380f", "0.1.9"],
]);

export function pinnedOpenShellSandboxBuildVersion(sha256: string): string | null {
  return PINNED_SANDBOX_BUILD_VERSIONS.get(sha256.toLowerCase()) ?? null;
}

function executableSha256(candidate: string): string | null {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(candidate)).digest("hex");
  } catch {
    return null;
  }
}

export function resolveOpenShellComponentBuildVersion(
  candidate: string,
  componentRole: "cli" | "gateway" | "sandbox" | "compute-driver",
  digestFile: (path: string) => string | null = executableSha256,
): string | null {
  const result = spawnSync(candidate, ["--version"], {
    encoding: "utf8",
    timeout: 5_000,
  });
  if (result.status === 0 && !result.error) {
    const version = `${result.stdout}${result.stderr}`.match(/\d+\.\d+\.\d+\S*/)?.[0];
    if (version) return version;
  }

  // Never synthesize coherence from arbitrary version-like strings embedded
  // in a binary. The fallback is sandbox-only and exact-digest pinned.
  if (componentRole !== "sandbox") return null;
  const digest = digestFile(candidate);
  return digest ? pinnedOpenShellSandboxBuildVersion(digest) : null;
}

export function resolveOpenShellComputeDriverVersion(candidate: string): string | null {
  return resolveOpenShellComponentBuildVersion(candidate, "compute-driver");
}

function componentBuildVersionsMatch(left: string, right: string): boolean {
  if (left === right) return true;
  const leftGit = left.match(/^(.*\+g)([0-9a-f]{7,})$/i);
  const rightGit = right.match(/^(.*\+g)([0-9a-f]{7,})$/i);
  return Boolean(
    leftGit &&
    rightGit &&
    leftGit[1] === rightGit[1] &&
    (leftGit[2].startsWith(rightGit[2]) || rightGit[2].startsWith(leftGit[2])),
  );
}

// invalidState: a mixed or stale OpenShell installation appears feature-ready
// from version text alone. sourceBoundary: OpenShell owns component identity
// and the future native capability response; this scanner is an artifact and
// install-repair preflight only and never authorizes an MCP mutation.
// whyNotSourceFix: v0.0.116 has no structured installed-feature response.
// regressionTest: openshell-feature-gate.test.ts covers mixed roots, symlink
// farms, stale components, unreadable binaries, and the pinned sandbox digest.
// removalCondition: replace this scan when OpenShell exposes a versioned native
// capability command. Until then the running supervisor remains authoritative:
// MCP applies and exact-matches the generated policy with `policy set --wait`
// before provider credentials are created or updated.

export function hasRequiredOpenshellMessagingFeatures(options: {
  openshellBin: string | null;
  gatewayBin: string | null;
  sandboxBin: string | null;
  allowExternalGatewayBin?: boolean;
  allowExternalSandboxBin?: boolean;
  requireSandboxBin?: boolean;
}): boolean {
  if (!options.openshellBin) return false;
  const selectedOpenshellBin = path.resolve(options.openshellBin);
  const openshellBin = canonicalExecutableFile(selectedOpenshellBin);
  if (!openshellBin) return false;
  const openshellDir = path.dirname(openshellBin);
  const selectedGatewayBin = options.gatewayBin
    ? path.resolve(options.gatewayBin)
    : path.join(path.dirname(selectedOpenshellBin), "openshell-gateway");
  const requireSandboxBin = options.requireSandboxBin ?? true;
  const selectedSandboxBin = requireSandboxBin
    ? options.sandboxBin
      ? path.resolve(options.sandboxBin)
      : path.join(path.dirname(selectedOpenshellBin), "openshell-sandbox")
    : null;
  const gatewayBin = canonicalExecutableFile(selectedGatewayBin);
  const sandboxBin = selectedSandboxBin ? canonicalExecutableFile(selectedSandboxBin) : null;
  if ((options.gatewayBin || pathEntryExists(selectedGatewayBin)) && !gatewayBin) return false;
  if (
    selectedSandboxBin &&
    (options.sandboxBin || pathEntryExists(selectedSandboxBin)) &&
    !sandboxBin
  ) {
    return false;
  }
  if (gatewayBin && path.dirname(gatewayBin) !== openshellDir && !options.allowExternalGatewayBin) {
    return false;
  }
  if (sandboxBin && path.dirname(sandboxBin) !== openshellDir && !options.allowExternalSandboxBin) {
    return false;
  }
  const openshellVersion = resolveOpenShellComponentBuildVersion(openshellBin, "cli");
  if (!openshellVersion) return false;
  for (const [componentBin, componentRole] of [
    [gatewayBin, "gateway"],
    [sandboxBin, "sandbox"],
  ] as const) {
    if (!componentBin) continue;
    const componentVersion = resolveOpenShellComponentBuildVersion(componentBin, componentRole);
    if (!componentVersion || !componentBuildVersionsMatch(openshellVersion, componentVersion)) {
      return false;
    }
  }

  // Scan one selected component set. Do not union arbitrary PATH fallbacks or
  // let an explicit external component be rescued by a different sibling.
  const candidates = [openshellBin, gatewayBin, sandboxBin].filter(
    (candidate): candidate is string => candidate !== null,
  );

  const foundMarkers = new Set<string>();
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    let content: Buffer;
    let fd: number | null = null;
    try {
      fd = fs.openSync(candidate, "r");
      if (!fs.fstatSync(fd).isFile()) continue;
      content = fs.readFileSync(fd);
    } catch {
      return false;
    } finally {
      if (fd !== null) fs.closeSync(fd);
    }
    for (const marker of REQUIRED_OPENSHELL_MCP_FEATURES) {
      if (content.includes(Buffer.from(marker))) foundMarkers.add(marker);
    }
    if (REQUIRED_OPENSHELL_MCP_FEATURES.every((marker) => foundMarkers.has(marker))) break;
  }
  if (!REQUIRED_OPENSHELL_MCP_FEATURES.every((marker) => foundMarkers.has(marker))) return false;

  // OpenShell 0.1.2, 0.1.3, 0.1.5, 0.1.7, 0.1.9, 0.1.10, 0.1.12, and 0.1.13 enforce policy in the supervisor image. Only
  // their exact pinned sandbox artifacts use that split here; version text alone
  // cannot exempt another sandbox from the legacy marker check. Runtime policy
  // verification remains mandatory before credential or provider changes.
  const sandboxMarker = Buffer.from(REQUIRED_OPENSHELL_SANDBOX_MCP_FEATURE);
  if (sandboxBin) {
    try {
      const content = fs.readFileSync(sandboxBin);
      const pinnedVersion = pinnedOpenShellSandboxBuildVersion(
        crypto.createHash("sha256").update(content).digest("hex"),
      );
      return (
        content.includes(sandboxMarker) ||
        ((pinnedVersion === "0.1.2" ||
          pinnedVersion === "0.1.3" ||
          pinnedVersion === "0.1.5" ||
          pinnedVersion === "0.1.7" ||
          pinnedVersion === "0.1.9" ||
          pinnedVersion === "0.1.10" ||
          pinnedVersion === "0.1.12" ||
          pinnedVersion === "0.1.13" ||
          pinnedVersion === "0.1.14") &&
          pinnedVersion === openshellVersion)
      );
    } catch {
      return false;
    }
  }
  // VM drivers embed a compressed supervisor, so scanning their host binary is
  // neither sufficient nor reliable. Some VM/Docker installations expose no
  // supervisor host file at all.
  // Returning true here means only that no install repair can be justified
  // from host artifacts. The MCP command's authoritative runtime check loads
  // the exact generated protocol:mcp policy with --wait and exact-matches the
  // effective state before any credential or provider side effect.
  return true;
}

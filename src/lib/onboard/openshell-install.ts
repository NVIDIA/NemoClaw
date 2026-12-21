// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { GatewayOwner } from "./gateway-ownership";

export type OpenShellInstallResult = {
  installed?: boolean;
  localBin: string | null;
  futureShellPathHint: string | null;
};

export type OpenshellInstallVersionResolution =
  | {
      kind: "pin";
      version: string;
      latest: string | null;
      reason: "latest" | "max-cap";
    }
  | { kind: "no-max"; latest: string | null }
  | {
      kind: "incompatible";
      latest: string | null;
      min: string | null;
      max: string;
      message: string;
    };

const SEMVER_TRIPLE = /^[0-9]+\.[0-9]+\.[0-9]+$/;

/**
 * Sanitize an OpenShell release tag from an external source (GitHub release tag
 * name, blueprint field, env var) into a plain `X.Y.Z` version string. Returns
 * null for empty, leading-`-`, or non-semver-triple inputs so callers never
 * pass malformed strings into version comparison logic.
 */
export function parseOpenshellReleaseTag(tag: unknown): string | null {
  if (typeof tag !== "string") return null;
  const trimmed = tag.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("-")) return null;
  const stripped = trimmed.startsWith("v") ? trimmed.slice(1) : trimmed;
  if (!SEMVER_TRIPLE.test(stripped)) return null;
  return stripped;
}

/**
 * Pure resolver for which OpenShell release the installer should fetch.
 *
 * - If `options.max` is null, returns `kind: "no-max"` so callers leave the
 *   install path alone (legacy behaviour — script picks its own pin / latest).
 * - Otherwise, picks the highest entry of `available` inside the inclusive
 *   `[min, max]` range. A missing or malformed min leaves the lower bound open.
 *   Returns `kind: "incompatible"` when no release is in range.
 *
 * Malformed entries in `available` (empty string, leading `-`, non-semver) are
 * silently dropped. The shipped blueprint guarantees `max` is valid before it
 * reaches this function, but a defensive parse is also applied here.
 */
export function resolveOpenshellInstallVersion(
  available: readonly string[],
  options: { min?: string | null; max: string | null },
  helpers: { versionGte: (a: string, b: string) => boolean },
): OpenshellInstallVersionResolution {
  const sanitized = (available ?? [])
    .map((entry) => parseOpenshellReleaseTag(entry))
    .filter((entry): entry is string => entry !== null);
  sanitized.sort((a, b) => (helpers.versionGte(a, b) ? (a === b ? 0 : -1) : 1));
  const latest = sanitized[0] ?? null;

  const max = parseOpenshellReleaseTag(options.max);
  if (!max) {
    return { kind: "no-max", latest };
  }

  const min = parseOpenshellReleaseTag(options.min ?? null);
  const selected = sanitized.find(
    (entry) => helpers.versionGte(max, entry) && (min === null || helpers.versionGte(entry, min)),
  );
  if (selected) {
    return {
      kind: "pin",
      version: selected,
      latest,
      reason: selected === latest ? "latest" : "max-cap",
    };
  }

  return {
    kind: "incompatible",
    latest,
    min,
    max,
    message:
      `No OpenShell release in the supported range ${min ?? "0.0.0"} through ${max} is available ` +
      `(latest published: ${latest ?? "unknown"}). Use an OpenShell build in that range or update ` +
      "min_openshell_version and max_openshell_version in nemoclaw-blueprint/blueprint.yaml.",
  };
}

export type DockerDriverBinaryOverrides = {
  gatewayBin?: string | null;
  sandboxBin?: string | null;
  computeDriverBin?: string | null;
  vmDriverBin?: string | null;
};

export interface OnboardOpenShellInstallBindingDeps {
  getInstallDeps(exitProcess?: (code: number) => never): OpenShellInstallDeps;
  afterSuccessfulInstall(persistTrustedGatewayOwner?: (owner: GatewayOwner) => void): void;
}

export function createOnboardOpenShellInstallBindings(deps: OnboardOpenShellInstallBindingDeps): {
  areRequiredDockerDriverBinariesPresent(
    platform?: NodeJS.Platform,
    binaries?: DockerDriverBinaryOverrides,
    arch?: NodeJS.Architecture,
  ): boolean;
  ensureOpenshellForOnboard(
    exitProcess?: (code: number) => never,
    persistTrustedGatewayOwner?: (owner: GatewayOwner) => void,
  ): OpenShellInstallResult;
} {
  return {
    areRequiredDockerDriverBinariesPresent: (
      platform = process.platform,
      binaries = {},
      arch = process.arch,
    ) => areRequiredDockerDriverBinariesPresent(deps.getInstallDeps(), platform, binaries, arch),
    ensureOpenshellForOnboard: (
      exitProcess = (code) => process.exit(code),
      persistTrustedGatewayOwner,
    ) =>
      ensureOpenshellForOnboard(deps.getInstallDeps(exitProcess), {
        afterSuccessfulInstall: () => deps.afterSuccessfulInstall(persistTrustedGatewayOwner),
      }),
  };
}

export type OpenShellInstallDeps = {
  isLinuxDockerDriverGatewayEnabled: (
    platform?: NodeJS.Platform,
    arch?: NodeJS.Architecture,
  ) => boolean;
  resolveOpenShellGatewayBinary: () => string | null;
  resolveOpenShellSandboxBinary: () => string | null;
  resolveOpenShellComputeDriverBinary: () => string | null;
  getOpenShellComputeDriverVersion: (binary: string) => string | null;
  isOpenshellInstalled: () => boolean;
  installOpenshell: () => OpenShellInstallResult;
  getInstalledOpenshellVersion: (versionOutput?: string | null) => string | null;
  getBlueprintMinOpenshellVersion: () => string | null;
  getBlueprintMaxOpenshellVersion: () => string | null;
  runCaptureOpenshell: (args: string[], options?: { ignoreError?: boolean }) => string;
  shouldUseOpenshellDevChannel: () => boolean;
  isOpenshellDevVersion: (versionOutput: string | null) => boolean;
  versionGte: (a: string, b: string) => boolean;
  hasRequiredOpenshellMessagingFeatures: () => boolean;
  shouldAllowOpenshellAboveBlueprintMax: (versionOutput: string | null) => boolean;
  cliDisplayName: () => string;
  log: (message: string) => void;
  error: (message: string) => void;
  exit: (code: number) => never;
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
};

export function areRequiredDockerDriverBinariesPresent(
  deps: Pick<
    OpenShellInstallDeps,
    | "isLinuxDockerDriverGatewayEnabled"
    | "resolveOpenShellGatewayBinary"
    | "resolveOpenShellSandboxBinary"
    | "resolveOpenShellComputeDriverBinary"
    | "getOpenShellComputeDriverVersion"
  >,
  platform: NodeJS.Platform = process.platform,
  binaries: DockerDriverBinaryOverrides = {},
  arch: NodeJS.Architecture = process.arch,
): boolean {
  if (!deps.isLinuxDockerDriverGatewayEnabled(platform, arch)) return true;
  const gatewayBinary = Object.prototype.hasOwnProperty.call(binaries, "gatewayBin")
    ? binaries.gatewayBin
    : deps.resolveOpenShellGatewayBinary();
  const sandboxBinary = Object.prototype.hasOwnProperty.call(binaries, "sandboxBin")
    ? binaries.sandboxBin
    : deps.resolveOpenShellSandboxBinary();
  const computeDriverBinary = Object.prototype.hasOwnProperty.call(binaries, "computeDriverBin")
    ? binaries.computeDriverBin
    : deps.resolveOpenShellComputeDriverBinary();
  if (!gatewayBinary || !computeDriverBinary) return false;
  if (platform === "linux" && !sandboxBinary) return false;
  // Official OpenShell 0.1.13 uses the separately released 0.1.12 compute drivers.
  return deps.getOpenShellComputeDriverVersion(computeDriverBinary) === "0.1.12";
}

export function ensureOpenshellForOnboard(
  deps: OpenShellInstallDeps,
  options: { afterSuccessfulInstall?(): void } = {},
): OpenShellInstallResult {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  let openshellInstall: OpenShellInstallResult = {
    localBin: null,
    futureShellPathHint: null,
  };
  const minOpenshellVersion = deps.getBlueprintMinOpenshellVersion() ?? "0.1.13";

  if (deps.shouldUseOpenshellDevChannel()) {
    deps.error("");
    deps.error(
      "  ✗ NemoClaw requires exact stable OpenShell 0.1.13; the dev channel is not supported.",
    );
    deps.error("");
    deps.exit(1);
  }

  if (!deps.isOpenshellInstalled()) {
    deps.log("  openshell CLI not found. Installing...");
    openshellInstall = deps.installOpenshell();
    if (!openshellInstall.installed) {
      deps.error("  Failed to install openshell CLI.");
      deps.error("  Install manually: https://github.com/ai-openshell/openshell/releases");
      deps.exit(1);
    }
  } else {
    const currentVersion = deps.getInstalledOpenshellVersion();
    if (!currentVersion) {
      deps.log("  openshell version could not be determined. Reinstalling...");
      openshellInstall = deps.installOpenshell();
      if (!openshellInstall.installed) {
        deps.error("  Failed to reinstall openshell CLI.");
        deps.error("  Install manually: https://github.com/ai-openshell/openshell/releases");
        deps.exit(1);
      }
    } else {
      const currentVersionOutput = deps.runCaptureOpenshell(["--version"], {
        ignoreError: true,
      });
      const needsStableRelease = deps.isOpenshellDevVersion(currentVersionOutput);
      const needsDockerDriverBinaries =
        deps.isLinuxDockerDriverGatewayEnabled(platform, arch) &&
        !areRequiredDockerDriverBinariesPresent(deps, platform, {}, arch);
      const needsMessagingFeatures = !deps.hasRequiredOpenshellMessagingFeatures();
      const needsUpgrade =
        !deps.versionGte(currentVersion, minOpenshellVersion) ||
        needsStableRelease ||
        needsDockerDriverBinaries ||
        needsMessagingFeatures;
      if (needsUpgrade) {
        if (needsStableRelease) {
          deps.log(
            "  OpenShell development builds are unsupported. Reinstalling exact stable 0.1.13...",
          );
        } else if (needsDockerDriverBinaries) {
          const required =
            platform === "linux"
              ? "gateway, sandbox, and selected compute-driver"
              : "gateway and selected compute-driver";
          deps.log(
            `  OpenShell Docker-driver gateway onboarding requires the ${required} binaries and compute-driver version 0.1.12. Reinstalling...`,
          );
        } else if (needsMessagingFeatures) {
          deps.log(
            "  OpenShell is missing provider credential rewrite or MCP L7 policy support. Reinstalling...",
          );
        } else {
          deps.log(`  openshell ${currentVersion} is below minimum required version. Upgrading...`);
        }
        openshellInstall = deps.installOpenshell();
        if (!openshellInstall.installed) {
          deps.error("  Failed to upgrade openshell CLI.");
          deps.error("  Install manually: https://github.com/ai-openshell/openshell/releases");
          deps.exit(1);
        }
      }
    }
  }

  const openshellVersionOutput = deps.runCaptureOpenshell(["--version"], {
    ignoreError: true,
  });
  deps.log(`  \u2713 openshell CLI: ${openshellVersionOutput || "unknown"}`);
  const installedOpenshellVersion = deps.getInstalledOpenshellVersion(openshellVersionOutput);
  if (!installedOpenshellVersion) {
    deps.error("");
    deps.error("  \u2717 OpenShell version could not be determined after installation.");
    deps.error("    Install exact stable OpenShell 0.1.13 and retry.");
    deps.error("");
    deps.exit(1);
  }
  if (deps.isOpenshellDevVersion(openshellVersionOutput)) {
    deps.error("");
    deps.error("  ✗ OpenShell development builds are not supported by this NemoClaw release.");
    deps.error("    Install exact stable OpenShell 0.1.13 and retry.");
    deps.error("");
    deps.exit(1);
  }
  if (
    installedOpenshellVersion &&
    minOpenshellVersion &&
    !deps.versionGte(installedOpenshellVersion, minOpenshellVersion)
  ) {
    deps.error("");
    deps.error(
      `  \u2717 openshell ${installedOpenshellVersion} is below the minimum required by this NemoClaw release.`,
    );
    deps.error(`    blueprint.yaml min_openshell_version: ${minOpenshellVersion}`);
    deps.error("");
    deps.error("    Upgrade openshell and retry:");
    deps.error("      https://github.com/ai-openshell/openshell/releases");
    deps.error("    Or remove the existing binary so the installer can re-fetch a current build:");
    deps.error('      command -v openshell && rm -f "$(command -v openshell)"');
    deps.error("");
    deps.exit(1);
  }

  if (!deps.hasRequiredOpenshellMessagingFeatures()) {
    deps.error("");
    deps.error(
      "  \u2717 openshell is missing provider credential rewrite or MCP L7 policy support.",
    );
    deps.error("");
    deps.error("    Install a supported OpenShell build and retry:");
    deps.error("      https://github.com/ai-openshell/openshell/releases");
    deps.error("");
    deps.exit(1);
  }

  const maxOpenshellVersion = deps.getBlueprintMaxOpenshellVersion() ?? "0.1.13";
  if (
    installedOpenshellVersion &&
    maxOpenshellVersion &&
    !deps.versionGte(maxOpenshellVersion, installedOpenshellVersion) &&
    !deps.shouldAllowOpenshellAboveBlueprintMax(openshellVersionOutput)
  ) {
    deps.error("");
    deps.error(
      `  \u2717 openshell ${installedOpenshellVersion} is above the maximum supported by this NemoClaw release.`,
    );
    deps.error(`    blueprint.yaml max_openshell_version: ${maxOpenshellVersion}`);
    deps.error("");
    deps.error(
      `    Upgrade ${deps.cliDisplayName()} to a version that supports your OpenShell release,`,
    );
    deps.error("    or install a supported OpenShell version:");
    deps.error("      https://github.com/ai-openshell/openshell/releases");
    deps.error("");
    deps.exit(1);
  }

  if (!areRequiredDockerDriverBinariesPresent(deps, platform, {}, arch)) {
    deps.error(
      "  ✗ OpenShell requires gateway and supervisor binaries plus a selected compute driver at version 0.1.12 after installation.",
    );
    deps.error("    Reinstall exact stable OpenShell 0.1.13 and retry.");
    deps.exit(1);
  }

  if (openshellInstall.futureShellPathHint) {
    deps.log(
      `  Note: openshell was installed to ${openshellInstall.localBin} for this onboarding run.`,
    );
    deps.log(`  Future shells may still need: ${openshellInstall.futureShellPathHint}`);
    deps.log(
      "  Add that export to your shell profile, or open a new terminal before running openshell directly.",
    );
  }
  if (openshellInstall.installed === true) options.afterSuccessfulInstall?.();
  return openshellInstall;
}

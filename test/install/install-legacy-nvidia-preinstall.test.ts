// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { runCommand, runPreinstallUpgradeGuard } from "../support/openshell-upgrade-guard";

const INSTALLER_PAYLOAD = path.join(import.meta.dirname, "../..", "scripts", "install.sh");

vi.setConfig({ maxConcurrency: 4 });

describe("install.sh legacy NVIDIA Endpoints pre-retirement guard (#14323)", () => {
  it("stops before upgrade mutations for a legacy OpenClaw NVIDIA sandbox before retiring OpenShell (#14323)", async () => {
    const registryJson = JSON.stringify({
      sandboxes: {
        "upg-old": {
          name: "upg-old",
          provider: "nvidia-prod",
          model: "nvidia/nemotron-3.5-super-vl-120b-a12b",
          nemoclawVersion: "0.0.93",
          fromDockerfile: false,
        },
      },
    });
    const { result, cliLog, openshellLog, registry } = await runPreinstallUpgradeGuard(
      { NON_INTERACTIVE: "1" },
      {
        currentMaxOpenshellVersion: "0.0.116",
        currentMinOpenshellVersion: "0.0.116",
        hasOldCli: false,
        openshellVersion: "0.0.85",
        registryJson,
      },
    );

    const output = result.stdout + result.stderr;
    expect(result.status).not.toBe(0);
    expect(output).toContain('"upg-old"');
    expect(output).toContain("legacy NVIDIA Endpoints");
    expect(output).toContain("stopped before preparing the current CLI");
    expect(output).toContain(
      "https://github.com/NVIDIA/NemoClaw/blob/v0/docs/manage-sandboxes/transfer-state-manually.mdx",
    );
    expect(output).toContain("nemoclaw <sandbox> destroy --cleanup-gateway");
    expect(output).toContain("nemoclaw onboard --name <new-sandbox-name>");
    expect(output).toContain(
      "Upgrade blocked by incompatible legacy NVIDIA Endpoints sandbox configuration.",
    );
    expect(cliLog).toBe("");
    expect(openshellLog).toBe("");
    expect(registry).toBe(registryJson);
  });

  it("blocks a legacy OpenClaw NVIDIA sandbox with explicit openclaw agent or malformed attachment (#14323)", async () => {
    const registryJson = JSON.stringify({
      sandboxes: {
        "explicit-openclaw": {
          name: "explicit-openclaw",
          agent: "openclaw",
          provider: "nvidia-prod",
          nemoclawVersion: "0.0.93",
          fromDockerfile: false,
        },
        "bad-attachment": {
          name: "bad-attachment",
          agent: "openclaw",
          provider: "nvidia-prod",
          nativeNvidiaProviderAttachment: {
            schemaVersion: 1,
            profileId: "nemoclaw-nvidia-inference-v1",
            providerName: "nemoclaw-nvidia-prod-v1",
            providerId: "   ",
          },
          nemoclawVersion: "0.0.93",
          fromDockerfile: false,
        },
      },
    });
    const { result, cliLog, openshellLog, registry } = await runPreinstallUpgradeGuard(
      { NON_INTERACTIVE: "1" },
      {
        currentMaxOpenshellVersion: "0.0.116",
        currentMinOpenshellVersion: "0.0.116",
        hasOldCli: false,
        openshellVersion: "0.0.85",
        registryJson,
      },
    );

    const output = result.stdout + result.stderr;
    expect(result.status).not.toBe(0);
    expect(output).toContain('"bad-attachment"');
    expect(output).toContain('"explicit-openclaw"');
    expect(cliLog).toBe("");
    expect(openshellLog).toBe("");
    expect(registry).toBe(registryJson);
  });

  it("continues the upgrade for a native OpenClaw NVIDIA sandbox and non-OpenClaw nvidia-prod sandboxes (#14323)", async () => {
    const { result, cliLog, openshellLog } = await runPreinstallUpgradeGuard(
      { NON_INTERACTIVE: "1" },
      {
        currentMaxOpenshellVersion: "0.0.116",
        currentMinOpenshellVersion: "0.0.116",
        hasOldCli: false,
        openshellVersion: "0.0.85",
        registryJson: JSON.stringify({
          sandboxes: {
            "native-openclaw": {
              name: "native-openclaw",
              agent: "openclaw",
              provider: "nvidia-prod",
              nativeNvidiaProviderAttachment: {
                schemaVersion: 1,
                profileId: "nemoclaw-nvidia-inference-v1",
                providerName: "nemoclaw-nvidia-prod-v1",
                providerId: "prov-123",
              },
              nemoclawVersion: "0.0.148",
              fromDockerfile: false,
            },
            "hermes-box": {
              name: "hermes-box",
              agent: "hermes",
              provider: "nvidia-prod",
              nemoclawVersion: "0.0.148",
              fromDockerfile: false,
            },
          },
        }),
      },
    );

    expect(result.status).toBe(0);
    expect(cliLog).toContain("current:backup-all");
    expect(openshellLog).toContain("gateway remove nemoclaw");
  });

  it("ignores a legacy OpenClaw NVIDIA sandbox owned by a different gateway port (#14323)", async () => {
    const { result, cliLog, openshellLog } = await runPreinstallUpgradeGuard(
      {
        NEMOCLAW_GATEWAY_PORT: "9123",
        NON_INTERACTIVE: "1",
      },
      {
        currentMaxOpenshellVersion: "0.0.116",
        currentMinOpenshellVersion: "0.0.116",
        hasOldCli: false,
        openshellVersion: "0.0.85",
        registryJson: JSON.stringify({
          sandboxes: {
            selected: {
              name: "selected",
              gatewayPort: 9123,
              gatewayName: "nemoclaw-9123",
              provider: "nvidia-nim",
              nemoclawVersion: "0.0.148",
              fromDockerfile: false,
            },
            "legacy-other-gw": {
              name: "legacy-other-gw",
              gatewayPort: 9124,
              gatewayName: "nemoclaw-9124",
              provider: "nvidia-prod",
              nemoclawVersion: "0.0.93",
              fromDockerfile: false,
            },
          },
        }),
      },
    );

    expect(result.status).toBe(0);
    expect(result.stdout + result.stderr).not.toContain("legacy-other-gw");
    expect(cliLog).toContain("current:backup-all");
    expect(openshellLog).toContain("gateway remove nemoclaw-9123");
  });

  it("escapes a legacy OpenClaw NVIDIA sandbox name before printing the diagnostic (#14323)", async () => {
    const legacyName = "bad\u202e::error::forged";
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-legacy-nvidia-escape-"));
    try {
      const regFile = path.join(tmp, "sandboxes.json");
      fs.writeFileSync(
        regFile,
        JSON.stringify({
          sandboxes: {
            [legacyName]: {
              name: legacyName,
              provider: "nvidia-prod",
              nemoclawVersion: "0.0.93",
              fromDockerfile: false,
            },
          },
        }),
      );
      const result = await runCommand(
        "bash",
        [
          "-c",
          `source "${INSTALLER_PAYLOAD}" >/dev/null 2>&1
_CLI_BIN=nemoclaw
HOME="${tmp}"
require_compatible_legacy_nvidia_sandboxes "${regFile}"`,
        ],
        process.env,
      );
      const output = result.stdout + result.stderr;
      expect(result.status).not.toBe(0);
      expect(output).toContain('"bad\\u202e::error::forged"');
      expect(output).not.toContain(legacyName);
      expect(output).toContain(
        "Upgrade blocked by incompatible legacy NVIDIA Endpoints sandbox configuration.",
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("blocks a legacy OpenClaw NVIDIA sandbox even when NEMOCLAW_OPENSHELL_UPGRADE_PREPARED=1 (#14323)", async () => {
    const registryJson = JSON.stringify({
      sandboxes: {
        "upg-old": {
          name: "upg-old",
          provider: "nvidia-prod",
          nemoclawVersion: "0.0.93",
          fromDockerfile: false,
        },
      },
    });
    const { result, cliLog, openshellLog, registry } = await runPreinstallUpgradeGuard(
      {
        NON_INTERACTIVE: "1",
        NEMOCLAW_OPENSHELL_UPGRADE_PREPARED: "1",
      },
      {
        currentMaxOpenshellVersion: "0.0.116",
        currentMinOpenshellVersion: "0.0.116",
        hasOldCli: false,
        openshellVersion: "0.0.85",
        registryJson,
      },
    );

    const output = result.stdout + result.stderr;
    expect(result.status).not.toBe(0);
    expect(output).toContain(
      "Upgrade blocked by incompatible legacy NVIDIA Endpoints sandbox configuration.",
    );
    expect(cliLog).toBe("");
    expect(openshellLog).toBe("");
    expect(registry).toBe(registryJson);
  });
});

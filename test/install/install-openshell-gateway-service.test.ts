// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { sourceLoaderNodeOptions } from "../helpers/source-loader-options";
import { TEST_SYSTEM_PATH, writeExecutable } from "../helpers/installer-sourced-env";

const INSTALLER = path.join(import.meta.dirname, "../..", "install.sh");
const SERVICE_TEMPLATE = path.join(
  import.meta.dirname,
  "../..",
  "scripts",
  "lib",
  "openshell-gateway.service.in",
);
const RUNNING_AS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;
const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function makeTempRoot(): string {
  const root = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), "nemoclaw-install-gateway-service-"),
  );
  tempRoots.push(root);
  return root;
}

function servicePath(home: string, configHome = path.join(home, ".config")): string {
  return path.join(configHome, "systemd", "user", "nemoclaw-openshell-gateway.service");
}

function userGatewayBin(home: string): string {
  const binary = path.join(home, ".local", "bin", "openshell-gateway");
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  writeExecutable(binary, "#!/usr/bin/env bash\nexit 0\n");
  return binary;
}

function runInstallHelper(home: string, body: string, env: NodeJS.ProcessEnv = {}) {
  const platformBin = path.join(home, "test-platform-bin");
  fs.mkdirSync(platformBin, { recursive: true });
  writeExecutable(path.join(platformBin, "uname"), "#!/usr/bin/env bash\nprintf 'Linux\\n'\n");
  const { PATH: injectedPath, ...injectedEnv } = env;
  return spawnSync(
    "bash",
    ["-c", ["set -euo pipefail", `source ${JSON.stringify(INSTALLER)}`, body].join("\n")],
    {
      cwd: home,
      encoding: "utf-8",
      env: {
        ...process.env,
        HOME: home,
        PATH: `${platformBin}:${injectedPath ?? `${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}`}`,
        XDG_CONFIG_HOME: "",
        NEMOCLAW_REPO_ROOT: path.dirname(INSTALLER),
        ...injectedEnv,
      },
    },
  );
}

function stageService(home: string, gatewayBin: string, env: NodeJS.ProcessEnv = {}) {
  return runInstallHelper(
    home,
    [
      "upstream_openshell_gateway_user_service_installed() { return 1; }",
      `resolve_openshell_gateway_bin_for_service() { printf '%s\\n' ${JSON.stringify(gatewayBin)}; }`,
      "install_nemoclaw_openshell_gateway_user_service",
    ].join("\n"),
    env,
  );
}

function writeSystemctlStub(
  home: string,
  unitPath: string,
  gatewayBin: string,
  options: { failedMetadataProperty?: "ExecStart" | "FragmentPath"; fragmentPath?: string } = {},
) {
  const bin = path.join(home, "systemctl-bin");
  const log = path.join(home, "systemctl.log");
  const active = path.join(home, "gateway-service.active");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(active, "active\n");
  writeExecutable(
    path.join(bin, "systemctl"),
    [
      "#!/usr/bin/env bash",
      `printf '%s\\n' "$*" >> ${JSON.stringify(log)}`,
      'case "$*" in',
      '  "--user is-active --quiet nemoclaw-openshell-gateway.service")',
      `    test -f ${JSON.stringify(active)} || exit 3`,
      "    ;;",
      '  "--user show nemoclaw-openshell-gateway.service --property=FragmentPath --value")',
      options.failedMetadataProperty === "FragmentPath"
        ? "    exit 98"
        : `    printf '%s\\n' ${JSON.stringify(options.fragmentPath ?? unitPath)}`,
      "    ;;",
      '  "--user show nemoclaw-openshell-gateway.service --property=ExecStart --value")',
      options.failedMetadataProperty === "ExecStart"
        ? "    exit 98"
        : `    printf '{ path=%s ; argv[]=%s ; ignore_errors=no ; }\\n' ${JSON.stringify(gatewayBin)} ${JSON.stringify(gatewayBin)}`,
      "    ;;",
      '  "--user stop nemoclaw-openshell-gateway.service")',
      `    rm -f ${JSON.stringify(active)}`,
      "    ;;",
      "  *) exit 97 ;;",
      "esac",
      "",
    ].join("\n"),
  );
  return { bin, log };
}

function writeUpstreamSystemctlStub(
  home: string,
  options: {
    diagnostic?: string;
    execStart?: string;
    fragmentPath?: string;
    gatewayBin?: string;
    status?: number;
  },
) {
  const bin = path.join(home, "upstream-systemctl-bin");
  const log = path.join(home, "upstream-systemctl.log");
  const status = options.status ?? 0;
  fs.mkdirSync(bin, { recursive: true });
  const response =
    status === 0
      ? [
          `printf 'FragmentPath=%s\\n' ${JSON.stringify(options.fragmentPath ?? "")}`,
          options.execStart === undefined
            ? `printf 'ExecStart={ path=%s ; argv[]=%s ; ignore_errors=no ; }\\n' ${JSON.stringify(options.gatewayBin ?? "")} ${JSON.stringify(options.gatewayBin ?? "")}`
            : `printf 'ExecStart=%s\\n' ${JSON.stringify(options.execStart)}`,
        ]
      : [
          ...(options.diagnostic ?? "systemctl failed")
            .split(/\r?\n/)
            .map((line) => `printf '%s\\n' ${JSON.stringify(line)} >&2`),
          `exit ${status}`,
        ];
  writeExecutable(
    path.join(bin, "systemctl"),
    [
      "#!/usr/bin/env bash",
      `printf '%s\\n' "$*" >> ${JSON.stringify(log)}`,
      'case "$*" in',
      '  "--user show openshell-gateway.service --property=FragmentPath --property=ExecStart")',
      ...response.map((line) => `    ${line}`),
      "    ;;",
      "  *) exit 97 ;;",
      "esac",
      "",
    ].join("\n"),
  );
  return { bin, log };
}

function writeQualifiedDefaultPortActivation(home: string) {
  const gatewayBin = path.join(home, "usr", "bin", "openshell-gateway");
  const unitPath = path.join(home, ".config", "systemd", "user", "openshell-gateway.service");
  const activationPath = path.join(
    home,
    ".config",
    "systemd",
    "user",
    "default.target.wants",
    "openshell-gateway.service",
  );
  const gatewayEnv = path.join(home, ".config", "openshell", "gateway.env");
  const probeBin = path.join(home, "probe-bin");
  fs.mkdirSync(path.dirname(gatewayBin), { recursive: true });
  fs.mkdirSync(path.dirname(unitPath), { recursive: true });
  fs.mkdirSync(path.dirname(activationPath), { recursive: true });
  fs.mkdirSync(path.dirname(gatewayEnv), { recursive: true });
  fs.mkdirSync(probeBin, { recursive: true });
  writeExecutable(gatewayBin, "#!/usr/bin/env bash\nexit 0\n");
  fs.writeFileSync(
    unitPath,
    `[Service]\nEnvironmentFile=-%E/openshell/gateway.env\nExecStart=${gatewayBin}\n`,
  );
  fs.writeFileSync(gatewayEnv, "OPENSHELL_SERVER_PORT=8080\n");
  fs.symlinkSync(unitPath, activationPath);
  writeExecutable(path.join(probeBin, "lsof"), "#!/usr/bin/env bash\nexit 1\n");
  return { activationPath, gatewayBin, gatewayEnv, probeBin, unitPath };
}

function writeUnavailableUserManagerStub(home: string) {
  return writeUpstreamSystemctlStub(home, {
    diagnostic: "Failed to connect to bus: No medium found",
    status: 1,
  });
}

function qualifiedInstallBody(
  fixture: { gatewayBin: string; unitPath: string },
  commands: string[],
): string {
  return [
    "upstream_openshell_gateway_user_service_installed() { return 0; }",
    `trusted_upstream_openshell_gateway_unit_for_service() { [[ "$1" == ${JSON.stringify(fixture.unitPath)} ]]; }`,
    `trusted_upstream_openshell_gateway_bin_for_service() { [[ "$1" == ${JSON.stringify(fixture.gatewayBin)} ]]; }`,
    ...commands,
  ].join("\n");
}

function runCandidateCheck(home: string, env: NodeJS.ProcessEnv = {}) {
  return runInstallHelper(
    home,
    'candidate_gateway_port_is_available 8990 && echo "AVAILABLE" || echo "UNAVAILABLE"',
    env,
  );
}

function runForcedCandidateProbe(home: string, probeName: "ss" | "fuser", source: string) {
  const probeBin = path.join(home, `${probeName}-probe-bin`);
  fs.mkdirSync(probeBin, { recursive: true });
  writeExecutable(path.join(probeBin, probeName), source);
  return runInstallHelper(
    home,
    [
      `command_exists() { [[ "$1" == ${JSON.stringify(probeName)} ]]; }`,
      'candidate_gateway_port_is_available 8990 && echo "AVAILABLE" || echo "UNAVAILABLE"',
    ].join("\n"),
    { PATH: `${probeBin}:${TEST_SYSTEM_PATH}` },
  );
}

describe("install.sh OpenShell gateway service", () => {
  it("preserves an explicit trusted gateway after installing into a prepared directory (#14268)", () => {
    const home = makeTempRoot();
    const gatewayBin = userGatewayBin(home);
    const preparedBin = path.join(home, "bin");
    fs.mkdirSync(preparedBin);
    writeExecutable(path.join(preparedBin, "openshell"), "#!/usr/bin/env bash\nexit 0\n");
    writeExecutable(path.join(preparedBin, "openshell-gateway"), "#!/usr/bin/env bash\nexit 0\n");

    const result = runInstallHelper(
      home,
      [
        `NEMOCLAW_SOURCE_ROOT=${JSON.stringify(path.dirname(INSTALLER))}`,
        `_NEMOCLAW_PREPARED_OPENSHELL_INSTALL_DIR=${JSON.stringify(preparedBin)}`,
        "spin() { return 0; }",
        "upstream_openshell_gateway_user_service_installed() { return 1; }",
        "maybe_install_openshell_during_install force",
        'printf "SELECTED_CLI=%s\\n" "$(command -v openshell)"',
      ].join("\n"),
      {
        PATH: `${preparedBin}:${path.dirname(gatewayBin)}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}`,
        XDG_BIN_HOME: "",
        NEMOCLAW_GATEWAY_PORT: "8080",
        NEMOCLAW_DEFER_OPENSHELL_INSTALL: "0",
        NEMOCLAW_OPENSHELL_GATEWAY_BIN: gatewayBin,
      },
    );

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain(`SELECTED_CLI=${path.join(preparedBin, "openshell")}`);
    expect(fs.readFileSync(servicePath(home), "utf-8")).toContain(`ExecStart=${gatewayBin}`);
  });

  it.each(["user-local", "system-local"])(
    "stages the shared Linux template for a %s binary (#6903)",
    (installKind) => {
      const home = makeTempRoot();
      const configHome = path.join(home, "xdg-config");
      const gatewayBin =
        installKind === "user-local" ? userGatewayBin(home) : "/usr/local/bin/openshell-gateway";

      const result = stageService(home, gatewayBin, { XDG_CONFIG_HOME: configHome });
      const unit = fs.readFileSync(servicePath(home, configHome), "utf-8");

      expect(result.status).toBe(0);
      expect(unit).toBe(
        fs
          .readFileSync(SERVICE_TEMPLATE, "utf-8")
          .replaceAll("@OPENSHELL_GATEWAY_BIN@", gatewayBin),
      );
      expect(unit).toContain("# NEMOCLAW_MANAGED_OPENSHELL_GATEWAY=1");
      expect(unit).toContain("Documentation=https://github.com/ai-openshell/openshell");
      expect(unit).toContain("Environment=OPENSHELL_LOCAL_TLS_DIR=%S/openshell/tls");
      expect(unit).toContain(`ExecStart=${gatewayBin}`);
      expect(unit).not.toContain("@OPENSHELL_GATEWAY_BIN@");
      expect(fs.existsSync(path.join(home, ".config", "systemd", "user"))).toBe(false);
    },
  );

  it("stages a user-local binary whose resolved path has duplicate slashes (#10541)", () => {
    const home = makeTempRoot();
    userGatewayBin(home);
    const doubled = `${home}//.local/bin/openshell-gateway`;

    const result = stageService(home, doubled);
    const unit = fs.readFileSync(servicePath(home), "utf-8");

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(unit).toContain(`ExecStart=${path.join(home, ".local", "bin", "openshell-gateway")}`);
    expect(unit).not.toContain(`${home}//`);
  });

  it.each(["", "/", "//", "///"])(
    "stages a user-local binary with XDG bin-home suffix '%s' (#10541)",
    (suffix) => {
      const home = makeTempRoot();
      const xdgBinHome = path.join(home, "custom-bin");
      const gatewayBin = path.join(xdgBinHome, "openshell-gateway");
      fs.mkdirSync(xdgBinHome, { recursive: true });
      writeExecutable(gatewayBin, "#!/usr/bin/env bash\nexit 0\n");

      const result = stageService(home, gatewayBin, { XDG_BIN_HOME: `${xdgBinHome}${suffix}` });
      const unit = fs.readFileSync(servicePath(home), "utf-8");

      expect(result.status).toBe(0);
      expect(unit).toContain(`ExecStart=${gatewayBin}`);
    },
  );

  it("leaves custom gateway ports on the detached lifecycle (#6903)", () => {
    const home = makeTempRoot();
    const result = stageService(home, userGatewayBin(home), { NEMOCLAW_GATEWAY_PORT: "18080" });

    expect(result.status).toBe(0);
    expect(fs.existsSync(servicePath(home))).toBe(false);
  });

  it("rejects a relative gateway binary path (#6903)", () => {
    const home = makeTempRoot();
    writeExecutable(path.join(home, "openshell-gateway"), "#!/usr/bin/env bash\nexit 0\n");
    const result = runInstallHelper(
      home,
      [
        "upstream_openshell_gateway_user_service_installed() { return 1; }",
        "install_nemoclaw_openshell_gateway_user_service",
      ].join("\n"),
      { NEMOCLAW_OPENSHELL_GATEWAY_BIN: "./openshell-gateway" },
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("binary path is not absolute");
    expect(fs.existsSync(servicePath(home))).toBe(false);
  });

  it("defers a marked unit when the upstream service version matches (#6903)", () => {
    const home = makeTempRoot();
    const unitPath = servicePath(home);
    const nemoclawGatewayBin = userGatewayBin(home);
    const upstreamGatewayBin = path.join(home, "usr", "bin", "openshell-gateway");
    fs.mkdirSync(path.dirname(unitPath), { recursive: true });
    fs.writeFileSync(unitPath, "# NEMOCLAW_MANAGED_OPENSHELL_GATEWAY=1\n");
    fs.mkdirSync(path.dirname(upstreamGatewayBin), { recursive: true });
    writeExecutable(
      nemoclawGatewayBin,
      "#!/usr/bin/env bash\nprintf 'openshell-gateway 0.0.85\\n'\n",
    );
    writeExecutable(
      upstreamGatewayBin,
      "#!/usr/bin/env bash\nprintf 'openshell-gateway 0.0.85\\n'\n",
    );

    const result = runInstallHelper(
      home,
      [
        "upstream_openshell_gateway_user_service_installed() { return 0; }",
        `resolve_openshell_gateway_bin_for_service() { printf '%s\\n' ${JSON.stringify(nemoclawGatewayBin)}; }`,
        `inspect_upstream_openshell_gateway_user_service() { UPSTREAM_OPENSHELL_GATEWAY_SERVICE_BIN=${JSON.stringify(upstreamGatewayBin)}; return 0; }`,
        "trusted_openshell_gateway_bin_for_service() { return 0; }",
        "install_nemoclaw_openshell_gateway_user_service",
      ].join("\n"),
    );

    expect(result.status).toBe(0);
    expect(fs.existsSync(unitPath)).toBe(true);
    expect(result.stdout).toContain("upstream gateway user service is staged");
  });

  it("stops before onboarding when the upstream service version differs (#8051)", () => {
    const home = makeTempRoot();
    const nemoclawGatewayBin = userGatewayBin(home);
    const upstreamGatewayBin = path.join(home, "usr", "bin", "openshell-gateway");
    fs.mkdirSync(path.dirname(upstreamGatewayBin), { recursive: true });
    writeExecutable(
      nemoclawGatewayBin,
      "#!/usr/bin/env bash\nprintf 'openshell-gateway 0.0.85\\n'\n",
    );
    writeExecutable(
      upstreamGatewayBin,
      "#!/usr/bin/env bash\nprintf 'openshell-gateway 0.0.91\\n'\n",
    );

    const result = runInstallHelper(
      home,
      [
        "upstream_openshell_gateway_user_service_installed() { return 0; }",
        `resolve_openshell_gateway_bin_for_service() { printf '%s\\n' ${JSON.stringify(nemoclawGatewayBin)}; }`,
        `inspect_upstream_openshell_gateway_user_service() { UPSTREAM_OPENSHELL_GATEWAY_SERVICE_BIN=${JSON.stringify(upstreamGatewayBin)}; return 0; }`,
        "trusted_openshell_gateway_bin_for_service() { return 0; }",
        "install_nemoclaw_openshell_gateway_user_service",
      ].join("\n"),
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("OpenShell gateway version mismatch");
    expect(result.stderr).toContain("0.0.85");
    expect(result.stderr).toContain("0.0.91");
    expect(result.stderr).toContain("sudo apt remove openshell");
    expect(result.stdout).not.toContain("upstream gateway user service is staged");
    expect(fs.existsSync(servicePath(home))).toBe(false);
  });

  it("resolves the gateway from the effective upstream ExecStart (#8051)", () => {
    const home = makeTempRoot();
    const conventionalGatewayBin = path.join(home, "usr", "bin", "openshell-gateway");
    const overriddenGatewayBin = path.join(home, "opt", "openshell", "openshell-gateway");
    const upstreamUnit = path.join(
      home,
      "usr",
      "lib",
      "systemd",
      "user",
      "openshell-gateway.service",
    );
    fs.mkdirSync(path.dirname(conventionalGatewayBin), { recursive: true });
    fs.mkdirSync(path.dirname(overriddenGatewayBin), { recursive: true });
    writeExecutable(conventionalGatewayBin, "#!/usr/bin/env bash\nexit 0\n");
    writeExecutable(overriddenGatewayBin, "#!/usr/bin/env bash\nexit 0\n");
    const systemctl = writeUpstreamSystemctlStub(home, {
      fragmentPath: upstreamUnit,
      gatewayBin: overriddenGatewayBin,
    });

    const result = runInstallHelper(
      home,
      [
        "upstream_openshell_gateway_user_service_installed() { return 0; }",
        `trusted_upstream_openshell_gateway_unit_for_service() { [[ "$1" == ${JSON.stringify(upstreamUnit)} ]]; }`,
        `trusted_upstream_openshell_gateway_bin_for_service() { [[ "$1" == ${JSON.stringify(overriddenGatewayBin)} ]]; }`,
        "resolve_upstream_openshell_gateway_bin_for_service",
      ].join("\n"),
      { PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}` },
    );

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(overriddenGatewayBin);
    expect(result.stdout).not.toContain(conventionalGatewayBin);
  });

  it("rejects duplicate effective ExecStart records even when their paths match (#8926)", () => {
    const home = makeTempRoot();
    const gatewayBin = path.join(home, "usr", "bin", "openshell-gateway");
    const upstreamUnit = path.join(
      home,
      "usr",
      "lib",
      "systemd",
      "user",
      "openshell-gateway.service",
    );
    fs.mkdirSync(path.dirname(gatewayBin), { recursive: true });
    writeExecutable(gatewayBin, "#!/usr/bin/env bash\nexit 0\n");
    const systemctl = writeUpstreamSystemctlStub(home, {
      execStart: `{ path=${gatewayBin} ; }; { path=${gatewayBin} ; }`,
      fragmentPath: upstreamUnit,
    });

    const result = runInstallHelper(
      home,
      [
        "upstream_openshell_gateway_user_service_installed() { return 0; }",
        `trusted_upstream_openshell_gateway_unit_for_service() { [[ "$1" == ${JSON.stringify(upstreamUnit)} ]]; }`,
        `trusted_upstream_openshell_gateway_bin_for_service() { [[ "$1" == ${JSON.stringify(gatewayBin)} ]]; }`,
        'inspect_upstream_openshell_gateway_user_service || { printf "%s\\n" "$UPSTREAM_OPENSHELL_GATEWAY_SERVICE_ERROR" >&2; exit 1; }',
      ].join("\n"),
      { PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}` },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("did not return one executable path");
  });

  it("keeps the standalone gateway when the systemd user manager is unavailable (#8926)", () => {
    const home = makeTempRoot();
    const systemctl = writeUpstreamSystemctlStub(home, {
      diagnostic: "Failed to connect to bus: No medium found",
      status: 1,
    });

    const result = runInstallHelper(
      home,
      [
        "upstream_openshell_gateway_user_service_installed() { return 0; }",
        "install_nemoclaw_openshell_gateway_user_service",
      ].join("\n"),
      { PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}` },
    );

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("existing standalone gateway");
    expect(result.stdout).toContain("port 8080");
    expect(fs.existsSync(servicePath(home))).toBe(false);
    expect(fs.readFileSync(systemctl.log, "utf-8").trim()).toBe(
      "--user show openshell-gateway.service --property=FragmentPath --property=ExecStart",
    );
  });

  it.each(["openshell-gateway", "nemoclaw-openshell-gateway"])(
    "blocks standalone fallback when an enabled %s user service could claim explicit port 8080 (#8926)",
    (serviceName) => {
      const home = makeTempRoot();
      const activationPath = path.join(
        home,
        ".config",
        "systemd",
        "user",
        "default.target.wants",
        `${serviceName}.service`,
      );
      fs.mkdirSync(path.dirname(activationPath), { recursive: true });
      fs.symlinkSync(path.join(home, "missing-package-unit.service"), activationPath);
      const systemctl = writeUpstreamSystemctlStub(home, {
        diagnostic: "Failed to connect to bus: No medium found",
        status: 1,
      });

      const result = runInstallHelper(
        home,
        [
          "upstream_openshell_gateway_user_service_installed() { return 0; }",
          "install_nemoclaw_openshell_gateway_user_service",
        ].join("\n"),
        {
          PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}`,
          NEMOCLAW_GATEWAY_PORT: "8080",
        },
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(activationPath);
      expect(result.stderr).toContain("claim port 8080");
      expect(result.stderr).toContain("Restore the systemd user manager");
      expect(fs.lstatSync(activationPath).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(servicePath(home))).toBe(false);
    },
  );

  it("passes the qualified alternate port to onboarding when the default-port service is enabled (#10824)", () => {
    const home = makeTempRoot();
    const fixture = writeQualifiedDefaultPortActivation(home);
    const cli = path.join(home, "nemoclaw");
    writeExecutable(
      cli,
      '#!/usr/bin/env bash\nbash "$NEMOCLAW_REPO_ROOT/scripts/install.sh" --internal-complete-automatic-gateway-port\nprintf "SELECTED_PORT=%s\\n" "$NEMOCLAW_GATEWAY_PORT"\n',
    );
    const systemctl = writeUnavailableUserManagerStub(home);

    const result = runInstallHelper(
      home,
      qualifiedInstallBody(fixture, [
        "install_nemoclaw_openshell_gateway_user_service",
        "show_usage_notice() { :; }",
        `NON_INTERACTIVE=1 _CLI_PATH=${JSON.stringify(cli)} run_onboard`,
      ]),
      {
        PATH: `${systemctl.bin}:${fixture.probeBin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}`,
      },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(fixture.activationPath);
    expect(result.stdout).toContain("Automatically selected safe alternate gateway port 8990");
    expect(result.stdout).toContain("SELECTED_PORT=8990");
    expect(
      fs.readFileSync(
        path.join(home, ".nemoclaw", "gateways", "8990", "automatic-gateway-port"),
        "utf8",
      ),
    ).toBe("8990\n");
    expect(fs.lstatSync(fixture.activationPath).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(servicePath(home))).toBe(false);
  });

  it("retains an automatic port across deferred Hermes onboarding (#10824)", () => {
    const home = makeTempRoot();
    const cli = path.join(import.meta.dirname, "../../bin/nemoclaw.js");
    const fixture = writeQualifiedDefaultPortActivation(home);
    const systemctl = writeUnavailableUserManagerStub(home);

    const result = runInstallHelper(
      home,
      qualifiedInstallBody(fixture, [
        "install_nemoclaw_openshell_gateway_user_service",
        `DEFER_ONBOARDING=1 NEMOCLAW_AGENT=hermes should_defer_onboarding ${JSON.stringify(cli)} 0`,
        'printf "DEFERRED_PORT=%s\\n" "$NEMOCLAW_GATEWAY_PORT"',
      ]),
      {
        PATH: `${systemctl.bin}:${fixture.probeBin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}`,
        NODE_OPTIONS: sourceLoaderNodeOptions(undefined),
        NEMOCLAW_PROVIDER_KEY: "",
        NVIDIA_API_KEY: "",
        NVIDIA_INFERENCE_API_KEY: "",
      },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("DEFERRED_PORT=8990");
    expect(
      fs.readFileSync(
        path.join(home, ".nemoclaw", "gateways", "8990", "automatic-gateway-port.pending"),
        "utf8",
      ),
    ).toBe("8990\n");
  });

  it("retains a failed automatic selection for installer resume on the same port (#10824)", () => {
    const home = makeTempRoot();
    const fixture = writeQualifiedDefaultPortActivation(home);
    const failedCli = path.join(home, "failed-nemoclaw");
    const session = JSON.stringify({
      status: "in_progress",
      resumable: true,
      sandboxName: "partial-sandbox",
      steps: { sandbox: { status: "complete" } },
    });
    writeExecutable(
      failedCli,
      [
        "#!/usr/bin/env bash",
        'mkdir -p "$HOME/.nemoclaw/gateways/8990"',
        `printf '%s\\n' ${JSON.stringify(session)} >"$HOME/.nemoclaw/gateways/8990/onboard-session.json"`,
        "exit 9",
        "",
      ].join("\n"),
    );
    const systemctl = writeUnavailableUserManagerStub(home);

    const failed = runInstallHelper(
      home,
      qualifiedInstallBody(fixture, [
        "install_nemoclaw_openshell_gateway_user_service",
        "show_usage_notice() { :; }",
        `NON_INTERACTIVE=1 _CLI_PATH=${JSON.stringify(failedCli)} run_onboard || printf 'ONBOARD_FAILED=%s\\n' "$?"`,
      ]),
      {
        PATH: `${systemctl.bin}:${fixture.probeBin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}`,
      },
    );

    expect(failed.status, failed.stderr).toBe(0);
    expect(failed.stdout).toContain("ONBOARD_FAILED=9");
    expect(
      fs.existsSync(path.join(home, ".nemoclaw", "gateways", "8990", "automatic-gateway-port")),
    ).toBe(false);
    expect(
      fs.readFileSync(
        path.join(home, ".nemoclaw", "gateways", "8990", "automatic-gateway-port.pending"),
        "utf8",
      ),
    ).toBe("8990\n");

    const successfulCli = path.join(home, "successful-nemoclaw");
    writeExecutable(
      successfulCli,
      '#!/usr/bin/env bash\nbash "$NEMOCLAW_REPO_ROOT/scripts/install.sh" --internal-complete-automatic-gateway-port\nprintf "SELECTED_PORT=%s AUTOMATIC=%s ARGS=%s\\n" "$NEMOCLAW_GATEWAY_PORT" "$_NEMOCLAW_AUTOMATIC_GATEWAY_PORT" "$*"\n',
    );
    const retried = runInstallHelper(
      home,
      qualifiedInstallBody(fixture, [
        "apply_persisted_automatic_gateway_port",
        'if is_explicit_nemoclaw_gateway_port; then printf "PORT_PROVENANCE=explicit\\n"; else printf "PORT_PROVENANCE=automatic\\n"; fi',
        "install_nemoclaw_openshell_gateway_user_service",
        "show_usage_notice() { :; }",
        `NON_INTERACTIVE=1 _CLI_PATH=${JSON.stringify(successfulCli)} run_onboard`,
      ]),
      {
        PATH: `${systemctl.bin}:${fixture.probeBin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}`,
      },
    );

    expect(retried.status, retried.stderr).toBe(0);
    expect(retried.stdout).toContain("PORT_PROVENANCE=automatic");
    expect(retried.stdout).toContain("Found an interrupted onboarding session — resuming it");
    expect(retried.stdout).toContain("SELECTED_PORT=8990 AUTOMATIC=1 ARGS=onboard --resume");
    expect(
      fs.readFileSync(
        path.join(home, ".nemoclaw", "gateways", "8990", "automatic-gateway-port"),
        "utf8",
      ),
    ).toBe("8990\n");
    expect(
      fs.existsSync(
        path.join(home, ".nemoclaw", "gateways", "8990", "automatic-gateway-port.pending"),
      ),
    ).toBe(false);
  });

  it("refuses automatic selection for an unqualified activation link (#10824)", () => {
    const home = makeTempRoot();
    const activationPath = path.join(
      home,
      ".config",
      "systemd",
      "user",
      "default.target.wants",
      "openshell-gateway.service",
    );
    fs.mkdirSync(path.dirname(activationPath), { recursive: true });
    fs.symlinkSync(path.join(home, "missing-package-unit.service"), activationPath);
    const systemctl = writeUnavailableUserManagerStub(home);

    const result = runInstallHelper(
      home,
      [
        "upstream_openshell_gateway_user_service_installed() { return 0; }",
        "install_nemoclaw_openshell_gateway_user_service",
      ].join("\n"),
      { PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}` },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("effective port is not proven to be limited to 8080");
    expect(result.stderr).toContain(activationPath);
  });

  it("refuses automatic selection when the enabled service uses a candidate port (#10824)", () => {
    const home = makeTempRoot();
    const fixture = writeQualifiedDefaultPortActivation(home);
    fs.writeFileSync(fixture.gatewayEnv, "OPENSHELL_SERVER_PORT=8990\n");
    const systemctl = writeUnavailableUserManagerStub(home);

    const result = runInstallHelper(
      home,
      qualifiedInstallBody(fixture, ["install_nemoclaw_openshell_gateway_user_service"]),
      { PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}` },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("effective port is not proven to be limited to 8080");
    expect(result.stdout).not.toContain("Automatically selected");
  });

  it("selects port 8991 when the Hermes dashboard uses candidate port 8990 (#10824)", () => {
    const home = makeTempRoot();
    const fixture = writeQualifiedDefaultPortActivation(home);
    const systemctl = writeUnavailableUserManagerStub(home);

    const result = runInstallHelper(
      home,
      qualifiedInstallBody(fixture, [
        "install_nemoclaw_openshell_gateway_user_service",
        'printf "SELECTED_PORT=%s\\n" "$NEMOCLAW_GATEWAY_PORT"',
      ]),
      {
        NEMOCLAW_HERMES_DASHBOARD_PORT: "8990",
        PATH: `${systemctl.bin}:${fixture.probeBin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}`,
      },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Automatically selected safe alternate gateway port 8991");
    expect(result.stdout).toContain("SELECTED_PORT=8991");
  });

  it("fails closed when no alternate candidate port is available (#10824)", () => {
    const home = makeTempRoot();
    const fixture = writeQualifiedDefaultPortActivation(home);
    const systemctl = writeUnavailableUserManagerStub(home);

    const result = runInstallHelper(
      home,
      qualifiedInstallBody(fixture, [
        "candidate_gateway_port_is_available() { return 1; }",
        "install_nemoclaw_openshell_gateway_user_service",
      ]),
      { PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}` },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Could not automatically select a safe alternate gateway port");
  });

  it("treats aliased unit roots as one activation directory (#10824)", () => {
    const home = makeTempRoot();
    const physicalConfig = path.join(home, "physical-config");
    const aliasedConfig = path.join(home, "aliased-config");
    const activationPath = path.join(
      physicalConfig,
      "systemd",
      "user",
      "default.target.wants",
      "openshell-gateway.service",
    );
    fs.mkdirSync(path.dirname(activationPath), { recursive: true });
    fs.symlinkSync(path.join(home, "missing-package-unit.service"), activationPath);
    fs.symlinkSync(physicalConfig, aliasedConfig, "dir");

    const result = runInstallHelper(
      home,
      "enabled_openshell_gateway_user_service_activation_path",
      { XDG_CONFIG_DIRS: `${physicalConfig}:${aliasedConfig}` },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(activationPath);
  });

  it("refuses automatic selection when a global service drop-in can override the unit (#10824)", () => {
    const home = makeTempRoot();
    const fixture = writeQualifiedDefaultPortActivation(home);
    const dropin = path.join(home, ".config", "systemd", "user", "service.d", "override.conf");
    fs.mkdirSync(path.dirname(dropin), { recursive: true });
    fs.writeFileSync(dropin, "[Service]\nEnvironment=OPENSHELL_SERVER_PORT=8990\n");
    const systemctl = writeUnavailableUserManagerStub(home);

    const result = runInstallHelper(
      home,
      qualifiedInstallBody(fixture, ["install_nemoclaw_openshell_gateway_user_service"]),
      { PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}` },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("effective port is not proven to be limited to 8080");
  });

  it("uses systemd load precedence instead of the activation link target (#10824)", () => {
    const home = makeTempRoot();
    const fixture = writeQualifiedDefaultPortActivation(home);
    const lowerUnit = path.join(
      home,
      ".local",
      "share",
      "systemd",
      "user",
      "openshell-gateway.service",
    );
    fs.mkdirSync(path.dirname(lowerUnit), { recursive: true });
    fs.writeFileSync(
      lowerUnit,
      `[Service]\nEnvironmentFile=-%E/openshell/gateway.env\nExecStart=${fixture.gatewayBin}\n`,
    );
    fs.writeFileSync(
      fixture.unitPath,
      `[Service]\nEnvironmentFile=-%E/openshell/gateway.env\nEnvironment=OPENSHELL_SERVER_PORT=8990\nExecStart=${fixture.gatewayBin}\n`,
    );
    fs.unlinkSync(fixture.activationPath);
    fs.symlinkSync(lowerUnit, fixture.activationPath);
    const systemctl = writeUnavailableUserManagerStub(home);

    const result = runInstallHelper(
      home,
      [
        "upstream_openshell_gateway_user_service_installed() { return 0; }",
        `trusted_upstream_openshell_gateway_unit_for_service() { [[ "$1" == ${JSON.stringify(fixture.unitPath)} || "$1" == ${JSON.stringify(lowerUnit)} ]]; }`,
        `trusted_upstream_openshell_gateway_bin_for_service() { [[ "$1" == ${JSON.stringify(fixture.gatewayBin)} ]]; }`,
        "install_nemoclaw_openshell_gateway_user_service",
      ].join("\n"),
      { PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}` },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("effective port is not proven to be limited to 8080");
    expect(result.stdout).not.toContain("Automatically selected");
  });

  it("rejects candidate port when per-port gateway state directory exists with missing or stale PID (#10824, #10936)", () => {
    const home = makeTempRoot();
    const stateDir = path.join(home, ".nemoclaw", "gateways", "8990");
    fs.mkdirSync(stateDir, { recursive: true });

    const result = runCandidateCheck(home);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("UNAVAILABLE");
  });

  it("rejects a candidate that overlaps a configured service port (#10824)", () => {
    const home = makeTempRoot();
    const result = runCandidateCheck(home, { NEMOCLAW_VLLM_PORT: "8990" });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("UNAVAILABLE");
  });

  it("rejects a persisted automatic marker with extra trailing bytes (#10824)", () => {
    const home = makeTempRoot();
    const marker = path.join(home, ".nemoclaw", "gateways", "8990", "automatic-gateway-port");
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, "8990\n\n");

    const result = runInstallHelper(home, "resolve_nemoclaw_gateway_port");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Could not safely resolve the automatically selected NemoClaw gateway port",
    );
  });

  it("rejects a candidate with an existing OpenShell gateway registration (#10824)", () => {
    const home = makeTempRoot();
    fs.mkdirSync(path.join(home, ".config", "openshell", "gateways", "nemoclaw-8990"), {
      recursive: true,
    });

    const result = runCandidateCheck(home);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("UNAVAILABLE");
  });

  it("fails closed when none of lsof, ss, or fuser is available (#10824, #10936)", () => {
    const home = makeTempRoot();
    const result = runInstallHelper(
      home,
      [
        "command_exists() { return 1; }",
        'candidate_gateway_port_is_available 8990 && echo "AVAILABLE" || echo "UNAVAILABLE"',
      ].join("\n"),
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("UNAVAILABLE");
  });

  it("fails closed when probe command exits with an error status (#10824, #10936)", () => {
    const home = makeTempRoot();
    const probeBin = path.join(home, "probe-bin");
    fs.mkdirSync(probeBin, { recursive: true });
    writeExecutable(path.join(probeBin, "lsof"), "#!/usr/bin/env bash\nexit 2\n");

    const result = runCandidateCheck(home, { PATH: `${probeBin}:${TEST_SYSTEM_PATH}` });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("UNAVAILABLE");
  });

  it("rejects a candidate when the listener probe finds a live listener (#10824)", () => {
    const home = makeTempRoot();
    const probeBin = path.join(home, "probe-bin");
    fs.mkdirSync(probeBin, { recursive: true });
    writeExecutable(path.join(probeBin, "lsof"), "#!/usr/bin/env bash\nprintf '4242\\n'\n");

    const result = runCandidateCheck(home, { PATH: `${probeBin}:${TEST_SYSTEM_PATH}` });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("UNAVAILABLE");
  });

  it("fails closed when lsof reports an inconclusive no-match status (#10824)", () => {
    const home = makeTempRoot();
    const probeBin = path.join(home, "probe-bin");
    fs.mkdirSync(probeBin, { recursive: true });
    writeExecutable(
      path.join(probeBin, "lsof"),
      "#!/usr/bin/env bash\nprintf 'permission denied\\n' >&2\nexit 1\n",
    );

    const result = runCandidateCheck(home, { PATH: `${probeBin}:${TEST_SYSTEM_PATH}` });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("UNAVAILABLE");
  });

  it.each([
    ["accepts an empty successful ss result", "ss", "#!/usr/bin/env bash\nexit 0\n", "AVAILABLE"],
    [
      "rejects a nonempty ss listener result",
      "ss",
      "#!/usr/bin/env bash\nprintf 'LISTEN 0 128 127.0.0.1:8990\\n'\n",
      "UNAVAILABLE",
    ],
    [
      "rejects an ss error",
      "ss",
      "#!/usr/bin/env bash\nprintf 'permission denied\\n' >&2\nexit 2\n",
      "UNAVAILABLE",
    ],
    [
      "accepts the empty fuser no-listener result",
      "fuser",
      "#!/usr/bin/env bash\nexit 1\n",
      "AVAILABLE",
    ],
    [
      "rejects a fuser listener result",
      "fuser",
      "#!/usr/bin/env bash\nprintf '8990/tcp: 42\\n'\n",
      "UNAVAILABLE",
    ],
    [
      "rejects an inconclusive fuser result",
      "fuser",
      "#!/usr/bin/env bash\nprintf 'permission denied\\n' >&2\nexit 1\n",
      "UNAVAILABLE",
    ],
  ] as const)("%s (#10824)", (_label, probeName, source, expected) => {
    const home = makeTempRoot();
    const result = runForcedCandidateProbe(home, probeName, source);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(expected);
  });

  it.each([
    ["user data", ".local/share/systemd/user/session.target.wants"],
    ["user runtime", "runtime/systemd/user/default.target.wants"],
    ["user control", ".config/systemd/user.control/default.target.wants"],
    ["runtime control", "runtime/systemd/user.control/default.target.requires"],
    ["early generator", "runtime/systemd/generator.early/default.target.wants"],
    ["generator", "runtime/systemd/generator/default.target.requires"],
    ["late generator", "runtime/systemd/generator.late/default.target.wants"],
    ["transient", "runtime/systemd/transient/default.target.requires"],
    ["upheld", "xdg-data/systemd/user/default.target.upholds"],
    ["data directory", "xdg-data/systemd/user/default.target.requires"],
  ])(
    "blocks standalone fallback for an activation link in the %s root when port 8080 is explicit (#8926)",
    (_root, relativeDirectory) => {
      const home = makeTempRoot();
      const activationDirectory = path.join(home, relativeDirectory);
      const activationPath = path.join(activationDirectory, "openshell-gateway.service");
      fs.mkdirSync(activationDirectory, { recursive: true });
      fs.symlinkSync(path.join(home, "missing-package-unit.service"), activationPath);
      const systemctl = writeUpstreamSystemctlStub(home, {
        diagnostic: "Failed to connect to bus: No medium found",
        status: 1,
      });
      const env: NodeJS.ProcessEnv = {
        PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}`,
        NEMOCLAW_GATEWAY_PORT: "8080",
        ...(relativeDirectory.startsWith("runtime/")
          ? { XDG_RUNTIME_DIR: path.join(home, "runtime") }
          : {}),
        ...(relativeDirectory.startsWith("xdg-data/")
          ? { XDG_DATA_DIRS: path.join(home, "xdg-data") }
          : {}),
      };

      const result = runInstallHelper(
        home,
        [
          "upstream_openshell_gateway_user_service_installed() { return 0; }",
          "install_nemoclaw_openshell_gateway_user_service",
        ].join("\n"),
        env,
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(activationPath);
      expect(fs.lstatSync(activationPath).isSymbolicLink()).toBe(true);
    },
  );

  it("fails closed when the upstream service query returns an unknown error (#8926)", () => {
    const home = makeTempRoot();
    const systemctl = writeUpstreamSystemctlStub(home, {
      diagnostic:
        "Failed to connect to bus: No medium found\nFailed to connect to bus: Permission denied",
      status: 1,
    });

    const result = runInstallHelper(
      home,
      [
        "upstream_openshell_gateway_user_service_installed() { return 0; }",
        "install_nemoclaw_openshell_gateway_user_service",
      ].join("\n"),
      { PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}` },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Failed to connect to bus: Permission denied");
    expect(result.stdout).not.toContain("existing standalone gateway");
    expect(fs.existsSync(servicePath(home))).toBe(false);
  });

  it("fails closed when SYSTEMD_UNIT_PATH overrides the unit search path (#8926)", () => {
    const home = makeTempRoot();
    const systemdUnitPath = `${path.join(home, "custom-systemd", "user")}\nspoofed-log-line`;
    const systemctl = writeUpstreamSystemctlStub(home, {
      diagnostic: "Failed to connect to bus: No medium found",
      status: 1,
    });

    const result = runInstallHelper(
      home,
      [
        "upstream_openshell_gateway_user_service_installed() { return 0; }",
        "install_nemoclaw_openshell_gateway_user_service",
      ].join("\n"),
      {
        PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}`,
        SYSTEMD_UNIT_PATH: systemdUnitPath,
      },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("SYSTEMD_UNIT_PATH=");
    expect(result.stderr).toContain("\\nspoofed-log-line");
    expect(result.stderr).not.toContain("\nspoofed-log-line");
    expect(result.stdout).not.toContain("existing standalone gateway");
  });

  it.skipIf(RUNNING_AS_ROOT)(
    "fails closed when an activation root cannot be inspected (#8926)",
    () => {
      const home = makeTempRoot();
      const dataHome = path.join(home, "xdg-data");
      const activationRoot = path.join(dataHome, "systemd", "user");
      fs.mkdirSync(activationRoot, { recursive: true });
      fs.chmodSync(activationRoot, 0o000);
      const systemctl = writeUpstreamSystemctlStub(home, {
        diagnostic: "Failed to connect to bus: No medium found",
        status: 1,
      });

      let result: ReturnType<typeof runInstallHelper>;
      try {
        result = runInstallHelper(
          home,
          [
            "upstream_openshell_gateway_user_service_installed() { return 0; }",
            "install_nemoclaw_openshell_gateway_user_service",
          ].join("\n"),
          {
            PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}`,
            XDG_DATA_HOME: dataHome,
          },
        );
      } finally {
        fs.chmodSync(activationRoot, 0o700);
      }

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("could not inspect");
      expect(result.stderr).toContain(activationRoot);
    },
  );

  it("stops an active trusted NemoClaw gateway user service during upgrade retirement (#8800)", () => {
    const home = makeTempRoot();
    const gatewayBin = userGatewayBin(home);
    const staged = stageService(home, gatewayBin);
    const unitPath = servicePath(home);
    const systemctl = writeSystemctlStub(home, unitPath, gatewayBin);

    expect(staged.status, staged.stdout + staged.stderr).toBe(0);

    const result = runInstallHelper(home, "stop_nemoclaw_openshell_gateway_user_service", {
      PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}`,
    });

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(fs.readFileSync(systemctl.log, "utf-8").trim().split(/\r?\n/)).toEqual([
      "--user is-active --quiet nemoclaw-openshell-gateway.service",
      "--user show nemoclaw-openshell-gateway.service --property=FragmentPath --value",
      "--user show nemoclaw-openshell-gateway.service --property=ExecStart --value",
      "--user stop nemoclaw-openshell-gateway.service",
      "--user is-active --quiet nemoclaw-openshell-gateway.service",
    ]);
  });

  it.each([
    ["HOME", (home: string): NodeJS.ProcessEnv => ({ HOME: `${home}${path.sep}` })],
    [
      "XDG_CONFIG_HOME",
      (home: string): NodeJS.ProcessEnv => ({
        XDG_CONFIG_HOME: `${path.join(home, "xdg-config")}${path.sep}`,
      }),
    ],
  ])(
    "stops the trusted service when %s has a trailing separator (#10541)",
    (_variable, resolveEnv) => {
      const home = makeTempRoot();
      const gatewayBin = userGatewayBin(home);
      const env = resolveEnv(home);
      const configHome = env.XDG_CONFIG_HOME ?? path.join(home, ".config");
      const unitPath = servicePath(home, configHome);
      const staged = stageService(home, gatewayBin, env);
      const systemctl = writeSystemctlStub(home, unitPath, gatewayBin);

      expect(staged.status, staged.stdout + staged.stderr).toBe(0);

      const result = runInstallHelper(home, "stop_nemoclaw_openshell_gateway_user_service", {
        ...env,
        PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}`,
      });

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(fs.readFileSync(systemctl.log, "utf-8")).toContain(
        "--user stop nemoclaw-openshell-gateway.service",
      );
    },
  );

  it("stops the trusted service when ExecStart has duplicate slashes (#10541)", () => {
    const home = makeTempRoot();
    const gatewayBin = userGatewayBin(home);
    const doubled = `${home}//.local/bin/openshell-gateway`;
    const staged = stageService(home, gatewayBin);
    const systemctl = writeSystemctlStub(home, servicePath(home), doubled);

    expect(staged.status, staged.stdout + staged.stderr).toBe(0);

    const result = runInstallHelper(home, "stop_nemoclaw_openshell_gateway_user_service", {
      PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}`,
    });

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(fs.readFileSync(systemctl.log, "utf-8")).toContain(
      "--user stop nemoclaw-openshell-gateway.service",
    );
  });

  it("stops the trusted service when XDG_CONFIG_HOME has duplicate slashes (#10541)", () => {
    const home = makeTempRoot();
    const gatewayBin = userGatewayBin(home);
    const configHome = `${home}//xdg-config`;
    const collapsed = path.join(home, "xdg-config");
    const unitPath = servicePath(home, collapsed);
    const staged = stageService(home, gatewayBin, { XDG_CONFIG_HOME: configHome });
    const systemctl = writeSystemctlStub(home, unitPath, gatewayBin);

    expect(staged.status, staged.stdout + staged.stderr).toBe(0);
    expect(fs.existsSync(unitPath)).toBe(true);
    expect(fs.existsSync(path.join(home, ".config", "systemd", "user"))).toBe(false);

    const result = runInstallHelper(home, "stop_nemoclaw_openshell_gateway_user_service", {
      XDG_CONFIG_HOME: configHome,
      PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}`,
    });

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(fs.readFileSync(systemctl.log, "utf-8")).toContain(
      "--user stop nemoclaw-openshell-gateway.service",
    );
  });

  it("stops upgrade retirement when the gateway user service cannot be inspected (#10947)", () => {
    const home = makeTempRoot();
    const stateDir = path.join(home, "state");
    const registry = path.join(stateDir, "sandboxes.json");
    const log = path.join(home, "retirement.log");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(registry, "{}\n");

    const result = runInstallHelper(
      home,
      [
        `nemoclaw_state_dir() { printf '%s\\n' ${JSON.stringify(stateDir)}; }`,
        "nemoclaw_gateway_name() { printf 'nemoclaw\\n'; }",
        "registered_sandbox_count() { printf '1\\n'; }",
        "require_openshell_compatible_sandbox_names() { :; }",
        "require_compatible_legacy_nvidia_sandboxes() { :; }",
        "confirm_legacy_managed_image_recovery() { :; }",
        `run_preupgrade_backup() { printf 'backup\\n' >> ${JSON.stringify(log)}; }`,
        "installed_openshell_version() { printf '0.0.85\\n'; }",
        "legacy_openshell_gateway_upgrade_needed() { return 1; }",
        "resolve_current_openshell_version_range() { printf '0.0.106 0.0.106\\n'; }",
        "version_gte() { return 1; }",
        `openshell() { printf 'openshell %s\\n' "$*" >> ${JSON.stringify(log)}; return 1; }`,
        `stop_nemoclaw_openshell_gateway_user_service() { printf 'service\\n' >> ${JSON.stringify(log)}; return 2; }`,
        `stop_macos_openshell_gateway_user_service() { printf 'macos\\n' >> ${JSON.stringify(log)}; return 0; }`,
        `stop_legacy_openshell_gateway_process() { printf 'pid\\n' >> ${JSON.stringify(log)}; return 0; }`,
        "preinstall_backup_and_retire_legacy_gateway",
      ].join("\n"),
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Could not retire the legacy OpenShell gateway");
    expect(fs.readFileSync(log, "utf-8").trim().split(/\r?\n/)).toEqual([
      "backup",
      "openshell gateway destroy -g nemoclaw",
      "openshell gateway destroy",
      "service",
    ]);
    expect(fs.existsSync(registry)).toBe(true);
  });

  it.each(["FragmentPath", "ExecStart"] as const)(
    "returns an unknown-state status when %s service metadata cannot be inspected (#10947)",
    (failedMetadataProperty) => {
      const home = makeTempRoot();
      const gatewayBin = userGatewayBin(home);
      const staged = stageService(home, gatewayBin);
      const systemctl = writeSystemctlStub(home, servicePath(home), gatewayBin, {
        failedMetadataProperty,
      });

      expect(staged.status, staged.stdout + staged.stderr).toBe(0);

      const result = runInstallHelper(
        home,
        [
          "set +e",
          "stop_nemoclaw_openshell_gateway_user_service",
          "stop_status=$?",
          "set -e",
          "printf 'stop-status=%s\\n' \"$stop_status\"",
          '[ "$stop_status" -eq 2 ]',
        ].join("\n"),
        { PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}` },
      );
      const calls = fs.readFileSync(systemctl.log, "utf-8");

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(calls).toContain(
        `--user show nemoclaw-openshell-gateway.service --property=${failedMetadataProperty} --value`,
      );
      expect(result.stdout).toContain("stop-status=2");
      expect(calls).not.toContain("--user stop nemoclaw-openshell-gateway.service");
    },
  );

  it("does not stop a user service whose active fragment differs from the trusted unit (#8800)", () => {
    const home = makeTempRoot();
    const gatewayBin = userGatewayBin(home);
    const staged = stageService(home, gatewayBin);
    const systemctl = writeSystemctlStub(home, servicePath(home), gatewayBin, {
      fragmentPath: path.join(home, "foreign.service"),
    });

    expect(staged.status, staged.stdout + staged.stderr).toBe(0);

    const result = runInstallHelper(home, "stop_nemoclaw_openshell_gateway_user_service", {
      PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}`,
    });
    const calls = fs.readFileSync(systemctl.log, "utf-8");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("user service does not match");
    expect(calls).not.toContain("--user stop nemoclaw-openshell-gateway.service");
  });

  it("does not stop a trusted unit whose active command uses an untrusted binary (#8800)", () => {
    const home = makeTempRoot();
    const gatewayBin = userGatewayBin(home);
    const foreignGatewayBin = path.join(home, "foreign", "openshell-gateway");
    fs.mkdirSync(path.dirname(foreignGatewayBin), { recursive: true });
    writeExecutable(foreignGatewayBin, "#!/usr/bin/env bash\nexit 0\n");
    const staged = stageService(home, gatewayBin);
    const systemctl = writeSystemctlStub(home, servicePath(home), foreignGatewayBin);

    expect(staged.status, staged.stdout + staged.stderr).toBe(0);

    const result = runInstallHelper(home, "stop_nemoclaw_openshell_gateway_user_service", {
      PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}`,
    });
    const calls = fs.readFileSync(systemctl.log, "utf-8");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("user service with an untrusted binary");
    expect(calls).not.toContain("--user stop nemoclaw-openshell-gateway.service");
  });

  it("does not inspect the default gateway user service for a custom gateway port (#8800)", () => {
    const home = makeTempRoot();
    const gatewayBin = userGatewayBin(home);
    const staged = stageService(home, gatewayBin);
    const systemctl = writeSystemctlStub(home, servicePath(home), gatewayBin);

    expect(staged.status, staged.stdout + staged.stderr).toBe(0);

    const result = runInstallHelper(home, "stop_nemoclaw_openshell_gateway_user_service", {
      NEMOCLAW_GATEWAY_PORT: "18080",
      PATH: `${systemctl.bin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}`,
    });

    expect(result.status).not.toBe(0);
    expect(fs.existsSync(systemctl.log)).toBe(false);
  });

  it("does not overwrite a foreign unit at the NemoClaw path (#6903)", () => {
    const home = makeTempRoot();
    const unitPath = servicePath(home);
    const original = "# foreign unit\n# not NEMOCLAW_MANAGED_OPENSHELL_GATEWAY=1\n";
    fs.mkdirSync(path.dirname(unitPath), { recursive: true });
    fs.writeFileSync(unitPath, original);

    const result = stageService(home, userGatewayBin(home));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Refusing to replace non-NemoClaw");
    expect(fs.readFileSync(unitPath, "utf-8")).toBe(original);
  });

  it("does not follow a symlink at the NemoClaw unit path (#6903)", () => {
    const home = makeTempRoot();
    const unitPath = servicePath(home);
    const targetPath = path.join(home, "foreign.service");
    fs.mkdirSync(path.dirname(unitPath), { recursive: true });
    fs.writeFileSync(targetPath, "# foreign unit\n");
    fs.symlinkSync(targetPath, unitPath);

    const result = stageService(home, userGatewayBin(home));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Refusing to replace symlinked");
    expect(fs.lstatSync(unitPath).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(targetPath, "utf-8")).toBe("# foreign unit\n");
  });

  it("rejects a unit path swapped to a symlink after validation (#6903)", () => {
    const home = makeTempRoot();
    const unitPath = servicePath(home);
    const targetPath = path.join(home, "foreign.service");
    const raceBin = path.join(home, "race-bin");
    fs.mkdirSync(path.dirname(unitPath), { recursive: true });
    fs.mkdirSync(raceBin);
    fs.writeFileSync(targetPath, "# foreign unit\n");
    writeExecutable(
      path.join(raceBin, "node"),
      [
        "#!/usr/bin/env bash",
        `rm -f -- ${JSON.stringify(unitPath)}`,
        `ln -s -- ${JSON.stringify(targetPath)} ${JSON.stringify(unitPath)}`,
        `exec ${JSON.stringify(process.execPath)} "$@"`,
        "",
      ].join("\n"),
    );

    const result = stageService(home, userGatewayBin(home), {
      PATH: `${raceBin}:${path.dirname(process.execPath)}:${TEST_SYSTEM_PATH}`,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Refusing to replace symlinked");
    expect(fs.lstatSync(unitPath).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(targetPath, "utf-8")).toBe("# foreign unit\n");
  });
});

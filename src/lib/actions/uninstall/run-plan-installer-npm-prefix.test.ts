// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { type RunResult, runUninstallPlan } from "./run-plan";

function ok(stdout = ""): RunResult {
  return { status: 0, stdout, stderr: "" };
}

const PATH_BLOCK = '\n# Added by NemoClaw installer\nexport PATH="$HOME/.npm-global/bin:$PATH"\n';

async function uninstall(home: string) {
  return await runUninstallPlan(
    { assumeYes: true, deleteModels: false, keepOpenShell: false },
    {
      commandExists: (command) => command !== "docker" && command !== "lsof" && command !== "pgrep",
      env: { HOME: home } as NodeJS.ProcessEnv,
      existsSync: (target) => fs.existsSync(target),
      hasPortableRuntimeCleanup: () => false,
      isTty: false,
      log: () => {},
      resolveGatewayTeardownAuthority: ({ gatewayName, gatewayPort }) => ({
        gatewayName,
        gatewayPort,
        mode: "nemoclaw-managed",
        source: "packaged-service",
        endpoint: null,
        stateDir: null,
        supervisor: null,
        requiredCapabilities: [],
      }),
      rmSync: vi.fn((target: fs.PathLike, options?: fs.RmOptions) => fs.rmSync(target, options)),
      run: vi.fn((command, args) =>
        command === "openshell" && args[0] === "gateway" && args[1] === "list"
          ? ok(JSON.stringify([{ name: "nemoclaw" }]))
          : ok(),
      ),
      runDocker: () => ok(),
    },
  );
}

function withHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-uninstall-npm-prefix-"));
  return run(home).finally(() => fs.rmSync(home, { recursive: true, force: true }));
}

function marker(home: string): string {
  const file = path.join(home, ".nemoclaw", "installer_npmrc");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
  return file;
}

describe("uninstall of the installer's user-local npm prefix (#15176)", () => {
  it("removes the .npmrc and PATH line the installer added and keeps the rest", () =>
    withHome(async (home) => {
      const npmrc = path.join(home, ".npmrc");
      const bashrc = path.join(home, ".bashrc");
      const markerFile = marker(home);
      fs.writeFileSync(npmrc, `prefix=${home}/.npm-global\n`);
      fs.writeFileSync(bashrc, `alias ll='ls -l'\n${PATH_BLOCK}`);

      expect((await uninstall(home)).exitCode).toBe(0);

      expect(fs.existsSync(npmrc)).toBe(false);
      expect(fs.existsSync(markerFile)).toBe(false);
      expect(fs.readFileSync(bashrc, "utf-8")).toBe("alias ll='ls -l'\n");
    }));

  it("keeps a .npmrc the installer did not create", () =>
    withHome(async (home) => {
      const npmrc = path.join(home, ".npmrc");
      fs.writeFileSync(npmrc, `prefix=${home}/.npm-global\n`);

      expect((await uninstall(home)).exitCode).toBe(0);

      expect(fs.readFileSync(npmrc, "utf-8")).toBe(`prefix=${home}/.npm-global\n`);
    }));

  it("keeps a .npmrc edited after the install", () =>
    withHome(async (home) => {
      const npmrc = path.join(home, ".npmrc");
      marker(home);
      fs.writeFileSync(npmrc, `prefix=${home}/.npm-global\nregistry=https://example.com/\n`);

      expect((await uninstall(home)).exitCode).toBe(0);

      expect(fs.readFileSync(npmrc, "utf-8")).toContain("registry=https://example.com/");
    }));
});

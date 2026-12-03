// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

describe.skipIf(process.platform === "win32")("operator plugin archive warning", () => {
  let root: string;
  let wrapper: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-plugin-warning-"));
    wrapper = path.join(root, "openclaw");
    const entry = path.join(root, "openclaw.mjs");
    fs.writeFileSync(
      entry,
      `process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n");
process.stderr.write("installer started\\n"); process.exit(23);`,
    );
    const source = fs
      .readFileSync(
        path.resolve(import.meta.dirname, "../../../scripts/openclaw-cli-wrapper.sh"),
        "utf8",
      )
      .replace("/usr/local/bin/node", process.execPath)
      .replace("/usr/local/lib/node_modules/openclaw/openclaw.mjs", entry);
    fs.writeFileSync(wrapper, source, { mode: 0o755 });
    setTarVersion("7.5.22");
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  function setTarVersion(version: string) {
    const directory = path.join(root, "node_modules/tar");
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, "package.json"),
      JSON.stringify({ name: "tar", version }),
    );
  }
  function invoke(args: string[], managed = false) {
    return spawnSync(wrapper, args, {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: root,
        NEMOCLAW_MANAGED_NPM_ARCHIVES: managed ? "1" : "0",
      },
    });
  }

  it.each([
    ["plugins", "install", "example-plugin"],
    ["plugins", "update", "example-plugin"],
    ["plugins", "install", "--force", "./replacement plugin.tgz"],
    ["--profile", "work", "plugins", "update", "--all"],
  ])("warns before the installer and preserves arguments and failure status: %j", (...args) => {
    const result = invoke(args);
    expect(result.status).toBe(23);
    expect(result.stdout).toBe(JSON.stringify(args) + "\n");
    expect(result.stderr.match(/Warning:/g)).toHaveLength(1);
    expect(result.stderr).toContain("uses tar 7.5.22");
    expect(result.stderr.indexOf("Warning:")).toBeLessThan(
      result.stderr.indexOf("installer started"),
    );
    expect(result.stderr).toContain(args.includes("--all") ? "selected plugins" : args.at(-1));
  });

  it("warns through an exec forwarding shell without blocking the installer", () => {
    const result = spawnSync(
      "/bin/sh",
      ["-c", 'exec "$@"', "exec", wrapper, "plugins", "install", "example-plugin"],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: root, NEMOCLAW_MANAGED_NPM_ARCHIVES: "0" },
      },
    );
    expect(result.status).toBe(23);
    expect(result.stderr).toContain("Warning:");
    expect(result.stdout).toBe('["plugins","install","example-plugin"]\n');
  });

  it("uses an uncertain warning when the installer version is unavailable", () => {
    fs.rmSync(path.join(root, "node_modules"), { recursive: true });
    const result = invoke(["plugins", "install", "example-plugin"]);
    expect(result.stderr).toContain("may use an affected tar version");
    expect(result.stderr).not.toContain("uses tar 7.");
    expect(result.status).toBe(23);
  });

  it.each([
    "https://user:sentinel-password@example.test/plugin.tgz?token=sentinel-token",
    "npm:https://user:sentinel-password@example.test/plugin.tgz?token=sentinel-token",
  ])("omits URL credentials from the warning while forwarding the source: %s", (source) => {
    const args = ["plugins", "install", source];
    const result = invoke(args);
    expect(result.stderr).not.toContain("sentinel-password");
    expect(result.stderr).not.toContain("sentinel-token");
    expect(result.stderr).toContain("Warning:");
    expect(result.stdout).toBe(JSON.stringify(args) + "\n");
    expect(result.status).toBe(23);
  });

  it("omits the warning for a verified tar 8 installer", () => {
    setTarVersion("8.0.5");
    const result = invoke(["plugins", "install", "example-plugin"]);
    expect(result.stderr).toBe("installer started\n");
    expect(result.status).toBe(23);
  });

  it.each([
    ["plugins", "list"],
    ["plugins", "install", "--help"],
    ["agents", "list"],
  ])("does not warn for an operation that does not install an archive: %j", (...args) => {
    expect(invoke(args).stderr).toBe("installer started\n");
  });

  it("leaves managed installations to the archive verifier", () => {
    expect(invoke(["plugins", "install", "reviewed-plugin"], true).stderr).toBe(
      "installer started\n",
    );
  });
});

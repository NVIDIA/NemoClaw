// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { securityInventoryProbe } from "./security-package-specs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ run: vi.fn(), inspect: vi.fn() }));
vi.mock("../adapters/docker", () => ({
  dockerRun: mocks.run,
  dockerImageInspectFormat: mocks.inspect,
}));
import { captureBaseImageProbe } from "./probe";

const ref = "ghcr.io/nvidia/nemoclaw/sandbox-base:v0.0.145";
const args = ["run", "--rm", ref];

describe("base image probe diagnostics", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.clearAllMocks();
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.inspect.mockReturnValue(`sha256:${"a".repeat(64)}`);
  });
  afterEach(() => vi.restoreAllMocks());

  it("accepts the existing success marker without extra inspection", () => {
    mocks.run.mockReturnValue({ status: 0, stdout: "ok\n", stderr: "" });
    expect(captureBaseImageProbe("dos2unix", ref, args, "ok")).toBe("ok");
    expect(mocks.run).toHaveBeenCalledExactlyOnceWith(args, {
      ignoreError: true,
      suppressOutput: true,
      timeout: 20_000,
      encoding: "utf-8",
    });
    expect(mocks.inspect).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    [
      { status: 1, stderr: "nemoclaw-probe-failure:node-version\n" },
      "check=security-inventory/node-version",
      "result=exit",
    ],
    [
      { status: null, error: { code: "ETIMEDOUT", message: "secret" }, signal: "SIGTERM" },
      "check=security-inventory",
      "result=timeout",
    ],
    [
      { status: null, error: { code: "ENOENT", message: "secret" } },
      "check=security-inventory",
      "result=launch-error",
    ],
    [{ status: 125, stderr: "secret" }, "check=security-inventory", "exit=125"],
    [{ status: 0, stdout: "wrong" }, "check=security-inventory", "result=unexpected-output"],
  ])("rejects a failed probe and reports bounded metadata %#", (result, check, reason) => {
    mocks.run.mockReturnValue(result);
    expect(captureBaseImageProbe("security-inventory", ref, args, "ok")).toBe("");
    expect(warn.mock.calls[0]?.[0]).toContain(check);
    expect(warn.mock.calls[0]?.[0]).toContain(reason);
    expect(warn.mock.calls[0]?.[0]).toContain(ref);
    expect(warn.mock.calls[0]?.[0]).toContain(`image-id-after-probe=sha256:${"a".repeat(64)}`);
    expect(mocks.run).toHaveBeenCalledTimes(1);
  });

  it("reports numeric version mismatches", () => {
    mocks.run.mockReturnValue({ status: 0, stdout: "0.1.12" });
    expect(captureBaseImageProbe("deep-code-version", ref, args, "0.1.55")).toBe("");
    expect(warn.mock.calls[0]?.[0]).toContain("expected=0.1.55 observed=0.1.12");
  });

  it("discards hostile output, references and inspection failures", () => {
    mocks.run.mockReturnValue({
      status: 1,
      stdout: "secret".repeat(10000),
      stderr: "nemoclaw-probe-failure:secret\n\x1b[31msecret",
      error: { message: "secret" },
    });
    mocks.inspect.mockImplementation(() => {
      throw new Error("secret");
    });
    expect(captureBaseImageProbe("dos2unix", "https://user:secret@example.com", args, "ok")).toBe(
      "",
    );
    expect(warn.mock.calls[0]?.[0]).not.toContain("secret");
    expect(String(warn.mock.calls[0]?.[0]).length).toBeLessThan(512);
  });
});

// Execute the generated checks with controlled package tools, without a container.
it.each([
  ["1.8.2-1", "24.22.1", "1.8.2-1", 0, ""],
  ["0.0.0", "24.22.1", "1.8.2-1", 1, "inventory-content"],
  ["1.8.2-1", "22.0.0", "1.8.2-1", 1, "node-version"],
  ["1.8.2-1", "24.22.1", "0.0.0", 1, "package-version"],
])(
  "preserves generated inventory checks and labels rejection %#",
  (manifest, node, installed, status, check) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "base-probe-"));
    try {
      const file = path.join(dir, "inventory");
      fs.writeFileSync(file, `architecture=amd64\njq=${manifest}\n`);
      const script = securityInventoryProbe(["jq=1.8.2-1"]).replace(
        "/usr/local/share/nemoclaw/security-packages.txt",
        file,
      );
      fs.writeFileSync(path.join(dir, "dpkg-query"), `#!/bin/sh\nprintf '%s' '${installed}'`, {
        mode: 0o755,
      });
      const tools = `dpkg() { printf amd64; }; stat() { printf '0:0:444'; }; node() { printf '${node}'; };`;
      const result = spawnSync("/bin/sh", ["-c", tools + script], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
      });
      expect(result.status, result.stderr).toBe(status);
      expect(result.stderr.trim()).toBe(check ? `nemoclaw-probe-failure:${check}` : "");
      expect(result.stdout.trim()).toBe(status === 0 ? "nemoclaw-security-inventory-ok" : "");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const inspector = path.join(repoRoot, "scripts/checks/inspect-published-manifest-raw.sh");
const reference = "ghcr.io/nvidia/nemoclaw/openclaw-sandbox:cohort-ghrun-48665522319-1";
const rawManifestWithoutNewline =
  '{"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json","manifests":[]}';

type RunOptions = {
  failures: number;
  errorLine?: string;
  exitCode?: number;
  payload?: string;
};

function runInspector(options: RunOptions) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-manifest-readback-"));
  const fakeBin = path.join(root, "bin");
  const countFile = path.join(root, "count");
  const argsFile = path.join(root, "args");
  const sleepFile = path.join(root, "sleeps");
  const outputFile = path.join(root, "manifest.raw");
  const payloadFile = path.join(root, "payload.raw");
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(payloadFile, options.payload ?? rawManifestWithoutNewline, "utf8");
  fs.writeFileSync(
    path.join(fakeBin, "docker"),
    `#!/usr/bin/env bash
set -euo pipefail
count=0
if [ -f "$COUNT_FILE" ]; then
  count="$(cat "$COUNT_FILE")"
fi
count=$((count + 1))
printf '%s\n' "$count" >"$COUNT_FILE"
printf '%s\n' "$*" >>"$ARGS_FILE"
if [ "$count" -le "$FAILURES" ]; then
  printf '%s\n' "$ERROR_LINE" >&2
  exit "$EXIT_CODE"
fi
cat "$PAYLOAD_FILE"
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(fakeBin, "sleep"),
    `#!/usr/bin/env bash
printf '%s\n' "$1" >>"$SLEEP_FILE"
exit 0
`,
    { mode: 0o755 },
  );

  try {
    const result = spawnSync(inspector, [reference, outputFile], {
      encoding: "utf8",
      env: {
        ...process.env,
        ARGS_FILE: argsFile,
        COUNT_FILE: countFile,
        ERROR_LINE: options.errorLine ?? `ERROR: ${reference}: not found`,
        EXIT_CODE: String(options.exitCode ?? 1),
        FAILURES: String(options.failures),
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        PAYLOAD_FILE: payloadFile,
        SLEEP_FILE: sleepFile,
      },
    });
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      args: fs.readFileSync(argsFile, "utf8").trim().split("\n"),
      count: Number(fs.readFileSync(countFile, "utf8").trim()),
      sleeps: fs.existsSync(sleepFile)
        ? fs.readFileSync(sleepFile, "utf8").trim().split("\n").filter(Boolean)
        : [],
      outputExists: fs.existsSync(outputFile),
      outputBytes: fs.existsSync(outputFile) ? fs.readFileSync(outputFile, "utf8") : null,
    };
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
}

describe("inspect-published-manifest-raw", () => {
  it("preserves exact raw manifest bytes without adding a trailing newline on first attempt", () => {
    const result = runInspector({ failures: 0 });
    const expectedDigest = createHash("sha256").update(rawManifestWithoutNewline).digest("hex");
    const actualDigest = createHash("sha256")
      .update(result.outputBytes ?? "")
      .digest("hex");

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.count).toBe(1);
    expect(result.sleeps).toEqual([]);
    expect(result.outputBytes).toBe(rawManifestWithoutNewline);
    expect(actualDigest).toBe(expectedDigest);
  });

  it("retries post-push not found errors with bounded backoff and writes exact manifest bytes", () => {
    const result = runInspector({ failures: 2 });

    expect(result.status, result.stderr).toBe(0);
    expect(result.count).toBe(3);
    expect(result.sleeps).toEqual(["2", "4"]);
    expect(result.outputBytes).toBe(rawManifestWithoutNewline);
    expect(result.args).toEqual([
      `buildx imagetools inspect ${reference} --raw`,
      `buildx imagetools inspect ${reference} --raw`,
      `buildx imagetools inspect ${reference} --raw`,
    ]);
    expect(result.stderr).toContain("attempt 1/8");
    expect(result.stderr).toContain("attempt 2/8");
    expect(result.stderr).toContain("recovered");
  });

  it.each([
    {
      label: "authorization failure",
      errorLine: "ERROR: failed to authorize: token request returned 403 Forbidden",
      exitCode: 1,
    },
    {
      label: "mismatched reference not found",
      errorLine: "ERROR: ghcr.io/nvidia/nemoclaw/other-sandbox:tag: not found",
      exitCode: 1,
    },
    {
      label: "non-1 exit code",
      errorLine: `ERROR: ${reference}: not found`,
      exitCode: 42,
    },
  ])("fails immediately without retry on $label", ({ errorLine, exitCode }) => {
    const result = runInspector({ failures: 3, errorLine, exitCode });

    expect(result.status).toBe(exitCode);
    expect(result.count).toBe(1);
    expect(result.sleeps).toEqual([]);
    expect(result.outputExists).toBe(false);
    expect(result.stderr).toContain("failed without retry");
  });

  it("fails closed without writing output after exhausting the bounded not found attempts", () => {
    const result = runInspector({ failures: 8 });

    expect(result.status).toBe(1);
    expect(result.count).toBe(8);
    expect(result.sleeps).toEqual(["2", "4", "8", "16", "30", "30", "30"]);
    expect(result.outputExists).toBe(false);
    expect(result.stderr).toContain("remained not found");
    expect(result.stderr).toContain("after 8 attempts");
  });
});

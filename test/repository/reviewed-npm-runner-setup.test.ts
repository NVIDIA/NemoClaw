// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { rawEntry } from "../helpers/backup-archive-fixture.ts";

const repo = path.resolve(import.meta.dirname, "../..");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function runSetup(
  platform: string,
  options: { corrupt?: boolean; drift?: boolean; validatorSource?: string } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "reviewed-runner-setup-"));
  roots.push(root);
  const bin = path.join(root, "bin");
  const temporary = path.join(root, "temporary");
  fs.mkdirSync(bin);
  fs.mkdirSync(temporary);
  const checkout = path.join(root, "checkout");
  const installer = ".github/actions/setup-reviewed-npm/verify-and-install-npm.sh";
  for (const file of [
    installer,
    "scripts/lib/npm-diagnostics.sh",
    "scripts/lib/reviewed-npm-audit.mts",
  ]) {
    const destination = path.join(checkout, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(repo, file), destination);
  }
  fs.mkdirSync(path.join(checkout, "scripts/lib"), { recursive: true });
  fs.writeFileSync(
    path.join(checkout, "scripts/lib/validate-managed-archive.py"),
    options.validatorSource ??
      fs.readFileSync(path.join(repo, "scripts/lib/validate-managed-archive.py")),
  );
  const archive = gzipSync(
    Buffer.concat([
      rawEntry({
        name: "package/package.json",
        body: Buffer.from('{"name":"npm","version":"12.0.2"}'),
      }),
      Buffer.alloc(1024),
    ]),
  );
  const source = path.join(root, "npm.tgz");
  fs.writeFileSync(source, archive);
  const config = path.join(root, "identity.json");
  fs.writeFileSync(
    config,
    JSON.stringify({
      npmVersion: "12.0.2",
      npmIntegrity: "sha512-" + createHash("sha512").update(archive).digest("base64"),
      npmArchiveSha256: options.corrupt
        ? "0".repeat(64)
        : createHash("sha256").update(archive).digest("hex"),
      registryOrigin: "https://registry.npmjs.org/",
    }),
  );
  fs.writeFileSync(
    path.join(bin, "npm"),
    `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  pack)
    while [ "$1" != --pack-destination ]; do shift; done
    cp "$FIXTURE_ARCHIVE" "$2/npm-12.0.2.tgz"
    ;;
  install) printf 'install\\n' >> "$FIXTURE_LOG" ;;
  --version) printf '12.0.2\\n' ;;
  root) printf '%s/global\\n' "$FIXTURE_ROOT" ;;
  *) exit 99 ;;
esac
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(bin, "node"),
    `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = -p ] && [ "\${2:-}" = process.platform ]; then
  printf '%s\\n' "$FIXTURE_PLATFORM"
elif [[ "\${1:-}" == */scripts/patch-bundled-npm-tar.mts ]]; then
  printf 'migrate %s %s %s\\n' "$2" "$3" "$4" >> "$FIXTURE_LOG"
  exit "$FIXTURE_MIGRATION_STATUS"
else
  exec "$FIXTURE_NODE" "$@"
fi
`,
    { mode: 0o755 },
  );
  const log = path.join(root, "operations");
  const result = spawnSync("bash", [path.join(checkout, installer), config], {
    env: {
      PATH: bin + path.delimiter + process.env.PATH,
      HOME: root,
      RUNNER_TEMP: temporary,
      FIXTURE_ARCHIVE: source,
      FIXTURE_LOG: log,
      FIXTURE_NODE: process.execPath,
      FIXTURE_PLATFORM: platform,
      FIXTURE_ROOT: root,
      FIXTURE_MIGRATION_STATUS: options.drift ? "17" : "0",
    },
    encoding: "utf8",
    timeout: 30_000,
  });
  expect(result.error).toBeUndefined();
  expect(fs.readdirSync(temporary)).toEqual([]);
  return {
    result,
    operations: fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [],
    root,
  };
}

describe("reviewed runner npm setup", () => {
  it("migrates Linux npm before returning success", () => {
    const { result, operations, root } = runSetup("linux");
    expect(result.status, result.stderr).toBe(0);
    expect(operations).toEqual(["install", `migrate --npm-root ${root}/global/npm --managed`]);
  });

  it.each(["darwin", "win32"])("preserves npm setup on %s", (platform) => {
    const { result, operations } = runSetup(platform, {
      validatorSource: "raise RuntimeError('validator runtime fixture unavailable')\n",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(operations).toEqual(["install"]);
  });

  it("rejects substituted npm bytes before installation", () => {
    const { result, operations } = runSetup("linux", { corrupt: true });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("archive integrity mismatch");
    expect(operations).toEqual([]);
  });

  it("rejects an unusable Linux validator before global installation", () => {
    const { result, operations } = runSetup("linux", {
      validatorSource: "raise RuntimeError('validator runtime fixture unavailable')\n",
    });
    expect(result.status).not.toBe(0);
    expect(operations).toEqual([]);
  });

  it("propagates migration failure and removes setup staging", () => {
    const { result, operations } = runSetup("linux", { drift: true });
    expect(result.status).toBe(17);
    expect(operations).toHaveLength(2);
  });
});

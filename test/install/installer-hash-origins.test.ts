// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readOpenShellTrustRegistry } from "../../scripts/checks/extract-installer-pins.mts";
import {
  openShellReleaseOrigins,
  parseOpenShellTrustRegistry,
} from "../../scripts/checks/openshell-trust-data.mts";

const checker = new URL("../../scripts/check-installer-hash.sh", import.meta.url).pathname;
const digest = (body: string) => createHash("sha256").update(body).digest("hex");

// The trusted parser owns origin policy; the shell checks URL shape and hashes.
// Shell transport uses fixtures; wrong-origin cases exercise the real parser.
function checkOrigins(version: string, repository: string) {
  const root = mkdtempSync(join(tmpdir(), "installer-origin-"));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    const base = `https://github.com/${repository}/releases/download/v${version}`;
    const archive = "openshell-x86_64-unknown-linux-musl.tar.gz";
    const formula = "fixture formula\n";
    const manifests = {
      "openshell-checksums-sha256.txt": `${digest("archive")}  ${archive}\n`,
      "openshell-gateway-checksums-sha256.txt": "",
      "openshell-sandbox-checksums-sha256.txt": "",
    };
    writeFileSync(join(root, "openshell.rb"), formula);
    Object.entries(manifests).forEach(([name, body]) => writeFileSync(join(root, name), body));
    const records = [
      ...Object.entries(manifests).map(([name, body]) =>
        ["manifest", version, "OpenShell release", name, digest(body)].join("\t"),
      ),
      ["formula", version, `${base}/openshell.rb`, "openshell.rb", digest(formula)].join("\t"),
      ["pin", version, "installer", archive, digest("archive")].join("\t"),
      ["pin", version, "installer", "openshell.rb", digest(formula)].join("\t"),
      ["pin", version, "Brev launchable", archive, digest("archive")].join("\t"),
    ];
    writeFileSync(join(root, "records.tsv"), records.join("\n") + "\n");
    writeFileSync(join(bin, "node"), '#!/bin/sh\ncat "$FIXTURE_ROOT/records.tsv"\n', {
      mode: 0o755,
    });
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/bash
set -eu
output=""
url=""
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    -o) output="$2"; shift 2 ;;
    https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
[[ "$url" == "$EXPECTED_RELEASE_BASE/"* && -n "$output" ]]
printf '%s\\n' "$url" >> "$FIXTURE_ROOT/downloads"
cp "$FIXTURE_ROOT/\u0024{url##*/}" "$output"
`,
      { mode: 0o755 },
    );
    const result = spawnSync("bash", [checker], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        FIXTURE_ROOT: root,
        EXPECTED_RELEASE_BASE: base,
      },
      timeout: 10_000,
    });
    const downloads =
      result.status === 0 ? readFileSync(join(root, "downloads"), "utf8").trim().split("\n") : [];
    return { ...result, downloads };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("installer release origins", () => {
  it.each(["0.1.13", "0.1.14"])(
    "binds OpenShell %s to its official release and supervisor repositories",
    (version) => {
      expect(openShellReleaseOrigins(version)).toEqual({
        repository: "ai-openshell/openshell",
        supervisor: "quay.io/ai-openshell/supervisor",
      });
    },
  );

  it.each(["0.0.116", "0.1.9", "0.1.10", "0.1.11", "0.1.12", "0.1.13", "0.1.14"])(
    "checks manifests and formula at the official %s origin",
    (version) => {
      const repository = openShellReleaseOrigins(version).repository;
      const result = checkOrigins(version, repository);
      expect(result.status, result.stderr + result.stdout).toBe(0);
      expect(result.stdout).toContain("All installer hashes are current.");
      expect(result.downloads).toHaveLength(4);
      expect(
        result.downloads.every((url) =>
          url.startsWith(`https://github.com/${repository}/releases/download/v${version}/`),
        ),
      ).toBe(true);
    },
  );

  it("uses the trusted parser's emitted origin for every release download", () => {
    const result = checkOrigins("0.1.11", "reviewed-next/OpenShell");
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.downloads).toHaveLength(4);
    const base = "https://github.com/reviewed-next/OpenShell/releases/download/v0.1.11";
    expect(result.downloads).toEqual([
      `${base}/openshell-checksums-sha256.txt`,
      `${base}/openshell-gateway-checksums-sha256.txt`,
      `${base}/openshell-sandbox-checksums-sha256.txt`,
      `${base}/openshell.rb`,
    ]);
  });

  it.each([
    "../openshell",
    "ai-openshell/openshell/extra",
    "ai-openshell/openshell?query",
    "ai-openshell/openshell#fragment",
  ])("rejects malformed parser formula URLs: %s", (repository) => {
    const result = checkOrigins("0.1.11", repository);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("invalid OpenShell formula record");
  });

  it.each([
    ["0.1.10", "NVIDIA/OpenShell"],
    ["0.1.9", "ai-openshell/openshell"],
    ["0.1.10", "other/openshell"],
    ["0.1.11", "NVIDIA/OpenShell"],
    ["0.1.11", "other/openshell"],
    ["0.1.13", "NVIDIA/OpenShell"],
    ["0.1.13", "other/openshell"],
    ["0.1.14", "NVIDIA/OpenShell"],
    ["0.1.14", "other/openshell"],
  ])("rejects a formula from the wrong %s origin %s", (version, repository) => {
    const release = structuredClone(readOpenShellTrustRegistry().releases[0]!);
    release.version = version;
    release.formula.url = `https://github.com/${repository}/releases/download/v${version}/openshell.rb`;
    release.supervisor!.image = openShellReleaseOrigins(version).supervisor;
    expect(() =>
      parseOpenShellTrustRegistry(
        JSON.stringify({
          schemaVersion: 1,
          releases: [release],
          revokedTemplateSha256: [],
        }),
      ),
    ).toThrow("selected official OpenShell release");
  });
});

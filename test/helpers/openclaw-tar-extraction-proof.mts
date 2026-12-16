// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Exercise the managed callers in a child process so the harness bounds a hung extractor.
const runtime = path.resolve(process.argv[2]);
const dist = path.join(runtime, "node_modules/openclaw/dist");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-tar-callers-"));

async function loadChunk(prefix: string) {
  const names = fs
    .readdirSync(dist)
    .filter((name) => name.startsWith(prefix + "-") && name.endsWith(".mjs"));
  assert.equal(names.length, 1, `expected one ${prefix} chunk in the reviewed distribution`);
  return import(pathToFileURL(path.join(dist, names[0]!)).href);
}

try {
  execFileSync(
    "python3",
    [
      "-c",
      `
import gzip, io, tarfile
for case in ("valid", "broken-link"):
    with open(case + ".tgz", "wb") as output, gzip.GzipFile(fileobj=output, mode="wb", mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode="w|") as archive:
            if case == "broken-link":
                link = tarfile.TarInfo("package/link")
                link.type, link.linkname = tarfile.LNKTYPE, "package/missing"
                archive.addfile(link)
            for name, body in [("package/package.json", b'{"name":"tar-evidence","version":"1.0.0"}'),
                               ("package/ok", b"after the link")]:
                entry = tarfile.TarInfo(name)
                entry.size = len(body)
                archive.addfile(entry, io.BytesIO(body))
`,
    ],
    { cwd: scratch, timeout: 10_000 },
  );

  const worker = await loadChunk("worker-bundle-archive");
  const hashes = await loadChunk("worker-bundle-hash");
  const version = JSON.parse(fs.readFileSync(path.join(dist, "../package.json"), "utf8")).version;
  const limits = { maxEntries: 20, maxExpandedBytes: 20000 };
  const valid = path.join(scratch, "valid.tgz");
  const manifest = await worker.n(valid, limits);
  // The published hash export changed between the two migration pins and 2026.10.5.
  const hashBundleManifest = version === "2026.10.5" ? hashes.s : hashes.o;
  const destination = path.join(scratch, "worker");
  await worker.t({
    destination,
    limits,
    tarballPath: valid,
    expectedBundleHash: hashBundleManifest(manifest),
  });
  assert.equal(fs.readFileSync(path.join(destination, "package/ok"), "utf8"), "after the link");

  const denied = path.join(scratch, "denied");
  await assert.rejects(
    worker.t({
      destination: denied,
      limits,
      tarballPath: path.join(scratch, "broken-link.tgz"),
      expectedBundleHash: "0".repeat(64),
    }),
    /Managed archive rejected: Links are not allowed in this archive/,
  );
  assert.equal(fs.existsSync(denied), false);

  // The reviewed archive graph selects this same private npm distribution.
  if (version === "2026.10.5") {
    const npmRoot = path.join(runtime, "node_modules/npm");
    const npm = path.join(npmRoot, "bin/npm-cli.js");
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(npmRoot, "package.json"), "utf8")).version,
      "12.2.1",
    );
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(npmRoot, "node_modules/tar/package.json"), "utf8"))
        .version,
      "8.1.0",
    );
    for (const scenario of ["valid", "broken-link"]) {
      const project = path.join(scratch, scenario);
      fs.mkdirSync(project);
      fs.writeFileSync(path.join(project, "package.json"), '{"name":"probe","version":"1.0.0"}');
      execFileSync(
        process.execPath,
        [
          npm,
          "install",
          "--offline",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          path.join(scratch, scenario + ".tgz"),
        ],
        {
          cwd: project,
          env: { ...process.env, npm_config_cache: path.join(project, "cache") },
          timeout: 12_000,
        },
      );
      const installed = path.join(project, "node_modules/tar-evidence");
      assert.equal(fs.readFileSync(path.join(installed, "ok"), "utf8"), "after the link");
      assert.equal(
        fs.lstatSync(path.join(installed, "link"), { throwIfNoEntry: false }),
        undefined,
      );
    }
  }
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}

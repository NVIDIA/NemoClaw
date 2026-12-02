// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { createServer } from "node:http";
import { once } from "node:events";
import { rawEntry, record } from "./backup-archive-fixture.ts";

const npmRoot = path.resolve(process.argv[2]!);
const load = async (filename: string) =>
  (await import(pathToFileURL(path.join(npmRoot, filename)).href)).default;
const pacote = await load("node_modules/pacote/lib/index.js");
const { getContents } = await load("lib/utils/tar.js");
const readTarballs = await load("node_modules/libnpmdiff/lib/untar.js");
const installHeaders = await load("node_modules/node-gyp/lib/install.js");
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "nemoclaw-npm-proof-"));
const originalTmpdir = process.env.TMPDIR;
process.env.TMPDIR = scratch;
const tarball = (body: string) =>
  gzipSync(
    Buffer.concat([
      rawEntry({
        name: "package/package.json",
        body: Buffer.from('{"name":"archive-proof","version":"1.0.0"}'),
      }),
      rawEntry({ name: "package/payload", body: Buffer.from(body) }),
      Buffer.alloc(1024),
    ]),
  );
const valid = tarball("accepted payload");
const next = tarball("changed payload");
const invalid = gzipSync(
  Buffer.concat([
    rawEntry({ name: "PaxHeader", type: "x", body: record("size", "Infinity") }),
    rawEntry({ name: "package/payload" }),
    Buffer.alloc(1024),
  ]),
);
const archivePath = path.join(scratch, "package.tgz");
const destination = path.join(scratch, "installed");
const sentinel = path.join(destination, "sentinel");
let remoteBody = valid;
let remoteChecksum = "0".repeat(64);
const server = createServer((request, response) => {
  if (request.url?.endsWith("SHASUMS256.txt"))
    response.end(`${remoteChecksum}  node-v24.22.1-headers.tar.gz\n`);
  else response.end(remoteBody);
});
try {
  await fs.mkdir(destination);
  await fs.writeFile(sentinel, "preserved");
  await fs.writeFile(archivePath, valid);
  const cache = path.join(scratch, "cache");
  await assert.rejects(
    pacote.extract(archivePath, destination, {
      cache,
      integrity: "sha512-" + Buffer.alloc(64).toString("base64"),
    }),
    /integrity/i,
  );
  assert.equal(await fs.readFile(sentinel, "utf8"), "preserved");
  await fs.writeFile(archivePath, invalid);
  await assert.rejects(pacote.extract(archivePath, destination, { cache }), /archive rejected/i);
  assert.equal(await fs.readFile(sentinel, "utf8"), "preserved");
  await assert.rejects(
    getContents({ name: "archive-proof", version: "1.0.0" }, invalid),
    /archive rejected/i,
  );
  await assert.rejects(readTarballs([{ item: invalid, prefix: "a/" }]), /archive rejected/i);
  await fs.writeFile(archivePath, valid);
  await pacote.extract(archivePath, destination, { cache });
  assert.equal(await fs.readFile(path.join(destination, "payload"), "utf8"), "accepted payload");
  const repeated = gzipSync(
    Buffer.concat([
      rawEntry({
        name: "package/package.json",
        body: Buffer.from('{"name":"archive-proof","version":"1.0.0"}'),
      }),
      rawEntry({ name: "package/payload", body: Buffer.from("first") }),
      rawEntry({ name: "package//payload", body: Buffer.from("second") }),
      rawEntry({ name: "package/filtered", type: "2", link: "filtered/descendant" }),
      Buffer.alloc(1024),
    ]),
  );
  await fs.writeFile(archivePath, repeated);
  await pacote.extract(archivePath, destination, { cache });
  assert.equal(await fs.readFile(path.join(destination, "payload"), "utf8"), "second");
  assert.equal(await fs.lstat(path.join(destination, "filtered")).catch(() => null), null);
  const contents = await getContents({ name: "archive-proof", version: "1.0.0" }, valid);
  assert.equal(contents.entryCount, 2);
  assert.equal(
    contents.unpackedSize,
    Buffer.byteLength('{"name":"archive-proof","version":"1.0.0"}') +
      Buffer.byteLength("accepted payload"),
  );
  const diff = await readTarballs([
    { item: valid, prefix: "a/" },
    { item: next, prefix: "b/" },
  ]);
  assert.equal(diff.refs.get("a/payload").content, "accepted payload");
  assert.equal(diff.refs.get("b/payload").content, "changed payload");

  const headers = gzipSync(
    Buffer.concat([
      rawEntry({
        name: "node-v24.22.1/include/node/proof.h",
        body: Buffer.from("#define PROOF 1\n"),
      }),
      Buffer.alloc(1024),
    ]),
  );
  const headerPath = path.join(scratch, "headers.tgz");
  const devDir = path.join(scratch, "headers-cache");
  const gyp = (opts: Record<string, unknown>) => ({
    opts,
    devDir,
    package: { installVersion: 11 },
    commands: {
      remove: async () => {
        await fs.rm(path.join(devDir, "24.22.1"), { recursive: true, force: true });
      },
    },
  });
  await fs.mkdir(path.join(devDir, "24.22.1"), { recursive: true });
  const cachedSentinel = path.join(devDir, "24.22.1/sentinel");
  await fs.writeFile(cachedSentinel, "preserved");
  await fs.writeFile(headerPath, invalid);
  await assert.rejects(
    installHeaders(gyp({ tarball: headerPath }), ["24.22.1"]),
    /archive rejected/i,
  );
  assert.equal(await fs.readFile(cachedSentinel, "utf8"), "preserved");
  await fs.writeFile(headerPath, headers);
  await installHeaders(gyp({ tarball: headerPath }), ["24.22.1"]);
  assert.equal(
    await fs.readFile(path.join(devDir, "24.22.1/include/node/proof.h"), "utf8"),
    "#define PROOF 1\n",
  );
  if (process.platform === "linux" && process.getuid?.() !== 0) {
    const denied = path.join(scratch, "denied-cache");
    await fs.mkdir(denied, { mode: 0o500 });
    const fallback = gyp({ tarball: headerPath });
    fallback.devDir = path.join(denied, "headers");
    let retried = false;
    Object.assign(fallback.commands, {
      install: async (args: string[]) => {
        assert(args.includes("--node_gyp_internal_noretry"));
        assert.equal(fallback.devDir, path.join(os.tmpdir(), ".node-gyp"));
        retried = true;
      },
    });
    try {
      await installHeaders(fallback, ["24.22.1"]);
      assert(retried);
    } finally {
      await fs.chmod(denied, 0o700);
    }
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const opts = { disturl: `http://127.0.0.1:${address.port}`, noproxy: "127.0.0.1" };
  remoteBody = invalid;
  await assert.rejects(installHeaders(gyp(opts), ["24.22.1"]), /checksum mismatch/);
  assert.equal(await fs.readFile(cachedSentinel, "utf8"), "preserved");
  remoteChecksum = createHash("sha256").update(invalid).digest("hex");
  await assert.rejects(installHeaders(gyp(opts), ["24.22.1"]), /archive rejected/i);
  remoteBody = headers;
  remoteChecksum = createHash("sha256").update(headers).digest("hex");
  await Promise.all([
    installHeaders(gyp(opts), ["24.22.1"]),
    installHeaders(gyp(opts), ["24.22.1"]),
  ]);
  assert.equal(
    await fs.readFile(path.join(devDir, "24.22.1/include/node/proof.h"), "utf8"),
    "#define PROOF 1\n",
  );
  assert.equal(
    (await fs.readdir(scratch)).some(
      (name) =>
        name.startsWith("nemoclaw-archive-input-") ||
        name.startsWith("nemoclaw-backup-input-") ||
        name.startsWith("node-gyp-tmp-"),
    ),
    false,
  );
  console.log(
    JSON.stringify({
      npm: JSON.parse(await fs.readFile(path.join(npmRoot, "package.json"), "utf8")).version,
      extraction: "pass",
      listing: "pass",
      diff: "pass",
      headers: "pass",
      cleanup: "pass",
      retry: "pass",
      concurrency: "pass",
    }),
  );
} finally {
  server.closeAllConnections();
  if (server.listening)
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  if (originalTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = originalTmpdir;
  await fs.rm(scratch, { recursive: true, force: true });
}

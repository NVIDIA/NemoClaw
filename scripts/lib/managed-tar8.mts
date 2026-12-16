// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export const MANAGED_TAR_VERSION = "8.1.0";
export const MANAGED_TAR_INTEGRITY =
  "sha512-0QsCa04wk0hddEWM4hSNMtgewhgvFTW+KzMKJzsSIGO2/snEWyaD9s72p9Is8SXHvbd6sxjInzzT39/yxOWTTw==";
export const MANAGED_TAR_TARBALL = "https://registry.npmjs.org/tar/-/tar-8.1.0.tgz";
export const MANAGED_TAR_ARCHIVE_SHA256 =
  "025f45c1ad5cffea5a1a45a95d04212848d57f6e1b7ff49440238acb1f77d7ba";

function verifiedFile(filename: string, digest: string): Buffer {
  const bytes = readFileSync(filename);
  if (createHash("sha256").update(bytes).digest("hex") !== digest)
    throw new Error(
      `Managed tar ${MANAGED_TAR_VERSION} artifact has drifted: ${path.basename(filename)}`,
    );
  return bytes;
}

/** Workers execute away from the installed package; carry its verified code and license. */
export function managedTar8ModuleUrl(packageRoot: string): string {
  const manifest = JSON.parse(
    verifiedFile(
      path.join(packageRoot, "package.json"),
      "086bb1f1b06b1f0f35b2ff86151cd889b2abfa03a4a7ef8728e2240ec31dabad",
    ).toString("utf8"),
  );
  if (
    manifest.name !== "tar" ||
    manifest.version !== MANAGED_TAR_VERSION ||
    manifest.license !== "BlueOak-1.0.0"
  )
    throw new Error(`Expected reviewed tar@${MANAGED_TAR_VERSION}`);
  verifiedFile(
    path.join(packageRoot, "dist/commonjs/server/index.min.js"),
    "fcd43d9d92a149a9c1ac2d9f239d748db627f483c289d1867136944533107e3c",
  );
  const source = verifiedFile(
    path.join(packageRoot, "dist/esm/server/index.min.js"),
    "710a0263c37ab886e2e2f9683a799a150b059fd75a70ae52375603b42f3c2d20",
  );
  const license = verifiedFile(
    path.join(packageRoot, "LICENSE.md"),
    "8a1af140fdfbf5afd3df27f7e662f989c5b963a300020dfafce42033cae9e004",
  );
  const bytes = Buffer.concat([
    Buffer.from(`/* tar ${MANAGED_TAR_VERSION}\n`),
    license,
    Buffer.from("\n*/\n"),
    source,
  ]);
  return "data:text/javascript;base64," + bytes.toString("base64");
}

export function verifyManagedTar8Package(packageRoot: string): void {
  managedTar8ModuleUrl(packageRoot);
}

export function managedTar8ForConsumer(consumerRoot: string): string | undefined {
  let filename: string;
  try {
    filename = createRequire(path.join(realpathSync(consumerRoot), "package.json")).resolve(
      "tar/package.json",
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") return undefined;
    throw error;
  }
  const manifest = JSON.parse(readFileSync(filename, "utf8"));
  if (typeof manifest.version !== "string" || !manifest.version.startsWith("8.")) return undefined;
  return managedTar8ModuleUrl(path.dirname(filename));
}

export function tar8WorkerManifestReader(moduleUrl: string): string {
  return `async function nemoclawTar8WorkerManifest(tarballPath, limits) {
    const { entries } = await import(${JSON.stringify(moduleUrl)});
    const { createReadStream } = await import('node:fs');
    const { createHash } = await import('node:crypto');
    const { posix } = await import('node:path');
    const result = [];
    const paths = new Set();
    let expandedBytes = 0;
    for await (const entry of entries(createReadStream(tarballPath, { highWaterMark: 4096 }), {
      strict: true, maxDepth: 64, maxDecompressionRatio: 64,
    })) {
      const name = entry.path;
      if (!name || name.length > 1024 || name.includes('\\\\') || name.includes('\\0') ||
          name.startsWith('/') || posix.normalize(name) !== name || name === '..' || name.startsWith('../'))
        throw new Error('Invalid worker bundle archive path: ' + name);
      if (paths.has(name)) throw new Error('Duplicate worker bundle archive path: ' + name);
      paths.add(name);
      if (paths.size > limits.maxEntries) throw new Error('Worker bundle archive exceeds its entry limit');
      if (!Number.isSafeInteger(entry.size) || entry.size < 0)
        throw new Error('Invalid worker bundle archive size: ' + name);
      expandedBytes += entry.size;
      if (!Number.isSafeInteger(expandedBytes) || expandedBytes > limits.maxExpandedBytes)
        throw new Error('Worker bundle archive exceeds its expanded byte limit');
      if (entry.type !== 'File' || entry.mode === undefined)
        throw new Error('Invalid worker bundle tar entry: ' + name);
      const hash = createHash('sha256');
      let size = 0;
      for await (const chunk of entry.body) { size += chunk.byteLength; hash.update(chunk); }
      if (size !== entry.size) throw new Error('Invalid worker bundle tar entry: ' + name);
      result.push({ path: name, mode: process.platform === 'win32' ? 448 : entry.mode, size, sha256: hash.digest('hex') });
    }
    return result.toSorted((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  }`;
}

// Legacy bootstrap creation already owns the pipeline and its failure cleanup.
// A web stream supplies entries to tar 8 without retaining the whole distribution.
export const TAR8_ENTRY_PACK = `function nemoclawTar8EntryPack(tar, options) {
  const entries = new TransformStream();
  const writer = entries.writable.getWriter();
  return {
    stream: tar.create(options, [entries.readable]),
    add(metadata, body) { return writer.write(new tar.WriteEntry(metadata, body)); },
    end() { return writer.close(); },
    destroy(error) { return writer.abort(error); },
  };
}`;

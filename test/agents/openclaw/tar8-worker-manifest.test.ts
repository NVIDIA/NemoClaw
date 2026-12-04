// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  managedTar8ForConsumer,
  tar8WorkerManifestReader,
} from "../../../scripts/lib/managed-tar8.mts";

let directory: string;
let input: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "tar8-manifest-"));
  input = path.join(directory, "input");
  fs.writeFileSync(input, "fixture");
});
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

// The parser is a passive entry source here. Image qualification separately runs
// the real tar 8 parser against complete upstream workers and malicious archives.
async function read(entries: object[], limits = { maxEntries: 5, maxExpandedBytes: 20 }) {
  const parser =
    "data:text/javascript;base64," +
    Buffer.from(`
    export async function* entries(input) {
      for await (const chunk of input) void chunk;
      for (const entry of ${JSON.stringify(entries)})
        yield {...entry, body: [Buffer.from(entry.body ?? 'saved')]};
    }
  `).toString("base64");
  const module =
    "data:text/javascript;base64," +
    Buffer.from(
      tar8WorkerManifestReader(parser) + "\nexport { nemoclawTar8WorkerManifest as read };",
    ).toString("base64");
  return (await import(/* @vite-ignore */ module)).read(input, limits);
}
const file = { path: "worker.mjs", size: 5, type: "File", mode: 0o700 };

describe("tar 8 worker manifest", () => {
  it("selects the verified tar package through a global consumer symlink", () => {
    const modules = path.join(directory, "runtime", "node_modules");
    const tar = path.join(modules, "tar");
    const consumer = path.join(modules, "openclaw");
    const linkedConsumer = path.join(directory, "global", "openclaw");
    fs.mkdirSync(tar, { recursive: true });
    fs.mkdirSync(consumer);
    fs.mkdirSync(path.dirname(linkedConsumer));
    fs.writeFileSync(path.join(consumer, "package.json"), '{"name":"openclaw"}');
    const extracted = spawnSync(
      "tar",
      [
        "-xzf",
        path.resolve(
          import.meta.dirname,
          "../../../tools/mcp-tool-discovery-runtime/npm-cache-seed/tar-8.1.0.tgz",
        ),
        "-C",
        tar,
        "--strip-components=1",
      ],
      { encoding: "utf8" },
    );
    expect(extracted.status, extracted.stderr).toBe(0);
    fs.symlinkSync(consumer, linkedConsumer, process.platform === "win32" ? "junction" : "dir");

    const direct = managedTar8ForConsumer(consumer);
    expect(direct).toMatch(/^data:text\/javascript;base64,/);
    const linked = managedTar8ForConsumer(linkedConsumer);
    expect(typeof linked).toBe("string");
    expect(linked).toBe(direct);
  });

  it("hashes streamed bytes and preserves executable modes in sorted results", async () => {
    expect(await read([file, { ...file, path: "a.mjs" }])).toEqual(
      ["a.mjs", "worker.mjs"].map((name) => ({
        path: name,
        size: 5,
        mode: process.platform === "win32" ? 448 : 0o700,
        sha256: createHash("sha256").update("saved").digest("hex"),
      })),
    );
  });
  it.each(["../outside", "/absolute", "a/../b", "a\\b", "a\0b"])(
    "rejects unsafe entry path %j",
    async (name) => {
      await expect(read([{ ...file, path: name }])).rejects.toThrow("archive path");
    },
  );
  it("rejects duplicate paths", async () => {
    await expect(read([file, file])).rejects.toThrow("Duplicate");
  });
  it("enforces entry and expanded-byte limits", async () => {
    await expect(read([file], { maxEntries: 0, maxExpandedBytes: 20 })).rejects.toThrow(
      "entry limit",
    );
    await expect(read([file], { maxEntries: 5, maxExpandedBytes: 4 })).rejects.toThrow(
      "byte limit",
    );
  });
  it.each([{ size: -1 }, { size: 2 }, { type: "SymbolicLink" }, { mode: undefined }])(
    "rejects invalid entry metadata %j",
    async (metadata) => {
      await expect(read([{ ...file, ...metadata }])).rejects.toThrow("Invalid worker bundle");
    },
  );
});

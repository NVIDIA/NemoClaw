// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { rm } from "node:fs/promises";
import path from "node:path";

export function restoreContainerRemoval(
  target: string,
  failure: Error,
  remove: typeof rm,
): typeof rm {
  return async (filename, options) => {
    if (
      path.dirname(String(filename)) === target &&
      path.basename(String(filename)).startsWith(".openclaw-restore-")
    )
      throw failure;
    return remove(filename, options);
  };
}

export type Entry = {
  name: string;
  body?: Buffer;
  type?: string;
  declaredSize?: number;
  sizeField?: Buffer;
  prefix?: string;
  link?: string;
  pax?: Record<string, string>;
};
export const ASSET = "b/payload/config";
export const MANIFEST = {
  schemaVersion: 1,
  archiveRoot: "b",
  createdAt: "2026-12-02T00:00:00Z",
  platform: "linux",
  assets: [{ kind: "config", sourcePath: "/config", archivePath: ASSET }],
};

function header(entry: Entry): Buffer {
  const result = Buffer.alloc(512);
  result.write(entry.name, 0, 100, "utf8");
  result.write("0000644\0", 100);
  result.write("0000000\0", 108);
  result.write("0000000\0", 116);
  result.write(
    (entry.declaredSize ?? entry.body?.length ?? 0).toString(8).padStart(11, "0") + "\0",
    124,
  );
  entry.sizeField?.copy(result, 124, 0, 12);
  result.write("00000000000\0", 136);
  result.fill(32, 148, 156);
  result.write(entry.type ?? "0", 156);
  result.write(entry.link ?? "", 157, 100, "utf8");
  result.write("ustar\0", 257);
  result.write("00", 263);
  result.write(entry.prefix ?? "", 345, 155, "utf8");
  result.write(
    result
      .reduce((sum, value) => sum + value, 0)
      .toString(8)
      .padStart(6, "0") + "\0 ",
    148,
  );
  return result;
}

export function record(key: string, value: string): Buffer {
  const suffix = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(suffix) + 1;
  while (Buffer.byteLength(String(length) + suffix) !== length)
    length = Buffer.byteLength(String(length) + suffix);
  return Buffer.from(String(length) + suffix);
}

export function rawEntry(entry: Entry): Buffer {
  const body = entry.body ?? Buffer.alloc(0);
  return Buffer.concat([header(entry), body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}

export function archive(entries: Entry[], manifest: Record<string, unknown> = MANIFEST): Buffer {
  const all = [
    { name: "b/manifest.json", body: Buffer.from(JSON.stringify(manifest)) },
    ...entries,
  ];
  return Buffer.concat([
    ...all.flatMap((entry) => [
      ...(entry.pax ||
      Buffer.byteLength(entry.name) > 100 ||
      Buffer.byteLength(entry.link ?? "") > 100
        ? [
            rawEntry({
              name: "PaxHeader",
              type: "x",
              body: Buffer.concat(
                Object.entries({
                  ...(Buffer.byteLength(entry.name) > 100 ? { path: entry.name } : {}),
                  ...(Buffer.byteLength(entry.link ?? "") > 100 ? { linkpath: entry.link! } : {}),
                  ...entry.pax,
                }).map(([key, value]) => record(key, value)),
              ),
            }),
          ]
        : []),
      rawEntry(entry),
    ]),
    Buffer.alloc(1024),
  ]);
}

// USTAR has only 100 bytes for the target. Repeated separators exercise the
// raw component limit there. PAX and GNU records can carry distinct components.
export function linkDepthEntries(
  depth: number,
  encoding: "ustar" | "pax" | "gnu",
  type = "2",
  name = ASSET + "/ln",
): Entry[] {
  const target =
    encoding === "ustar" ? "a" + "/".repeat(depth - 1) + "z" : Array(depth).fill("x").join("/");
  if (encoding === "ustar") return [{ name, type, link: target }];
  if (encoding === "pax") return [{ name, type, link: "fallback", pax: { linkpath: target } }];
  return [
    { name: "././@LongLink", type: "K", body: Buffer.from(target + "\0") },
    { name, type, link: "fallback" },
  ];
}

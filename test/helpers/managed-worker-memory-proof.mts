// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { rawEntry } from "./backup-archive-fixture.ts";

const payloadBytes = 8 * 1024 * 1024;
const emptyEntries = 2048;

function writeWorkerPressureFixtures(scratch: string) {
  const payload = Buffer.alloc(payloadBytes);
  // Keep the input compressible and inside the worker's 64:1 admission limit.
  for (let offset = 0; offset < payload.length; offset += 512)
    createHash("sha256").update(String(offset)).digest().copy(payload, offset);
  const empty = Array.from({ length: emptyEntries }, (_, i) =>
    rawEntry({ name: createHash("sha256").update(String(i)).digest("hex") }),
  );
  for (const [name, entries] of [
    ["payload", [rawEntry({ name: "first", body: payload }), rawEntry({ name: "last" })]],
    ["headers", [rawEntry({ name: "first", body: Buffer.from("x") }), ...empty]],
  ] as const) {
    fs.writeFileSync(
      path.join(scratch, name + ".tgz"),
      gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)])),
    );
  }
  return createHash("sha256").update(payload).digest("hex");
}

type Entry = { path: string; bufferLength: number };
type Parser = NodeJS.EventEmitter;
type ManifestEntry = { path: string; sha256: string; size: number };
type Reader = (
  file: string,
  limits: { maxEntries: number; maxExpandedBytes: number },
) => Promise<ManifestEntry[]>;

// The probe exposes the same embedded parser constructor used by the native reader.
// Deferring its first entry event lets tar receive input while its consumer is paused.
export async function measureWorkerArchiveReads(
  scratch: string,
  expectedHash: string,
  list: (options: object) => Parser,
  read: Reader,
  paused: boolean,
) {
  const prototype = Object.getPrototypeOf(list({})) as Parser;
  const own = Object.getOwnPropertyDescriptor(prototype, "emit");
  const emit = prototype.emit;
  const observations = [];
  try {
    for (const fixture of ["payload", "headers"]) {
      let held = -1,
        queued = -1,
        first = true;
      prototype.emit = function (event, ...args) {
        if (!paused || event !== "entry" || !first) return emit.call(this, event, ...args);
        first = false;
        const entry = args[0] as Entry;
        const queue = Object.getOwnPropertySymbols(this).find((key) => key.description === "queue");
        assert(queue, "The reviewed tar entry queue is missing");
        const pending = (this as unknown as Record<symbol, unknown[]>)[queue]!;
        const observe = () => {
          held = Math.max(held, entry.bufferLength);
          queued = Math.max(
            queued,
            pending.filter((x) => typeof x === "object" && x !== null && "path" in x).length,
          );
        };
        setTimeout(observe, 25);
        setTimeout(() => {
          observe();
          emit.call(this, event, ...args);
        }, 75);
        return true;
      };
      const entries = await read(path.join(scratch, fixture + ".tgz"), {
        maxEntries: emptyEntries + 2,
        maxExpandedBytes: payloadBytes + 1024,
      });
      const payload = entries.find((e) => e.path === "first");
      assert.equal(entries.length, fixture === "payload" ? 2 : emptyEntries + 1);
      assert.equal(payload?.size, fixture === "payload" ? payloadBytes : 1);
      assert.equal(
        payload?.sha256,
        fixture === "payload" ? expectedHash : createHash("sha256").update("x").digest("hex"),
      );
      if (paused) {
        assert(
          held >= 0 && held <= 16 * 1024,
          "Paused worker buffered more than 16 KiB of expanded data",
        );
        assert(queued >= 0 && queued <= 32, "Paused worker queued more than 32 headers");
      }
      observations.push({ fixture, paused, held, queued });
    }
  } finally {
    if (own) Object.defineProperty(prototype, "emit", own);
    else Reflect.deleteProperty(prototype, "emit");
  }
  return observations;
}

if (process.argv[1] === import.meta.filename) {
  process.stdout.write(writeWorkerPressureFixtures(process.argv[2]!));
}

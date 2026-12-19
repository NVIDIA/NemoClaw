// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

const MAX_READ_BYTES = 8 * 1024 * 1024;
const MAX_LINE_BYTES = 16 * 1024;
const READ_BUDGET_MS = 1000;
type RecordValue = Record<string, unknown>;

/** Read only bytes appended to the already-owned local gateway log during one operation. */
export function startCredentialWindowGatewayObservation(logPath: string) {
  let descriptor: number | undefined;
  let initial: fs.Stats | undefined;
  let beginsInsideLine = false;
  const close = () => {
    if (descriptor === undefined) return;
    const current = descriptor;
    descriptor = undefined;
    try {
      fs.closeSync(current);
    } catch {
      // Diagnostic cleanup must not replace the rebuild result.
    }
  };
  const ownedStat = () => {
    const parent = fs.lstatSync(path.dirname(logPath));
    const stat = fs.fstatSync(descriptor!);
    const pathStat = fs.lstatSync(logPath);
    if (
      !parent.isDirectory() ||
      parent.uid !== process.getuid?.() ||
      (parent.mode & 0o077) !== 0 ||
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0 ||
      !pathStat.isFile() ||
      pathStat.dev !== stat.dev ||
      pathStat.ino !== stat.ino
    )
      throw new Error("gateway log ownership changed");
    return stat;
  };
  try {
    if (typeof fs.constants.O_NOFOLLOW !== "number") throw new Error("safe log open unavailable");
    descriptor = fs.openSync(
      logPath,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    initial = ownedStat();
    if (initial.size > 0) {
      const last = Buffer.alloc(1);
      beginsInsideLine =
        fs.readSync(descriptor, last, 0, 1, initial.size - 1) !== 1 || last[0] !== 10;
    }
  } catch {
    close();
    initial = undefined;
  }

  return {
    finish(
      project: ((line: string) => RecordValue | null) | null,
      retain: (record: RecordValue | null) => boolean,
    ): RecordValue {
      const receipt: RecordValue = {
        outcome: "unavailable",
        maxReadBytes: MAX_READ_BYTES,
        maxLineBytes: MAX_LINE_BYTES,
        readBudgetMs: READ_BUDGET_MS,
        startOffset: initial?.size ?? null,
        endOffset: null,
        readBytes: 0,
        discardedBoundaryLines: 0,
        oversizedLines: 0,
        preexistingSessionEventsIncluded: false,
      };
      try {
        if (descriptor === undefined || !initial) return receipt;
        if (!project) return { ...receipt, outcome: "missing-sandbox-identity" };
        const end = ownedStat();
        if (end.dev !== initial.dev || end.ino !== initial.ino || end.size < initial.size)
          return { ...receipt, outcome: "replaced-or-truncated" };
        receipt.endOffset = end.size;
        const readEnd = Math.min(end.size, initial.size + MAX_READ_BYTES);
        const buffer = Buffer.alloc(64 * 1024);
        const decoder = new StringDecoder("utf8");
        const deadline = Date.now() + READ_BUDGET_MS;
        let offset = initial.size;
        let pending = "";
        let discard = beginsInsideLine;
        let boundaryLines = 0;
        let oversizedLines = 0;
        let outcome = end.size > readEnd ? "input-cap" : "complete";
        read: while (offset < readEnd) {
          if (Date.now() >= deadline) {
            outcome = "read-deadline";
            break;
          }
          const count = fs.readSync(
            descriptor,
            buffer,
            0,
            Math.min(buffer.length, readEnd - offset),
            offset,
          );
          if (count === 0) {
            outcome = "short-read";
            break;
          }
          offset += count;
          const lines = (pending + decoder.write(buffer.subarray(0, count))).split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) {
            if (discard) {
              discard = false;
              boundaryLines += 1;
            } else if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
              oversizedLines += 1;
            } else if (!retain(project(line))) {
              outcome = "record-cap";
              break read;
            }
          }
          if (Buffer.byteLength(pending) > MAX_LINE_BYTES) {
            if (!discard) oversizedLines += 1;
            pending = "";
            discard = true;
          }
        }
        if (pending || discard) boundaryLines += 1;
        const final = ownedStat();
        if (final.dev !== initial.dev || final.ino !== initial.ino || final.size < end.size)
          outcome = "replaced-or-truncated";
        return {
          ...receipt,
          outcome,
          readBytes: offset - initial.size,
          discardedBoundaryLines: boundaryLines,
          oversizedLines,
        };
      } catch {
        return { ...receipt, outcome: "read-or-identity-failure" };
      } finally {
        close();
      }
    },
  };
}

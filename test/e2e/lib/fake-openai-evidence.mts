// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, unlinkSync, writeFileSync } from "node:fs";

export const MAX_FIXTURE_EVIDENCE_BYTES = 1024 * 1024;

/** Correlate a wire value with the expected value without storing request text. */
export function evidenceDigest(value: string | undefined): string | undefined {
  return value === undefined ? undefined : createHash("sha256").update(value).digest("hex");
}

export function readEvidenceFile(file: string): string {
  const fd = openSync(file, "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FIXTURE_EVIDENCE_BYTES)
      throw new Error("Invalid evidence file");
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length)
      throw new Error("Incomplete evidence");
    return bytes.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export function historyMarker(requestsFile: string): string {
  return requestsFile + ".complete";
}

export function createEvidenceAppender(requestsFile: string) {
  const marker = requestsFile && historyMarker(requestsFile);
  if (marker) writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
  let recording = true;
  let stdoutBytes = 0;
  function invalidate(): void {
    recording = false;
    // Removing the marker leaves earlier receipts intact even when the disk is full.
    if (marker) unlinkSync(marker);
  }

  return (file: string, message: string): void => {
    if (!recording) return;
    const line = message + "\n";
    const bytes = Buffer.byteLength(line);
    try {
      if (file) {
        const fd = openSync(file, "a", 0o600);
        try {
          const stat = fstatSync(fd);
          if (stat.isFile() && stat.size + bytes <= MAX_FIXTURE_EVIDENCE_BYTES) {
            writeFileSync(fd, line);
            return;
          }
        } finally {
          closeSync(fd);
        }
      } else if (stdoutBytes + bytes <= MAX_FIXTURE_EVIDENCE_BYTES) {
        process.stdout.write(line);
        stdoutBytes += bytes;
        return;
      }
    } catch (error) {
      invalidate();
      throw error;
    }
    invalidate();
  };
}

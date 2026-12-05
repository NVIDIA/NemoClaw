// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { appendFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";

export const MAX_FIXTURE_EVIDENCE_BYTES = 1024 * 1024;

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
      const used = file ? (statSync(file, { throwIfNoEntry: false })?.size ?? 0) : stdoutBytes;
      if (used + bytes <= MAX_FIXTURE_EVIDENCE_BYTES) {
        if (file) appendFileSync(file, line);
        else {
          process.stdout.write(line);
          stdoutBytes += bytes;
        }
        return;
      }
    } catch (error) {
      invalidate();
      throw error;
    }
    invalidate();
  };
}

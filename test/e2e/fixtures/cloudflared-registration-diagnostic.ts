// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";

/** Removes only the owned build tree, including Go's read-only toolchain cache. */
export function removeRegistrationDiagnosticBuild(root: string): void {
  if (!fs.existsSync(root)) return;
  const makeDirectoriesWritable = (directory: string): void => {
    fs.chmodSync(directory, 0o700);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) makeDirectoriesWritable(path.join(directory, entry.name));
    }
  };
  makeDirectoriesWritable(root);
  fs.rmSync(root, { recursive: true, force: true });
}

/** Reads only the instrumented client's separate metadata descriptor, never stdout/stderr. */
export function createRegistrationDiagnostic(receive: (diagnostic: string) => void): {
  inspect(chunk: string): void;
} {
  let buffer = "";
  let finished = false;
  return {
    inspect(chunk) {
      if (finished) return;
      buffer += chunk;
      if (buffer.length > 2_048) {
        buffer = "";
        finished = true;
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      finished = true;
      try {
        const data = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
        buffer = "";
        if (
          !Number.isInteger(data.status) ||
          Number(data.status) < 100 ||
          Number(data.status) > 599 ||
          typeof data.jsonValid !== "boolean" ||
          typeof data.success !== "boolean" ||
          typeof data.idPresent !== "boolean" ||
          !Array.isArray(data.errorCodes) ||
          data.errorCodes.length > 8 ||
          data.errorCodes.some(
            (code: unknown) => !Number.isInteger(code) || Number(code) < 0 || Number(code) > 999999,
          )
        )
          return;
        receive(
          `registration HTTP=${Number(data.status)}, json=${data.jsonValid}, success=${data.success}, id=${data.idPresent}, codes=${data.errorCodes.map(Number).join(",") || "none"}`,
        );
      } catch {
        buffer = "";
      }
    },
  };
}

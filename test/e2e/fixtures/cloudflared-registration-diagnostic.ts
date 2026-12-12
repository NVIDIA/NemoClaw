// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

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

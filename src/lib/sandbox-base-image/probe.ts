// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { dockerImageInspectFormat, dockerRun } from "../adapters/docker";

/** Run a compatibility probe once. Never log container output or error messages. */
export function captureBaseImageProbe(
  check: "security-inventory" | "deep-code-version" | "sandbox-identity" | "dos2unix",
  imageRef: string,
  args: string[],
  expected: string,
): string {
  const result = dockerRun(args, {
    ignoreError: true,
    suppressOutput: true,
    timeout: 20_000,
    encoding: "utf-8",
  });
  const output = result.stdout?.toString().trim() ?? "";
  if (!result.error && result.status === 0 && output === expected) return output;

  // Only repository-generated names and numeric versions cross the log boundary.
  const detail = result.stderr
    ?.toString()
    .match(
      /^nemoclaw-probe-failure:(inventory-file|inventory-content|node-version|package-version)$/m,
    );
  const safeRef =
    /^ghcr\.io\/nvidia\/nemoclaw\/[a-z0-9-]{1,80}(?::[a-zA-Z0-9_.-]{1,128}|@sha256:[a-f0-9]{64})$/.test(
      imageRef,
    )
      ? imageRef
      : "[local-or-custom-image]";
  let identity = "unavailable";
  try {
    const observed = dockerImageInspectFormat("{{.Id}}", imageRef, {
      ignoreError: true,
      timeout: 2_000,
    }).trim();
    if (/^sha256:[a-f0-9]{64}$/.test(observed)) identity = observed;
  } catch {
    // Diagnostic inspection cannot change the original probe result.
  }
  const code = result.error && "code" in result.error ? result.error.code : undefined;
  const failure =
    code === "ETIMEDOUT"
      ? "timeout"
      : result.error
        ? "launch-error"
        : result.status === 0
          ? "unexpected-output"
          : "exit";
  const version = /^[0-9]{1,10}(?:[.][0-9]{1,10}){1,3}$/;
  const mismatch =
    check === "deep-code-version" && version.test(expected) && version.test(output)
      ? ` expected=${expected} observed=${output}`
      : "";
  console.warn(
    `  Base image probe failed: check=${check}${detail ? `/${detail[1]}` : ""} result=${failure} exit=${result.status} signal=${result.signal ?? "none"} image=${safeRef} image-id-after-probe=${identity}${mismatch}`,
  );
  return "";
}

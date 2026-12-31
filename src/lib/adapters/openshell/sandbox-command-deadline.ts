// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// OpenShell 0.0.116 stops waiting at its exec deadline without terminating the
// remote command. Keep that transport deadline and arm the same duration inside
// the sandbox. The guard remains alive when the gateway drops its exec future.
// TERM lets native agents cancel work delegated to their existing services;
// KILL bounds an unresponsive launcher within the 30-second cleanup contract.
// Remove this bridge after the selected OpenShell runtime provides and passes
// the same finite/interactive deadline, native cancellation and cleanup tests.
const DEADLINE_EXEC_SCRIPT =
  "if [ -t 0 ] || [ -t 1 ]; then " +
  'builtin exec -- /usr/bin/timeout --foreground --signal=TERM --kill-after=20s -- "$@"; ' +
  'else builtin exec -- /usr/bin/timeout --signal=TERM --kill-after=20s -- "$@"; fi';

/** Arm remote cancellation without changing the gateway's timeout or caller argv. */
export function wrapSandboxCommandWithDeadline(
  command: readonly string[],
  timeoutSeconds?: number,
): string[] {
  if (timeoutSeconds === undefined || timeoutSeconds === 0) return [...command];
  if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 0) {
    throw new Error("Sandbox exec timeout must be a nonnegative safe integer number of seconds");
  }
  return [
    "/bin/bash",
    "--noprofile",
    "--norc",
    "-p",
    "-c",
    DEADLINE_EXEC_SCRIPT,
    "nemoclaw-exec-deadline",
    `${timeoutSeconds}s`,
    ...command,
  ];
}

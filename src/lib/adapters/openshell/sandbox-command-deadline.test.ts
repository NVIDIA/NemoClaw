// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { wrapSandboxCommandWithDeadline } from "./sandbox-command-deadline";

describe("sandbox command deadline", () => {
  it.each([undefined, 0])("leaves an unlimited command unchanged for timeout %s", (seconds) => {
    const command = ["/bin/bash", "-c", "printf '%s' '$not_expanded'\nprintf next"];
    expect(wrapSandboxCommandWithDeadline(command, seconds)).toEqual(command);
  });

  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid timeout %s before launching a command",
    (seconds) => {
      expect(() => wrapSandboxCommandWithDeadline(["true"], seconds)).toThrow(
        "nonnegative safe integer",
      );
    },
  );

  it("keeps the deadline separate from every original command argument", () => {
    const command = ["-a", "$(touch /tmp/unwanted)", "space and\nnewline", "", "--timeout"];
    const wrapped = wrapSandboxCommandWithDeadline(command, 10);
    expect(wrapped.slice(0, 5)).toEqual(["/bin/bash", "--noprofile", "--norc", "-p", "-c"]);
    expect(wrapped.slice(6)).toEqual(["nemoclaw-exec-deadline", "10s", ...command]);
    expect(command).toHaveLength(5);
  });
});

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { vi } from "vitest";

export function createMockGatewayChild(stopsAfterKill: boolean) {
  const gateway = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn((signal?: NodeJS.Signals | number) => {
      if (signal === "SIGKILL" && stopsAfterKill) {
        setTimeout(() => {
          gateway.signalCode = "SIGKILL";
          gateway.emit("exit", null, "SIGKILL");
        }, 50);
      }
      return true;
    }),
  });
  return gateway;
}

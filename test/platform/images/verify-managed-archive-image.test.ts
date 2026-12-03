// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { parseArgs } from "node:util";
import { assert, expect, it, vi } from "vitest";
import { verifyManagedArchiveImage } from "../../../scripts/checks/verify-managed-archive-image.mts";

const exec = vi.hoisted(() => vi.fn<(command: string, args: string[]) => string>());
vi.mock("node:child_process", () => ({ execFileSync: exec }));

it("limits archive qualification to 512 MiB of memory with no additional swap", () => {
  const image = `sha256:${"a".repeat(64)}`;
  exec.mockReturnValueOnce(JSON.stringify([{ Id: image, Os: "linux", Architecture: "amd64" }]));
  exec.mockReturnValueOnce("");

  verifyManagedArchiveImage(image, "linux/amd64", "openclaw");

  const run = exec.mock.calls.find(([command, args]) => command === "docker" && args[0] === "run");
  assert(run, "expected the verifier to start Docker");
  const args = run[1];
  const imageIndex = args.indexOf(image);
  expect(imageIndex).toBeGreaterThan(0);
  const { values } = parseArgs({
    args: args.slice(1, imageIndex),
    strict: false,
    allowPositionals: true,
    options: {
      memory: { type: "string" },
      "memory-swap": { type: "string" },
      network: { type: "string" },
      "cap-drop": { type: "string" },
      "security-opt": { type: "string" },
      "read-only": { type: "boolean" },
    },
  });
  expect(values).toMatchObject({
    memory: "512m",
    "memory-swap": "512m",
    network: "none",
    "cap-drop": "ALL",
    "security-opt": "no-new-privileges",
    "read-only": true,
  });
});

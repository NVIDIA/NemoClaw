// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
const filename = "e2e-public-fixture-consumer.yaml";
const content = fs.readFileSync(`.github/workflows/${filename}`, "utf8");
const sha = "a".repeat(40);
const reference = `NVIDIA/NemoClaw/.github/workflows/${filename}@${sha}`;

beforeEach(() => {
  vi.resetModules();
  vi.mocked(execFileSync).mockReset();
});

it("validates a workflow from local immutable Git content without a download", async () => {
  vi.mocked(execFileSync).mockReturnValue(content);
  const { readPinnedFixtureWorkflow } =
    await import("../../../tools/e2e/public-fixture-consumer-workflow.mts");
  expect(() => readPinnedFixtureWorkflow(reference, filename)).not.toThrow();
  expect(execFileSync).toHaveBeenCalledTimes(1);
  expect(vi.mocked(execFileSync).mock.calls[0]?.slice(0, 2)).toEqual([
    "git",
    ["show", `${sha}:.github/workflows/${filename}`],
  ]);
});

it("validates a pin absent from fresh Git history after a squash merge", async () => {
  vi.mocked(execFileSync)
    .mockImplementationOnce(() => {
      throw new Error("missing Git object");
    })
    .mockReturnValueOnce(content);
  const { readPinnedFixtureWorkflow } =
    await import("../../../tools/e2e/public-fixture-consumer-workflow.mts");
  expect(() => readPinnedFixtureWorkflow(reference, filename)).not.toThrow();
  expect(execFileSync).toHaveBeenLastCalledWith(
    "curl",
    [
      "--disable",
      "--fail",
      "--silent",
      "--show-error",
      "--proto",
      "=https",
      "--max-time",
      "15",
      "--max-filesize",
      "4194304",
      `https://raw.githubusercontent.com/NVIDIA/NemoClaw/${sha}/.github/workflows/${filename}`,
    ],
    {
      encoding: "utf8",
      timeout: 17_000,
      maxBuffer: 4 * 1024 * 1024,
      env: { PATH: process.env.PATH },
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  readPinnedFixtureWorkflow(reference, filename);
  expect(execFileSync).toHaveBeenCalledTimes(2);
});

it("rejects substituted downloaded content when the pinned Git object is absent", async () => {
  vi.mocked(execFileSync)
    .mockImplementationOnce(() => {
      throw new Error("missing Git object");
    })
    .mockReturnValueOnce("name: substituted\n");
  const { readPinnedFixtureWorkflow } =
    await import("../../../tools/e2e/public-fixture-consumer-workflow.mts");
  expect(() => readPinnedFixtureWorkflow(reference, filename)).toThrow(
    "differs from its immutable pin",
  );
});

it("fails verification when neither Git nor the immutable public source is available", async () => {
  vi.mocked(execFileSync).mockImplementation(() => {
    throw new Error("SYNTHETIC_SECRET");
  });
  const { readPinnedFixtureWorkflow } =
    await import("../../../tools/e2e/public-fixture-consumer-workflow.mts");
  expect(() => readPinnedFixtureWorkflow(reference, filename)).toThrow(
    `pinned public fixture workflow is unavailable: ${filename}`,
  );
  expect(execFileSync).toHaveBeenCalledTimes(2);
});

it("rejects mismatched local content without substituting a download", async () => {
  vi.mocked(execFileSync).mockReturnValueOnce("name: substituted\n");
  const { readPinnedFixtureWorkflow } =
    await import("../../../tools/e2e/public-fixture-consumer-workflow.mts");
  expect(() => readPinnedFixtureWorkflow(reference, filename)).toThrow(
    "differs from its immutable pin",
  );
  expect(execFileSync).toHaveBeenCalledTimes(1);
});

it.each(["../e2e.yaml", "e2e.yaml?redirect=1", "e2e-public-fixtures.yaml/extra"])(
  "rejects unrecognized workflow filename %s before any command",
  async (untrusted) => {
    const { readPinnedFixtureWorkflow } =
      await import("../../../tools/e2e/public-fixture-consumer-workflow.mts");
    expect(() => readPinnedFixtureWorkflow(reference, untrusted)).toThrow(
      "invalid public fixture workflow filename",
    );
    expect(execFileSync).not.toHaveBeenCalled();
  },
);

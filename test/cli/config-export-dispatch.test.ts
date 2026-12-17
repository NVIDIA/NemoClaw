// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { expect, it } from "vitest";
import { withDirectPublicDispatch } from "../support/public-dispatch-test-harness.js";

it("prints the CLI version without migrating state for the top-level flag", async () => {
  await withDirectPublicDispatch(
    async ({ dispatchCli, migrateLegacyPortState, runOclifCommandById }) => {
      await dispatchCli(["--version"]);

      expect(migrateLegacyPortState).not.toHaveBeenCalled();
      expect(runOclifCommandById).toHaveBeenCalledWith(
        "root:version",
        [],
        expect.objectContaining({ rootDir: process.cwd() }),
      );
    },
  );
});

it("migrates legacy port state before dispatching a versioned export", async () => {
  const args = ["alpha", "--output", "-", "--version", "v0.1.0"];
  await withDirectPublicDispatch(
    async ({ dispatchCli, migrateLegacyPortState, runOclifCommandById }) => {
      await dispatchCli(["config", "export", ...args]);

      expect(migrateLegacyPortState).toHaveBeenCalledTimes(1);
      expect(runOclifCommandById).toHaveBeenCalledWith(
        "config:export",
        args,
        expect.objectContaining({ rootDir: process.cwd() }),
      );
    },
  );
});

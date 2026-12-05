// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "vitest";
import {
  resolveKeylessFetchRuntime,
  runRealOpenClawWorkerProxyProof,
} from "../../helpers/openclaw-real-worker-proxy-proof";
import { prepareRealOpenClawWorkerDirectory } from "../../helpers/openclaw-real-worker-directory";

const TIMEOUT_MS = 120_000;

it.skipIf(!process.env.NEMOCLAW_REAL_OPENCLAW_FETCH_DIST)(
  "the pinned native web_fetch handles keyless HTTP fixtures without external requests",
  () => {
    const { dist, node } = resolveKeylessFetchRuntime();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-web-fetch-proof-"));
    try {
      fs.symlinkSync(path.resolve(dist, "../.."), path.join(tmp, "node_modules"), "dir");
      const staged = prepareRealOpenClawWorkerDirectory({ dist, tmp, timeoutMs: TIMEOUT_MS });
      runRealOpenClawWorkerProxyProof({
        dist,
        archivedWorkerDirectory: staged.archived ? staged.directory : undefined,
        nodeExecutable: node,
        timeoutMs: TIMEOUT_MS,
        tmp,
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
  3 * TIMEOUT_MS,
);

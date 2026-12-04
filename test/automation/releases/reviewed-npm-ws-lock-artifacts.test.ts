// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  parseAuditConfig,
  selectReviewedLockedGraphIdentity,
} from "../../../scripts/audit-reviewed-npm-graph.mts";
import { verifyReviewedNpmLock } from "../../../scripts/lib/reviewed-npm-archive.mts";

const REPO_ROOT = path.join(import.meta.dirname, "../../..");
const REVIEWED_AUDIT_CONFIG = parseAuditConfig(
  fs.readFileSync(path.join(REPO_ROOT, "ci/reviewed-npm-audit.json"), "utf8"),
);

describe("reviewed OpenClaw WebSocket lock artifacts", () => {
  it.each([
    "openclaw-runtime",
    "openclaw-migration-2026.9.5-runtime",
    "openclaw-migration-2026.9.7-runtime",
  ])("admits the reviewed WebSocket repair lock for %s and rejects byte drift", (id) => {
    const graph = REVIEWED_AUDIT_CONFIG.lockedGraphs.find((entry) => entry.id === id)!;
    const bytes = gunzipSync(
      fs.readFileSync(path.join(REPO_ROOT, "test/fixtures/npm/openclaw-ws-locks", `${id}.json.gz`)),
    );
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-reviewed-ws-lock-"));
    const lockfilePath = path.join(root, "package-lock.json");
    try {
      fs.writeFileSync(lockfilePath, bytes);
      const selected = selectReviewedLockedGraphIdentity(lockfilePath, graph);
      expect(
        verifyReviewedNpmLock(
          {
            expectedIntegrity: selected.integrity,
            expectedLockSha256: selected.lockSha256,
            label: selected.label,
            lockfilePath,
            packageSpec: selected.packageSpec,
            registryOrigin: REVIEWED_AUDIT_CONFIG.registryOrigin,
            tarballUrl: selected.tarballUrl,
          },
          (args, request) =>
            ({
              "dist.integrity": request.expectedIntegrity,
              "dist.tarball": request.tarballUrl,
            })[args[2]!]!,
        ),
      ).toContain(selected.packageSpec);
      fs.appendFileSync(lockfilePath, " ");
      expect(() => selectReviewedLockedGraphIdentity(lockfilePath, graph)).toThrow(
        "lock SHA-256 mismatch",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

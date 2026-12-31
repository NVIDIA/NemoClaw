// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function prepareNativeBackupFixture(
  home: string,
  agentType: string,
  marker = { name: "UPGRADE_MARKER.md", contents: "retained state" },
) {
  const timestamp = "2026-05-25T00-00-00-000Z";
  const backupPath = path.join(home, ".nemoclaw", "rebuild-backups", "my-assistant", timestamp);
  const source = path.join(home, "backup-source");
  fs.mkdirSync(path.join(source, "workspace"), { recursive: true });
  fs.writeFileSync(path.join(source, "workspace", marker.name), marker.contents);
  fs.mkdirSync(backupPath, { recursive: true });
  const archivePath = path.join(backupPath, "native-home.tar");
  const archive = spawnSync("tar", ["-C", source, "-cf", archivePath, "workspace"], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  assert.equal(archive.status, 0, archive.stderr.toString());
  // Callers publish the manifest at the lifecycle boundary exercised by their test.
  return {
    version: 2,
    sandboxName: "my-assistant",
    timestamp,
    agentType,
    agentVersion: null,
    expectedVersion: null,
    blueprintDigest: null,
    backupPath,
    nativeState: {
      root: "/sandbox",
      archive: "native-home.tar",
      sha256: createHash("sha256").update(fs.readFileSync(archivePath)).digest("hex"),
    },
  };
}

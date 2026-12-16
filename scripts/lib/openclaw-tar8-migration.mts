// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { TAR8_ENTRY_PACK } from "./managed-tar8.mts";
import {
  migrateTar8BackupReader,
  restoreTar8BackupReader,
} from "./openclaw-tar8-backup-reader.mts";
import { migrateTar8Bootstrap, restoreTar8Bootstrap } from "./openclaw-tar8-bootstrap.mts";
import { migrateEmbeddedTarLibrary } from "./openclaw-tar8-library.mts";
import {
  migrateTar8WorkerReader,
  restoreTar8WorkerReader,
} from "./openclaw-tar8-worker-reader.mts";

export function restoreOpenClawTar8Callers(source: string, moduleUrl: string): string {
  if (source.includes("/* nemoclaw: tar 8 worker manifest "))
    source = restoreTar8WorkerReader(source, moduleUrl);
  if (source.includes("/* nemoclaw: tar 8 backup manifest "))
    source = restoreTar8BackupReader(source);
  if (source.includes("\n" + TAR8_ENTRY_PACK + "\n")) source = restoreTar8Bootstrap(source);
  return source;
}

export function migrateOpenClawTar8Callers(source: string, moduleUrl: string): string {
  if (source.includes("async function readWorkerBundleArchiveManifest("))
    source = migrateTar8WorkerReader(source, moduleUrl);
  if (source.includes("async function extractManifest(")) source = migrateTar8BackupReader(source);
  if (source.includes("async function prepareNodeBootstrapArtifact("))
    source = migrateTar8Bootstrap(source);
  if (/\bindex_min_exports\s*=/u.test(source))
    source = migrateEmbeddedTarLibrary(source, moduleUrl);
  return source;
}

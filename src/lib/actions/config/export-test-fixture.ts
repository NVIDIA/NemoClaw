// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { vi } from "vitest";
import {
  parseNemoClawConfigDocumentName,
  parseNemoClawConfigDocumentUid,
} from "../../config/model";
import type { ObservedExportSnapshot } from "../../domain/config/export-evidence";
import type { ExportTerminalChoice } from "../../domain/config/export-interfaces";
import { sandboxId } from "../../domain/config/export-source-test-fixture";
import { runConfigExport, type ConfigExportDependencies, type ConfigExportTarget } from "./export";
import { observeStableExportSource } from "./observe-export-source";

export async function exportSnapshots(
  sequence: readonly ObservedExportSnapshot[],
  target: ConfigExportTarget = { kind: "stdout" },
  publisher: ConfigExportDependencies["publish"] = () =>
    ({ ok: true, outputPath: "/tmp/alpha.yaml" }) as const,
  releaseLookup?: {
    v1Release?: string;
    lookupV1ImagePin: NonNullable<ConfigExportDependencies["lookupV1ImagePin"]>;
  },
  terminal?: ExportTerminalChoice,
) {
  let index = 0;
  const read = vi.fn(async () => sequence[Math.min(index++, sequence.length - 1)]!);
  const writeStdout = vi.fn(async (_contents: string) => undefined);
  const publish = vi.fn(publisher);
  const outcome = await runConfigExport(
    {
      sandboxName: "alpha",
      documentName: parseNemoClawConfigDocumentName("alpha"),
      target,
      v1Release: releaseLookup?.v1Release,
      ...(terminal === undefined ? {} : { terminal }),
    },
    {
      observe: (name) => observeStableExportSource(name, { read }),
      createDocumentUid: () => parseNemoClawConfigDocumentUid(sandboxId),
      writeStdout,
      publish,
      lookupV1ImagePin: releaseLookup?.lookupV1ImagePin,
    },
  );
  return { outcome, read, writeStdout, publish };
}

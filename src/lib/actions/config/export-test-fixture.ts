// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { vi } from "vitest";
import {
  parseNemoClawConfigDocumentName,
  parseNemoClawConfigDocumentUid,
} from "../../config/model";
import type { ObservedExportSnapshot } from "../../domain/config/export-evidence";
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
    latestV1Release?: ConfigExportDependencies["latestV1Release"];
    readV1ImagePolicy?: ConfigExportDependencies["readV1ImagePolicy"];
  },
  skillsOptions?: {
    readonly skillsDir?: string;
    readonly exportSkills?: ConfigExportDependencies["exportSkills"];
  },
) {
  let index = 0;
  const read = vi.fn(async () => sequence[Math.min(index++, sequence.length - 1)]!);
  const writeStdout = vi.fn(async (_contents: string) => undefined);
  const publish = vi.fn(publisher);
  const exportSkills = vi.fn(
    skillsOptions?.exportSkills ??
      (async (req) => ({ ok: true as const, skillsDir: req.skillsDir })),
  );
  const outcome = await runConfigExport(
    {
      sandboxName: "alpha",
      documentName: parseNemoClawConfigDocumentName("alpha"),
      target,
      v1Release: releaseLookup?.v1Release,
      skillsDir: skillsOptions?.skillsDir,
    },
    {
      observe: (name) => observeStableExportSource(name, { read }),
      createDocumentUid: () => parseNemoClawConfigDocumentUid(sandboxId),
      writeStdout,
      publish,
      exportSkills,
      lookupV1ImagePin: releaseLookup?.lookupV1ImagePin,
      latestV1Release: releaseLookup?.latestV1Release,
      readV1ImagePolicy: releaseLookup?.readV1ImagePolicy,
    },
  );
  return { outcome, read, writeStdout, publish, exportSkills };
}

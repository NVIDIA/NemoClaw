// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type * as TypeBoxModule from "typebox" with { "resolution-mode": "import" };
import type * as TypeBoxValue from "typebox/value" with { "resolution-mode": "import" };
import type { V1ImagePolicy } from "../../domain/config/export-document";
import { readPinnedImageLabels } from "../../onboard/managed-image/catalog";

const { Type } = require("typebox") as typeof TypeBoxModule;
const { Check } = require("typebox/value") as typeof TypeBoxValue;

/** The label where a v1 agent image lists its adapters and the policy its runtime needs. */
const CATALOG_LABEL = "io.nemoclaw.fabric.catalog";

const CatalogSchema = Type.Object({
  runtime: Type.Object({
    policy: Type.Object({
      filesystem_policy: Type.Object({
        read_only: Type.Array(Type.String()),
        read_write: Type.Array(Type.String()),
      }),
      process: Type.Object({ run_as_user: Type.String(), run_as_group: Type.String() }),
      landlock: Type.Object({ compatibility: Type.String() }),
    }),
  }),
});

/** Read the policy sections that a v1 agent image needs, or `undefined` when it can't. */
export async function readV1ImagePolicy(
  reference: string,
  fetchImpl?: typeof fetch,
): Promise<V1ImagePolicy | undefined> {
  try {
    const labels = await readPinnedImageLabels({ reference, fetchImpl });
    const catalog: unknown = JSON.parse(String(labels[CATALOG_LABEL]));
    if (!Check(CatalogSchema, catalog)) return undefined;
    const { filesystem_policy, process, landlock } = catalog.runtime.policy;
    return { filesystem_policy, process, landlock };
  } catch {
    return undefined;
  }
}

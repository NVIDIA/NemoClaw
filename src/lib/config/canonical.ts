// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import YAML from "yaml";
import { sortCanonicalMappings } from "./canonical-mapping";

/**
 * Words that v1's parser reads as a boolean or as null in any letter case. YAML 1.2 takes the
 * first six for strings, and the YAML library quotes the others only in three casings.
 */
const V1_BOOLEAN_OR_NULL = /^(?:y|yes|n|no|on|off|true|false|null)$/iu;

/** A string such as OpenClaw's `off` needs quotes to stay a string for v1. */
function canonicalYaml(value: unknown): string {
  const document = new YAML.Document(sortCanonicalMappings(value));
  YAML.visit(document, {
    Scalar(_key, node) {
      if (typeof node.value === "string" && V1_BOOLEAN_OR_NULL.test(node.value)) {
        node.type = "QUOTE_DOUBLE";
      }
    },
  });
  return document.toString({ indent: 2, lineWidth: 0 });
}

function sha256(value: string): string {
  return "sha256:" + createHash("sha256").update(value, "utf8").digest("hex");
}

export interface RenderedNemoClawConfig {
  readonly yaml: string;
  readonly documentDigest: string;
  readonly specDigest: string;
}

/** Render one validated document and its digests without parsing it again. */
export function renderCanonicalNemoClawConfig(
  config: Readonly<{ readonly spec: unknown }>,
): RenderedNemoClawConfig {
  const yaml = canonicalYaml(config);
  return {
    yaml,
    documentDigest: sha256(yaml),
    specDigest: sha256(canonicalYaml(config.spec)),
  };
}

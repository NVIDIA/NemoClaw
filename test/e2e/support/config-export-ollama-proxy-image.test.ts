// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { document } from "./config-export-consumer-evidence-fixture.ts";
import { V1_IMAGE_REF_PLACEHOLDER } from "../../../src/lib/domain/config/export-document.ts";
import { parseConfigExport } from "../live/config-export/config-export-validation.ts";

const OLLAMA_PROXY_PIN = `ghcr.io/nvidia/nemoclaw/v1/ollama-proxy@sha256:${"b".repeat(64)}`;

function withOllamaProxyImage(image: string): string {
  const candidate = structuredClone(document());
  Object.assign(candidate.spec, {
    services: {
      "ollama-auth": {
        kind: "ollamaProxy",
        image,
        endpoint: "http://127.0.0.1:11435/v1",
        upstream: {
          endpoint: "http://127.0.0.1:11434/v1",
          model: { name: "qwen3.5:9b", digest: "c".repeat(64) },
        },
      },
    },
  });
  return JSON.stringify(candidate);
}

describe("config export parser: attached Ollama proxy image (#15307)", () => {
  it.each([V1_IMAGE_REF_PLACEHOLDER, OLLAMA_PROXY_PIN])("accepts %s", (image) => {
    expect(parseConfigExport(withOllamaProxyImage(image)).spec.services).toMatchObject({
      "ollama-auth": { image },
    });
  });

  it.each([
    OLLAMA_PROXY_PIN.replace("ghcr.io/nvidia/", "ghcr.io/other/"),
    OLLAMA_PROXY_PIN.replace("ollama-proxy@", "openclaw@"),
    "ghcr.io/nvidia/nemoclaw/v1/ollama-proxy:latest",
  ])("rejects %s", (image) => {
    expect(() => parseConfigExport(withOllamaProxyImage(image))).toThrow(
      "complete v1alpha1 export contract",
    );
  });
});

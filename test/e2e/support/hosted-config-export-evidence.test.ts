// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { expect, it } from "vitest";
import { verifyHostedExport, type HostedExportSource } from "../live/config-export/evidence.ts";
import type { ConfigExportDocument } from "../fixtures/phases/config-export-validation.ts";

const source: HostedExportSource = {
  sandboxName: "alpha",
  topology: "shared-gateway",
  harness: "nvidia.fabric.openclaw",
  gatewayPort: 8080,
  provider: "compatible-endpoint",
  endpoint: "https://inference.example.com/v1",
  api: "openai-completions",
  model: "fixture-model",
  credentialEnv: "COMPATIBLE_API_KEY",
  maxTokens: 8192,
};

const providerRef = "hosted-compatible-endpoint";

function hostedDocument() {
  return {
    apiVersion: "nemoclaw.nvidia.com/v1alpha1",
    kind: "NemoClawConfig",
    metadata: { name: "alpha", uid: "b731f6fc-3792-43f9-bf1b-28d4a5c746f8" },
    spec: {
      gateway: { management: "managed", target: { docker: { port: 8080 } } },
      inferenceProviders: {
        [providerRef]: {
          provider: "openai",
          api: "openai-completions",
          endpoint: source.endpoint,
          credential: { env: source.credentialEnv },
        },
      },
      sandboxes: {
        alpha: {
          network: { policy: { explicit: {} } },
          harness: { kind: "nvidia.fabric.openclaw" },
          image: { ref: "fixture/image" },
          agent: {
            name: "primary",
            inference: {
              routes: [
                {
                  name: "primary",
                  providerRef,
                  overrides: { model: source.model, maxTokens: 8192 },
                },
              ],
            },
          },
        },
      },
    },
  } satisfies ConfigExportDocument;
}

it("accepts an external hosted route with the observed API, model, token budget and credential reference", () => {
  verifyHostedExport(hostedDocument(), source);
});

it("rejects a route that points to another provider or drops the token budget", () => {
  const wrongRoute = hostedDocument();
  wrongRoute.spec.sandboxes.alpha.agent.inference.routes[0]!.providerRef = "other";
  expect(() => verifyHostedExport(wrongRoute, source)).toThrow();
  const wrongTuning = hostedDocument();
  wrongTuning.spec.sandboxes.alpha.agent.inference.routes[0]!.overrides.maxTokens = 4096;
  expect(() => verifyHostedExport(wrongTuning, source)).toThrow();
});

it("rejects replacing the external provider with a managed service reference", () => {
  const document = hostedDocument();
  const managed: ConfigExportDocument = {
    ...document,
    spec: {
      ...document.spec,
      inferenceProviders: {
        [providerRef]: { provider: "openai", api: "openai-completions", serviceRef: "wrong" },
      },
    },
  };
  expect(() => verifyHostedExport(managed, source)).toThrow();
});

it("rejects a managed service even if the external provider and route still match", () => {
  const document = hostedDocument();
  const managed: ConfigExportDocument = {
    ...document,
    spec: {
      ...document.spec,
      services: {
        wrong: {
          kind: "ollamaProxy",
          image: "fixture/image",
          endpoint: "http://172.30.12.1:11434/v1",
          upstream: {
            endpoint: "http://127.0.0.1:11435/v1",
            model: { name: source.model, digest: "0".repeat(64) },
          },
        },
      },
    },
  };
  expect(() => verifyHostedExport(managed, source)).toThrow();
});

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { V1_RELEASE_PINS } from "../../fixtures/v1-config-consumer/v0.1.0-agent-image-pins.ts";

export const HERMES_RELEASE_IMAGE = V1_RELEASE_PINS.agentImages.find(({ adapters }) =>
  adapters.includes("nvidia.fabric.hermes"),
)!.reference;

export function exportedHermesDocument(imageRef = HERMES_RELEASE_IMAGE) {
  return {
    apiVersion: "nemoclaw.nvidia.com/v1alpha1",
    kind: "NemoClawConfig",
    metadata: {
      name: "hermes",
      uid: "123e4567-e89b-42d3-a456-426614174000",
    },
    spec: {
      gateway: {
        management: "managed",
        target: { docker: { port: 8080 } },
      },
      inferenceProviders: {
        "hosted-compatible-endpoint": {
          provider: "openai",
          api: "openai-completions",
          endpoint: "https://integrate.api.nvidia.com/v1",
          credential: { env: "NVIDIA_API_KEY" },
        },
      },
      sandboxes: {
        hermes: {
          image: { ref: imageRef },
          network: { policy: { explicit: {} } },
          harness: {
            kind: "nvidia.fabric.hermes",
            settings: { interfaces: { terminal: { port: 9119 } } },
          },
          agent: {
            name: "primary",
            inference: {
              routes: [
                {
                  name: "primary",
                  providerRef: "hosted-compatible-endpoint",
                  overrides: { model: "nvidia/model" },
                },
              ],
            },
          },
        },
      },
    },
  };
}

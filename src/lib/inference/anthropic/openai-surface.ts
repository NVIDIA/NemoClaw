// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  BEDROCK_RUNTIME_ADAPTER_OPENAI_BASE_URL,
  isBedrockRuntimeEndpoint,
} from "../bedrock-runtime";

/**
 * Return the OpenAI-compatible base used when a custom Anthropic endpoint is
 * routed through the managed Chat Completions frontend. Anthropic endpoint
 * normalization intentionally strips a trailing `/v1`; OpenShell's OpenAI
 * provider appends `/chat/completions`, so restore `/v1` exactly once here.
 */
export function getCompatibleAnthropicOpenAiSurfaceBaseUrl(
  endpointUrl: string | null | undefined,
): string {
  const trimmed = String(endpointUrl ?? "").replace(/\/+$/, "");
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

/**
 * Resolve provider-specific managed-proxy protocol requirements for an agent.
 * Hermes must use the OpenAI-compatible frontend for custom Anthropic routes
 * because the managed Anthropic SSE frontend can emit duplicate message_start
 * events (#6289). Provider setup then verifies the endpoint's OpenAI surface
 * and aligns the OpenShell provider type before the route is used.
 */
export function resolveAgentInferenceApi(
  agentName: string | null | undefined,
  provider: string | null | undefined,
  preferredInferenceApi: string | null,
): string | null {
  return agentName === "hermes" && provider === "compatible-anthropic-endpoint"
    ? "openai-completions"
    : preferredInferenceApi;
}

/** Project a logical custom endpoint onto the API used by the sandbox. */
export function resolveCustomAgentEndpoint(
  provider: string | null | undefined,
  endpointUrl: string,
  api: string | null | undefined,
): string {
  if (provider !== "compatible-anthropic-endpoint") return endpointUrl;
  if (isBedrockRuntimeEndpoint(endpointUrl)) return BEDROCK_RUNTIME_ADAPTER_OPENAI_BASE_URL;
  return api && api !== "anthropic-messages"
    ? getCompatibleAnthropicOpenAiSurfaceBaseUrl(endpointUrl)
    : endpointUrl;
}

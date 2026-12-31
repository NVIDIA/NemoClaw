// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { GATEWAY_HOST_RUNTIME_ENV_KEYS } from "../../../src/lib/onboard/runtime-provider/configured-runtime.ts";

import { buildChildEnv } from "./redaction.ts";

export const AVAILABILITY_PROBE_EXTRA_ENV_KEYS = [
  ...GATEWAY_HOST_RUNTIME_ENV_KEYS,
  "DOCKER_CONFIG",
  "DOCKER_CONTEXT",
  "DOCKER_HOST",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
  "DOCKER_API_VERSION",
  "E2E_MANAGED_IMAGE_REVISION",
  "E2E_MANAGED_IMAGE_COHORT_RECEIPT",
  "GITHUB_WORKSPACE",
  "XDG_BIN_HOME",
  "XDG_CONFIG_HOME",
  "NEMOCLAW_E2E_EXPECTED_SHA",
  "NEMOCLAW_E2E_MANAGED_IMAGE_CATALOG",
  "NEMOCLAW_E2E_MANAGED_IMAGE_CATALOG_JSON",
  "NEMOCLAW_E2E_MANAGED_IMAGE_REVISION",
  "NEMOCLAW_ENDPOINT_URL",
  "NEMOCLAW_MODEL",
  "NEMOCLAW_COMPAT_MODEL",
  "NEMOCLAW_OLLAMA_PULL_TIMEOUT",
  "NEMOCLAW_EXPERIMENTAL_PROFILE",
  "NEMOCLAW_RUN_LIVE_E2E",
  "NEMOCLAW_TRACE_DIR",
];

export function buildAvailabilityProbeEnv(
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  // Availability probes run outside live target phases, but they need
  // the same child-env and PATH policy. Add container-runtime discovery,
  // the workflow-owned local-model pull budget, and the selected managed-image
  // cohort revision and receipt to that boundary.
  return buildChildEnv(base, {
    additionalAllowedEnv: AVAILABILITY_PROBE_EXTRA_ENV_KEYS,
    fixtureOverlay: {},
  });
}

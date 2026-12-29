// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { unsafeEndpointUrlViolation } from "../../../src/lib/core/endpoint-url-safety.ts";
import { normalizeProviderBaseUrl } from "../../../src/lib/core/provider-endpoint.ts";

const endpoint = process.argv[2];
const violation = unsafeEndpointUrlViolation(endpoint);
if (!endpoint?.trim() || violation) {
  console.error(`Hosted endpoint ${violation?.reason ?? "is required."}`);
  process.exit(1);
}
const normalized = normalizeProviderBaseUrl(endpoint, "openai");
// Expected adapter comes from the selected fixture endpoint, never sandbox output.
if (process.argv[3] === "--dcode-provider") {
  process.stdout.write(normalized === "https://openrouter.ai/api/v1" ? "openrouter" : "openai");
} else if (process.argv[3] === undefined) {
  process.stdout.write(normalized);
} else {
  console.error("Unknown hosted endpoint output mode.");
  process.exit(1);
}

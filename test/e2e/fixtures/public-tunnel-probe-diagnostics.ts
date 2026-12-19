// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// Curl's header stream may contain cookies, proxy credentials, or private URLs.
// Retain only fixed categories; never publish a header value or raw child output.
const RESPONSE_CATEGORIES = {
  "cloudflare-response": /^server:[ \t]*cloudflare[ \t]*\r?$/imu,
  "cloudflare-challenge": /^cf-mitigated:[ \t]*challenge[ \t]*\r?$/imu,
  "envoy-response": /^server:[ \t]*envoy[ \t]*\r?$/imu,
  "pomerium-response": /^server:[ \t]*pomerium[ \t]*\r?$/imu,
  "html-response": /^content-type:[ \t]*text\/html(?:[; \t][^\r\n]*)?\r?$/imu,
} as const;

export function createPublicTunnelProbeDiagnostics(): {
  inspect(chunk: string): void;
  categories(): string[];
} {
  let carry = "";
  let truncated = false;
  const categories = new Set<string>();
  return {
    inspect(chunk) {
      const candidate = carry + chunk;
      const lastNewline = candidate.lastIndexOf("\n");
      if (lastNewline >= 0) {
        const complete = candidate.slice(
          truncated ? candidate.indexOf("\n") + 1 : 0,
          lastNewline + 1,
        );
        for (const [category, pattern] of Object.entries(RESPONSE_CATEGORIES)) {
          if (pattern.test(complete)) categories.add(category);
        }
      }
      const tail = candidate.slice(lastNewline + 1);
      truncated = tail.length > 512 || (lastNewline < 0 && truncated);
      carry = tail.slice(-512);
    },
    categories: () => [...categories].sort(),
  };
}

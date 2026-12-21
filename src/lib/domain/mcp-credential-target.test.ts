// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import {
  deriveMcpBridgeProviderName,
  findAmbiguousMcpCredentialTarget,
  isMcpBridgeProviderCandidate,
} from "./mcp-credential-target";

describe("managed MCP credential targets", () => {
  it("finds distinct credential providers bound to the same endpoint", () => {
    expect(
      findAmbiguousMcpCredentialTarget([
        { server: "alpha", url: "https://mcp.example.test/", providerName: "alpha-provider" },
        { server: "beta", url: "https://mcp.example.test/", providerName: "beta-provider" },
      ]),
    ).toMatchObject({ entry: { server: "beta" }, conflict: { server: "alpha" } });
  });

  it("treats query-only URL variants as the same enforced endpoint", () => {
    expect(
      findAmbiguousMcpCredentialTarget([
        {
          server: "alpha",
          url: "https://mcp.example.test/mcp?tenant=alpha",
          providerName: "alpha-provider",
        },
        {
          server: "beta",
          url: "https://mcp.example.test/mcp?tenant=beta",
          providerName: "beta-provider",
        },
      ]),
    ).toMatchObject({ entry: { server: "beta" }, conflict: { server: "alpha" } });
  });

  it("allows distinct endpoints and unauthenticated aliases", () => {
    expect(
      findAmbiguousMcpCredentialTarget([
        { server: "alpha", url: "https://alpha.example.test/", providerName: "alpha-provider" },
        { server: "beta", url: "https://beta.example.test/", providerName: "beta-provider" },
      ]),
    ).toBeNull();
    expect(
      findAmbiguousMcpCredentialTarget([
        { server: "alpha", url: "https://mcp.example.test/" },
        { server: "beta", url: "https://mcp.example.test/" },
      ]),
    ).toBeNull();
    expect(
      findAmbiguousMcpCredentialTarget([
        { server: "alpha", url: "https://mcp.example.test/" },
        { server: "beta", url: "https://mcp.example.test/", providerName: "beta-provider" },
      ]),
    ).toBeNull();
  });

  it.each([
    ["alpha", "bookings", undefined],
    ["alpha", "Team__Bookings_API", undefined],
    ["max-sandbox-name-19", "s" + "e".repeat(63), undefined],
    [
      "max-sandbox-name-19",
      "Mixed_Case__Long_Server_Name_With_Underscores_1234567890",
      "0123456789abcdef",
    ],
  ] as const)(
    "recognizes derived MCP bridge provider names for sandbox %s and server %s",
    (sandboxName, server, instanceId) => {
      const derived = deriveMcpBridgeProviderName(sandboxName, server, instanceId);
      expect(derived.length).toBeLessThanOrEqual(63);
      expect(isMcpBridgeProviderCandidate(sandboxName, derived)).toBe(true);
      expect(isMcpBridgeProviderCandidate("other-sandbox", derived)).toBe(false);
    },
  );

  it.each([
    "alpha-hermes-tool-gateway",
    "alpha-brave-search",
    "alpha-mcp-",
    "alpha-mcp--double",
    "alpha-mcp-UPPERCASE",
    "alpha-mcp-" + "x".repeat(60),
    "beta-mcp-bookings",
  ])("rejects unrelated or malformed provider name %s", (candidate) => {
    expect(isMcpBridgeProviderCandidate("alpha", candidate)).toBe(false);
  });
});

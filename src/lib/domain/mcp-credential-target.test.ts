// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

import { MCP_BRIDGE_PROVIDER_TYPE } from "../actions/sandbox/mcp-bridge-provider-inspection";
import { MESSAGING_CREDENTIAL_PROVIDER_TYPE } from "../messaging/provider-profile";
import { HERMES_TOOL_GATEWAY_PRESETS as ONBOARD_HERMES_TOOL_GATEWAY_PRESETS } from "../onboard/hermes-managed-tools";
import { MCP_BRIDGE_PROVIDER_PROFILE_ID as EXPORT_MCP_BRIDGE_PROVIDER_PROFILE_ID } from "./config/export-tooling-evidence";
import {
  ENDPOINTLESS_CREDENTIAL_PROVIDER_PROFILE_ID,
  HERMES_TOOL_GATEWAY_PRESET_IDS,
  HERMES_TOOL_GATEWAY_PRESETS,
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
    ["prod-team-platform-openclaw-sandbox-instance-0001", "db", undefined],
    ["prod-team-platform-openclaw-sandbox-instance-0001", "bookings", undefined],
    ["prod-team-platform-openclaw-sandbox-instance-max-length-63chars", "bookings", undefined],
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

  it("keeps one shared owner for endpointless provider profile ID and Hermes tool-gateway presets", () => {
    expect(MCP_BRIDGE_PROVIDER_TYPE).toBe(ENDPOINTLESS_CREDENTIAL_PROVIDER_PROFILE_ID);
    expect(MESSAGING_CREDENTIAL_PROVIDER_TYPE).toBe(ENDPOINTLESS_CREDENTIAL_PROVIDER_PROFILE_ID);
    expect(EXPORT_MCP_BRIDGE_PROVIDER_PROFILE_ID).toBe(ENDPOINTLESS_CREDENTIAL_PROVIDER_PROFILE_ID);
    expect(ONBOARD_HERMES_TOOL_GATEWAY_PRESETS).toBe(HERMES_TOOL_GATEWAY_PRESETS);
    expect(ONBOARD_HERMES_TOOL_GATEWAY_PRESETS.map((preset) => preset.name)).toEqual([
      ...HERMES_TOOL_GATEWAY_PRESET_IDS,
    ]);
  });
});

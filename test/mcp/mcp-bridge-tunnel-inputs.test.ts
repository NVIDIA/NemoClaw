// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import {
  buildCloudflaredQuickTunnelArgs,
  parseTryCloudflareOrigin,
} from "../e2e/live/mcp-bridge-servers";

describe("MCP public tunnel input contracts", () => {
  it("builds a bounded public HTTPS quick-tunnel origin without embedding credentials", () => {
    expect(buildCloudflaredQuickTunnelArgs(43123)).toEqual([
      "tunnel",
      "--no-autoupdate",
      "--protocol",
      "http2",
      "--url",
      "https://127.0.0.1:43123",
      "--loglevel",
      "info",
    ]);
    expect(() => buildCloudflaredQuickTunnelArgs(0)).toThrow(/invalid local MCP HTTPS port/);
    expect(() => buildCloudflaredQuickTunnelArgs(65_536)).toThrow(/invalid local MCP HTTPS port/);
  });

  it("accepts only an exact public trycloudflare origin from tunnel output", () => {
    expect(
      parseTryCloudflareOrigin(
        '{"message":"https://mcp-fixture-123.trycloudflare.com registered"}',
      ),
    ).toBe("https://mcp-fixture-123.trycloudflare.com");
    expect(parseTryCloudflareOrigin("http://mcp-fixture.trycloudflare.com")).toBeNull();
    expect(
      parseTryCloudflareOrigin("https://mcp-fixture.trycloudflare.com.attacker.invalid"),
    ).toBeNull();
  });

  it.each([
    "https://weed-preliminary-feeling-permission.z1.trycloudflare.com/",
    '{"message":"https://weed-preliminary-feeling-permission.z1.trycloudflare.com\\n"}',
  ])("preserves the complete zoned public origin from %s", (output) => {
    expect(parseTryCloudflareOrigin(output)).toBe(
      "https://weed-preliminary-feeling-permission.z1.trycloudflare.com",
    );
  });

  it.each([
    "http://fixture.z1.trycloudflare.com/",
    "https://trycloudflare.com/",
    "https://fixture.z1.trycloudflare.com.attacker.invalid/",
    "https://fixture.z1.trycloudflare.com@attacker.invalid/",
    "https://user@fixture.z1.trycloudflare.com/",
    "https://fixture.z1.trycloudflare.com:8443/",
    "https://fixture..z1.trycloudflare.com/",
  ])("rejects an invalid public tunnel origin %s", (output) => {
    expect(parseTryCloudflareOrigin(output)).toBeNull();
  });

  it("publishes a loopback HTTP fixture behind public HTTPS (#13904)", () => {
    expect(buildCloudflaredQuickTunnelArgs(43123, "http")).toEqual([
      "tunnel",
      "--no-autoupdate",
      "--protocol",
      "http2",
      "--url",
      "http://127.0.0.1:43123",
      "--loglevel",
      "info",
    ]);
  });
});

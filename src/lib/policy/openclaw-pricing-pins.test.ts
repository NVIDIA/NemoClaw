// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { describeRebuildPolicyConflicts } from "./index";
import { materializeOpenClawPricingPins } from "./preset-parsing";

const preset = `preset:\n  name: openclaw-pricing\nnetwork_policies:\n  openclaw-pricing:\n    endpoints:\n      - host: openrouter.ai\n        port: 443\n        protocol: rest\n        rules:\n          - allow: { method: GET, path: /api/v1/models }\n`;

function live(...routes: Array<{ key: string; pins?: string[]; tls?: unknown }>): string {
  return YAML.stringify({
    version: 1,
    network_policies: Object.fromEntries(
      routes.map(({ key, pins, tls }) => [
        key,
        {
          endpoints: [
            {
              host: "openrouter.ai",
              port: 443,
              ...(pins ? { allowed_ips: pins } : {}),
              ...(tls !== undefined ? { tls } : {}),
            },
          ],
        },
      ]),
    ),
  });
}

describe("OpenClaw pricing with overlapping OpenRouter providers", () => {
  it("uses the exact common pins and keeps the pricing route GET-only", () => {
    const pins = ["34.117.59.81", "104.18.8.134"];
    const content = materializeOpenClawPricingPins(
      live(
        { key: "_provider_nemoclaw_custom_openrouter_v1", pins },
        { key: "native_hosted_inference", pins },
      ),
      preset,
    );
    const endpoint = YAML.parse(content).network_policies["openclaw-pricing"].endpoints[0];
    expect(endpoint.allowed_ips).toEqual([...pins].sort());
    expect(endpoint.rules).toEqual([{ allow: { method: "GET", path: "/api/v1/models" } }]);
    expect(content).not.toContain("api_key");
  });

  it("propagates matching explicit TLS settings so rebuild policy checks stay conflict-free", () => {
    const pins = ["34.117.59.81", "104.18.8.134"];
    const current = live(
      { key: "_provider_nemoclaw_custom_openrouter_v1", pins, tls: "terminate" },
      { key: "native_hosted_inference", pins, tls: "terminate" },
    );
    const content = materializeOpenClawPricingPins(current, preset);
    const pricingEntries = YAML.parse(content).network_policies;
    expect(pricingEntries["openclaw-pricing"].endpoints[0].allowed_ips).toEqual([...pins].sort());
    expect(pricingEntries["openclaw-pricing"].endpoints[0].tls).toBe("terminate");
    const merged = YAML.parse(current);
    merged.network_policies["openclaw-pricing"] = pricingEntries["openclaw-pricing"];
    expect(describeRebuildPolicyConflicts("alpha", YAML.stringify(merged), "openclaw")).toBeNull();
  });

  it("leaves the built-in preset unchanged when there is no OpenRouter overlap", () => {
    expect(materializeOpenClawPricingPins("version: 1\nnetwork_policies: {}\n", preset)).toBe(
      preset,
    );
    const agentAlias = `preset:\n  name: openclaw-pricing\nnetwork_policies:\n  agent-pricing-alias:\n    endpoints:\n      - host: metadata.example.test\n        port: 443\n`;
    expect(materializeOpenClawPricingPins("version: 1\nnetwork_policies: {}\n", agentAlias)).toBe(
      agentAlias,
    );
  });

  it("preserves the standard provider's unpinned pricing route", () => {
    const content = materializeOpenClawPricingPins(
      live({ key: "_provider_nemoclaw_openrouter_api_v1" }, { key: "native_hosted_inference" }),
      preset,
    );
    expect(content).toBe(preset);
    const endpoint = YAML.parse(content).network_policies["openclaw-pricing"].endpoints[0];
    expect(endpoint.allowed_ips).toBeUndefined();
    expect(endpoint.tls).toBeUndefined();
    expect(endpoint.rules).toEqual([{ allow: { method: "GET", path: "/api/v1/models" } }]);

    const autoTlsContent = materializeOpenClawPricingPins(
      live(
        { key: "_provider_nemoclaw_openrouter_api_v1", tls: "" },
        { key: "native_hosted_inference" },
      ),
      preset,
    );
    expect(autoTlsContent).toBe(preset);

    const unpinnedExplicitTlsCurrent = live(
      { key: "_provider_nemoclaw_openrouter_api_v1", tls: "terminate" },
      { key: "native_hosted_inference", tls: "terminate" },
    );
    const unpinnedExplicitTlsContent = materializeOpenClawPricingPins(
      unpinnedExplicitTlsCurrent,
      preset,
    );
    const explicitEndpoint = YAML.parse(unpinnedExplicitTlsContent).network_policies[
      "openclaw-pricing"
    ].endpoints[0];
    expect(explicitEndpoint.allowed_ips).toBeUndefined();
    expect(explicitEndpoint.tls).toBe("terminate");
    expect(explicitEndpoint.rules).toEqual([{ allow: { method: "GET", path: "/api/v1/models" } }]);
    const mergedExplicit = YAML.parse(unpinnedExplicitTlsCurrent);
    mergedExplicit.network_policies["openclaw-pricing"] = YAML.parse(
      unpinnedExplicitTlsContent,
    ).network_policies["openclaw-pricing"];
    expect(
      describeRebuildPolicyConflicts("alpha", YAML.stringify(mergedExplicit), "openclaw"),
    ).toBeNull();
  });

  it("fails closed for a mixed or conflicting overlap", () => {
    expect(() =>
      materializeOpenClawPricingPins(
        live({ key: "user_custom_route", pins: ["34.117.59.81"] }),
        preset,
      ),
    ).toThrow("no verified OpenRouter provider route");
    expect(() =>
      materializeOpenClawPricingPins(
        live(
          { key: "_provider_nemoclaw_custom_openrouter_v1", pins: ["34.117.59.81"] },
          { key: "native_hosted_inference" },
        ),
        preset,
      ),
    ).toThrow("no verified IP pins");
    expect(() =>
      materializeOpenClawPricingPins(
        live(
          { key: "_provider_nemoclaw_custom_openrouter_v1", pins: ["34.117.59.81"] },
          { key: "native_hosted_inference", pins: ["104.18.8.134"] },
        ),
        preset,
      ),
    ).toThrow("conflicting IP pins");
    expect(() =>
      materializeOpenClawPricingPins(
        live(
          {
            key: "_provider_nemoclaw_custom_openrouter_v1",
            pins: ["34.117.59.81"],
            tls: "terminate",
          },
          { key: "native_hosted_inference", pins: ["34.117.59.81"] },
        ),
        preset,
      ),
    ).toThrow("conflicting TLS settings");
    expect(() =>
      materializeOpenClawPricingPins(
        live({ key: "native_hosted_inference", pins: ["34.117.59.81"], tls: 123 }),
        preset,
      ),
    ).toThrow("invalid TLS setting");
  });
});

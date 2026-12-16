// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";

import type { OpenShellProviderAdapter } from "../../adapters/openshell/provider-adapter";
import { namedOpenShellGateway } from "../../adapters/openshell/sandbox-observer";
import type { SandboxMessagingPlan } from "../manifest";
import { applyCredentialsAtOpenShell } from "./openshell-provider";

const target = namedOpenShellGateway("nemoclaw");
const plan = { sandboxName: "alpha", agent: "openclaw" } as SandboxMessagingPlan;
const definition = {
  channelId: "googlechat",
  credentialId: "GOOGLE_CHAT_ACCESS_TOKEN",
  providerName: "alpha-googlechat-bridge",
  providerType: "nemoclaw-mcp-v1",
  credentials: [{ name: "GOOGLE_CHAT_ACCESS_TOKEN", value: "pending" }],
  profile: { profilePath: "/repo/messaging.yaml", profileType: "nemoclaw-mcp-v1" },
};
const refresh = {
  channelId: "googlechat",
  providerName: definition.providerName,
  credentialKey: "GOOGLE_CHAT_ACCESS_TOKEN",
  strategy: "google_service_account_jwt",
  material: [{ key: "scope", value: "chat" }],
  secretMaterial: [{ key: "private_key", value: "key" }],
};

function adapter(rotate?: OpenShellProviderAdapter["rotateProviderRefresh"]) {
  const calls: string[] = [];
  const step = <T>(name: string, value: T) =>
    vi.fn(async () => {
      calls.push(name);
      return value;
    });
  const fake = {
    ensureProviderPolicyComposition: step("policy", { ok: true, value: undefined }),
    getProvider: step("get", {
      ok: true,
      value: {
        name: definition.providerName,
        type: definition.providerType,
        credentialKeys: ["GOOGLE_CHAT_ACCESS_TOKEN"],
        configKeys: [],
      },
    }),
    importProviderProfile: step("import", { ok: true }),
    inspectProviderProfile: step("inspect", { ok: true, value: { credentialKeys: [] } }),
    updateProvider: step("update", { ok: true }),
    configureProviderRefresh: step("configure", { ok: true }),
    getProviderRefreshStatus: step("status", { ok: true, value: { status: "refreshed" } }),
    ...(rotate ? { rotateProviderRefresh: vi.fn(rotate) } : {}),
  };
  return { calls, fake: fake as unknown as OpenShellProviderAdapter };
}

const apply = (providerAdapter: OpenShellProviderAdapter) =>
  applyCredentialsAtOpenShell(plan, {
    providerAdapter,
    target,
    definitions: [definition],
    refreshes: [refresh],
  });

describe("messaging provider refresh rotation (#14925)", () => {
  it("requests a mint after configuring and before waiting for it", async () => {
    const { calls, fake } = adapter(async () => {
      calls.push("rotate");
      return { ok: true };
    });

    await apply(fake);

    expect(fake.rotateProviderRefresh).toHaveBeenCalledWith({
      target,
      providerName: definition.providerName,
      credentialKey: refresh.credentialKey,
    });
    expect(calls.slice(calls.indexOf("configure"))).toEqual(["configure", "rotate", "status"]);
  });

  it("keeps waiting when the rotation is refused", async () => {
    const { fake } = adapter(async () => ({
      ok: false,
      error: { kind: "command", reason: "failed", message: "no rotate" },
    }));

    await expect(apply(fake)).resolves.toBeDefined();
    expect(fake.getProviderRefreshStatus).toHaveBeenCalled();
  });
});

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { findChannelConflicts } from "../../../src/lib/messaging/applier/conflict-detection/index.ts";
import { hashCredential } from "../../../src/lib/security/credential-hash.ts";

import { ArtifactSink } from "../fixtures/artifacts.ts";
import { CleanupRegistry } from "../fixtures/cleanup.ts";
import {
  openClawHasConfiguredTelegram,
  telegramArtifactContainsCredential,
  type OpenClawTelegramState,
} from "../live/channels-add-remove-helpers.ts";

const UNCONFIGURED: OpenClawTelegramState = {
  accountPresent: false,
  accountEnabled: false,
  channelEnabled: false,
  channelPresent: true,
  credentialPresent: false,
  pluginEnabled: false,
  pluginPresent: true,
};

describe("channels-add-remove Telegram configuration predicate", () => {
  it("treats bundled disabled channel and plugin entries as unconfigured (#9361)", () => {
    expect(openClawHasConfiguredTelegram(UNCONFIGURED)).toBe(false);
  });

  it.each([
    ["enabled channel without plugin activation", { channelEnabled: true }],
    ["enabled plugin without channel activation", { pluginEnabled: true }],
    ["present account without enabled flags", { accountPresent: true }],
    ["enabled account without enabled flags", { accountEnabled: true }],
    ["credential reference without enabled flags", { credentialPresent: true }],
  ])("treats %s as configured residue (#9361)", (_case, overrides) => {
    expect(openClawHasConfiguredTelegram({ ...UNCONFIGURED, ...overrides })).toBe(true);
  });

  it("does not treat physical channel absence as proof when account residue remains (#9361)", () => {
    expect(
      openClawHasConfiguredTelegram({
        ...UNCONFIGURED,
        channelPresent: false,
        accountPresent: true,
      }),
    ).toBe(true);
  });
});

it("registers an active Telegram peer with the matching credential and removes it during cleanup", async ({
  onTestFinished,
}) => {
  const home = mkdtempSync(path.join(tmpdir(), "telegram-peer-"));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    rmSync(home, { recursive: true, force: true });
  });
  vi.stubEnv("HOME", home);
  vi.resetModules();
  const registry = await import("../../../src/lib/state/registry.ts");
  const { registerTelegramPeer } = await import("../live/channels-add-remove-helpers.ts");
  expect(registry.REGISTRY_FILE.startsWith(home + path.sep)).toBe(true);

  const token = "test-fake-telegram-peer-token";
  const cleanup = new CleanupRegistry();
  const peer = registerTelegramPeer(cleanup, token);
  expect(registry.getSandboxAcrossGatewayRoots(peer, home)?.name).toBe(peer);
  expect(
    findChannelConflicts(
      "target",
      [{ channel: "telegram", credentialHashes: { TELEGRAM_BOT_TOKEN: hashCredential(token) } }],
      registry,
    ),
  ).toEqual([{ channel: "telegram", sandbox: peer, reason: "matching-token" }]);
  expect((await cleanup.runAll()).failures).toEqual([]);
  expect(registry.getSandbox(peer)).toBeNull();
});

describe("Telegram artifact credential detection", () => {
  const token = "test-fake-telegram-token-add-remove-e2e";

  it("accepts retained probe code that contains a placeholder regex without a credential", ({
    onTestFinished,
  }) => {
    const root = mkdtempSync(path.join(tmpdir(), "telegram-artifacts-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const artifacts = new ArtifactSink(root, [token]);
    const evidence = artifacts.redact(
      JSON.stringify({
        command: [
          "python3",
          "-c",
          "re.fullmatch(r'openshell:resolve:env:v[0-9]+_TELEGRAM_BOT_TOKEN', runtime_token)",
        ],
        stdout: '{"runtimeCredentialState":"revision-scoped"}',
      }),
    );
    expect(telegramArtifactContainsCredential(evidence, token)).toBe(false);
  });

  it.each([
    token,
    "openshell:resolve:env:TELEGRAM_BOT_TOKEN",
    "openshell:resolve:env:v4242_TELEGRAM_BOT_TOKEN",
    `openshell:resolve:env:s${"a".repeat(64)}_TELEGRAM_BOT_TOKEN`,
    "OPENSHELL-RESOLVE-ENV-v7_TELEGRAM_BOT_TOKEN",
  ])("detects credential material in retained artifacts [case %#]", (credential) => {
    expect(telegramArtifactContainsCredential(JSON.stringify({ stdout: credential }), token)).toBe(
      true,
    );
  });
});

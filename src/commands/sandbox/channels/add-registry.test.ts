// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";
import { Config } from "@oclif/core";
import { afterAll, afterEach, expect, test, vi } from "vitest";

import * as runtime from "../../../lib/adapters/openshell/runtime";
import * as credentials from "../../../lib/credentials/store";
import * as policy from "../../../lib/policy";
import { policyChannelDependencies } from "../../../lib/actions/sandbox/policy-channel-dependencies";
import { hashCredential } from "../../../lib/security/credential-hash";
import {
  makePlan,
  planEntry,
  tgBinding,
  tgChannel,
} from "../../../../test/helpers/messaging-conflict-fixtures";
import AddCommand from "./add";

const { resources, stateRoot } = await vi.hoisted(async () => {
  const { OwnedTestResources } = await import("../../../../test/helpers/owned-test-resources");
  const resources = new OwnedTestResources();
  const { home } = resources.home();
  vi.stubEnv("HOME", home);
  vi.stubEnv("NEMOCLAW_GATEWAY_PORT", "8080");
  return { resources, stateRoot: home };
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  vi.unstubAllEnvs();
  await resources.cleanup();
});

const cliConfig = await Config.load(process.cwd());

test.each(["", "1"])(
  "directs a forced add to the owning registry before setup (non-interactive=%j)",
  async (mode) => {
    vi.stubEnv("HOME", stateRoot);
    vi.stubEnv("NEMOCLAW_GATEWAY_PORT", "8080");
    vi.stubEnv("NEMOCLAW_SKIP_TELEGRAM_REACHABILITY", "1");
    vi.stubEnv("NEMOCLAW_NON_INTERACTIVE", mode);
    const state = path.join(stateRoot, ".nemoclaw");
    const current = path.join(state, "sandboxes.json");
    const owner = path.join(state, "gateways", "9000", "sandboxes.json");
    const token = "123456:AAH-force-rebuild-token";
    const bob = planEntry(
      "bob",
      makePlan("bob", {
        channels: [tgChannel()],
        credentialBindings: [tgBinding(hashCredential(token) ?? undefined)],
      }),
    );
    const localState = JSON.stringify({ sandboxes: { bob } });
    const ownerState = JSON.stringify({
      sandboxes: { alpha: { name: "alpha", gatewayPort: 9000 } },
    });
    fs.mkdirSync(path.dirname(owner), { recursive: true });
    fs.writeFileSync(current, localState);
    fs.writeFileSync(owner, ownerState);

    vi.spyOn(runtime, "runOpenshell").mockImplementation(() => {
      throw new Error("Unexpected OpenShell command");
    });
    vi.spyOn(policy, "getPresetContentGatewayState").mockResolvedValue("absent");
    vi.spyOn(credentials, "prompt").mockResolvedValue("");
    const readCredential = vi
      .spyOn(credentials, "getCredential")
      .mockImplementation((key) => (key === "TELEGRAM_BOT_TOKEN" ? token : null));
    const saveCredential = vi.spyOn(credentials, "saveCredential").mockImplementation(() => {});
    const applyPolicy = vi.spyOn(policy, "applyPreset").mockResolvedValue(true);
    const registerBridge = vi
      .spyOn(policyChannelDependencies, "upsertMessagingProviders")
      .mockReturnValue([]);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit(${code})`);
    });

    await expect(AddCommand.run(["alpha", "telegram", "--force"], cliConfig)).rejects.toThrow(
      "process.exit(1)",
    );
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(
        "NEMOCLAW_GATEWAY_PORT=9000 nemoclaw alpha channels add telegram --force",
      ),
    );
    expect(readCredential).not.toHaveBeenCalled();
    expect(saveCredential).not.toHaveBeenCalled();
    expect(applyPolicy).not.toHaveBeenCalled();
    expect(registerBridge).not.toHaveBeenCalled();
    expect(fs.readFileSync(current, "utf8")).toBe(localState);
    expect(fs.readFileSync(owner, "utf8")).toBe(ownerState);
  },
);

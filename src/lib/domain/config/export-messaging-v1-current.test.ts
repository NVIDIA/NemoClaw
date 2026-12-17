// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterAll, describe, expect, it } from "vitest";
import YAML from "yaml";
import { exportSnapshots } from "../../actions/config/export-test-fixture";
import { createV1ParseConsumer } from "../../../../test/support/v1-parse-consumer";
import { testTimeoutOptions } from "../../../../test/helpers/timeouts";
import { messagingSnapshot } from "./export-messaging-test-fixture";

const consumer = createV1ParseConsumer();
afterAll(consumer.dispose);

describe("parsed messaging shape (#15389)", () => {
  it
    .runIf(process.env.NEMOCLAW_RUN_V1_CONFIG_COMPATIBILITY === "1")
    .each(["openclaw", "hermes"] as const)(
    "%s keeps the Telegram and Discord settings and integrations through Document::parse",
    testTimeoutOptions(15 * 60_000),
    async (agent) => {
      const exported = await exportSnapshots([
        messagingSnapshot(agent, [{ id: "telegram" }, { id: "discord" }, { id: "slack" }]),
      ]);
      const yaml = exported.writeStdout.mock.calls[0]![0];
      const written = YAML.parse(yaml) as {
        spec: { integrations: unknown; sandboxes: { alpha: { harness: { settings: unknown } } } };
      };
      const { document } = consumer.parse(yaml);

      expect(document.spec.integrations).toEqual(written.spec.integrations);
      expect(document.spec.sandboxes.alpha.harness.settings).toEqual(
        written.spec.sandboxes.alpha.harness.settings,
      );
      expect(document.spec.sandboxes.alpha.agent.integrationRefs).toEqual(["telegram", "discord"]);
    },
  );
});

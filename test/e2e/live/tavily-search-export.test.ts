// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { resolveOpenshell } from "../../../src/lib/adapters/openshell/resolve.ts";
import {
  TAVILY_TEST_KEY,
  startTavilyBackend,
  writeTavilyEgressPreload,
} from "../fixtures/tavily-backend.ts";
import { testTimeout } from "../../helpers/timeouts.ts";
import { buildAvailabilityProbeEnv } from "../fixtures/availability-env.ts";
import { resultText } from "../fixtures/clients/command.ts";
import { expect, test } from "../fixtures/e2e-test.ts";
import { requireHostedInferenceConfig } from "../fixtures/hosted-inference.ts";
import { prepareOwnedSandboxForOnboard } from "../fixtures/owned-sandbox-cleanup.ts";
import { tavilyExportOutcome } from "./tavily-search-export-helpers.ts";

const TAVILY_INTEGRATION = {
  kind: "api",
  endpoints: ["https://api.tavily.com"],
  sandboxEnv: "TAVILY_API_KEY",
  rules: [
    { allow: { method: "POST", path: "/search" } },
    { allow: { method: "POST", path: "/extract" } },
  ],
  credential: { env: "TAVILY_API_KEY" },
};

const SANDBOX_NAMES = { openclaw: "e2e-tavily-oc", hermes: "e2e-tavily-hm" } as const;

test.for(["openclaw", "hermes"] as const)(
  "tavily-search-export:%s: Tavily search exports as a v1 kind: api integration (#15305)",
  {
    timeout: testTimeout(55 * 60_000),
    meta: {
      e2ePhases: [
        "onboard a Tavily-enabled sandbox with synthetic credentials",
        "export the Tavily-enabled sandbox for v1",
      ],
    },
  },
  async (agent, { artifacts, cleanup, host, progress, runtimeProvider, sandbox, secrets }) => {
    const sandboxName = SANDBOX_NAMES[agent];
    await artifacts.target.declare({
      id: "tavily-search-export",
      boundary:
        "real Classic onboarding, OpenShell Tavily provider attachment, and config export; mocked Tavily HTTP",
      sandboxName,
      contracts: [
        "production onboarding attaches Tavily using a synthetic credential",
        "config export writes Tavily as a v1 kind: api integration that reads TAVILY_API_KEY, without the key; Podman refuses export",
        "an OpenClaw export loads the Tavily plugin from the read-only plugin volume; a Hermes export needs no plugin",
      ],
    });
    await runtimeProvider.requireAvailable({
      artifactName: "runtime-info",
      scenarioLabel: "Tavily search export",
    });
    const inference = requireHostedInferenceConfig(secrets);
    const env = {
      ...buildAvailabilityProbeEnv(),
      ...inference.env,
      NEMOCLAW_SANDBOX_NAME: sandboxName,
      NEMOCLAW_AGENT: agent,
      NEMOCLAW_NON_INTERACTIVE: "1",
      NEMOCLAW_ACCEPT_THIRD_PARTY_SOFTWARE: "1",
      NEMOCLAW_WEB_SEARCH_PROVIDER: "tavily",
      TAVILY_API_KEY: TAVILY_TEST_KEY,
      BRAVE_API_KEY: "",
      OPENSHELL_GATEWAY: process.env.OPENSHELL_GATEWAY ?? "nemoclaw",
    };
    const openshell = resolveOpenshell();
    assert(openshell, "OpenShell is required for Tavily search export");
    const backend = await startTavilyBackend();
    cleanup.trackDisposable("remove Tavily mock transport", backend.close);
    await prepareOwnedSandboxForOnboard(host, sandbox, cleanup, sandboxName);
    const preload = writeTavilyEgressPreload(backend.directory, openshell);
    const redactionValues = [TAVILY_TEST_KEY, inference.apiKey];

    progress.phase("onboard a Tavily-enabled sandbox with synthetic credentials");
    const onboard = await host.nemoclaw(
      ["onboard", "--fresh", "--non-interactive", "--yes-i-accept-third-party-software"],
      {
        artifactName: `onboard-synthetic-tavily-${agent}`,
        env: {
          ...env,
          ...backend.env,
          NEMOCLAW_OPENSHELL_BIN: openshell,
          NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require=${JSON.stringify(preload)}`,
        },
        redactionValues,
        timeoutMs: 35 * 60_000,
      },
    );
    expect(onboard.exitCode, resultText(onboard)).toBe(0);
    // Fixture preconditions: onboarding validated the synthetic key against the mock and its
    // optional in-sandbox probe was refused, so a silently disabled provider cannot pass.
    expect({
      requests: await backend.requests(),
      probe: fs.existsSync(path.join(backend.directory, "tavily-egress-blocked"))
        ? fs.readFileSync(path.join(backend.directory, "tavily-egress-blocked"), "utf8")
        : "probe did not run",
    }).toEqual({
      requests: [{ method: "POST", path: "/search", query: "ping", authenticated: true }],
      probe: "blocked\n",
    });

    progress.phase("export the Tavily-enabled sandbox for v1");
    const exported = await host.nemoclaw(["config", "export", sandboxName, "--output", "-"], {
      artifactName: `config-export-tavily-${agent}`,
      env,
      redactionValues,
      timeoutMs: 5 * 60_000,
    });
    const outcome = tavilyExportOutcome(exported, sandboxName, TAVILY_TEST_KEY);
    const pluginMount = {
      type: "volume",
      source: outcome.pluginVolume,
      target: "/sandbox/plugins",
      read_only: true,
    };
    expect(outcome, resultText(exported)).toEqual(
      runtimeProvider.id === "podman"
        ? { exported: false, podmanRefusal: true, keyInOutput: false }
        : {
            exported: true,
            integration: TAVILY_INTEGRATION,
            integrationRefs: ["tavily-search"],
            plugins:
              agent === "openclaw"
                ? {
                    external: {
                      paths: ["/sandbox/plugins/tavily"],
                      entries: { tavily: { enabled: true } },
                    },
                  }
                : undefined,
            mounts: agent === "openclaw" ? [pluginMount] : undefined,
            pluginVolume: expect.stringMatching(/^openclaw-plugins-[0-9a-f-]{36}$/u),
            keyInOutput: false,
          },
    );
  },
);

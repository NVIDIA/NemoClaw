// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runHeadlessCheckHelper } from "../../helpers/langchain-deepagents-code-headless.ts";

const repo = process.cwd();
const printHostedEndpoint = "printf '%s' \"$HOSTED_ENDPOINT\"";
const checks = [
  ["03-deepagents-code-nemotron-ultra-profile.sh", "\nfail() {", printHostedEndpoint],
  ["04-deepagents-code-fresh-reonboard.sh", "\nfail() {", printHostedEndpoint],
  ["07-deepagents-code-headless-inference.sh", "\nok() {", printHostedEndpoint],
  [
    "12-deepagents-code-thread-auto-approval.sh",
    '\nif [[ "${BASH_SOURCE[0]}" == "$0" ]]; then',
    "openshell() { printf '%s' \"${@: -1}\"; }\nassert_saved_identity test-digest",
  ],
] as const;

describe.each(checks)("%s hosted endpoint", (file, setupBoundary, invocation) => {
  const script = readFileSync(
    path.join(repo, "test/e2e/e2e-cloud-experimental/checks", file),
    "utf8",
  );
  // C12 normalizes only during identity validation; its sink captures argv without sandbox effects.
  const initialization = script.slice(0, script.indexOf(setupBoundary));
  function run(endpoint?: string) {
    return spawnSync("/bin/bash", ["-c", `${initialization}\n${invocation}`], {
      encoding: "utf8",
      env: {
        PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
        REPO: repo,
        ...(endpoint === undefined ? {} : { NEMOCLAW_ENDPOINT_URL: endpoint }),
      },
    });
  }

  it.each([
    [undefined, "https://inference-api.nvidia.com/v1"],
    ["https://custom.example/v1", "https://custom.example/v1"],
    ["https://custom.example/v1///", "https://custom.example/v1"],
    ["https://CUSTOM.example:443/v1/chat/completions/", "https://custom.example/v1"],
    [" https://custom.example/v1/models ", "https://custom.example/v1"],
  ])("uses the onboarding endpoint for input %s", (input, expected) => {
    const result = run(input);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(expected);
  });

  it.each([
    "https://user:secret@custom.example/v1",
    "https://custom.example/v1?key=secret",
    "https://custom.example/v1#secret",
    "https://custom.example/v1\n",
    "not-a-url",
  ])("rejects unsafe endpoint %s before running checks", (input) => {
    const result = run(input);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain(input);
  });
});

it.each([
  "https://custom.example.test/v1/",
  "https://CUSTOM.example.test:443/v1/chat/completions/",
])("accepts canonical config for %s and rejects different routes or keys", (endpoint) => {
  const config = (baseUrl: string, key = "COMPATIBLE_API_KEY") =>
    `[models.providers.openai]\nbase_url = "${baseUrl}"\napi_key_env = "${key}"\n`;
  expect(
    runHeadlessCheckHelper("inference-route-contract", {
      CONFIG: config("https://custom.example.test/v1"),
      NEMOCLAW_ENDPOINT_URL: endpoint,
    }),
  ).toBe("native-compatible\n");
  expect(() =>
    runHeadlessCheckHelper("inference-route-contract", {
      CONFIG: config("https://other.example.test/v1"),
      NEMOCLAW_ENDPOINT_URL: endpoint,
    }),
  ).toThrow();
  expect(() =>
    runHeadlessCheckHelper("inference-route-contract", {
      CONFIG: config("https://custom.example.test/v1", "DEEPAGENTS_CODE_OPENAI_API_KEY"),
      NEMOCLAW_ENDPOINT_URL: endpoint,
    }),
  ).toThrow();
});

it("binds custom OpenRouter to its native table and compatible credential", () => {
  const endpoint = "https://openrouter.ai/api/v1";
  function classify(table: string, key: string, baseUrl = endpoint) {
    return runHeadlessCheckHelper("inference-route-contract", {
      CONFIG: `[models.providers.${table}]\nbase_url = "${baseUrl}"\napi_key_env = "${key}"\n`,
      NEMOCLAW_ENDPOINT_URL: endpoint,
    });
  }
  expect(classify("openrouter", "COMPATIBLE_API_KEY")).toBe("native-compatible\n");
  expect(() => classify("openai", "COMPATIBLE_API_KEY")).toThrow();
  expect(() => classify("openrouter", "OPENROUTER_API_KEY")).toThrow();
  expect(() => classify("openrouter", "COMPATIBLE_API_KEY", "https://other.example/v1")).toThrow();
});

it.each(["native-compatible", "native-nvidia", "managed"])(
  "checks fail-closed connect evidence for the %s route without requiring native response bodies",
  (route) => {
    const source = readFileSync(
      path.join(
        repo,
        "test/e2e/e2e-cloud-experimental/checks/07-deepagents-code-headless-inference.sh",
      ),
      "utf8",
    );
    const start = source.indexOf('  if [ -n "$fail_closed_connect_exit" ]');
    const end = source.indexOf("\n  # 9.", start);
    const predicate = source.slice(start, end);
    const evidence =
      route === "managed"
        ? "UNTRUSTED PREAMBLE\ndid not return a trusted result"
        : "sandbox inference route is not known healthy";
    function run(exit: string, probe: string, attach: string, detail = evidence) {
      return spawnSync(
        "/bin/bash",
        [
          "-c",
          `set -eu
pass() { :; }
fail_test() { exit 1; }
${predicate}`,
        ],
        {
          encoding: "utf8",
          env: {
            route_contract: route,
            fail_closed_connect_exit: exit,
            fail_closed_connect_output: [probe, attach, detail].join("\n"),
          },
        },
      ).status;
    }
    const used = "NEMOCLAW_DCODE_IMAGE_PROBE_USED";
    const stopped = "NEMOCLAW_DCODE_SESSION_ATTACH_NOT_INVOKED";
    expect(run("1", used, stopped)).toBe(0);
    expect(run("0", used, stopped)).not.toBe(0);
    expect(run("1", "", stopped)).not.toBe(0);
    expect(run("1", used, "NEMOCLAW_DCODE_SESSION_ATTACH_INVOKED")).not.toBe(0);
    expect(run("1", used, stopped, "unrelated failure")).not.toBe(0);
  },
);

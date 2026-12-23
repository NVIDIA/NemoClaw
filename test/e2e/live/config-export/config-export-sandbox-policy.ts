// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import YAML from "yaml";

import { IMAGE_POLICY_SECTIONS } from "../../../../src/lib/domain/config/export-document.ts";
import { hasUnverifiableMessaging } from "../../../../src/lib/domain/config/verify-export-source.ts";
import { load } from "../../../../src/lib/state/registry/persistence.ts";
import { resultText } from "../../fixtures/clients/command.ts";
import { expect, type E2ETargetFixtures } from "../../fixtures/e2e-test.ts";
import { CLI_ENTRYPOINT } from "../../fixtures/paths.ts";
import type { ShellProbeResult } from "../../fixtures/shell-probe.ts";
import {
  buildNetworkPolicyCurlProbe,
  parseNetworkPolicyCurlOutput,
} from "../../support/network-policy-probe.ts";
import { createV1ParseConsumer, summarizeV1Parse } from "../../../support/v1-parse-consumer.ts";

/** One user-authored REST rule: GET on one path, for one binary, to one host port. */
export interface AuthoredPolicyRule {
  readonly host: string;
  readonly port: number;
  readonly binary: string;
  readonly path: string;
}

export interface AuthoredPolicyExportChecks {
  readonly reportPresent: boolean;
  readonly ruleCarried: boolean;
  readonly imageSectionsOmitted: boolean;
  readonly imageSectionsReported: boolean;
  readonly credentialValuesOmitted: boolean;
}

const POLICY_NAME = "e2e_authored_export";
const ALLOWED_PATH = "/e2e-export/allowed";
const DENIED_PATH = "/e2e-export/denied";
const MARKER = "NEMOCLAW_AUTHORED_EXPORT_ALLOWED";
const PRIVATE_RANGES = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"];
const POLICY_SETTLE_MS =
  process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true" ? 5_000 : 3_000;

type Mapping = Record<string, unknown>;
type RegistryEntry = ReturnType<typeof load>["sandboxes"][string];

/**
 * Export refuses a Podman sandbox, messaging state that it can't verify, and a credentialed
 * inference route over plain HTTP, such as the mock inference server. Those runs can't publish a
 * document.
 */
export function expectsExportRefusal(entry: RegistryEntry): boolean {
  const credentialOverHttp =
    typeof entry.credentialEnv === "string" &&
    entry.credentialEnv.length > 0 &&
    entry.endpointUrl?.toLowerCase().startsWith("http:") === true;
  return (
    hasUnverifiableMessaging(entry) || entry.openshellDriver === "podman" || credentialOverHttp
  );
}

function isMapping(value: unknown): value is Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The preset file that `policy-add --from-file` applies. */
export function authoredPolicyPreset(rule: AuthoredPolicyRule): string {
  return YAML.stringify({
    preset: { name: "e2e-authored-export", description: "One authored REST rule for export" },
    network_policies: {
      [POLICY_NAME]: {
        name: POLICY_NAME,
        endpoints: [
          {
            host: rule.host,
            port: rule.port,
            protocol: "rest",
            enforcement: "enforce",
            allowed_ips: PRIVATE_RANGES,
            rules: [{ allow: { method: "GET", path: rule.path } }],
          },
        ],
        binaries: [{ path: rule.binary }],
      },
    },
  });
}

function explicitPolicy(document: unknown, sandboxName: string): Mapping | null {
  const spec = isMapping(document) ? document.spec : undefined;
  const sandboxes = isMapping(spec) ? spec.sandboxes : undefined;
  const sandbox = isMapping(sandboxes) ? sandboxes[sandboxName] : undefined;
  const network = isMapping(sandbox) ? sandbox.network : undefined;
  const policy = isMapping(network) ? network.policy : undefined;
  const explicit = isMapping(policy) ? policy.explicit : undefined;
  return isMapping(explicit) ? explicit : null;
}

function carriesRule(explicit: Mapping, rule: AuthoredPolicyRule): boolean {
  const networks = isMapping(explicit.network_policies) ? explicit.network_policies : {};
  const matches = Object.values(networks).flatMap((entry) => {
    if (!isMapping(entry) || !Array.isArray(entry.endpoints)) return [];
    return entry.endpoints
      .filter((endpoint): endpoint is Mapping => isMapping(endpoint))
      .filter((endpoint) => endpoint.host === rule.host && Number(endpoint.port) === rule.port)
      .map((endpoint) => ({ entry, endpoint }));
  });
  if (matches.length !== 1) return false;
  const { entry, endpoint } = matches[0]!;
  // Compare what each rule allows, so a field the policy serializer adds doesn't count.
  const allows = Array.isArray(endpoint.rules)
    ? endpoint.rules.map((item) => {
        const allow = isMapping(item) && isMapping(item.allow) ? item.allow : {};
        return { method: allow.method, path: allow.path, keys: Object.keys(item as Mapping) };
      })
    : null;
  const binaries = Array.isArray(entry.binaries)
    ? entry.binaries.map((binary) => (isMapping(binary) ? binary.path : binary))
    : null;
  return (
    endpoint.protocol === "rest" &&
    endpoint.enforcement === "enforce" &&
    isDeepStrictEqual(endpoint.allowed_ips, PRIVATE_RANGES) &&
    isDeepStrictEqual(allows, [{ method: "GET", path: rule.path, keys: ["allow"] }]) &&
    isDeepStrictEqual(binaries, [rule.binary]) &&
    !("deny_rules" in endpoint)
  );
}

/** Check one exported document against the authored rule. Pure, so support tests run it. */
export function checkAuthoredPolicyExport(
  raw: string,
  sandboxName: string,
  rule: AuthoredPolicyRule,
  redactionValues: readonly string[],
): AuthoredPolicyExportChecks {
  const lines = raw.split("\n");
  const explicit = explicitPolicy(YAML.parse(raw), sandboxName);
  return {
    reportPresent: lines.includes("# nemoclaw-export-report: 1"),
    ruleCarried: explicit !== null && carriesRule(explicit, rule),
    imageSectionsOmitted:
      explicit !== null && IMAGE_POLICY_SECTIONS.every((section) => !(section in explicit)),
    imageSectionsReported: IMAGE_POLICY_SECTIONS.every((section) =>
      lines.some((line) => line.startsWith(`# omitted network.policy.explicit.${section} value=`)),
    ),
    credentialValuesOmitted: redactionValues.every(
      (value) => value.length === 0 || !raw.includes(value),
    ),
  };
}

async function startPathServer(): Promise<{
  port: number;
  requests: string[];
  close: () => Promise<void>;
}> {
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    // A forward proxy can pass an absolute-form target; record only the path.
    requests.push(`${req.method} ${new URL(req.url ?? "/", "http://request.invalid").pathname}`);
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end(`${MARKER}\n`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "0.0.0.0", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("the authored-policy path server has no TCP port");
  }
  return {
    port: address.port,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

export interface AuthoredPolicyExportOptions {
  /** Run the check; a job that doesn't qualify export leaves it off. */
  readonly enabled: boolean;
  readonly sandboxName: string;
  readonly env: NodeJS.ProcessEnv;
  readonly redactionValues: readonly string[];
  readonly timeoutMs: number;
  /** Run a shell script in the sandbox as the agent's user. */
  readonly runInSandbox: (script: string, artifactName: string) => Promise<ShellProbeResult>;
  /** Parse the export with the pinned v1 consumer, which needs protoc on the runner. */
  readonly parseWithPinnedV1: boolean;
}

async function probeStatus(
  options: AuthoredPolicyExportOptions,
  url: string,
  method: "GET" | "POST",
  artifactName: string,
): Promise<{ response: string; status: number } | null> {
  const result = await options.runInSandbox(buildNetworkPolicyCurlProbe(url, method), artifactName);
  return parseNetworkPolicyCurlOutput(resultText(result));
}

function parsedSandboxNames(raw: string): string[] | string {
  const consumer = createV1ParseConsumer();
  try {
    return Object.keys(summarizeV1Parse(consumer.parse(raw)).sandboxes);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    consumer.dispose();
  }
}

/**
 * Apply one authored REST rule to a live V0 sandbox, prove V0 enforces it, export the sandbox,
 * and check that the YAML carries the rule and leaves out and reports the image policy sections.
 */
export async function assertAuthoredPolicyExport(
  { artifacts, cleanup, host }: Pick<E2ETargetFixtures, "artifacts" | "cleanup" | "host">,
  options: AuthoredPolicyExportOptions,
): Promise<{ readonly enforced: boolean; readonly exported: boolean }> {
  if (!options.enabled) return { enforced: false, exported: false };
  const runNemoclaw = (args: string[], artifactName: string) =>
    host.command("node", [CLI_ENTRYPOINT, ...args], {
      env: options.env,
      timeoutMs: options.timeoutMs,
      artifactName,
      redactionValues: [...options.redactionValues],
    });
  const server = await startPathServer();
  cleanup.trackDisposable("stop the authored-policy path server", server.close);
  const curl = await options.runInSandbox(
    'readlink -f "$(command -v curl)"',
    "config-export-authored-policy-curl-path",
  );
  const binary = resultText(curl).trim();
  expect(binary, resultText(curl)).toMatch(/^\/\S+$/u);
  const rule: AuthoredPolicyRule = {
    host: "host.openshell.internal",
    port: server.port,
    binary,
    path: ALLOWED_PATH,
  };
  const presetPath = artifacts.pathFor("policies/authored-export.yaml");
  fs.mkdirSync(path.dirname(presetPath), { recursive: true });
  fs.writeFileSync(presetPath, authoredPolicyPreset(rule), "utf8");
  const added = await runNemoclaw(
    [options.sandboxName, "policy-add", "--from-file", presetPath, "--yes"],
    "config-export-authored-policy-add",
  );
  expect(added.exitCode, resultText(added)).toBe(0);
  await sleep(POLICY_SETTLE_MS);

  const base = `http://${rule.host}:${rule.port}`;
  const allowed = await probeStatus(options, `${base}${ALLOWED_PATH}`, "GET", "authored-get");
  const otherMethod = await probeStatus(options, `${base}${ALLOWED_PATH}`, "POST", "authored-post");
  const otherPath = await probeStatus(options, `${base}${DENIED_PATH}`, "GET", "authored-path");
  const enforcement = {
    allowedStatus: allowed?.status ?? null,
    allowedMarker: allowed?.response.includes(MARKER) === true,
    otherMethodStatus: otherMethod?.status ?? null,
    otherPathStatus: otherPath?.status ?? null,
    serverRequests: [...server.requests],
  };
  const expectedEnforcement = {
    allowedStatus: 200,
    allowedMarker: true,
    otherMethodStatus: 403,
    otherPathStatus: 403,
    serverRequests: [`GET ${ALLOWED_PATH}`],
  };
  if (expectsExportRefusal(load().sandboxes[options.sandboxName]!)) {
    // Export can't publish here; unit tests and the typed targets own that refusal.
    await artifacts.writeJson("config-export-authored-policy-evidence.json", {
      rule,
      enforcement,
      exported: false,
      reason: "this sandbox's export is expected to refuse",
    });
    expect(enforcement, "see config-export-authored-policy-evidence.json").toEqual(
      expectedEnforcement,
    );
    return { enforced: true, exported: false };
  }

  const exportDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-authored-export-"));
  cleanup.trackDisposable("remove authored-policy export files", () =>
    fs.rmSync(exportDirectory, { recursive: true, force: true }),
  );
  const outputPath = path.join(exportDirectory, "config.yaml");
  const exported = await runNemoclaw(
    ["config", "export", options.sandboxName, "--output", outputPath],
    "config-export-authored-policy",
  );
  const raw = exported.exitCode === 0 ? fs.readFileSync(outputPath, "utf8") : "";
  const checks = raw
    ? checkAuthoredPolicyExport(raw, options.sandboxName, rule, options.redactionValues)
    : null;
  const v1Sandboxes = options.parseWithPinnedV1 && raw ? parsedSandboxNames(raw) : null;
  await artifacts.writeJson("config-export-authored-policy-evidence.json", {
    rule,
    enforcement,
    exportExitCode: exported.exitCode,
    checks,
    parseWithPinnedV1: options.parseWithPinnedV1,
    v1Sandboxes,
  });

  expect(enforcement, "see config-export-authored-policy-evidence.json").toEqual(
    expectedEnforcement,
  );
  expect(exported.exitCode, resultText(exported)).toBe(0);
  expect(checks, "see config-export-authored-policy-evidence.json").toEqual({
    reportPresent: true,
    ruleCarried: true,
    imageSectionsOmitted: true,
    imageSectionsReported: true,
    credentialValuesOmitted: true,
  });
  if (options.parseWithPinnedV1) {
    expect(v1Sandboxes, "the pinned v1 consumer parses the export").toEqual([options.sandboxName]);
  }
  return { enforced: true, exported: true };
}

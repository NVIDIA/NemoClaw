// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import {
  buildCandidatePlan,
  type CandidateReceipt,
  downloadCandidateArtifact,
  finalizeEvidence,
  materializeCandidate,
  parseCandidatePlan,
  parseCandidateReceipt,
  resolveCandidate,
  verifyCandidateInvocations,
  verifyDigest,
  verifyObservedVersion,
} from "../../tools/candidate-compat.mts";

const SHA = "a".repeat(40);
const VERSION = "0.1.14";
const E2E_SOURCES = readFileSync(resolve(".github/workflows/e2e.yaml"), "utf8");
const ASSETS = [
  { name: "openshell-x86_64-unknown-linux-musl.tar.gz", role: "cli" as const },
  {
    name: "openshell-gateway-x86_64-unknown-linux-gnu.tar.gz",
    role: "gateway" as const,
  },
  {
    name: "openshell-sandbox-x86_64-unknown-linux-musl.tar.gz",
    role: "sandbox" as const,
  },
  {
    name: "openshell-driver-docker-x86_64-unknown-linux-gnu.tar.gz",
    role: "driver-docker" as const,
  },
  {
    name: "openshell-driver-podman-x86_64-unknown-linux-gnu.tar.gz",
    role: "driver-podman" as const,
  },
  { name: "openshell-driver-vm-x86_64-unknown-linux-gnu.tar.gz", role: "driver-vm" as const },
];

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  });
}

function releaseMetadata(
  version = VERSION,
  selectedAssets: Array<{ name: string; role: string }> = ASSETS,
) {
  return {
    assets: selectedAssets
      .filter(({ role }) => !["0.1.13", "0.1.14"].includes(version) || !role.startsWith("driver-"))
      .map(({ name }, index) => ({
        browser_download_url: `https://github.com/ai-openshell/openshell/releases/download/v${version}/${name}`,
        digest: `sha256:${String(index + 1).repeat(64)}`,
        name,
      })),
    draft: false,
    id: 82,
    tag_name: `v${version}`,
  };
}

function receipt(overrides: Partial<CandidateReceipt> = {}): CandidateReceipt {
  const base = {
    artifacts: ASSETS.map(({ name, role }, index) => ({
      digest: String(index + 1).repeat(64),
      digestAlgorithm: "sha256" as const,
      kind: "archive" as const,
      name,
      role,
      url: `https://github.com/ai-openshell/openshell/releases/download/v${role.startsWith("driver-") ? "0.1.12" : VERSION}/${name}`,
    })),
    component: "openshell" as const,
    nemoclawSha: SHA,
    officialSource: "github:ai-openshell/openshell:release:82",
    requestedCandidate: `v${VERSION}`,
    resolutionId: "d".repeat(64),
    resolvedCandidate: VERSION,
    schemaVersion: 1 as const,
  };
  return { ...base, ...overrides };
}

describe("OpenShell candidate compatibility contract", () => {
  it.each(["0.1.13", "0.1.14"])(
    "requires all released external drivers when resolving OpenShell %s",
    async (candidate) => {
      const fetcher = async (url: string) =>
        response(releaseMetadata(url.split("/v").at(-1)!, ASSETS));
      const result = await resolveCandidate({
        component: "openshell",
        candidate,
        nemoclawSha: SHA,
        fetcher,
      });
      expect(result.artifacts).toHaveLength(6);
      expect(result.artifacts[3]?.role).toBe("driver-docker");
      expect(result.artifacts[4]?.role).toBe("driver-podman");
      expect(result.artifacts[5]?.role).toBe("driver-vm");
      await expect(
        resolveCandidate({
          component: "openshell",
          candidate,
          nemoclawSha: SHA,
          fetcher: async (url) =>
            response(releaseMetadata(url.split("/v").at(-1)!, ASSETS.slice(0, 3))),
        }),
      ).rejects.toThrow("missing openshell-driver-docker");
    },
  );

  it("links failed evidence to validated jobs and falls back to the workflow run", () => {
    const source = readFileSync(resolve(".github/workflows/candidate-compatibility.yaml"), "utf8");
    const workflow = parseYaml(source) as {
      jobs: {
        evidence: {
          steps: Array<{ name?: string; run?: string }>;
        };
      };
    };
    const finalize = workflow.jobs.evidence.steps.find(
      (step) => step.name === "Finalize auditable evidence",
    );
    const enforce = workflow.jobs.evidence.steps.find(
      (step) => step.name === "Enforce aggregate result",
    );
    const renderer =
      finalize?.run?.match(
        /node <<'NODE' >> "\$GITHUB_STEP_SUMMARY"\n([\s\S]*?)\nNODE(?:\n|$)/u,
      )?.[1] ?? "";

    const directory = mkdtempSync(join(tmpdir(), "nemoclaw-candidate-links-"));
    const runUrl = "https://github.com/NVIDIA/NemoClaw/actions/runs/123";
    const evidence = {
      overall: "failure",
      plan: {
        deterministic: [{ id: "installer", status: "selected" }],
        live: [{ id: "openshell-gateway-auth-contract", status: "selected" }],
      },
      receipt: {
        component: "openshell",
        nemoclawSha: SHA,
        requestedCandidate: `v${VERSION}`,
        resolutionId: "d".repeat(64),
      },
      results: [
        { conclusion: "failure", lane: "installer" },
        { conclusion: "failure", lane: "live:openshell-gateway-auth-contract" },
      ],
    };
    const outputPath = join(directory, "github-output");
    const render = (jobResponse: unknown) => {
      writeFileSync(
        join(directory, "candidate-compatibility-evidence.json"),
        JSON.stringify(evidence),
      );
      writeFileSync(
        join(directory, "candidate-current-attempt-jobs.json"),
        JSON.stringify(jobResponse),
      );
      writeFileSync(outputPath, "");
      const result = spawnSync(process.execPath, ["-e", renderer], {
        cwd: directory,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_OUTPUT: outputPath,
          RUN_ATTEMPT: "2",
          RUN_ID: "123",
          RUN_URL: runUrl,
        },
      });
      expect(result.status, result.stderr).toBe(0);
      return { output: readFileSync(outputPath, "utf8"), summary: result.stdout };
    };

    try {
      const direct = render({
        jobs: [
          {
            conclusion: "failure",
            id: 456,
            name: "deterministic (installer)",
            run_attempt: 2,
            run_id: 123,
            status: "completed",
          },
          {
            conclusion: "failure",
            id: 789,
            name: "live",
            run_attempt: 2,
            run_id: 123,
            status: "completed",
          },
        ],
        total_count: 2,
      });
      expect(direct.summary).toContain(`[failure](${runUrl}/job/456)`);
      expect(direct.summary).toContain(`[failure](${runUrl}/job/789)`);
      expect(direct.output).toContain(`deterministic_failure_url=${runUrl}/job/456`);
      expect(direct.output).toContain(`live_failure_url=${runUrl}/job/789`);

      const fallback = render({
        jobs: [
          {
            conclusion: "failure",
            id: Number.MAX_SAFE_INTEGER + 1,
            name: "deterministic (installer)",
            run_attempt: 2,
            run_id: 123,
            status: "completed",
          },
        ],
        total_count: 1,
      });
      expect(fallback.summary.match(new RegExp(`\\[failure\\]\\(${runUrl}\\)`, "gu"))).toHaveLength(
        2,
      );
      expect(fallback.summary).not.toContain(`${runUrl}/job/`);
      expect(fallback.output).toContain(`deterministic_failure_url=${runUrl}`);
      expect(fallback.output).toContain(`live_failure_url=${runUrl}`);

      const aggregate = spawnSync("bash", ["-e", "-o", "pipefail", "-c", enforce?.run ?? ""], {
        encoding: "utf8",
        env: {
          ...process.env,
          DETERMINISTIC_FAILURE_URL: "",
          DETERMINISTIC_RESULT: "cancelled",
          LIVE_FAILURE_URL: "",
          LIVE_RESULT: "failure",
          RUN_URL: runUrl,
        },
      });
      expect(aggregate.status).toBe(1);
      expect(aggregate.stdout).toContain(
        `::error title=Candidate installer compatibility failed::See ${runUrl}`,
      );
      expect(aggregate.stdout).toContain(
        `::error title=Candidate live compatibility failed::See ${runUrl}`,
      );
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it("rejects unsupported, ambiguous, and unsafe candidate input before metadata access (#6691)", async () => {
    const fetcher = async () => {
      throw new Error("metadata must not be fetched");
    };
    await expect(
      resolveCandidate({
        candidate: "latest",
        component: "openshell",
        fetcher,
        nemoclawSha: SHA,
      }),
    ).rejects.toThrow("exact version");
    await expect(
      resolveCandidate({
        candidate: "v1.2.3\nINJECTED=1",
        component: "openshell",
        fetcher,
        nemoclawSha: SHA,
      }),
    ).rejects.toThrow("unsafe characters");
    await expect(
      resolveCandidate({
        candidate: "1.2.3",
        component: "hermes",
        fetcher,
        nemoclawSha: SHA,
      }),
    ).rejects.toThrow("component must be one of: openshell");
  });

  it("binds all required Linux runtime assets to official release digests (#6691)", async () => {
    const fetcher = async (url: string) => response(releaseMetadata(url.split("/v").at(-1)!));
    const first = await resolveCandidate({
      candidate: `v${VERSION}`,
      component: "openshell",
      fetcher,
      nemoclawSha: SHA,
    });
    const rerun = await resolveCandidate({
      candidate: `v${VERSION}`,
      component: "openshell",
      fetcher,
      nemoclawSha: SHA,
    });
    expect(first).toEqual(rerun);
    expect(first.artifacts.map(({ name, role }) => ({ name, role }))).toEqual(ASSETS);
    expect(first.resolutionId).toMatch(/^[a-f0-9]{64}$/u);
    expect(parseCandidateReceipt(first, first.resolutionId)).toEqual(first);
    expect(() =>
      parseCandidateReceipt(
        {
          ...first,
          artifacts: first.artifacts.map((item, index) =>
            index === 1 ? { ...item, url: "https://127.0.0.1/internal" } : item,
          ),
        },
        first.resolutionId,
      ),
    ).toThrow("approved official HTTPS host");
  });

  it.each(ASSETS)("fails closed when required asset $name is absent (#6691)", async ({ name }) => {
    await expect(
      resolveCandidate({
        candidate: VERSION,
        component: "openshell",
        fetcher: async (url) => {
          const missingAsset = releaseMetadata(url.split("/v").at(-1)!);
          missingAsset.assets = missingAsset.assets.filter((asset) => asset.name !== name);
          return response(missingAsset);
        },
        nemoclawSha: SHA,
      }),
    ).rejects.toThrow(`missing ${name}`);
  });

  it("fails closed when required SHA-256 provenance is absent (#6691)", async () => {
    const missingDigest = releaseMetadata();
    missingDigest.assets[2]!.digest = "";
    await expect(
      resolveCandidate({
        candidate: VERSION,
        component: "openshell",
        fetcher: async () => response(missingDigest),
        nemoclawSha: SHA,
      }),
    ).rejects.toThrow("non-empty string");
  });

  it("preserves legacy repository receipts and rejects mixed source origins", async () => {
    const assets = [
      ...ASSETS.slice(0, 2),
      { name: "openshell-sandbox-x86_64-unknown-linux-musl.tar.gz", role: "sandbox" as const },
    ];
    const canonical = await resolveCandidate({
      candidate: "0.0.116",
      component: "openshell",
      fetcher: async () => response(releaseMetadata("0.0.116", assets)),
      nemoclawSha: SHA,
    });
    // These schema fields and artifact keys are in the historical receipt's canonical order.
    const legacyData = {
      artifacts: canonical.artifacts.map((artifact) => ({
        ...artifact,
        url: artifact.url.replace("/ai-openshell/openshell/", "/NVIDIA/OpenShell/"),
      })),
      component: canonical.component,
      nemoclawSha: canonical.nemoclawSha,
      officialSource: "github:NVIDIA/OpenShell:release:82",
      requestedCandidate: canonical.requestedCandidate,
      resolvedCandidate: canonical.resolvedCandidate,
      schemaVersion: 1 as const,
    };
    const legacy = {
      ...legacyData,
      resolutionId: createHash("sha256").update(JSON.stringify(legacyData)).digest("hex"),
    };
    expect(parseCandidateReceipt(legacy, legacy.resolutionId)).toEqual(legacy);
    expect(() =>
      parseCandidateReceipt({ ...legacy, artifacts: canonical.artifacts }, legacy.resolutionId),
    ).toThrow("unexpected official-source path");
    expect(() =>
      parseCandidateReceipt({ ...canonical, artifacts: legacy.artifacts }, canonical.resolutionId),
    ).toThrow("unexpected official-source path");
    expect(() =>
      parseCandidateReceipt(
        { ...canonical, officialSource: "github:unrelated/openshell:release:82" },
        canonical.resolutionId,
      ),
    ).toThrow("invalid official source");
  });

  it.each([
    "https://github.com/unrelated/openshell/releases/download/v0.1.13/asset.tar.gz",
    "https://github.com/ai-openshell/openshell-evil/releases/download/v0.1.13/asset.tar.gz",
    "https://github.com/ai-openshell/openshell/releases/download/v9.9.9/asset.tar.gz",
  ])("rejects an artifact outside the canonical release path %s", async (url) => {
    const metadata = releaseMetadata();
    metadata.assets[0]!.browser_download_url = url;
    await expect(
      resolveCandidate({
        candidate: VERSION,
        component: "openshell",
        fetcher: async () => response(metadata),
        nemoclawSha: SHA,
      }),
    ).rejects.toThrow("unexpected official-source path");
  });

  it("validates the initial URL and every redirect before writing an artifact (#6691)", async () => {
    const directory = mkdtempSync(join(tmpdir(), "nemoclaw-candidate-download-"));
    const body = "candidate archive";
    const candidateArtifact = {
      ...receipt().artifacts[0]!,
      digest: createHash("sha256").update(body).digest("hex"),
    };
    try {
      await expect(
        downloadCandidateArtifact(
          { ...candidateArtifact, url: "http://127.0.0.1/internal" },
          directory,
          0,
          async () => {
            throw new Error("unapproved initial URL must not be fetched");
          },
        ),
      ).rejects.toThrow("not approved");
      const requests: string[] = [];
      await expect(
        downloadCandidateArtifact(candidateArtifact, directory, 0, async (url, init) => {
          requests.push(url);
          expect(init?.redirect).toBe("manual");
          return new Response(null, {
            headers: { location: "http://127.0.0.1/internal" },
            status: 302,
          });
        }),
      ).rejects.toThrow("not approved");
      expect(requests).toEqual([candidateArtifact.url]);
      const target = await downloadCandidateArtifact(
        candidateArtifact,
        directory,
        0,
        async () => new Response(body),
      );
      expect(basename(target)).toBe("candidate-0.tar.gz");
      expect(readFileSync(target, "utf8")).toBe(body);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it("materializes exact runtime binaries and records real wrapper invocations (#6691)", async () => {
    const directory = mkdtempSync(join(tmpdir(), "nemoclaw-candidate-materialize-"));
    const archives = new Map<string, Uint8Array>();
    try {
      const assets = receipt().artifacts.map((artifact) => {
        const binaryName = artifact.role === "cli" ? "openshell" : `openshell-${artifact.role}`;
        const source = join(directory, binaryName);
        const features =
          artifact.role === "cli"
            ? "# request-body-credential-rewrite websocket-credential-rewrite"
            : artifact.role === "sandbox"
              ? "# allow_all_known_mcp_methods"
              : "";
        writeFileSync(
          source,
          `#!/bin/sh\n${features}\nprintf '%s\\n' '${binaryName} ${artifact.role.startsWith("driver-") ? "0.1.12" : VERSION}'\n`,
        );
        chmodSync(source, 0o700);
        const archive = join(directory, `${artifact.role}-exact.tar.gz`);
        expect(spawnSync("tar", ["-czf", archive, "-C", directory, binaryName]).status).toBe(0);
        const bytes = readFileSync(archive);
        archives.set(artifact.url, bytes);
        return {
          browser_download_url: artifact.url,
          digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
          name: artifact.name,
        };
      });
      const candidateReceipt = await resolveCandidate({
        candidate: `v${VERSION}`,
        component: "openshell",
        fetcher: async (url) =>
          response({
            assets: assets.filter((a) =>
              a.browser_download_url.includes(`/v${url.split("/v").at(-1)}/`),
            ),
            draft: false,
            id: 82,
            tag_name: `v${url.split("/v").at(-1)}`,
          }),
        nemoclawSha: SHA,
      });
      const observed = await materializeCandidate(
        candidateReceipt,
        join(directory, "runtime"),
        async (url) => new Response(archives.get(url)),
      );
      const log = join(directory, "invocations.log");
      const tools = join(directory, "tools");
      mkdirSync(tools);
      symlinkSync(process.execPath, join(tools, "node"));
      const env = {
        ...process.env,
        HOME: join(directory, "home"),
        XDG_CONFIG_HOME: join(directory, "config"),
        XDG_BIN_HOME: join(directory, "install-bin"),
        OPENSHELL_SYSTEM_GATEWAY_DIR: join(directory, "system-gateways"),
        NEMOCLAW_CANDIDATE_INVOCATION_CONTEXT: `installer:${candidateReceipt.resolutionId}`,
        NEMOCLAW_CANDIDATE_INVOCATION_LOG: log,
        NEMOCLAW_OPENSHELL_CHANNEL: "stable",
        NEMOCLAW_OPENSHELL_GATEWAY_BIN: join(observed.binDirectory, "openshell-gateway"),
        NEMOCLAW_OPENSHELL_MAX_VERSION: VERSION,
        NEMOCLAW_OPENSHELL_MIN_VERSION: VERSION,
        NEMOCLAW_OPENSHELL_PIN_VERSION: VERSION,
        NEMOCLAW_OPENSHELL_SANDBOX_BIN: join(observed.binDirectory, "openshell-sandbox"),
        PATH: `${observed.binDirectory}:${tools}:/usr/bin:/bin`,
      };
      const installer = spawnSync("bash", [resolve("scripts/install-openshell.sh")], {
        encoding: "utf8",
        env,
      });
      expect(installer.status, `${installer.stdout}\n${installer.stderr}`).toBe(0);
      expect(installer.stdout).toContain(`openshell already installed: ${VERSION}`);
      expect(
        verifyCandidateInvocations({
          invocationLog: readFileSync(log, "utf8"),
          lane: "installer",
          receipt: candidateReceipt,
        }),
      ).toMatchObject({ conclusion: "success", observedVersion: VERSION });
      expect(() =>
        verifyCandidateInvocations({
          invocationLog: `gateway\tlive:openshell-gateway-auth-contract:${candidateReceipt.resolutionId}\t--version\n`,
          lane: "live:openshell-gateway-auth-contract",
          receipt: candidateReceipt,
        }),
      ).toThrow("did not start the candidate runtime");
      expect(() =>
        verifyCandidateInvocations({
          invocationLog:
            "cli\tpreflight\t--version\ngateway\tpreflight\t--version\nsandbox\tpreflight\t--version\n",
          lane: "installer",
          receipt: candidateReceipt,
        }),
      ).toThrow("receipt-bound cli");
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it.each([
    { version: "0.0.99", sandboxLibc: "gnu" },
    { version: "0.0.101", sandboxLibc: "gnu" },
    { version: "0.0.103", sandboxLibc: "gnu" },
    { version: "0.0.106", sandboxLibc: "gnu" },
    { version: "0.0.116", sandboxLibc: "musl" },
    { version: "0.1.2", sandboxLibc: "musl" },
    { version: "0.1.3", sandboxLibc: "musl" },
    { version: "0.1.5", sandboxLibc: "musl" },
    { version: "0.1.7", sandboxLibc: "musl" },
    { version: "0.1.9", sandboxLibc: "musl" },
    { version: "0.1.10", sandboxLibc: "musl" },
  ])(
    "retains the three-artifact receipt for OpenShell $version",
    async ({ version, sandboxLibc }) => {
      const assets = [
        ...ASSETS.slice(0, 2),
        {
          name: `openshell-sandbox-x86_64-unknown-linux-${sandboxLibc}.tar.gz`,
          role: "sandbox" as const,
        },
      ];
      const selected = await resolveCandidate({
        candidate: version,
        component: "openshell",
        fetcher: async () => response(releaseMetadata(version, assets)),
        nemoclawSha: SHA,
      });
      expect(selected.artifacts.map(({ name, role }) => ({ name, role }))).toEqual(assets);
      expect(parseCandidateReceipt(selected, selected.resolutionId)).toEqual(selected);
      expect(
        verifyCandidateInvocations({
          invocationLog: assets
            .map(({ role }) => `${role}\tinstaller:${selected.resolutionId}\t--version\n`)
            .join(""),
          lane: "installer",
          receipt: selected,
        }).conclusion,
      ).toBe("success");
    },
  );

  it.each(ASSETS)(
    "rejects installer evidence without receipt-bound $role invocation",
    ({ role }) => {
      const selected = receipt();
      const invocationLog = ASSETS.filter((asset) => asset.role !== role)
        .map((asset) => `${asset.role}\tinstaller:${selected.resolutionId}\t--version\n`)
        .join("");
      expect(() =>
        verifyCandidateInvocations({ invocationLog, lane: "installer", receipt: selected }),
      ).toThrow(`receipt-bound ${role} --version`);
    },
  );

  it("selects only candidate-aware deterministic and live lanes (#6691)", () => {
    const plan = buildCandidatePlan("openshell", E2E_SOURCES);
    expect(parseCandidatePlan(plan, "openshell")).toEqual(plan);
    expect(
      plan.deterministic.filter(({ status }) => status === "selected").map(({ id }) => id),
    ).toEqual(["installer"]);
    expect(plan.live).toEqual([
      expect.objectContaining({
        id: "openshell-gateway-auth-contract",
        selector: "job",
        status: "selected",
      }),
    ]);
    expect(() => parseCandidatePlan({ ...plan, deterministic: [], live: [] }, "openshell")).toThrow(
      "every deterministic lane",
    );
  });

  it("rejects an empty persisted plan through the finalize CLI (#6691)", async () => {
    const directory = mkdtempSync(join(tmpdir(), "nemoclaw-candidate-finalize-"));
    try {
      const candidateReceipt = await resolveCandidate({
        candidate: `v${VERSION}`,
        component: "openshell",
        fetcher: async (url: string) => response(releaseMetadata(url.split("/v").at(-1)!)),
        nemoclawSha: SHA,
      });
      const receiptPath = join(directory, "receipt.json");
      const planPath = join(directory, "plan.json");
      const resultsPath = join(directory, "results");
      writeFileSync(receiptPath, JSON.stringify(candidateReceipt));
      writeFileSync(
        planPath,
        JSON.stringify({
          component: "openshell",
          deterministic: [],
          live: [],
          schemaVersion: 1,
        }),
      );
      mkdirSync(resultsPath);
      const result = spawnSync(
        process.execPath,
        [
          resolve("tools/candidate-compat.mts"),
          "finalize",
          "--receipt",
          receiptPath,
          "--resolution-id",
          candidateReceipt.resolutionId,
          "--plan",
          planPath,
          "--results",
          resultsPath,
          "--run-id",
          "123",
          "--attempt",
          "1",
          "--output",
          join(directory, "evidence.json"),
        ],
        { encoding: "utf8" },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("every deterministic lane exactly once");
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it("finalizes only complete receipt-bound deterministic and live evidence (#6691)", () => {
    const plan = buildCandidatePlan("openshell", E2E_SOURCES);
    const candidateReceipt = receipt();
    const results = ["installer", "live:openshell-gateway-auth-contract"].map((lane) => ({
      conclusion: "success" as const,
      lane,
      observedOutput: `openshell ${VERSION}`,
      observedVersion: VERSION,
      resolutionId: candidateReceipt.resolutionId,
    }));
    expect(
      finalizeEvidence({
        attempt: "2",
        plan,
        receipt: candidateReceipt,
        results,
        runId: "123",
      }),
    ).toMatchObject({ overall: "success", schemaVersion: 1 });
    expect(() =>
      finalizeEvidence({
        attempt: "2",
        plan,
        receipt: candidateReceipt,
        results: results.slice(1),
        runId: "123",
      }),
    ).toThrow("every selected compatibility lane");
    expect(() =>
      finalizeEvidence({
        attempt: "2",
        plan,
        receipt: candidateReceipt,
        results: [{ ...results[0]!, resolutionId: "f".repeat(64) }, results[1]!],
        runId: "123",
      }),
    ).toThrow("different candidate resolution");
  });

  it("detects digest and runtime version mismatches (#6691)", () => {
    expect(() =>
      verifyDigest(new TextEncoder().encode("candidate"), receipt().artifacts[0]!),
    ).toThrow("sha256 mismatch");
    expect(() => verifyObservedVersion(receipt(), "openshell 0.0.81")).toThrow(
      `does not match ${VERSION}`,
    );
    expect(
      verifyObservedVersion(receipt(), "openshell-driver-docker 0.1.12", "driver-docker"),
    ).toBe("0.1.12");
    expect(() =>
      verifyObservedVersion(receipt(), "openshell-driver-docker 0.1.13", "driver-docker"),
    ).toThrow("does not match 0.1.12");
    expect(() => verifyObservedVersion(receipt(), "openshell-gateway 0.1.12", "gateway")).toThrow(
      `does not match ${VERSION}`,
    );
  });
});

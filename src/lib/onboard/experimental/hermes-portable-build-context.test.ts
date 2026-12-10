// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { testTimeoutOptions } from "../../../../test/helpers/timeouts";
import { dockerfileInstructions } from "../../../../test/helpers/dockerfile-run-commands";
import {
  encodeJson,
  withLegacyMessagingPlanEnvDirect,
} from "../../../../test/messaging-plan-test-helper";

import { shellQuote } from "../../core/shell-quote";
import { ROOT } from "../../runner";
import { createHermesPortableBuildContextPlan } from "./hermes-portable-build-context";
import { HERMES_PORTABLE_BUILD_CONTEXT_FILES } from "./hermes-portable-build-context-files";

const TRANSACTION_ID = "11111111-1111-4111-8111-111111111111";
const CREATE_INTENT = "a".repeat(64);
const BUILD_SETTINGS = {
  model: "qwen3-vl:4b",
  provider: "ollama-local",
  preferredInferenceApi: "openai-completions",
  toolDisclosure: "direct",
} as const;

let stateDir: string;

function emulatePrivateSourceAncestor(): void {
  const original = fs.lstatSync;
  const sharedTemporaryRoots = new Set([path.resolve("/tmp"), fs.realpathSync("/tmp")]);
  vi.spyOn(fs, "lstatSync").mockImplementation(((target, options) => {
    const stat = original(target, options as never);
    return sharedTemporaryRoots.has(path.resolve(String(target)))
      ? new Proxy(stat, {
          get(value, property) {
            const mode = BigInt(Reflect.get(value, "mode", value));
            return property === "mode" ? mode & ~0o22n : Reflect.get(value, property, value);
          },
        })
      : stat;
  }) as typeof fs.lstatSync);
}

function contextInput() {
  return {
    sandboxName: "alpha",
    transactionId: TRANSACTION_ID,
    createIntentSha256: CREATE_INTENT,
    stateDir,
  };
}

function transactionDirectory(): string {
  const root = path.join(stateDir, "hermes-portable-build-context");
  const sandboxDirectories = fs.readdirSync(root);
  expect(sandboxDirectories).toHaveLength(1);
  return path.join(root, sandboxDirectories[0]!);
}

function transactionArtifact(prefix: string): string {
  const directory = transactionDirectory();
  const match = fs.readdirSync(directory).find((entry) => entry.startsWith(prefix));
  expect(match, `missing ${prefix} artifact`).toBeDefined();
  return path.join(directory, match!);
}

function copyFixtureFile(
  root: string,
  relativePath: string,
  mode: "100644" | "100755",
  privateMode = false,
): void {
  const target = path.join(root, relativePath);
  fs.copyFileSync(path.join(ROOT, relativePath), target);
  fs.chmodSync(
    target,
    mode === "100755" ? (privateMode ? 0o700 : 0o755) : privateMode ? 0o600 : 0o644,
  );
}

function primaryCloneFixture(privateFileModes = false): string {
  const requested = fs.mkdtempSync(path.join(stateDir, "primary-clone-"));
  const root = fs.realpathSync(requested);
  fs.chmodSync(root, 0o700);
  for (const entry of HERMES_PORTABLE_BUILD_CONTEXT_FILES) {
    const target = path.join(root, entry.path);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
    copyFixtureFile(root, entry.path, entry.mode, privateFileModes);
  }
  const git = path.join(root, ".git");
  const ref = path.join(git, "refs/heads");
  fs.mkdirSync(ref, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(git, "HEAD"), "ref: refs/heads/main\n", { mode: 0o600 });
  fs.writeFileSync(path.join(ref, "main"), `${"b".repeat(40)}\n`, { mode: 0o600 });
  return root;
}

describe("Hermes portable staged build context", testTimeoutOptions(30_000), () => {
  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hermes-context-test-"));
    fs.chmodSync(stateDir, 0o700);
    emulatePrivateSourceAncestor();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("publishes, reuses, and retires only the reviewed exact source context (#9203)", () => {
    const plan = createHermesPortableBuildContextPlan(ROOT, BUILD_SETTINGS);
    const first = plan.materialize(contextInput());

    expect(first.dockerfilePath).toBe(path.join(first.buildContextPath, "Dockerfile"));
    const inferredContext = path.dirname(first.dockerfilePath);
    expect(inferredContext).toBe(first.buildContextPath);
    expect(
      fs.existsSync(
        path.join(
          inferredContext,
          "tools/mcp-tool-discovery-runtime/reviewed-runtime-bundle/mcp-tool-discovery/BUNDLED_PACKAGES.json",
        ),
      ),
    ).toBe(true);
    expect(
      fs.statSync(path.join(inferredContext, "agents/hermes/check-native-credentials.ts")).isFile(),
    ).toBe(true);
    fs.mkdirSync(path.join(stateDir, ".hermes"));
    const generated = spawnSync(
      process.execPath,
      [path.join(inferredContext, "agents/hermes/generate-config.ts")],
      {
        cwd: inferredContext,
        env: {
          HOME: stateDir,
          PATH: process.env.PATH,
          NEMOCLAW_MODEL: "synthetic-model",
          NEMOCLAW_UPSTREAM_PROVIDER: "openai-api",
          NEMOCLAW_INFERENCE_BASE_URL: "https://api.openai.com/v1",
          NEMOCLAW_INFERENCE_API: "openai-completions",
        },
        encoding: "utf8",
      },
    );
    expect(generated.status, generated.stderr).toBe(0);
    expect(fs.readFileSync(path.join(stateDir, ".hermes/config.yaml"), "utf8")).toContain(
      "https://api.openai.com/v1",
    );
    expect(
      fs.statSync(path.join(inferredContext, "agents/hermes/qualify-switchyard-judge.py")).isFile(),
    ).toBe(true);
    const stagedObserver = spawnSync(
      "python3",
      [
        "-I",
        "-B",
        "-c",
        String.raw`
import importlib.util, json, sys, types
spec = importlib.util.spec_from_file_location("staged_events", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
event = types.SimpleNamespace(kind="scope", name="hermes.turn", scope_category="start",
    uuid="a2165906-9c2c-4846-9a01-2a091eb55876", parent_uuid=None)
print(json.dumps(module.project(event, ("capable", "efficient", "capable"))))
`,
        path.join(inferredContext, "agents/hermes/plugin/switchyard_events.py"),
      ],
      { encoding: "utf8", timeout: 5000 },
    );
    expect(stagedObserver.status, stagedObserver.stderr).toBe(0);
    expect(JSON.parse(stagedObserver.stdout)).toMatchObject({
      kind: "scope",
      phase: "start",
      hermes_turn: true,
    });
    expect(fs.existsSync(path.join(inferredContext, "agents/hermes/Dockerfile"))).toBe(false);
    expect(plan.authority.sourceRevision).toMatch(/^[a-f0-9]{40,64}$/u);
    expect(plan.authority.contextManifestSha256).toMatch(/^[a-f0-9]{64}$/u);
    const stagedDockerfile = fs.readFileSync(first.dockerfilePath, "utf8");
    expect(stagedDockerfile).toContain("ARG NEMOCLAW_MODEL=qwen3-vl:4b");
    expect(stagedDockerfile).toContain("ARG NEMOCLAW_INFERENCE_PROVIDER_ID=inference");
    expect(stagedDockerfile).toContain("ARG NEMOCLAW_UPSTREAM_PROVIDER=ollama-local");
    expect(stagedDockerfile).toContain("ARG NEMOCLAW_TOOL_DISCLOSURE=direct");
    expect(stagedDockerfile).toContain("ARG CHAT_UI_URL=");
    expect(stagedDockerfile).not.toContain("ARG CHAT_UI_URL=http://127.0.0.1:18789");
    const globalArguments = stagedDockerfile.slice(0, stagedDockerfile.indexOf("\nFROM "));
    expect(globalArguments).toContain("ARG TARGETARCH=amd64");
    expect(stagedDockerfile).toContain(
      "FROM hermes-managed-teams-${TARGETARCH}-wheels AS hermes-managed-teams-1-wheels",
    );
    expect(stagedDockerfile).not.toMatch(/^ADD --chmod=/mu);
    expect(stagedDockerfile).toMatch(
      /^ADD --checksum=sha256:[a-f0-9]{64} https:\/\/files[.]pythonhosted[.]org\//mu,
    );
    expect(stagedDockerfile).toContain(
      "ADD --checksum=sha256:5dbb86c71d07a1957f2e90734092dd6a58bdcd9ebc2d8d41ca1c6e6a21d364e1 https://registry.npmjs.org/npm/-/npm-12.0.2.tgz /npm-12.0.2.tgz",
    );
    expect(stagedDockerfile).not.toMatch(/^RUN\s+--/mu);
    expect(stagedDockerfile).toContain(
      "COPY --from=hermes-managed-teams-wheels / /opt/nemoclaw-hermes-teams-wheels/",
    );
    expect(stagedDockerfile).toContain(
      "UV_OFFLINE=true UV_FIND_LINKS=/opt/nemoclaw-hermes-teams-wheels",
    );
    const finalStage = stagedDockerfile.slice(stagedDockerfile.lastIndexOf("FROM ${BASE_IMAGE}"));
    const payloadCopyIndex = finalStage.indexOf("COPY --from=hermes-runtime-payload / /");
    const permissionNormalizationIndex = finalStage.search(
      /chmod 444 [^\n]*\/usr\/local\/lib\/nemoclaw\/corporate-ca-runtime[.]sh/u,
    );
    expect(payloadCopyIndex).toBeGreaterThanOrEqual(0);
    expect(permissionNormalizationIndex).toBeGreaterThan(payloadCopyIndex);
    expect(fs.existsSync(path.join(first.buildContextPath, ".git"))).toBe(false);
    expect(fs.existsSync(path.join(first.buildContextPath, "node_modules"))).toBe(false);
    expect(
      fs.existsSync(
        path.join(first.buildContextPath, "src/lib/messaging/channels/wechat/contract.ts"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(first.buildContextPath, "src/lib/messaging/channels/teams/contract.ts"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(first.buildContextPath, "src/lib/messaging/managed-startup-placeholders.ts"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(first.buildContextPath, "agents/hermes/plugin/__pycache__")),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(first.buildContextPath, "agents/hermes/security-dependencies.patch")),
    ).toBe(false);

    const reused = plan.materialize(contextInput());
    expect(reused.buildContextPath).toBe(first.buildContextPath);
    reused.assertCurrent();

    expect(plan.retire(contextInput())).toBe(true);
    expect(fs.existsSync(first.buildContextPath)).toBe(false);
    expect(plan.retire(contextInput())).toBe(true);
  });

  it.each([
    { phase: "agent-install", union: "0" },
    { phase: "managed-image-capability-union", union: "1" },
  ])("passes staged Docker-generated HTTP constraints to $phase", async ({ phase, union }) => {
    const staged = createHermesPortableBuildContextPlan(ROOT, BUILD_SETTINGS).materialize(
      contextInput(),
    );
    const imageRoot = path.join(stateDir, "image");
    const python = path.join(imageRoot, "opt/hermes/.venv/bin/python");
    const tracePath = path.join(stateDir, "uv.trace");
    const bin = path.join(stateDir, "bin");
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(imageRoot, "usr/local/share/nemoclaw"), { recursive: true });
    const env = {
      PATH: `${bin}:${process.env.PATH}`,
      FIXTURE_ROOT: imageRoot,
      UV_TRACE: tracePath,
    };
    const run = (command: string, args: string[], commandEnv: NodeJS.ProcessEnv = env) => {
      const result = spawnSync(command, args, {
        env: commandEnv,
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(result.status, result.stderr).toBe(0);
    };
    run("python3", ["-m", "venv", "--without-pip", path.dirname(path.dirname(python))]);
    run(python, [
      "-I",
      "-c",
      [
        "from pathlib import Path",
        "import sysconfig",
        "for name, version in {'httpx2': '2.12.0', 'httpcore2': '2.12.0', 'aiohttp': '3.14.3', 'cryptography': '50.0.0'}.items():",
        "    metadata = Path(sysconfig.get_path('purelib')) / f'{name}-{version}.dist-info'",
        "    metadata.mkdir()",
        "    (metadata / 'METADATA').write_text(f'Name: {name}\\nVersion: {version}\\n')",
      ].join("\n"),
    ]);
    fs.writeFileSync(
      path.join(bin, "uv"),
      [
        "#!/bin/sh",
        "set -eu",
        'printf \'%s\\n\' "$*" >> "$UV_TRACE"',
        'while [ "$1" != "--constraint" ]; do shift; done',
        'cat "$FIXTURE_ROOT$2" >> "$UV_TRACE"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );

    const instructions = dockerfileInstructions(fs.readFileSync(staged.dockerfilePath, "utf8"));
    const copy = instructions.find(
      ({ keyword, body }) =>
        keyword === "COPY" && body.trim().startsWith("agents/hermes/messaging-constraints.py "),
    )!;
    const [source, destination] = copy.body.trim().split(/\s+/u);
    const copiedScript = path.join(
      imageRoot,
      destination!,
      destination!.endsWith("/") ? path.basename(source!) : "",
    );
    fs.mkdirSync(path.dirname(copiedScript), { recursive: true });
    fs.copyFileSync(path.join(staged.buildContextPath, source!), copiedScript);
    const planEnv =
      phase === "agent-install"
        ? await withLegacyMessagingPlanEnvDirect(
            {
              ...env,
              NEMOCLAW_MESSAGING_CHANNELS_B64: encodeJson(["teams"]),
              NEMOCLAW_TEAMS_CONFIG_B64: encodeJson({
                appId: "test-app",
                tenantId: "test-tenant",
                allowedUsers: ["00000000-0000-0000-0000-000000000001"],
                webhookPort: "3978",
              }),
            },
            "hermes",
          )
        : { ...env, NEMOCLAW_MESSAGING_PLAN_B64: "" };
    const command = instructions
      .filter(({ keyword }) => keyword === "RUN")
      .map(({ body }) => body.replace(/\\\r?\n/gu, " "))
      .filter((body) =>
        /messaging-constraints[.]py|--phase (?:agent-install|managed-image-capability-union)\b/u.test(
          body,
        ),
      )
      .map((body) =>
        body
          .replaceAll("/usr/local", shellQuote(path.join(imageRoot, "usr/local")))
          .replaceAll("/opt/hermes/.venv", shellQuote(path.join(imageRoot, "opt/hermes/.venv")))
          .replaceAll(
            "/opt/nemoclaw-hermes-teams-wheels",
            shellQuote(path.join(imageRoot, "opt/nemoclaw-hermes-teams-wheels")),
          )
          .replaceAll("/src/", `${shellQuote(staged.buildContextPath)}/src/`),
      )
      .map((body) => `(\n${body}\n)`)
      .join(" &&\n");
    run("/bin/sh", ["-ec", command], {
      ...env,
      ...planEnv,
      NEMOCLAW_MANAGED_IMAGE_CAPABILITY_UNION: union,
    });
    const trace = fs.readFileSync(tracePath, "utf8").trim().split("\n");
    expect(trace).toHaveLength(3);
    expect(trace[0]).toContain(
      "--constraint /usr/local/share/nemoclaw/hermes-messaging-constraints.txt --",
    );
    expect(trace.slice(1)).toEqual(["httpx2==2.12.0", "httpcore2==2.12.0"]);
  });

  it("preserves and rejects a replaced or extended staged generation (#9203)", () => {
    const plan = createHermesPortableBuildContextPlan(ROOT, BUILD_SETTINGS);
    const staged = plan.materialize(contextInput());
    const foreign = path.join(staged.buildContextPath, "foreign.txt");
    fs.writeFileSync(foreign, "do not delete", { mode: 0o600 });

    expect(() => staged.assertCurrent()).toThrow("membership changed");
    expect(() => plan.retire(contextInput())).toThrow();
    expect(fs.readFileSync(foreign, "utf8")).toBe("do not delete");
  });

  it("reconciles a canonical authority hard-link crash without replacing context (#9203)", () => {
    const plan = createHermesPortableBuildContextPlan(ROOT, BUILD_SETTINGS);
    const staged = plan.materialize(contextInput());
    const authority = transactionArtifact("authority.");
    const next = path.join(
      path.dirname(authority),
      `.${path.basename(authority).replace(/\.json$/u, ".next")}`,
    );
    fs.linkSync(authority, next);

    const resumed = plan.materialize(contextInput());

    expect(resumed.buildContextPath).toBe(staged.buildContextPath);
    expect(fs.existsSync(next)).toBe(false);
    resumed.assertCurrent();
  });

  it("rebuilds only an exact same-transaction partial staged prefix (#9203)", () => {
    const plan = createHermesPortableBuildContextPlan(ROOT, BUILD_SETTINGS);
    const staged = plan.materialize(contextInput());
    fs.unlinkSync(transactionArtifact("authority."));
    const dockerfile = staged.dockerfilePath;
    const original = fs.readFileSync(dockerfile);
    fs.truncateSync(dockerfile, Math.max(1, Math.floor(original.byteLength / 2)));

    const resumed = plan.materialize(contextInput());

    expect(fs.readFileSync(resumed.dockerfilePath)).toEqual(original);
    resumed.assertCurrent();
  });

  it("resumes after a partial staged-file write before authority publication (#9203)", () => {
    const plan = createHermesPortableBuildContextPlan(ROOT, BUILD_SETTINGS);
    const originalWrite = fs.writeSync;
    let interrupted = false;
    const writeSpy = vi.spyOn(fs, "writeSync").mockImplementation(((
      descriptor: number,
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number,
    ) => {
      return !interrupted && length > 1
        ? (() => {
            interrupted = true;
            originalWrite(descriptor, buffer, offset, Math.floor(length / 2), position);
            throw new Error("simulated staged write exit");
          })()
        : originalWrite(descriptor, buffer, offset, length, position);
    }) as typeof fs.writeSync);
    expect(() => plan.materialize(contextInput())).toThrow("simulated staged write exit");
    writeSpy.mockRestore();

    const resumed = plan.materialize(contextInput());
    resumed.assertCurrent();
  });

  it("resumes retirement after the exact context was detached (#9203)", () => {
    const plan = createHermesPortableBuildContextPlan(ROOT, BUILD_SETTINGS);
    const staged = plan.materialize(contextInput());
    const retiring = path.join(
      path.dirname(staged.buildContextPath),
      path.basename(staged.buildContextPath).replace(/^context\./u, "retiring."),
    );
    fs.renameSync(staged.buildContextPath, retiring);

    expect(plan.retire(contextInput())).toBe(true);
    expect(fs.existsSync(staged.buildContextPath)).toBe(false);
    expect(fs.existsSync(retiring)).toBe(false);
  });

  it("resumes exact per-entry retirement after an interrupted unlink (#9203)", () => {
    const plan = createHermesPortableBuildContextPlan(ROOT, BUILD_SETTINGS);
    const staged = plan.materialize(contextInput());
    const originalUnlink = fs.unlinkSync;
    let interrupted = false;
    const unlinkSpy = vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
      return !interrupted && String(target).includes("retiring.")
        ? (() => {
            interrupted = true;
            originalUnlink(target);
            throw new Error("simulated retirement exit");
          })()
        : originalUnlink(target);
    });
    expect(() => plan.retire(contextInput())).toThrow("simulated retirement exit");
    unlinkSpy.mockRestore();

    expect(plan.retire(contextInput())).toBe(true);
    expect(fs.existsSync(staged.buildContextPath)).toBe(false);
  });

  it("preserves a staged symlink replacement during validation and retirement (#9203)", () => {
    const plan = createHermesPortableBuildContextPlan(ROOT, BUILD_SETTINGS);
    const staged = plan.materialize(contextInput());
    const target = staged.dockerfilePath;
    const foreign = path.join(stateDir, "foreign-Dockerfile");
    fs.writeFileSync(foreign, "do not delete\n", { mode: 0o600 });
    fs.unlinkSync(target);
    fs.symlinkSync(foreign, target);

    expect(() => staged.assertCurrent()).toThrow();
    expect(() => plan.retire(contextInput())).toThrow();
    expect(fs.readFileSync(foreign, "utf8")).toBe("do not delete\n");
  });

  it("captures the exact allowlist from an ordinary primary Git clone (#9203)", () => {
    const source = primaryCloneFixture();

    const plan = createHermesPortableBuildContextPlan(source, BUILD_SETTINGS);

    expect(plan.authority.sourceRevision).toBe("b".repeat(40));
    expect(plan.authority.contextManifestSha256).toMatch(/^[a-f0-9]{64}$/u);
  });

  it("accepts a private installer checkout created under umask 077 (#9203)", () => {
    const source = primaryCloneFixture(true);

    const plan = createHermesPortableBuildContextPlan(source, BUILD_SETTINGS);

    expect(plan.authority.sourceRevision).toBe("b".repeat(40));
    expect(plan.authority.contextManifestSha256).toMatch(/^[a-f0-9]{64}$/u);
  });

  it.each([
    {
      relativePath: ".git",
      mode: 0o775,
      modeLabel: "0775",
      error: "Git directory authority is unsafe",
    },
    {
      relativePath: ".git/HEAD",
      mode: 0o664,
      modeLabel: "0664",
      error: "source revision evidence is unsafe",
    },
  ])(
    "rejects group-writable Git authority at $relativePath with mode $modeLabel (#9203)",
    ({ relativePath, mode, error }) => {
      const source = primaryCloneFixture();
      fs.chmodSync(path.join(source, relativePath), mode);

      expect(() => createHermesPortableBuildContextPlan(source, BUILD_SETTINGS)).toThrow(error);
    },
  );

  it.each([
    { access: "group", mode: 0o620 },
    { access: "other", mode: 0o602 },
  ])("rejects $access-write access on a source file (#9203)", ({ mode }) => {
    const source = primaryCloneFixture();
    fs.chmodSync(path.join(source, "agents/hermes/Dockerfile"), mode);

    expect(() => createHermesPortableBuildContextPlan(source, BUILD_SETTINGS)).toThrow(
      "source file authority is unsafe: agents/hermes/Dockerfile",
    );
  });

  it("rejects lowercase Dockerfile copy opcodes before reservation (#9203)", () => {
    const source = primaryCloneFixture();
    const dockerfile = path.join(source, "agents/hermes/Dockerfile");
    fs.writeFileSync(dockerfile, fs.readFileSync(dockerfile, "utf8").replace(/^COPY /mu, "copy "), {
      mode: 0o644,
    });

    expect(() => createHermesPortableBuildContextPlan(source, BUILD_SETTINGS)).toThrow(
      "noncanonical COPY or ADD opcode",
    );
  });

  it("rejects BuildKit-only local COPY options before reservation (#10007)", () => {
    const source = primaryCloneFixture();
    const dockerfile = path.join(source, "agents/hermes/Dockerfile");
    const reservationRoot = path.join(stateDir, "hermes-portable-build-context");
    fs.writeFileSync(
      dockerfile,
      fs
        .readFileSync(dockerfile, "utf8")
        .replace(
          "COPY scripts/lib/corporate-ca-runtime.sh",
          "COPY --chmod=0444 scripts/lib/corporate-ca-runtime.sh",
        ),
      { mode: 0o644 },
    );
    const reservationExistedBefore = fs.existsSync(reservationRoot);

    expect(() => createHermesPortableBuildContextPlan(source, BUILD_SETTINGS)).toThrow(
      "non-Portable local COPY option",
    );
    expect(fs.existsSync(reservationRoot)).toBe(reservationExistedBefore);
  });

  it("rejects BuildKit-only remote ADD options before reservation (#10007)", () => {
    const source = primaryCloneFixture();
    const dockerfile = path.join(source, "agents/hermes/Dockerfile");
    const reservationRoot = path.join(stateDir, "hermes-portable-build-context");
    fs.writeFileSync(
      dockerfile,
      fs
        .readFileSync(dockerfile, "utf8")
        .replace("ADD --checksum=sha256:", "ADD --chmod=0444 --checksum=sha256:"),
      { mode: 0o644 },
    );
    const reservationExistedBefore = fs.existsSync(reservationRoot);

    expect(() => createHermesPortableBuildContextPlan(source, BUILD_SETTINGS)).toThrow(
      "unsupported local or unpinned ADD instruction",
    );
    expect(fs.existsSync(reservationRoot)).toBe(reservationExistedBefore);
  });

  it.each([
    ["unreviewed tar release", "tar-8.1.0.tgz", "tar-8.1.1.tgz"],
    ["foreign tar registry", "https://registry.npmjs.org/tar/", "https://unreviewed.example/tar/"],
    [
      "wrong tar digest",
      "025f45c1ad5cffea5a1a45a95d04212848d57f6e1b7ff49440238acb1f77d7ba",
      "0".repeat(64),
    ],
    ["unreviewed release", "switchyard-plugin-0.3.0", "switchyard-plugin-0.3.1"],
    ["foreign repository", "NVIDIA/NeMo-Relay-Plugins", "foreign/plugins"],
    [
      "wrong amd64 digest",
      "d0306ee11bf44e1845f24f4fb56e4e11986ef6ac751f3abf303aef9fe1e798d2",
      "0".repeat(64),
    ],
    [
      "wrong arm64 digest",
      "267c4fa1b0ea07a9fdff019f4791e5042f4f68093ae27a7afb7541d323b2f720",
      "0".repeat(64),
    ],
  ])(
    "rejects a pinned remote archive with %s before context publication",
    (_name, original, replacement) => {
      const source = primaryCloneFixture();
      const dockerfile = path.join(source, "agents/hermes/Dockerfile");
      fs.writeFileSync(
        dockerfile,
        fs.readFileSync(dockerfile, "utf8").replaceAll(original, replacement),
      );
      expect(() => createHermesPortableBuildContextPlan(source, BUILD_SETTINGS)).toThrow(
        "unsupported local or unpinned ADD instruction",
      );
      expect(fs.existsSync(path.join(stateDir, "hermes-portable-build-context"))).toBe(false);
    },
  );

  it("rejects a remote npm archive that disagrees with the reviewed identity", () => {
    const source = primaryCloneFixture();
    const configPath = path.join(source, "ci/reviewed-npm-audit.json");
    const identity = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    identity.npmArchiveSha256 = "0".repeat(64);
    fs.writeFileSync(configPath, `${JSON.stringify(identity, null, 2)}\n`, { mode: 0o644 });

    expect(() => createHermesPortableBuildContextPlan(source, BUILD_SETTINGS)).toThrow(
      "unsupported local or unpinned ADD instruction",
    );
  });

  it.each([
    { instruction: "RUN", option: "--network=none", continued: false, commented: false },
    {
      instruction: "RUN",
      option: "--mount=type=cache,target=/tmp/cache",
      continued: false,
      commented: false,
    },
    { instruction: "run", option: "--network=none", continued: false, commented: false },
    { instruction: "RUN", option: "--network=none", continued: true, commented: false },
    {
      instruction: "RUN",
      option: "--mount=type=cache,target=/tmp/cache",
      continued: true,
      commented: true,
    },
    {
      instruction: "RUN",
      option: "--network=none",
      continued: true,
      commented: true,
    },
  ])(
    "rejects BuildKit-only $instruction option $option before reservation (#10007)",
    ({ instruction, option, continued, commented }) => {
      const source = primaryCloneFixture();
      const dockerfile = path.join(source, "agents/hermes/Dockerfile");
      const reservationRoot = path.join(stateDir, "hermes-portable-build-context");
      const replacement = continued
        ? `${instruction} \\\n${commented ? "    # ignored continuation comment\n" : ""}    ${option} mkdir -p /sandbox/.nemoclaw`
        : `${instruction} ${option} mkdir -p /sandbox/.nemoclaw`;
      fs.writeFileSync(
        dockerfile,
        fs.readFileSync(dockerfile, "utf8").replace("RUN mkdir -p /sandbox/.nemoclaw", replacement),
        { mode: 0o644 },
      );
      const reservationExistedBefore = fs.existsSync(reservationRoot);

      expect(() => createHermesPortableBuildContextPlan(source, BUILD_SETTINGS)).toThrow(
        "non-Portable RUN option",
      );
      expect(fs.existsSync(reservationRoot)).toBe(reservationExistedBefore);
    },
  );

  it("rejects a non-backslash Dockerfile escape directive before reservation (#10007)", () => {
    const source = primaryCloneFixture();
    const dockerfile = path.join(source, "agents/hermes/Dockerfile");
    const reservationRoot = path.join(stateDir, "hermes-portable-build-context");
    const bytes = fs
      .readFileSync(dockerfile, "utf8")
      .replace(
        "RUN mkdir -p /sandbox/.nemoclaw",
        "RUN `\n    --mount=type=cache,target=/tmp/cache mkdir -p /sandbox/.nemoclaw",
      );
    fs.writeFileSync(dockerfile, `# escape=\`\n${bytes}`, { mode: 0o644 });
    const reservationExistedBefore = fs.existsSync(reservationRoot);

    expect(() => createHermesPortableBuildContextPlan(source, BUILD_SETTINGS)).toThrow(
      "unsupported escape directive",
    );
    expect(fs.existsSync(reservationRoot)).toBe(reservationExistedBefore);
  });

  it("treats a later escape-shaped Dockerfile comment as an ordinary comment (#10007)", () => {
    const source = primaryCloneFixture();
    const dockerfile = path.join(source, "agents/hermes/Dockerfile");
    fs.appendFileSync(dockerfile, "\n# escape=`\n");

    expect(() => createHermesPortableBuildContextPlan(source, BUILD_SETTINGS)).not.toThrow();
  });

  it("rejects source symlinks, hardlinks, and unreviewed secret paths (#9203)", () => {
    const source = primaryCloneFixture();
    const script = path.join(source, "agents/hermes/start.sh");
    const original = fs.readFileSync(script);
    fs.unlinkSync(script);
    fs.symlinkSync(path.join(source, "agents/hermes/Dockerfile"), script);
    expect(() => createHermesPortableBuildContextPlan(source, BUILD_SETTINGS)).toThrow(
      "symlink or special entry",
    );

    fs.unlinkSync(script);
    fs.writeFileSync(script, original, { mode: 0o755 });
    const link = path.join(stateDir, "start-link.sh");
    fs.linkSync(script, link);
    expect(() => createHermesPortableBuildContextPlan(source, BUILD_SETTINGS)).toThrow();
    fs.unlinkSync(link);

    const secret = path.join(source, "nemoclaw-blueprint/secrets/token.json");
    fs.mkdirSync(path.dirname(secret), { recursive: true, mode: 0o755 });
    fs.writeFileSync(secret, "do not stage\n", { mode: 0o600 });
    expect(() => createHermesPortableBuildContextPlan(source, BUILD_SETTINGS)).toThrow();
  });
});

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { transformSync } from "esbuild";
import { expect, vi } from "vitest";
import { observeRestart, RESTART_UNKNOWN } from "../../../agents/hermes/dashboard-restart-observer";

const root = path.resolve(import.meta.dirname, "../../..");
const payload = path.join(root, "agents/hermes");
const artifact = fs.readFileSync(path.join(payload, "dashboard-restart-observer.bundle"), "utf8");
const compiled = vm.runInNewContext(`${artifact}; nemoclawRestartObserver`, {
  AbortController,
  Date: { now: () => Date.now() },
  setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
}) as { observeRestart: typeof observeRestart; RESTART_UNKNOWN: string };

const running = { running: true, exit_code: null };
const done = { running: false, exit_code: 0 };
const pending = () => new Promise<never>(() => {});

function callbacks() {
  return {
    getActionStatus: vi.fn().mockResolvedValue(done),
    getStatus: vi.fn().mockResolvedValue({ gateway_shared_with: ["default", "other"] }),
    onStatus: vi.fn(),
    onComplete: vi.fn(),
    onUnknown: vi.fn(),
  };
}

// Native asset qualification is offline and opt-in, like the other pinned-image contracts.
// Supply a retained directory with SystemActions.tsx, api.ts, and the complete web_dist.
const fixture = process.env.NEMOCLAW_HERMES_WEB_FIXTURE_ROOT;
const temporary: string[] = [];
export function cleanupNativeFixtures() {
  for (const directory of temporary.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
}

function nativeFixture(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hermes-web-"));
  temporary.push(directory);
  fs.mkdirSync(path.join(directory, "web/src/contexts"), { recursive: true });
  fs.mkdirSync(path.join(directory, "web/src/lib"), { recursive: true });
  fs.mkdirSync(path.join(directory, "hermes_cli"));
  fs.copyFileSync(
    path.join(fixture!, "SystemActions.tsx"),
    path.join(directory, "web/src/contexts/SystemActions.tsx"),
  );
  fs.copyFileSync(path.join(fixture!, "api.ts"), path.join(directory, "web/src/lib/api.ts"));
  fs.cpSync(path.join(fixture!, "web_dist"), path.join(directory, "hermes_cli/web_dist"), {
    recursive: true,
  });
  return directory;
}

function patch(directory: string) {
  return spawnSync(
    "python3",
    ["-B", path.join(payload, "patch-dashboard-action-polling.py"), directory],
    { encoding: "utf8", timeout: 10_000 },
  );
}

function imageStep(directory: string, tamper = false) {
  const buildPayload = path.join(directory, "build-payload");
  fs.mkdirSync(buildPayload);
  for (const name of [
    "patch-dashboard-action-polling.py",
    "dashboard-restart-observer.ts",
    "dashboard-restart-observer.bundle",
  ]) {
    fs.copyFileSync(path.join(payload, name), path.join(buildPayload, name));
  }
  if (tamper)
    fs.appendFileSync(path.join(buildPayload, "dashboard-restart-observer.bundle"), "// tampered");
  const dockerfile = fs.readFileSync(path.join(payload, "Dockerfile"), "utf8");
  const section = dockerfile.slice(
    dockerfile.indexOf("# Patch inherited dashboard assets"),
    dockerfile.indexOf("WORKDIR /sandbox\n# Native first-touch"),
  );
  const env = Object.fromEntries(
    [...section.matchAll(/^ARG (\w+)=([a-f0-9]{64})$/gm)].map((match) => [match[1], match[2]]),
  );
  expect(Object.keys(env)).toHaveLength(3);
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const command = section
    .slice(section.indexOf("RUN ") + 4)
    .replace(
      "/usr/bin/python3 -I /opt/nemoclaw-hermes-config/patch-dashboard-action-polling.py",
      `python3 -I ${quote(path.join(buildPayload, "patch-dashboard-action-polling.py"))} ${quote(directory)}`,
    )
    .replaceAll("/opt/nemoclaw-hermes-config/", `${quote(buildPayload)}/`);
  return spawnSync("/bin/sh", ["-c", command], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 10_000,
  });
}

function readEntry(directory: string): string {
  const assets = path.join(directory, "hermes_cli/web_dist/assets");
  const file = fs.readdirSync(assets).find((name) => name.endsWith("index-CnW5Ca1G.js"));
  return fs.readFileSync(path.join(assets, file!), "utf8");
}

function apiHarness(directory: string, variant: "source" | "bundle") {
  const stored = new Map<string, string>();
  const storage = {
    getItem: vi.fn((key: string) => stored.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => stored.set(key, value)),
    removeItem: vi.fn((key: string) => stored.delete(key)),
  };
  const location = {
    pathname: "/hermes/sessions/one",
    search: "?view=chat",
    assign: vi.fn(),
    reload: vi.fn(),
  };
  const window = {
    __HERMES_BASE_PATH__: "/hermes",
    __HERMES_SESSION_TOKEN__: "fixture-token",
    __HERMES_AUTH_REQUIRED__: false,
    location,
    sessionStorage: storage,
  };
  const fetch = vi.fn();
  const context = vm.createContext({
    window,
    sessionStorage: storage,
    fetch,
    Headers,
    TextDecoder,
    URLSearchParams,
    require(name: string) {
      if (name === "@/lib/dashboard-auth-reload")
        return {
          attemptDashboardTokenReloadOnce() {
            if (storage.getItem("hermes.tokenReloadAttempted") === "1") return false;
            storage.setItem("hermes.tokenReloadAttempted", "1");
            location.reload();
            return true;
          },
          clearDashboardTokenReloadAttempt: () => storage.removeItem("hermes.tokenReloadAttempted"),
        };
      return {};
    },
  });
  const assets = path.join(directory, "hermes_cli/web_dist/assets");
  const source =
    variant === "source"
      ? fs.readFileSync(path.join(directory, "web/src/lib/api.ts"), "utf8")
      : fs.readFileSync(
          path.join(
            assets,
            fs.readdirSync(assets).find((name) => name.endsWith("api-CCLpdCSW.js"))!,
          ),
          "utf8",
        );
  const js = transformSync(source, {
    loader: variant === "source" ? "ts" : "js",
    format: "cjs",
  }).code;
  vm.runInContext(`var module = {exports:{}}; ${js}; globalThis.native = module.exports`, context);
  const exported = context.native;
  return {
    api: (variant === "source" ? exported.api : exported.n) as {
      getActionStatus: (
        name: string,
        lines?: number,
        signal?: AbortSignal,
        onAuthNavigation?: () => void,
      ) => Promise<typeof done>;
      getStatus: (signal?: AbortSignal) => Promise<unknown>;
    },
    fetchJSON: (variant === "source" ? exported.fetchJSON : exported.o) as (
      url: string,
      init?: RequestInit,
      options?: { allowUnauthorized?: boolean; onAuthNavigation?: () => void },
    ) => Promise<unknown>,
    setProfile: (variant === "source" ? exported.setManagementProfile : exported.s) as (
      profile: string,
    ) => void,
    fetch,
    window,
    storage,
    location,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function response(status: number, body: unknown) {
  return {
    status,
    ok: status >= 200 && status < 300,
    statusText: "fixture error",
    json: vi.fn().mockResolvedValue(body),
    clone: () => ({ json: vi.fn().mockResolvedValue(body) }),
    text: vi.fn().mockResolvedValue("fixture error"),
  };
}

function providerHarness(
  directory: string,
  variant: "source" | "bundle",
  api: ReturnType<typeof callbacks> & {
    restartGateway: ReturnType<typeof vi.fn>;
    updateHermes: ReturnType<typeof vi.fn>;
  },
) {
  const states: unknown[] = [];
  const refs: { current: unknown }[] = [];
  const effects: { deps: unknown[]; cleanup?: () => void }[] = [];
  let stateIndex = 0;
  let effectIndex = 0;
  let refIndex = 0;
  let queued: (() => void)[] = [];
  const hooks = {
    useRef(initial: unknown) {
      return (refs[refIndex++] ??= { current: initial });
    },
    useState(initial: unknown) {
      const index = stateIndex++;
      if (!(index in states)) states[index] = initial;
      return [
        states[index],
        (value: unknown) => {
          states[index] = typeof value === "function" ? value(states[index]) : value;
        },
      ];
    },
    useCallback: (fn: unknown) => fn,
    useEffect(fn: () => (() => void) | undefined, deps: unknown[]) {
      const index = effectIndex++;
      const old = effects[index];
      if (!old || deps.some((value, i) => !Object.is(old.deps[i], value)))
        queued.push(() => {
          old?.cleanup?.();
          effects[index] = { deps, cleanup: fn() };
        });
    },
  };
  let t = { status: { actionFinished: "Finished", actionFailed: "Failed" } };
  const jsx = (_tag: unknown, props: Record<string, unknown>) => props;
  const shared = (metadata: { gateway_shared_with?: string[] } | null) =>
    metadata?.gateway_shared_with ?? null;
  const sharedMessage = (count: number) => `Shared ${count}`;
  const context = vm.createContext({
    AbortController,
    setTimeout,
    clearTimeout,
    Date,
    Z: hooks,
    Y: () => ({ t }),
    X: api,
    _t: shared,
    yt: sharedMessage,
    gn: { restart: "gateway-restart", update: "hermes-update" },
    ot: { Provider: "provider" },
    $: { jsx, jsxs: jsx },
    ge: "toast",
    nemoclawRestartObserver: compiled,
    exports: {},
    require(name: string) {
      if (name === "react") return hooks;
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
      if (name === "@/lib/api") return { api };
      if (name === "@/i18n") return { useI18n: () => ({ t }) };
      if (name === "@/lib/nemoclaw-restart-observer") return { observeRestart, RESTART_UNKNOWN };
      if (name === "@/lib/shared-gateway")
        return { sharedGatewayProfiles: shared, sharedGatewayRestartedMessage: sharedMessage };
      if (name === "./system-actions-context")
        return { SystemActionsContext: { Provider: "provider" } };
      return { Toast: "toast" };
    },
  });
  if (variant === "bundle") {
    const entry = readEntry(directory);
    const start = entry.indexOf("function _n({children:e})");
    const end = entry.indexOf("je(),(0,Pe.createRoot)", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    vm.runInContext(`${entry.slice(start, end)}; globalThis.provider = _n`, context);
  } else {
    const source = fs.readFileSync(
      path.join(directory, "web/src/contexts/SystemActions.tsx"),
      "utf8",
    );
    const js = transformSync(source, { loader: "tsx", format: "cjs", jsx: "automatic" }).code;
    vm.runInContext(
      `var module = {exports:{}}; ${js}; globalThis.provider = module.exports.SystemActionsProvider`,
      context,
    );
  }
  function render() {
    stateIndex = effectIndex = refIndex = 0;
    queued = [];
    const result = vm.runInContext("provider({children:null})", context) as {
      value: {
        runAction: (action: string) => Promise<void>;
        dismissLog: () => void;
        isBusy: boolean;
      };
    };
    for (const effect of queued) effect();
    return result.value;
  }
  return {
    render,
    states,
    setMessages: (messages: Partial<typeof t.status>) => {
      t = { status: { ...t.status, ...messages } };
    },
    cleanup: () => effects.forEach((effect) => effect.cleanup?.()),
  };
}

export {
  root,
  payload,
  artifact,
  compiled,
  running,
  done,
  pending,
  callbacks,
  fixture,
  nativeFixture,
  patch,
  imageStep,
  readEntry,
  apiHarness,
  deferred,
  response,
  providerHarness,
};

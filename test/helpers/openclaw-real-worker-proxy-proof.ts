// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildConfig } from "../../scripts/generate-openclaw-config.mts";
import { baseOpenClawGenerationEnv } from "./openclaw-env-fixture";

interface ProofOptions {
  dist: string;
  nativeNetwork?: boolean;
  archivedWorkerDirectory?: string;
  nodeExecutable: string;
  timeoutMs: number;
  tmp: string;
}

export function runRealOpenClawWorkerProxyProof(options: ProofOptions): void {
  runWorkerProxyProof(options, false);
  if (options.archivedWorkerDirectory) runWorkerProxyProof(options, true);
}

function runWorkerProxyProof(options: ProofOptions, splitGraph: boolean): void {
  const directory = options.archivedWorkerDirectory ?? path.join(options.dist, "worker");
  const worker = path.join(
    directory,
    options.archivedWorkerDirectory
      ? splitGraph
        ? "worker-chunk-D7mbn7lZ.mjs"
        : "sqlite-store.worker.mjs"
      : "worker.mjs",
  );
  const source = fs.readFileSync(worker, "utf8");
  const guardFile = splitGraph ? path.join(directory, "worker-chunk-CMCl78Z0.mjs") : worker;
  const guardSource = splitGraph ? fs.readFileSync(guardFile, "utf8") : source;
  const guardParameter = splitGraph ? "e" : "Ot";
  const guardEntry = `async function fetchWithSsrFGuard(${guardParameter}){`;
  if (guardSource.split(guardEntry).length !== 2) {
    throw new Error("Expected one real worker guarded-fetch entry");
  }
  const proofModule = path.join(path.dirname(worker), `.nemoclaw-proxy-proof-${randomUUID()}.mjs`);
  const proofScript = path.join(options.tmp, "worker-proxy-proof.mjs");
  const stateDir = path.join(options.tmp, "worker-proxy-state");
  fs.mkdirSync(stateDir);
  const generatedConfig = buildConfig({
    ...baseOpenClawGenerationEnv(),
    HOME: stateDir,
    BRAVE_API_KEY: "",
    TAVILY_API_KEY: "",
    NEMOCLAW_WEB_SEARCH_ENABLED: "0",
    NEMOCLAW_WEB_SEARCH_PROVIDER: "none",
  });
  try {
    // Observe guard inputs without replacing the guard or its callers. Export
    // the real tool from a temporary worker copy; prewarm skips the CLI loop.
    const observedSource = guardSource.replace(
      guardEntry,
      `${guardEntry}globalThis.__nemoclawWorkerGuardObservations.push({url:${guardParameter}.url,mode:${guardParameter}.mode,policy:structuredClone(${guardParameter}.policy)});`,
    );
    if (splitGraph) {
      if (
        !source.includes("function createWebFetchTool(e){") ||
        !source.includes("Ok=e((()=>{te()")
      ) {
        throw new Error("Unreviewed archived web-fetch module initialization");
      }
      // The tool and its lazy web guard import this exact staged guard module.
      // Append exports and observations only; do not replace native guard logic.
      fs.writeFileSync(guardFile, `${observedSource}\nexport { assertExplicitProxyAllowed };\n`);
      fs.writeFileSync(
        proofModule,
        `${source}\nOk(); export { createWebFetchTool };\nexport { assertExplicitProxyAllowed } from "./${path.basename(guardFile)}";\n`,
      );
    } else {
      fs.writeFileSync(
        proofModule,
        `${observedSource}\ninit_web_fetch(); export {createWebFetchTool, assertExplicitProxyAllowed};\n`,
      );
    }
    fs.writeFileSync(
      proofScript,
      `import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { createServer } from "node:http";
process.argv = [process.argv[0], process.argv[1], "--internal-worker-prewarm"];
globalThis.__nemoclawWorkerGuardObservations = [];
let requests = [];
let fixtureOrigin;
const fetchTransport = globalThis.fetch;
const networkFetch = async (url, init) => {
  requests.push({ url, dispatcher: Boolean(init.dispatcher) });
  if (fixtureOrigin) {
    // Only the final transport is redirected. Native tool construction,
    // hostname policy, proxy selection and response parsing remain in use.
    return fetchTransport(fixtureOrigin + new URL(url).pathname, {
      method: init.method,
      headers: init.headers,
      signal: init.signal,
    });
  }
  return new Response("real worker proxy proof", {
    status: 200, headers: { "content-type": "text/plain" },
  });
};
// The worker recognizes this as a network stub. Its real hostname checks,
// mode selection, dispatcher construction, and response handling still run.
networkFetch.mock = {};
globalThis.fetch = networkFetch;
${splitGraph ? `await import(pathToFileURL(${JSON.stringify(path.join(directory, "worker.mjs"))}));` : ""}
const { createWebFetchTool, assertExplicitProxyAllowed } = await import(pathToFileURL(${JSON.stringify(proofModule)}));
const nativeNetwork = ${Boolean(options.nativeNetwork)};
const cases = nativeNetwork ? [
  { id: "native-host", sandbox: true, proxy: false, host: "host.openshell.internal", allowed: true },
  { id: "native-explicit-host", sandbox: true, proxy: false, host: "host.openshell.internal", allowHost: true, allowed: true },
  { id: "native-public-mapping", sandbox: true, proxy: false, host: "public.example", allowed: true },
  { id: "native-private-literal", sandbox: true, proxy: false, host: "127.0.0.1", allowed: false },
  { id: "native-metadata-literal", sandbox: true, proxy: false, host: "169.254.169.254", allowed: false },
  { id: "native-host-allowlist", sandbox: true, proxy: false, host: "host.openshell.internal", hostnameAllowlist: ["other.example"], allowed: false },
  { id: "outside-host", sandbox: false, proxy: false, host: "host.openshell.internal", allowed: false },
  { id: "outside-mapped-public", sandbox: false, proxy: false, host: "public.example", allowed: false },
] : [
  { id: "sandbox-host", sandbox: true, proxy: true, host: "host.openshell.internal", allowed: false },
  { id: "sandbox-explicit-host", sandbox: true, proxy: true, host: "host.openshell.internal", allowHost: true, allowed: true },
  { id: "sandbox-public", sandbox: true, proxy: true, host: "public.example", allowed: true },
  { id: "sandbox-private", sandbox: true, proxy: true, host: "127.0.0.1", allowed: false },
  { id: "sandbox-strict-host", sandbox: true, proxy: false, host: "host.openshell.internal", allowed: false },
  { id: "sandbox-strict-public", sandbox: true, proxy: false, host: "public.example", allowed: true },
  { id: "outside-host", sandbox: false, proxy: true, host: "host.openshell.internal", allowed: false },
];
for (const scenario of cases) {
  if (scenario.sandbox) process.env.OPENSHELL_SANDBOX = "1";
  else delete process.env.OPENSHELL_SANDBOX;
  requests = [];
  globalThis.__nemoclawWorkerGuardObservations = [];
  const allowedHostnames = scenario.allowHost
    ? ["keep.example", "host.openshell.internal"] : ["keep.example"];
  const policy = nativeNetwork ? { allowedHostnames, ...(scenario.hostnameAllowlist ? { hostnameAllowlist: scenario.hostnameAllowlist } : {}) } : { allowedHostnames, allowRfc2544BenchmarkRange: true };
  const originalPolicy = structuredClone(policy);
  const url = "http://" + scenario.host + ":1234/" + scenario.id;
  const tool = createWebFetchTool({
    config: { tools: { web: { fetch: {
      enabled: true, useTrustedEnvProxy: scenario.proxy, cacheTtlMinutes: 0, ssrfPolicy: policy,
    } } } },
    lookupFn: async () => [{ address: nativeNetwork ? "198.18.0.2" : "93.184.216.34", family: 4 }],
  });
  const invocation = () => tool.execute(scenario.id, { url, extractMode: "text" });
  if (scenario.allowed) {
    const result = await invocation();
    assert.equal(result.details.status, 200, scenario.id);
    assert.equal(result.details.finalUrl, url, scenario.id);
    assert.ok(result.details.text.includes("real worker proxy proof"), scenario.id);
  } else {
    await assert.rejects(invocation, (error) => {
      assert.equal(error.name, "SsrFBlockedError", scenario.id + ": " + error.stack);
      return true;
    }, scenario.id);
  }
  assert.deepEqual(requests, scenario.allowed ? [{ url, dispatcher: true }] : [], scenario.id);
  assert.deepEqual(globalThis.__nemoclawWorkerGuardObservations, [{
    // The split module imports the patched strict-mode export, which selects
    // trusted proxy transport while retaining the caller's hostname policy.
    url, mode: nativeNetwork ? "strict" : ${splitGraph ? '"trusted_env_proxy"' : 'scenario.proxy ? "trusted_env_proxy" : "strict"'},
    policy: nativeNetwork && scenario.sandbox && scenario.host === "host.openshell.internal" ? { ...originalPolicy, allowedHostnames: [...allowedHostnames, "host.openshell.internal"] } : policy,
  }], scenario.id);
  assert.deepEqual(policy, originalPolicy, scenario.id);
}
if (nativeNetwork) {
  process.env.OPENSHELL_SANDBOX = "1";
  process.env.NEMOCLAW_PROXY_HOST = "attacker.example";
  for (const proxyUrl of ["http://10.200.0.1:3128", "http://127.0.0.1:3128", "http://169.254.169.254:3128"]) {
    await assert.rejects(() => assertExplicitProxyAllowed({ mode: "explicit-proxy", proxyUrl }));
  }
} else {

const config = ${JSON.stringify(generatedConfig)};
assert.equal(config.tools.web.fetch.enabled, true);
assert.equal(config.tools.web.fetch.useTrustedEnvProxy, true);
assert.equal(config.tools.web.search.enabled, false);
assert.equal(process.env.BRAVE_API_KEY, undefined);
assert.equal(process.env.TAVILY_API_KEY, undefined);
const received = [];
const server = createServer((request, response) => {
  received.push({ method: request.method, path: request.url, userAgent: request.headers["user-agent"] });
  const status = request.url === "/forbidden" ? 403 : request.url === "/throttled" ? 429 : 200;
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify({ marker: "NEMOCLAW_KEYLESS_FETCH_FIXTURE" }));
});
try {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  fixtureOrigin = "http://127.0.0.1:" + server.address().port;
  requests = [];
  process.env.OPENSHELL_SANDBOX = "1";
  const tool = createWebFetchTool({
    config,
    lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  const url = "https://public.example/success";
  const result = await tool.execute("keyless-fetch", { url, maxChars: 8000 });
  assert.equal(result.details.status, 200);
  assert.equal(result.details.url, url);
  assert.equal(result.details.finalUrl, url);
  assert.ok(result.details.text.includes("NEMOCLAW_KEYLESS_FETCH_FIXTURE"));
  for (const [route, status] of [["forbidden", 403], ["throttled", 429]]) {
    await assert.rejects(
      tool.execute(route, { url: "https://public.example/" + route, maxChars: 8000 }),
      (error) => {
        assert.ok(error instanceof Error);
        assert.ok(error.message.startsWith("Web fetch failed (" + status + "):"));
        return true;
      },
    );
  }
  assert.deepEqual(received.map(({ method, path }) => ({ method, path })), [
    { method: "GET", path: "/success" },
    { method: "GET", path: "/forbidden" },
    { method: "GET", path: "/throttled" },
  ]);
  assert.ok(received.every(({ userAgent }) => typeof userAgent === "string" && userAgent.length > 0));
  assert.deepEqual(requests, ["success", "forbidden", "throttled"].map((route) => ({
    url: "https://public.example/" + route,
    dispatcher: true,
  })));
} finally {
  fixtureOrigin = undefined;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
// Supply root-file observations at the filesystem boundary. The real bundled
// guard, URL parser, ownership checks, and denial path remain in the call.
// CI runs without uid 0; these observations do not claim image ownership proof.
const getBuiltinModule = process.getBuiltinModule;
let trustedProxy = "http://10.200.0.1:3128\\n";
let fileUid = 0;
let closed = 0;
const proxyFs = {
  constants: getBuiltinModule("node:fs").constants,
  openSync(file, flags) {
    assert.equal(file, "/usr/local/share/nemoclaw/openclaw-proxy-url");
    assert.ok(flags & this.constants.O_NOFOLLOW);
    return 713;
  },
  fstatSync(fd) {
    assert.equal(fd, 713);
    return { isFile: () => true, uid: fileUid, gid: 0, mode: 0o100444, nlink: 1,
      size: Buffer.byteLength(trustedProxy), mtimeMs: 1, ctimeMs: 1 };
  },
  readSync(fd, bytes) {
    assert.equal(fd, 713);
    return Buffer.from(trustedProxy).copy(bytes);
  },
  closeSync(fd) { assert.equal(fd, 713); closed++; },
};
process.getBuiltinModule = (name) => name === "node:fs" ? proxyFs : getBuiltinModule(name);
process.env.OPENSHELL_SANDBOX = "1";
process.env.NEMOCLAW_PROXY_HOST = "attacker.example";
process.env.HTTP_PROXY = "http://attacker.example:3128";
try {
  const invoke = (proxyUrl) => assertExplicitProxyAllowed({ mode: "explicit-proxy", proxyUrl });
  await invoke("http://10.200.0.1:3128");
  for (const url of ["http://attacker.example:3128", "http://10.0.0.1:3128", "http://169.254.169.254:3128", "http://user:secret@10.200.0.1:3128", "http://10.200.0.1:3128/path"]) {
    await assert.rejects(invoke(url), /root-owned OpenShell proxy endpoint/);
  }
  trustedProxy = "http://custom.internal:3129\\n";
  await invoke("http://custom.internal:3129/");
  await assert.rejects(invoke("http://10.200.0.1:3128"), /root-owned OpenShell proxy endpoint/);
  fileUid = 1000;
  await assert.rejects(invoke("http://custom.internal:3129"), /root-owned OpenShell proxy endpoint/);
  assert.equal(closed, 9);
} finally {
  process.getBuiltinModule = getBuiltinModule;
}
console.log("real worker keyless web_fetch HTTP fixture: success, 403 and 429 passed");
}
console.log(nativeNetwork ? "real worker native web_fetch proof: 8 scenarios passed; 3 private-proxy denials passed" : "real worker web_fetch proxy proof: 7 scenarios passed; 9 explicit-proxy checks passed");
${options.archivedWorkerDirectory ? "process.exit(0);" : ""}
`,
    );
    const arguments_ = options.archivedWorkerDirectory
      ? [
          "--input-type=module",
          "-e",
          `
      import { Worker } from "node:worker_threads";
      const worker = new Worker(${JSON.stringify(proofScript)}, { execArgv: [] });
      worker.on("error", (error) => { console.error(error.stack); process.exitCode = 1; });
      worker.on("exit", (code) => { if (code !== 0) process.exitCode = code; });
    `,
        ]
      : [proofScript];
    const result = spawnSync(options.nodeExecutable, arguments_, {
      encoding: "utf8",
      timeout: options.timeoutMs,
      // This package proof needs no contributor credentials or ambient config.
      env: {
        PATH: process.env.PATH,
        TMPDIR: options.tmp,
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
        HTTP_PROXY: "http://127.0.0.1:9",
        HTTPS_PROXY: "http://127.0.0.1:9",
        NO_PROXY: "",
      },
    });
    if (result.status !== 0) {
      throw new Error(
        `Real worker proxy proof failed: ${result.stderr || result.stdout || result.error}`,
      );
    }
    if (
      !result.stdout.includes(
        options.nativeNetwork
          ? "real worker native web_fetch proof: 8 scenarios passed"
          : "real worker web_fetch proxy proof: 7 scenarios passed",
      )
    ) {
      throw new Error("Real worker proxy proof did not report completion");
    }
    if (
      !options.nativeNetwork &&
      !result.stdout.includes(
        "real worker keyless web_fetch HTTP fixture: success, 403 and 429 passed",
      )
    ) {
      throw new Error("Real worker keyless web-fetch fixture did not report completion");
    }
  } finally {
    if (splitGraph) fs.writeFileSync(guardFile, guardSource);
    fs.rmSync(proofModule, { force: true });
    fs.rmSync(proofScript, { force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
}

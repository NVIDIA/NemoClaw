// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Subprocess environment allowlist.
 *
 * Subprocesses spawned by the CLI or plugin must NOT inherit the full
 * parent process.env — that leaks secrets (NVIDIA_INFERENCE_API_KEY, GITHUB_TOKEN,
 * AWS_ACCESS_KEY_ID, etc.) to child processes where they can be read and
 * exfiltrated. Instead, only forward the categories below.
 *
 * Credentials needed by a subprocess are injected explicitly via the
 * `extra` parameter.
 *
 * See: #1874
 *
 * NOTE: src/lib/subprocess-env.ts is a mirror of this file for the CLI
 * project. Keep them in sync.
 */

// ── Allowed individual names ───────────────────────────────────

const SYSTEM = ["HOME", "USER", "LOGNAME", "SHELL", "PATH", "TERM", "HOSTNAME", "NODE_ENV"];

const TEMP = ["TMPDIR", "TMP", "TEMP"];

const LOCALE = ["LANG"]; // LC_* handled via prefix

const PROXY = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];

const TLS = [
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "GIT_SSL_CAINFO",
  "GIT_SSL_CAPATH",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
];

const TOOLCHAIN = [
  "DOCKER_HOST",
  "KUBECONFIG",
  "SSH_AUTH_SOCK",
  "RUST_LOG",
  "RUST_BACKTRACE",
  "WSL_INTEROP",
];

export const SUBPROCESS_ENV_ALLOWED_NAMES: readonly string[] = Object.freeze([
  ...SYSTEM,
  ...TEMP,
  ...LOCALE,
  ...PROXY,
  ...TLS,
  ...TOOLCHAIN,
]);
const ALLOWED_ENV_NAMES = new Set(SUBPROCESS_ENV_ALLOWED_NAMES);

// ── Allowed prefixes ───────────────────────────────────────────

export const SUBPROCESS_ENV_ALLOWED_PREFIXES: readonly string[] = Object.freeze([
  "LC_",
  "XDG_",
  "OPENSHELL_",
  "GRPC_",
]);

// ── Public API ─────────────────────────────────────────────────

export function isSubprocessEnvNameAllowed(name: string): boolean {
  return (
    ALLOWED_ENV_NAMES.has(name) ||
    SUBPROCESS_ENV_ALLOWED_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

/**
 * When any HTTP proxy is forwarded, augment NO_PROXY so the host proxy is
 * never asked to forward traffic destined for the host loopback, the
 * container-host aliases, or the OpenShell-managed inference hostname.
 *
 * Boundary: the helper covers host-side subprocesses (curl, Node.js http,
 * Python requests) and the env forwarded into `openshell sandbox create
 * -- env ...`. The latter is what determines whether OpenShell's L7 proxy
 * chains a hostname through the host HTTP_PROXY when the host has one set
 * (for example Privoxy at 127.0.0.1:8118 on macOS + Colima). Adding
 * `inference.local` here is the seed that keeps OpenShell-internal
 * inference traffic off the host proxy chain.
 *
 * The sandbox runtime's own NO_PROXY is set later by
 * `scripts/nemoclaw-start.sh` against the OpenShell L7 proxy address and
 * intentionally does not include `inference.local`, which is orthogonal
 * to this seed and unaffected by the augmentation.
 *
 * Removal condition: when OpenShell's host-side proxy chaining no longer
 * consults the caller's NO_PROXY for sandbox-create env decisions, this
 * augmentation can be dropped.
 */
export function withLocalNoProxy(env: Record<string, string>): void {
  const hasProxy = env.HTTP_PROXY || env.HTTPS_PROXY || env.http_proxy || env.https_proxy;
  if (!hasProxy) return;
  // Canonicalize the union of both spellings, then write both, so a consumer's
  // case precedence cannot discard exclusions configured through the other one.
  const parts = new Set([
    ...`${env.NO_PROXY ?? ""},${env.no_proxy ?? ""}`
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
    "localhost",
    "127.0.0.1",
    "host.docker.internal",
    "host.containers.internal",
    "::1",
    "0.0.0.0",
    "inference.local",
  ]);
  const noProxy = [...parts].join(",");
  env.NO_PROXY = noProxy;
  env.no_proxy = noProxy;
}

export function buildSubprocessEnvFrom(
  source: NodeJS.ProcessEnv,
  extra?: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (isSubprocessEnvNameAllowed(key)) {
      env[key] = value;
    }
  }
  if (extra) {
    Object.assign(env, extra);
  }
  withLocalNoProxy(env);
  return env;
}

/**
 * Build the environment for a Docker CLI command against one explicit
 * authority. The default authority keeps its context and config selection;
 * an explicit socket removes both so they cannot override `DOCKER_HOST`.
 */
export function buildDockerSubprocessEnv(
  source: NodeJS.ProcessEnv,
  dockerHost: string | undefined,
  extra?: Record<string, string>,
): Record<string, string> {
  const env = buildSubprocessEnvFrom(source, extra);
  delete env.DOCKER_HOST;
  delete env.DOCKER_CONFIG;
  delete env.DOCKER_CONTEXT;
  if (dockerHost === undefined) {
    const dockerConfig = extra?.DOCKER_CONFIG ?? source.DOCKER_CONFIG;
    const dockerContext = extra?.DOCKER_CONTEXT ?? source.DOCKER_CONTEXT;
    if (dockerConfig !== undefined) env.DOCKER_CONFIG = dockerConfig;
    if (dockerContext !== undefined) env.DOCKER_CONTEXT = dockerContext;
  } else {
    env.DOCKER_HOST = dockerHost;
  }
  return env;
}

export function buildSubprocessEnv(extra?: Record<string, string>): Record<string, string> {
  return buildSubprocessEnvFrom(process.env, extra);
}

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";
import { parse as parseToml } from "smol-toml";
import { runOnboardCommand } from "./command";
import { GatewayStateConflictError } from "./errors/gateway-state-conflict";
import { printOnboardResumeHint, resetOnboardResumeHintForTests } from "./resume-hint";
import {
  baseGatewayEnv,
  DOCKER_DRIVER_GATEWAY_JWT_TTL_SECS,
  jwtBundlePaths,
  mintOpenShellStyleSandboxJwt,
  parseTomlString,
  validateOpenShellStyleSandboxJwt,
  writeGatewayConfig,
  writeOpenShell0044PreAuthState,
} from "../../../test/support/openshell-gateway-config-helpers";
import {
  buildDockerDriverGatewayConfigToml,
  ensureDockerDriverGatewayJwtBundle,
  gatewayIdForStateDir,
  hasStateScopedSandboxNamespace,
  NEMOCLAW_EXTERNAL_COMPONENT_GATEWAY_IDENTITY_ENV,
  NEMOCLAW_OPENSHELL_SANDBOX_NAMESPACE_ENV,
  prepareDockerDriverGatewayConfigEnv,
} from "./docker-driver-gateway-config";
import { openRegularFileNoFollow } from "../adapters/fs/regular-file";
import {
  buildDockerDriverGatewayRuntimeMarker,
  hashDockerDriverGatewayEnv,
  writeDockerDriverGatewayRuntimeMarker,
} from "./docker-driver-gateway-runtime-marker";
import { prepareNativePodmanGatewayHostRuntime } from "./runtime-provider/podman-runtime-surfaces";

const SCOPED_NAMESPACE_PROOF_DRIVER = path.join(
  process.cwd(),
  "test/fixtures/gateway-scoped-namespace-proof-driver.cts",
);

function readRegularFileUtf8(target: string): string {
  const file = openRegularFileNoFollow(target);
  try {
    return file.readUtf8();
  } finally {
    file.close();
  }
}

function legacyGatewayIdForStateDir(stateDir: string): string {
  const leaf = path.basename(path.resolve(stateDir)).replace(/[^A-Za-z0-9_.-]/g, "-");
  return leaf ? `nemoclaw-${leaf}` : "nemoclaw";
}

function podmanGatewayRuntime(env: Record<string, string>) {
  return prepareNativePodmanGatewayHostRuntime({
    environment: { ...process.env, ...env },
    platform: "linux",
    socketPath: env.OPENSHELL_PODMAN_SOCKET,
  });
}

function withLegacyGuestCredentials(toml: string): string {
  const tlsDir = path.dirname(parseTomlString(toml, "guest_tls_ca"));
  return toml.replace(
    /^(guest_tls_ca = .+)$/m,
    [
      "$1",
      `guest_tls_cert = ${JSON.stringify(path.join(tlsDir, "client", "tls.crt"))}`,
      `guest_tls_key = ${JSON.stringify(path.join(tlsDir, "client", "tls.key"))}`,
    ].join("\n"),
  );
}

function schemaOneGatewayConfig(source: string, driver: "docker" | "podman"): string {
  const toml = withLegacyGuestCredentials(source);
  const guestTls = toml.match(/^guest_tls_.+$/gm) ?? [];
  const legacy =
    toml
      .replace(/^guest_tls_.+\n/gm, "")
      .replace("version = 2", "version = 1")
      .replace(/^(gateway_id = .+)$/m, "$1\nttl_secs = 0")
      .replace(/^allow_driver_config = true\n/m, "")
      .replace('compute_driver = "' + driver + '"', 'compute_drivers = ["' + driver + '"]')
      .replace(/^sandbox_label = /m, "sandbox_namespace = ")
      .replace(/^(client_ca_path = .+)$/m, "$1\nrequire_client_auth = true")
      .trimEnd() +
    "\n" +
    guestTls.join("\n") +
    "\n";
  return driver === "docker"
    ? legacy.replace(
        /^supervisor_image = /m,
        'network_name = "openshell-docker"\nsupervisor_image = ',
      )
    : legacy;
}

function writePreScopedGatewayConfig(
  stateDir: string,
  includeDefaultNamespace = false,
  driver: "docker" | "podman" = "docker",
): { configPath: string; env: Record<string, string>; gatewayId: string } {
  const env = baseGatewayEnv(stateDir);
  Object.assign(
    env,
    driver === "podman"
      ? {
          OPENSHELL_DRIVERS: "podman",
          OPENSHELL_PODMAN_SOCKET: path.join(stateDir, "podman.sock"),
        }
      : {},
  );
  const gatewayId = legacyGatewayIdForStateDir(stateDir);
  const jwtBundle = ensureDockerDriverGatewayJwtBundle(stateDir);
  const gatewayRuntime =
    driver === "podman"
      ? prepareNativePodmanGatewayHostRuntime({
          environment: { ...process.env, ...env },
          platform: "linux",
          socketPath: env.OPENSHELL_PODMAN_SOCKET,
        })
      : undefined;
  let toml = buildDockerDriverGatewayConfigToml(
    env,
    "/usr/bin/openshell-sandbox",
    jwtBundle,
    gatewayId,
    gatewayRuntime,
  );
  toml = schemaOneGatewayConfig(toml, driver).replace(
    /^sandbox_namespace = .*\n/m,
    includeDefaultNamespace ? 'sandbox_namespace = "default"\n' : "",
  );
  const configPath = path.join(stateDir, "openshell-gateway.toml");
  fs.writeFileSync(configPath, toml, { encoding: "utf-8", mode: 0o600 });
  fs.chmodSync(configPath, 0o600);
  return { configPath, env, gatewayId };
}

describe("docker-driver-gateway config TOML", () => {
  it.each(["docker", "podman"] as const)(
    "upgrades an existing %s config with a pinned sandbox image without changing its identity",
    (driver) => {
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-sandbox-image-"));
      try {
        const env: Record<string, string> = {
          ...baseGatewayEnv(stateDir),
          OPENSHELL_DRIVERS: driver,
          OPENSHELL_PODMAN_SOCKET: path.join(stateDir, "podman.sock"),
        };
        const gatewayRuntime = driver === "podman" ? podmanGatewayRuntime(env) : undefined;
        const prepare = () =>
          prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox", {
            gatewayRuntime,
          });
        prepare();
        const configPath = env.OPENSHELL_GATEWAY_CONFIG;
        const original = fs.readFileSync(configPath, "utf8");
        const bundle = jwtBundlePaths(stateDir);
        const signingKey = fs.readFileSync(bundle.signingKeyPath, "utf8");
        const image = "quay.io/ai-openshell/sandbox@sha256:" + "a".repeat(64);
        env.OPENSHELL_SANDBOX_RUNTIME_IMAGE = image;
        prepare();
        const updated = fs.readFileSync(configPath, "utf8");
        expect(parseToml(updated)).toMatchObject({
          openshell: { drivers: { [driver]: { sandbox_runtime_image: image } } },
        });
        expect(updated.replace(/^sandbox_runtime_image = .*\n/m, "")).toBe(original);
        prepare();
        expect(fs.readFileSync(configPath, "utf8")).toBe(updated);
        expect(fs.readFileSync(bundle.signingKeyPath, "utf8")).toBe(signingKey);
      } finally {
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    },
  );

  it.each([{}, { OPENSHELL_GATEWAY_CONFIG_DIR: "/unmanaged/gateway.d" }])(
    "disables implicit and inherited gateway drop-ins when preparing managed configuration (%j)",
    (extraEnv) => {
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-drop-ins-"));
      try {
        const env = baseGatewayEnv(stateDir);
        Object.assign(env, extraEnv);
        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox");
        expect(env.OPENSHELL_GATEWAY_CONFIG_DIR).toBe("");
        expect(fs.existsSync(env.OPENSHELL_GATEWAY_CONFIG)).toBe(true);
      } finally {
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    },
  );

  it.each(
    (["docker", "podman"] as const).flatMap((driver) =>
      ([1, 2] as const).flatMap((schema) =>
        ["guest_tls_ca", "guest_tls_cert", "guest_tls_key"].flatMap((field) =>
          (["altered", "missing"] as const).map((fault) => ({ driver, schema, field, fault })),
        ),
      ),
    ),
  )(
    "migrates schema $schema $driver credentials and rejects $fault $field",
    ({ driver, schema, field, fault }) => {
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-schema-one-"));
      try {
        const env: Record<string, string> = {
          ...baseGatewayEnv(stateDir),
          OPENSHELL_DRIVERS: driver,
          OPENSHELL_PODMAN_SOCKET: path.join(stateDir, "podman.sock"),
        };
        const gatewayRuntime = driver === "podman" ? podmanGatewayRuntime(env) : undefined;
        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox", {
          gatewayRuntime,
        });
        const configPath = env.OPENSHELL_GATEWAY_CONFIG;
        const before = fs.readFileSync(configPath, "utf-8");
        const bundle = jwtBundlePaths(stateDir);
        const keyBefore = fs.readFileSync(bundle.signingKeyPath, "utf-8");
        const clientDir = path.join(stateDir, "tls", "client");
        fs.mkdirSync(clientDir, { recursive: true, mode: 0o700 });
        const clientCert = path.join(clientDir, "tls.crt");
        const clientKey = path.join(clientDir, "tls.key");
        fs.writeFileSync(clientCert, "retained-user-certificate", { mode: 0o600 });
        fs.writeFileSync(clientKey, "retained-user-key", { mode: 0o600 });
        const parsed = parseToml(before) as {
          openshell: {
            gateway: Record<string, unknown>;
            drivers: Record<string, Record<string, unknown>>;
          };
        };
        expect(parsed.openshell.gateway).toMatchObject({
          guest_tls_ca: path.join(stateDir, "tls", "ca.crt"),
          mtls_auth: { enabled: true },
          auth: { allow_unauthenticated_users: false },
        });
        expect(parsed.openshell.gateway).not.toHaveProperty("guest_tls_cert");
        expect(parsed.openshell.gateway).not.toHaveProperty("guest_tls_key");
        expect(parsed.openshell.drivers[driver]).not.toHaveProperty("guest_tls_ca");
        expect(parsed.openshell.drivers[driver]).not.toHaveProperty("guest_tls_cert");
        expect(parsed.openshell.drivers[driver]).not.toHaveProperty("guest_tls_key");
        const legacy =
          schema === 1
            ? schemaOneGatewayConfig(before, driver)
            : withLegacyGuestCredentials(before);
        fs.writeFileSync(configPath, legacy, { mode: 0o600 });
        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox", {
          gatewayRuntime,
        });
        expect(fs.readFileSync(configPath, "utf-8")).toBe(before);
        expect(fs.readFileSync(bundle.signingKeyPath, "utf-8")).toBe(keyBefore);
        expect(env[NEMOCLAW_OPENSHELL_SANDBOX_NAMESPACE_ENV]).toBe(
          driver === "docker" ? gatewayIdForStateDir(stateDir) : undefined,
        );
        const replacement = fault === "altered" ? field + ' = "/unowned.pem"\n' : "";
        const invalid = legacy.replace(new RegExp("^" + field + " = .+\\n", "m"), replacement);
        fs.writeFileSync(configPath, invalid, { mode: 0o600 });
        expect(() =>
          prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox", {
            gatewayRuntime,
          }),
        ).toThrow(GatewayStateConflictError);
        expect(fs.readFileSync(configPath, "utf-8")).toBe(invalid);
        expect(fs.readFileSync(bundle.signingKeyPath, "utf-8")).toBe(keyBefore);
        expect(fs.readFileSync(clientCert, "utf8")).toBe("retained-user-certificate");
        expect(fs.readFileSync(clientKey, "utf8")).toBe("retained-user-key");
        expect(fs.statSync(clientCert).mode & 0o777).toBe(0o600);
        expect(fs.statSync(clientKey).mode & 0o777).toBe(0o600);
      } finally {
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    },
  );
  it("renders only the fixed external component interceptor settings (#11340)", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-component-"));
    try {
      fs.chmodSync(stateDir, 0o700);
      const env = baseGatewayEnv(stateDir);
      prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox", {
        externalComponent: {
          componentId: "policy-governance",
          interceptorSocketPath: "/run/user/1000/component/interceptor.sock",
        },
      });

      const toml = fs.readFileSync(path.join(stateDir, "openshell-gateway.toml"), "utf-8");
      expect(toml).toContain("[[openshell.gateway.interceptors]]");
      expect(toml).toContain('name = "policy-governance"');
      expect(toml).toContain('grpc_endpoint = "unix:///run/user/1000/component/interceptor.sock"');
      expect(toml).toContain("order = 10");
      expect(toml).toContain('failure_policy = "fail_closed"');
      expect(toml).toContain('binding_policy = "exact"');
      expect(toml).toContain('timeout = "500ms"');
      expect(toml).toContain("max_response_bytes = 1048576");
      expect(toml).toContain("max_patches = 32");
      expect(toml).toContain('rpc = "openshell.v1.OpenShell/CreateSandbox"');
      expect(toml).toContain('phases = ["modify_operation", "validate"]');
      expect(toml).toContain('rpc = "openshell.v1.OpenShell/UpdateConfig"');
      expect(toml).toContain('phases = ["validate"]');
      expect(toml).not.toMatch(/activation|credential|secret|token|password|api.?key/iu);
      expect(toml).not.toContain("post_commit");
      expect(toml).not.toContain("provider_profile_sources");
      expect(env[NEMOCLAW_EXTERNAL_COMPONENT_GATEWAY_IDENTITY_ENV]).toMatch(/^[0-9a-f]{64}$/u);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("preserves or removes only NemoClaw-generated interceptor configuration (#11340)", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-component-"));
    try {
      fs.chmodSync(stateDir, 0o700);
      const env = baseGatewayEnv(stateDir);
      const component = {
        componentId: "policy-governance",
        interceptorSocketPath: "/run/user/1000/component/interceptor.sock",
      };
      prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox", {
        externalComponent: component,
      });
      const componentRuntimeIdentity = hashDockerDriverGatewayEnv(env);
      prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox");
      expect(fs.readFileSync(env.OPENSHELL_GATEWAY_CONFIG, "utf-8")).toContain(
        "[[openshell.gateway.interceptors]]",
      );
      expect(env[NEMOCLAW_EXTERNAL_COMPONENT_GATEWAY_IDENTITY_ENV]).toMatch(/^[0-9a-f]{64}$/u);

      prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox", {
        externalComponent: null,
      });
      expect(fs.readFileSync(env.OPENSHELL_GATEWAY_CONFIG, "utf-8")).not.toContain(
        "[[openshell.gateway.interceptors]]",
      );
      expect(env[NEMOCLAW_EXTERNAL_COMPONENT_GATEWAY_IDENTITY_ENV]).toBe("none");
      expect(hashDockerDriverGatewayEnv(env)).not.toBe(componentRuntimeIdentity);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it.each([
    ['failure_policy = "fail_closed"', 'failure_policy = "fail_open"'],
    ['timeout = "500ms"', 'timeout = "30s"'],
    ['phases = ["validate"]', 'phases = ["validate", "post_commit"]'],
  ])("rejects edits to the fixed interceptor contract (%s) (#11340)", (allowed, replacement) => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-component-"));
    try {
      fs.chmodSync(stateDir, 0o700);
      const env = baseGatewayEnv(stateDir);
      prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox", {
        externalComponent: {
          componentId: "policy-governance",
          interceptorSocketPath: "/run/user/1000/component/interceptor.sock",
        },
      });
      const configPath = env.OPENSHELL_GATEWAY_CONFIG;
      fs.writeFileSync(
        configPath,
        fs.readFileSync(configPath, "utf-8").replace(allowed, replacement),
        { mode: 0o600 },
      );

      expect(() =>
        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox"),
      ).toThrow(/interceptor configuration is invalid|does not match canonical content/iu);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("writes OpenShell 0.0.72 gateway JWT config into the managed state dir", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-config-"));
    try {
      const env = writeGatewayConfig(stateDir);
      const configPath = path.join(stateDir, "openshell-gateway.toml");
      const signingKeyPath = path.join(stateDir, "jwt", "signing.pem");
      const publicKeyPath = path.join(stateDir, "jwt", "public.pem");
      const kidPath = path.join(stateDir, "jwt", "kid");
      const toml = fs.readFileSync(configPath, "utf-8");

      expect(env.OPENSHELL_GATEWAY_CONFIG).toBe(configPath);
      expect(env.OPENSHELL_GRPC_ENDPOINT).toBe("https://127.0.0.1:8080");
      expect(toml).toContain("[openshell.gateway.gateway_jwt]");
      expect(toml).toContain(`signing_key_path = "${signingKeyPath}"`);
      expect(toml).toContain(`public_key_path = "${publicKeyPath}"`);
      expect(toml).toContain(`kid_path = "${kidPath}"`);
      expect(toml).toContain(`gateway_id = "${gatewayIdForStateDir(stateDir)}"`);
      expect(toml).toContain(`sandbox_label = "${gatewayIdForStateDir(stateDir)}"`);
      expect(toml).not.toContain("ttl_secs =");
      expect(toml).toContain("disable_tls = false");
      expect(toml).toContain("[openshell.gateway.tls]");
      expect(toml).toContain(`cert_path = "${path.join(stateDir, "tls", "server", "tls.crt")}"`);
      expect(toml).toContain(`key_path = "${path.join(stateDir, "tls", "server", "tls.key")}"`);
      expect(toml).toContain(`client_ca_path = "${path.join(stateDir, "tls", "ca.crt")}"`);
      expect(toml).toContain("[openshell.gateway.mtls_auth]");
      expect(toml).toContain("enabled = true");
      expect(toml).toContain("[openshell.gateway.auth]");
      expect(toml).toContain("allow_unauthenticated_users = false");
      expect(toml).toContain('compute_driver = "docker"');
      expect(toml).toContain('grpc_endpoint = "https://127.0.0.1:8080"');
      expect(toml).toContain(`guest_tls_ca = "${path.join(stateDir, "tls", "ca.crt")}"`);
      expect(toml).not.toContain("guest_tls_cert");
      expect(toml).not.toContain("guest_tls_key");
      expect(toml).toContain('supervisor_bin = "/usr/bin/openshell-sandbox"');
      expect(env[NEMOCLAW_OPENSHELL_SANDBOX_NAMESPACE_ENV]).toBe(gatewayIdForStateDir(stateDir));
      expect(env.OPENSHELL_DISABLE_GATEWAY_AUTH).toBeUndefined();
      expect(fs.statSync(stateDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(stateDir, "jwt")).mode & 0o777).toBe(0o700);
      expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(signingKeyPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(publicKeyPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(kidPath).mode & 0o777).toBe(0o600);

      const signingKeyBeforeRestart = readRegularFileUtf8(signingKeyPath);
      const restartedEnv = writeGatewayConfig(stateDir);
      const restartedToml = readRegularFileUtf8(configPath);
      expect(restartedEnv[NEMOCLAW_OPENSHELL_SANDBOX_NAMESPACE_ENV]).toBe(
        gatewayIdForStateDir(stateDir),
      );
      expect(parseTomlString(restartedToml, "gateway_id")).toBe(gatewayIdForStateDir(stateDir));
      expect(parseTomlString(restartedToml, "sandbox_label")).toBe(gatewayIdForStateDir(stateDir));
      expect(readRegularFileUtf8(signingKeyPath)).toBe(signingKeyBeforeRestart);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("preserves the pre-scoped Docker identity and an existing sandbox JWT on restart", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-upgrade-"));
    try {
      const { configPath, env, gatewayId } = writePreScopedGatewayConfig(stateDir);
      const bundle = jwtBundlePaths(stateDir);
      const kid = fs.readFileSync(bundle.kidPath, "utf-8").trim();
      const signingKeyBefore = fs.readFileSync(bundle.signingKeyPath, "utf-8");
      const token = mintOpenShellStyleSandboxJwt({
        signingKeyPath: bundle.signingKeyPath,
        kid,
        gatewayId,
        sandboxId: "legacy-sandbox",
        iat: 1_700_000_000,
        exp: 0,
      });
      env.OPENSHELL_DOCKER_NETWORK_NAME = "openshell-upgraded";

      prepareDockerDriverGatewayConfigEnv(env, stateDir, "/opt/openshell/sandbox");

      const rewritten = fs.readFileSync(configPath, "utf-8");
      expect(parseTomlString(rewritten, "gateway_id")).toBe(gatewayId);
      expect(parseTomlString(rewritten, "sandbox_label")).toBe("default");
      expect(rewritten).not.toContain("network_name =");
      expect(parseTomlString(rewritten, "supervisor_bin")).toBe("/opt/openshell/sandbox");
      expect(env[NEMOCLAW_OPENSHELL_SANDBOX_NAMESPACE_ENV]).toBe("default");
      expect(fs.readFileSync(bundle.signingKeyPath, "utf-8")).toBe(signingKeyBefore);
      expect(
        validateOpenShellStyleSandboxJwt({
          token,
          publicKeyPath: bundle.publicKeyPath,
          kid,
          gatewayId: parseTomlString(rewritten, "gateway_id"),
          now: 1_700_000_100,
          expectedSandboxId: "legacy-sandbox",
        }),
      ).not.toBeNull();
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("preserves the v0.0.74 gateway identity while upgrading its reviewed JWT TTL", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-v0-0-74-"));
    try {
      const { configPath, env, gatewayId } = writePreScopedGatewayConfig(stateDir);
      const bundle = jwtBundlePaths(stateDir);
      const kid = fs.readFileSync(bundle.kidPath, "utf-8").trim();
      const token = mintOpenShellStyleSandboxJwt({
        signingKeyPath: bundle.signingKeyPath,
        kid,
        gatewayId,
        sandboxId: "v0-0-74-sandbox",
        iat: 1_700_000_000,
        exp: 0,
      });
      const legacyToml = fs
        .readFileSync(configPath, "utf-8")
        .replace(`ttl_secs = ${DOCKER_DRIVER_GATEWAY_JWT_TTL_SECS}`, "ttl_secs = 3600");
      fs.writeFileSync(configPath, legacyToml, { encoding: "utf-8", mode: 0o600 });
      const signingKeyBefore = fs.readFileSync(bundle.signingKeyPath, "utf-8");

      prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox");

      const rewritten = fs.readFileSync(configPath, "utf-8");
      expect(parseTomlString(rewritten, "gateway_id")).toBe(gatewayId);
      expect(rewritten).not.toContain("ttl_secs =");
      expect(fs.readFileSync(bundle.signingKeyPath, "utf-8")).toBe(signingKeyBefore);
      expect(
        validateOpenShellStyleSandboxJwt({
          token,
          publicKeyPath: bundle.publicKeyPath,
          kid,
          gatewayId: parseTomlString(rewritten, "gateway_id"),
          now: 1_700_000_100,
          expectedSandboxId: "v0-0-74-sandbox",
        }),
      ).not.toBeNull();
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("rejects an unreviewed legacy JWT TTL without mutating the config", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-legacy-ttl-"));
    try {
      const { configPath, env } = writePreScopedGatewayConfig(stateDir);
      const unreviewedToml = fs
        .readFileSync(configPath, "utf-8")
        .replace(`ttl_secs = ${DOCKER_DRIVER_GATEWAY_JWT_TTL_SECS}`, "ttl_secs = 3601");
      fs.writeFileSync(configPath, unreviewedToml, { encoding: "utf-8", mode: 0o600 });

      expect(() =>
        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox"),
      ).toThrow(/does not match NemoClaw's generated form/);
      expect(fs.readFileSync(configPath, "utf-8")).toBe(unreviewedToml);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it.each([0, 3600])("rejects explicit schema 2 JWT TTL %i without mutating the config", (ttl) => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-scoped-ttl-"));
    try {
      const env = writeGatewayConfig(stateDir);
      const configPath = path.join(stateDir, "openshell-gateway.toml");
      const invalidToml = fs
        .readFileSync(configPath, "utf-8")
        .replace(/^(gateway_id = .+)$/m, "$1\nttl_secs = " + ttl);
      fs.writeFileSync(configPath, invalidToml, { encoding: "utf-8", mode: 0o600 });

      expect(() =>
        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox"),
      ).toThrow(/does not match NemoClaw's generated form/);
      expect(fs.readFileSync(configPath, "utf-8")).toBe(invalidToml);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("recognizes an explicitly restored default namespace as the legacy identity", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-restored-"));
    try {
      const { configPath, env, gatewayId } = writePreScopedGatewayConfig(stateDir, true);

      prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox");

      const rewritten = fs.readFileSync(configPath, "utf-8");
      expect(parseTomlString(rewritten, "gateway_id")).toBe(gatewayId);
      expect(parseTomlString(rewritten, "sandbox_label")).toBe("default");
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("does not replace an incomplete legacy JWT bundle", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-jwt-missing-"));
    try {
      const { configPath, env } = writePreScopedGatewayConfig(stateDir);
      const configBefore = fs.readFileSync(configPath, "utf-8");
      const bundle = jwtBundlePaths(stateDir);
      const signingKeyBefore = fs.readFileSync(bundle.signingKeyPath, "utf-8");
      fs.unlinkSync(bundle.publicKeyPath);

      expect(() =>
        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox"),
      ).toThrow(GatewayStateConflictError);
      expect(() =>
        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox"),
      ).toThrow(/Legacy gateway JWT bundle is incomplete/);
      expect(fs.readFileSync(configPath, "utf-8")).toBe(configBefore);
      expect(fs.readFileSync(bundle.signingKeyPath, "utf-8")).toBe(signingKeyBefore);
      expect(fs.existsSync(bundle.publicKeyPath)).toBe(false);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("reports a changed gateway config proof as a state conflict", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-proof-change-"));
    try {
      const { configPath, env } = writePreScopedGatewayConfig(stateDir);
      const configBefore = fs.readFileSync(configPath, "utf-8");
      const originalLstatSync = fs.lstatSync.bind(fs);
      let configProofChecks = 0;
      vi.spyOn(fs, "lstatSync").mockImplementation((target, options) =>
        String(target) === configPath && ++configProofChecks === 4
          ? (fs.unlinkSync(configPath), originalLstatSync(target, options as never))
          : originalLstatSync(target, options as never),
      );

      let error: unknown;
      try {
        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox");
      } catch (cause) {
        error = cause;
      }
      expect(error).toBeInstanceOf(GatewayStateConflictError);
      expect((error as GatewayStateConflictError).hasRecoveryGuidance).toBe(false);
      expect((error as Error).message).toContain("ENOENT");
      expect(fs.existsSync(configPath)).toBe(false);
      expect(configBefore).toContain('network_name = "openshell-docker"');
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("does not rewrite an existing gateway config with an ambiguous identity", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-ambiguous-"));
    try {
      const { configPath, env, gatewayId } = writePreScopedGatewayConfig(stateDir);
      const bundle = jwtBundlePaths(stateDir);
      const signingKeyBefore = fs.readFileSync(bundle.signingKeyPath, "utf-8");
      const ambiguousToml = fs
        .readFileSync(configPath, "utf-8")
        .replace(`gateway_id = "${gatewayId}"`, 'gateway_id = "operator-managed"');
      fs.writeFileSync(configPath, ambiguousToml, { encoding: "utf-8", mode: 0o600 });

      expect(() =>
        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox"),
      ).toThrow(/neither the legacy nor scoped identity/);
      expect(fs.readFileSync(configPath, "utf-8")).toBe(ambiguousToml);
      expect(fs.readFileSync(bundle.signingKeyPath, "utf-8")).toBe(signingKeyBefore);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it.each([
    { configuredDriver: "docker" as const, requestedDriver: "podman" as const },
    { configuredDriver: "podman" as const, requestedDriver: "docker" as const },
  ])(
    "names the configured driver and recovery path when $configuredDriver blocks $requestedDriver (#10071)",
    ({ configuredDriver, requestedDriver }) => {
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-cross-driver-"));
      try {
        const { configPath } = writePreScopedGatewayConfig(stateDir, false, configuredDriver);
        const bundle = jwtBundlePaths(stateDir);
        const signingKeyBefore = fs.readFileSync(bundle.signingKeyPath, "utf-8");
        const configBefore = fs.readFileSync(configPath, "utf-8");
        const requestedEnv = baseGatewayEnv(stateDir);
        Object.assign(
          requestedEnv,
          requestedDriver === "podman"
            ? {
                OPENSHELL_DRIVERS: "podman",
                OPENSHELL_PODMAN_SOCKET: path.join(stateDir, "podman.sock"),
              }
            : {},
        );

        const gatewayRuntime =
          requestedDriver === "podman" ? podmanGatewayRuntime(requestedEnv) : undefined;
        let error: unknown;
        try {
          prepareDockerDriverGatewayConfigEnv(
            requestedEnv,
            stateDir,
            "/usr/bin/openshell-sandbox",
            { gatewayRuntime },
          );
        } catch (cause) {
          error = cause;
        }
        expect(error).toBeInstanceOf(GatewayStateConflictError);
        expect((error as GatewayStateConflictError).hasRecoveryGuidance).toBe(true);
        const message = (error as Error).message;
        expect(message).toContain(
          "already configures a '" + configuredDriver + "'-driver OpenShell gateway",
        );
        expect(message).toContain("this run selected the '" + requestedDriver + "' driver");
        expect(message).toContain("NemoClaw-managed state");
        expect(message).toContain("nemoclaw uninstall");
        expect(message).toContain("preserves externally managed or supervised state");
        expect(message).toContain("lifecycle authority");
        expect(message).toContain("NEMOCLAW_GATEWAY_PORT");
        expect(message).toContain("separate state directory");
        expect(message).toContain("NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR");
        expect(fs.readFileSync(configPath, "utf-8")).toBe(configBefore);
        expect(fs.readFileSync(bundle.signingKeyPath, "utf-8")).toBe(signingKeyBefore);
      } finally {
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    },
  );

  it("does not classify a malformed other-driver table as a cross-driver conflict (#10071)", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-malformed-driver-"));
    try {
      const { configPath } = writePreScopedGatewayConfig(stateDir, false, "docker");
      const malformedToml = fs
        .readFileSync(configPath, "utf-8")
        .replace(/^grpc_endpoint = .*$/m, 'grpc_endpoint = ""');
      fs.writeFileSync(configPath, malformedToml, { encoding: "utf-8", mode: 0o600 });
      const podmanEnv = baseGatewayEnv(stateDir);
      Object.assign(podmanEnv, {
        OPENSHELL_DRIVERS: "podman",
        OPENSHELL_PODMAN_SOCKET: path.join(stateDir, "podman.sock"),
      });

      expect(() =>
        prepareDockerDriverGatewayConfigEnv(podmanEnv, stateDir, "/usr/bin/openshell-sandbox", {
          gatewayRuntime: podmanGatewayRuntime(podmanEnv),
        }),
      ).toThrow(/driver config is incomplete/);
      expect(() =>
        prepareDockerDriverGatewayConfigEnv(podmanEnv, stateDir, "/usr/bin/openshell-sandbox", {
          gatewayRuntime: podmanGatewayRuntime(podmanEnv),
        }),
      ).not.toThrow(/already configures a 'docker'-driver/);
      expect(fs.readFileSync(configPath, "utf-8")).toBe(malformedToml);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("still reports the generic schema mismatch when neither driver table is present (#10071)", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-no-driver-table-"));
    try {
      const { configPath } = writePreScopedGatewayConfig(stateDir);
      const noDriversToml = fs
        .readFileSync(configPath, "utf-8")
        .replace(/\[openshell\.drivers\.docker\][\s\S]*$/, "");
      fs.writeFileSync(configPath, noDriversToml, { encoding: "utf-8", mode: 0o600 });
      const env = baseGatewayEnv(stateDir);

      let error: unknown;
      try {
        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox");
      } catch (cause) {
        error = cause;
      }
      expect(error).toBeInstanceOf(GatewayStateConflictError);
      expect((error as Error).message).toMatch(
        /cannot prove its generated gateway identity \(the config does not match NemoClaw's schema\)/,
      );
      expect((error as Error).message).not.toContain("already configures");
      expect(fs.readFileSync(configPath, "utf-8")).toBe(noDriversToml);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("suppresses the resume hint only after reporting a cross-driver conflict (#10071)", async () => {
    resetOnboardResumeHintForTests();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-cross-driver-hint-"));
    try {
      writePreScopedGatewayConfig(stateDir, false, "docker");
      const podmanEnv = baseGatewayEnv(stateDir);
      Object.assign(podmanEnv, {
        OPENSHELL_DRIVERS: "podman",
        OPENSHELL_PODMAN_SOCKET: path.join(stateDir, "podman.sock"),
      });

      let conflict: unknown;
      try {
        prepareDockerDriverGatewayConfigEnv(podmanEnv, stateDir, "/usr/bin/openshell-sandbox", {
          gatewayRuntime: podmanGatewayRuntime(podmanEnv),
        });
      } catch (error) {
        conflict = error;
      }
      expect(conflict).toBeInstanceOf(GatewayStateConflictError);
      const unreportedHints: string[] = [];
      printOnboardResumeHint(true, (line) => unreportedHints.push(line));
      expect(unreportedHints.join("\n")).toContain("nemoclaw onboard --resume");
      resetOnboardResumeHintForTests();
      await expect(
        runOnboardCommand({
          flags: { "experimental-profile": "portable" },
          env: {},
          runOnboard: async () => {
            throw conflict;
          },
          error: console.error,
          exit: (code) => {
            throw new Error(`exit:${String(code)}`);
          },
        }),
      ).rejects.toThrow("exit:1");
      expect(errSpy.mock.calls.flat().join("\n")).toContain("already configures a 'docker'-driver");
      printOnboardResumeHint(true, console.error);
      const joined = errSpy.mock.calls.map((call) => String(call[0])).join("\n");
      // The generic hint repeats the exact command that just failed. Nothing
      // about host state changes between attempts, so it must not print.
      expect(joined).not.toContain("nemoclaw onboard --resume");
      expect(joined).not.toContain("nemoclaw onboard --experimental-profile portable --fresh");
    } finally {
      errSpy.mockRestore();
      resetOnboardResumeHintForTests();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("does not suppress a later resume hint when an ownership probe swallows the conflict", () => {
    resetOnboardResumeHintForTests();
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-probe-hint-"));
    try {
      writePreScopedGatewayConfig(stateDir, false, "podman");

      expect(hasStateScopedSandboxNamespace(stateDir)).toBe(false);
      const lines: string[] = [];
      printOnboardResumeHint(false, (line) => lines.push(line));
      expect(lines.join("\n")).toContain("nemoclaw onboard --resume");
    } finally {
      resetOnboardResumeHintForTests();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("does not rewrite an oversized gateway config (#8740)", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-oversized-"));
    try {
      const env = writeGatewayConfig(stateDir);
      const configPath = path.join(stateDir, "openshell-gateway.toml");
      fs.appendFileSync(configPath, `# ${"x".repeat(64 * 1024)}\n`);
      const oversizedToml = fs.readFileSync(configPath, "utf-8");

      expect(() =>
        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox"),
      ).toThrow(
        /cannot prove its generated gateway identity \(the config could not be read safely:/,
      );
      expect(fs.readFileSync(configPath, "utf-8")).toBe(oversizedToml);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("does not accept a scoped namespace assignment embedded in TOML text", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-toml-text-"));
    try {
      writeGatewayConfig(stateDir);
      const configPath = path.join(stateDir, "openshell-gateway.toml");
      const namespace = gatewayIdForStateDir(stateDir);
      const misleadingToml = fs
        .readFileSync(configPath, "utf-8")
        .replace(
          /^sandbox_label = .*\n/m,
          `operator_note = """\nsandbox_label = "${namespace}"\n"""\n`,
        );
      fs.writeFileSync(configPath, misleadingToml, { encoding: "utf-8", mode: 0o600 });

      expect(hasStateScopedSandboxNamespace(stateDir)).toBe(false);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== "win32")(
    "rejects a FIFO gateway config without blocking scoped cleanup proof",
    async () => {
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-fifo-"));
      let child: ReturnType<typeof spawn> | undefined;
      try {
        const configPath = path.join(stateDir, "openshell-gateway.toml");
        expect(spawnSync("mkfifo", [configPath]).status).toBe(0);
        const spawned = spawn(
          process.execPath,
          ["--import", "tsx", SCOPED_NAMESPACE_PROOF_DRIVER],
          {
            cwd: process.cwd(),
            env: { ...process.env, NEMOCLAW_TEST_GATEWAY_STATE_DIR: stateDir },
            stdio: "pipe",
          },
        );
        child = spawned;
        const result = await new Promise<{ code: number | null; stderr: string }>(
          (resolve, reject) => {
            let ready = false;
            let settled = false;
            let stdout = "";
            let stderr = "";
            let _proofTimer: NodeJS.Timeout | undefined;
            const startupTimer = setTimeout(() => {
              settled ||
                ((settled = true),
                spawned.kill("SIGKILL"),
                reject(new Error("child did not finish importing the gateway config module")));
            }, 15_000);
            spawned.stderr.on("data", (chunk: Buffer) => {
              stderr += chunk.toString("utf-8");
            });
            spawned.stdout.on("data", (chunk: Buffer) => {
              stdout += chunk.toString("utf-8");
              ready ||
                !stdout.includes("ready\n") ||
                ((ready = true),
                clearTimeout(startupTimer),
                (_proofTimer = setTimeout(() => {
                  settled ||
                    ((settled = true),
                    spawned.kill("SIGKILL"),
                    reject(new Error("scoped cleanup proof blocked while opening a FIFO config")));
                }, 2_000)),
                spawned.stdin.write("run\n"));
            });
            spawned.once("error", (error) => {
              settled ||
                ((settled = true),
                clearTimeout(startupTimer),
                _proofTimer && clearTimeout(_proofTimer),
                reject(error));
            });
            spawned.once("exit", (code) => {
              settled ||
                ((settled = true),
                clearTimeout(startupTimer),
                _proofTimer && clearTimeout(_proofTimer),
                resolve({ code, stderr }));
            });
          },
        );

        expect(result.code, result.stderr).toBe(0);
      } finally {
        child?.kill("SIGKILL");
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it("does not preserve an incomplete generated driver config as a legacy identity", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-incomplete-"));
    try {
      const { configPath, env } = writePreScopedGatewayConfig(stateDir);
      const bundle = jwtBundlePaths(stateDir);
      const signingKeyBefore = fs.readFileSync(bundle.signingKeyPath, "utf-8");
      const incompleteToml = fs
        .readFileSync(configPath, "utf-8")
        .replace(/^supervisor_image = .*\n/m, "");
      fs.writeFileSync(configPath, incompleteToml, { encoding: "utf-8", mode: 0o600 });

      expect(() =>
        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox"),
      ).toThrow(/driver config is incomplete/);
      expect(fs.readFileSync(configPath, "utf-8")).toBe(incompleteToml);
      expect(fs.readFileSync(bundle.signingKeyPath, "utf-8")).toBe(signingKeyBefore);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("does not recreate a missing config when durable gateway state remains", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-missing-config-"));
    try {
      fs.writeFileSync(path.join(stateDir, "openshell.db"), "durable-state", { mode: 0o600 });
      const env = baseGatewayEnv(stateDir);

      expect(() =>
        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox"),
      ).toThrow(/durable gateway state exists without a config/);
      expect(fs.existsSync(path.join(stateDir, "openshell-gateway.toml"))).toBe(false);
      expect(fs.existsSync(path.join(stateDir, "jwt"))).toBe(false);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("creates the first authenticated config for a prepared OpenShell v0.0.44 pre-auth database", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-v0-0-55-"));
    try {
      writeOpenShell0044PreAuthState(stateDir);
      const env = baseGatewayEnv(stateDir);

      prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox", {
        allowOpenShell0044PreAuthDatabase: true,
      });

      const config = fs.readFileSync(env.OPENSHELL_GATEWAY_CONFIG, "utf-8");
      expect(parseTomlString(config, "gateway_id")).toBe(gatewayIdForStateDir(stateDir));
      expect(parseTomlString(config, "sandbox_label")).toBe(gatewayIdForStateDir(stateDir));
      expect(fs.readFileSync(path.join(stateDir, "openshell.db"), "utf-8")).toBe("legacy-database");
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("does not treat a prepared authenticated-era database as pre-auth state", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-auth-era-"));
    try {
      fs.writeFileSync(path.join(stateDir, "openshell.db"), "current-database", { mode: 0o600 });
      writeDockerDriverGatewayRuntimeMarker(
        path.join(stateDir, "runtime.json"),
        buildDockerDriverGatewayRuntimeMarker({
          pid: 12_345,
          desiredEnv: { OPENSHELL_DISABLE_GATEWAY_AUTH: "false" },
          endpoint: "https://127.0.0.1:8080",
          gatewayBin: "/usr/local/bin/openshell-gateway",
          openshellVersion: "0.0.106",
        }),
      );
      const env = baseGatewayEnv(stateDir);

      expect(() =>
        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox", {
          allowOpenShell0044PreAuthDatabase: true,
        }),
      ).toThrow(/durable gateway state exists without a config/);
      expect(fs.existsSync(path.join(stateDir, "openshell-gateway.toml"))).toBe(false);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("does not recreate a missing config when only the gateway JWT identity remains", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-jwt-only-"));
    try {
      const bundle = ensureDockerDriverGatewayJwtBundle(stateDir);
      const signingKeyBefore = fs.readFileSync(bundle.signingKeyPath, "utf-8");
      const env = baseGatewayEnv(stateDir);

      expect(() =>
        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox"),
      ).toThrow(/durable gateway state exists without a config/);
      expect(fs.existsSync(path.join(stateDir, "openshell-gateway.toml"))).toBe(false);
      expect(fs.readFileSync(bundle.signingKeyPath, "utf-8")).toBe(signingKeyBefore);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it.each(["openshell-gateway.pid", "runtime.json"])(
    "creates a fresh config when only legacy runtime marker %s remains",
    (marker) => {
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-pre-config-"));
      try {
        fs.writeFileSync(path.join(stateDir, marker), "retired-runtime", { mode: 0o600 });
        const env = baseGatewayEnv(stateDir);

        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox");

        expect(fs.existsSync(path.join(stateDir, "openshell-gateway.toml"))).toBe(true);
        expect(
          parseTomlString(fs.readFileSync(env.OPENSHELL_GATEWAY_CONFIG, "utf-8"), "gateway_id"),
        ).toBe(gatewayIdForStateDir(stateDir));
      } finally {
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    },
  );

  it("does not trust or mutate a legacy JWT bundle in a non-private directory", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-jwt-mode-"));
    try {
      const { configPath, env } = writePreScopedGatewayConfig(stateDir);
      const bundle = jwtBundlePaths(stateDir);
      const configBefore = fs.readFileSync(configPath, "utf-8");
      const signingKeyBefore = fs.readFileSync(bundle.signingKeyPath, "utf-8");
      fs.chmodSync(path.dirname(bundle.signingKeyPath), 0o755);

      expect(() =>
        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox"),
      ).toThrow(/JWT directory is not private and owner-controlled/);
      expect(fs.readFileSync(configPath, "utf-8")).toBe(configBefore);
      expect(fs.readFileSync(bundle.signingKeyPath, "utf-8")).toBe(signingKeyBefore);
      expect(fs.statSync(path.dirname(bundle.signingKeyPath)).mode & 0o777).toBe(0o755);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("does not normalize a non-canonical legacy state directory before rejecting it", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-state-mode-"));
    try {
      const { configPath, env } = writePreScopedGatewayConfig(stateDir);
      const bundle = jwtBundlePaths(stateDir);
      const configBefore = fs.readFileSync(configPath, "utf-8");
      const signingKeyBefore = fs.readFileSync(bundle.signingKeyPath, "utf-8");
      fs.chmodSync(stateDir, 0o500);

      expect(() =>
        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox"),
      ).toThrow(/state directory is not owner-controlled with mode 0700/);
      expect(fs.statSync(stateDir).mode & 0o777).toBe(0o500);
      expect(fs.readFileSync(configPath, "utf-8")).toBe(configBefore);
      expect(fs.readFileSync(bundle.signingKeyPath, "utf-8")).toBe(signingKeyBefore);
    } finally {
      fs.chmodSync(stateDir, 0o700);
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("preserves the pre-scoped Podman JWT issuer on restart", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-podman-upgrade-"));
    try {
      const { configPath, env, gatewayId } = writePreScopedGatewayConfig(stateDir, false, "podman");
      const bundle = jwtBundlePaths(stateDir);
      const kid = fs.readFileSync(bundle.kidPath, "utf-8").trim();
      const signingKeyBefore = fs.readFileSync(bundle.signingKeyPath, "utf-8");
      const token = mintOpenShellStyleSandboxJwt({
        signingKeyPath: bundle.signingKeyPath,
        kid,
        gatewayId,
        sandboxId: "legacy-podman-sandbox",
        iat: 1_700_000_000,
        exp: 0,
      });
      env.OPENSHELL_PODMAN_SOCKET = path.join(stateDir, "new-podman.sock");

      prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox", {
        gatewayRuntime: prepareNativePodmanGatewayHostRuntime({
          environment: { ...process.env, ...env },
          platform: "linux",
          socketPath: env.OPENSHELL_PODMAN_SOCKET,
        }),
      });

      const rewritten = fs.readFileSync(configPath, "utf-8");
      expect(rewritten).toContain('compute_driver = "podman"');
      expect(rewritten).toContain("[openshell.drivers.podman]");
      expect(rewritten).not.toContain("sandbox_label");
      expect(parseTomlString(rewritten, "gateway_id")).toBe(gatewayId);
      expect(parseTomlString(rewritten, "socket_path")).toBe(
        path.join(stateDir, "new-podman.sock"),
      );
      expect(env[NEMOCLAW_OPENSHELL_SANDBOX_NAMESPACE_ENV]).toBeUndefined();
      expect(fs.readFileSync(bundle.signingKeyPath, "utf-8")).toBe(signingKeyBefore);
      expect(
        validateOpenShellStyleSandboxJwt({
          token,
          publicKeyPath: bundle.publicKeyPath,
          kid,
          gatewayId: parseTomlString(rewritten, "gateway_id"),
          now: 1_700_000_100,
          expectedSandboxId: "legacy-podman-sandbox",
        }),
      ).not.toBeNull();
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("provider-projected OpenShell driver layouts", () => {
  it.each(["split-supervisor", "inline-supervisor"] as const)(
    "renders and reuses the projected %s layout without matching a provider identity",
    (driverConfigLayout) => {
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-gateway-layout-"));
      try {
        fs.chmodSync(stateDir, 0o700);
        const env = { ...baseGatewayEnv(stateDir), OPENSHELL_DRIVERS: "example" };
        const sourceRuntime = prepareNativePodmanGatewayHostRuntime({
          environment: env,
          platform: "linux",
        });
        const gatewayRuntime = {
          ...sourceRuntime,
          providerId: "example-provider",
          openShellDriver: "example",
          gatewayConfig: { ...sourceRuntime.gatewayConfig, driverConfigLayout },
        };
        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox", {
          gatewayRuntime,
        });
        const configPath = path.join(stateDir, "openshell-gateway.toml");
        const before = fs.readFileSync(configPath, "utf8");
        const parsed = parseToml(before) as {
          openshell: { gateway: { compute_driver: string }; drivers: Record<string, object> };
        };
        expect(parsed.openshell.gateway.compute_driver).toBe("example");
        const driver = parsed.openshell.drivers.example!;
        expect(Object.hasOwn(driver, "network_name")).toBe(
          driverConfigLayout === "inline-supervisor",
        );
        expect(Object.hasOwn(driver, "host_gateway_ip")).toBe(
          driverConfigLayout === "inline-supervisor",
        );
        prepareDockerDriverGatewayConfigEnv(env, stateDir, "/usr/bin/openshell-sandbox", {
          gatewayRuntime,
        });
        expect(fs.readFileSync(configPath, "utf8")).toBe(before);
      } finally {
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    },
  );
});

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import fs from "node:fs";
import { prepareNativeGatewayCreation } from "./gateway/native-creation";
import type { ResolvedCorporateCa } from "./corporate-ca-types";
import {
  type GatewayNetworkTrust,
  NEMOCLAW_GATEWAY_NETWORK_TRUST_SHA256_ENV,
  readGatewayNetworkTrust,
  stageGatewayNetworkTrust,
} from "./gateway/network-trust";
import { DOCKER_DRIVER_GATEWAY_CONFIG_NAME } from "./gateway/config-name";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml } from "smol-toml";
import { type OpenRegularFile, openRegularFileNoFollow } from "../adapters/fs/regular-file";
import {
  type DockerDriverGatewayJwtBundle,
  ensureDockerDriverGatewayJwtBundle,
} from "./docker-driver-gateway-jwt-bundle";
import { parseDockerDriverGatewayRuntimeMarker } from "./docker-driver-gateway-runtime-marker";
import { GatewayStateConflictError } from "./errors/gateway-state-conflict";
import {
  ExternalComponentContractError,
  type ExternalComponentGatewayConfiguration,
} from "./external-component";
import {
  externalComponentGatewayNetwork,
  parseExternalComponentConnections,
  renderExternalComponentConnections,
  validateExternalComponentGatewaySettings,
} from "./external-component/gateway-config";
import type { ExternalComponentGatewayPreparation } from "./external-component/activation";
import { externalComponentDockerSocket } from "./external-component/network";
import type { RuntimeProviderGatewayHostRuntime } from "./runtime-provider/contract";
import {
  SUPPORTED_OPENSHELL_FALLBACK_VERSION,
  usesOpenShellNativeProjection,
} from "./openshell-version";
import {
  resolveConfiguredRuntimeProvider,
  resolveRegisteredRuntimeProvider,
} from "./runtime-provider/selection";

import {
  gatewayIdForStateDir,
  NEMOCLAW_OPENSHELL_SANDBOX_NAMESPACE_ENV,
} from "./gateway/process-environment";
export {
  gatewayIdForStateDir,
  NEMOCLAW_OPENSHELL_SANDBOX_NAMESPACE_ENV,
} from "./gateway/process-environment";

export type { DockerDriverGatewayJwtBundle } from "./docker-driver-gateway-jwt-bundle";
export { ensureDockerDriverGatewayJwtBundle } from "./docker-driver-gateway-jwt-bundle";

export { DOCKER_DRIVER_GATEWAY_CONFIG_NAME } from "./gateway/config-name";
export const DOCKER_DRIVER_GATEWAY_JWT_TTL_SECS = 0;
const LEGACY_DOCKER_DRIVER_GATEWAY_JWT_TTL_SECS = 3600;
const PRE_AUTH_DOCKER_DRIVER_GATEWAY_VERSION = "0.0.44";
export const NEMOCLAW_EXTERNAL_COMPONENT_GATEWAY_IDENTITY_ENV =
  "NEMOCLAW_EXTERNAL_COMPONENT_GATEWAY_IDENTITY";
export const NO_EXTERNAL_COMPONENT_GATEWAY_IDENTITY = "none";

interface FileIdentity {
  dev: number;
  ino: number;
  mode: number;
  uid: number;
}

interface RegularFileProof {
  bytes: Buffer;
  file: OpenRegularFile;
  identity: FileIdentity;
  path: string;
}

interface ExistingConfigProof extends RegularFileProof {
  stateDir: string;
  stateDirIdentity: FileIdentity;
}

interface LegacyJwtBundleProof {
  bundle: DockerDriverGatewayJwtBundle;
  directoryIdentity: FileIdentity;
  files: RegularFileProof[];
  jwtDir: string;
}

function resolveGatewayRuntimeProjection(
  gatewayEnv: Record<string, string>,
  runtime?: RuntimeProviderGatewayHostRuntime,
): RuntimeProviderGatewayHostRuntime {
  if (runtime) return runtime;
  const configuredProviderId = gatewayEnv.OPENSHELL_DRIVERS?.trim();
  const provider = configuredProviderId
    ? resolveRegisteredRuntimeProvider(configuredProviderId)
    : resolveConfiguredRuntimeProvider();
  if (!provider?.gateway.supported) {
    throw new Error("The configured runtime provider does not support gateway configuration.");
  }
  return provider.gateway.observeHostRuntime({
    environment: { ...process.env, ...gatewayEnv },
    platform: process.platform,
    socketPath: gatewayEnv.OPENSHELL_PODMAN_SOCKET,
  });
}

function alternateGatewayRuntimeProjection(
  runtime: RuntimeProviderGatewayHostRuntime,
  driver: string,
  driverConfig: Record<string, unknown>,
): RuntimeProviderGatewayHostRuntime {
  const namespace = driverConfig.sandbox_label ?? driverConfig.sandbox_namespace;
  const hostGatewayIp = driverConfig.host_gateway_ip;
  const socketPath = driverConfig.socket_path;
  return {
    ...runtime,
    openShellDriver: driver,
    socketPath: isNonEmptyString(socketPath) ? socketPath : null,
    gatewayConfig: {
      ...runtime.gatewayConfig,
      sandboxNamespace: isNonEmptyString(namespace) ? "scoped" : "omitted",
      hostGatewayIp: isNonEmptyString(hostGatewayIp) ? hostGatewayIp : null,
      includeSupervisorBin: isNonEmptyString(driverConfig.supervisor_bin),
      driverConfigLayout: isNonEmptyString(driverConfig.network_name)
        ? "inline-supervisor"
        : "split-supervisor",
    },
  };
}

interface LegacyGatewayIdentity {
  configProof: ExistingConfigProof;
  externalComponent: ExternalComponentGatewayConfiguration | null;
  gatewayId: string;
  jwtProof: LegacyJwtBundleProof;
  networkTrust: GatewayNetworkTrust | null;
  kind: "legacy";
  sandboxNamespace: "default";
}

type DockerDriverGatewayIdentity =
  | LegacyGatewayIdentity
  | {
      configProof: ExistingConfigProof | null;
      externalComponent: ExternalComponentGatewayConfiguration | null;
      networkTrust: GatewayNetworkTrust | null;
      kind: "scoped";
      gatewayId: string;
      sandboxNamespace: string;
    };

export type { ExternalComponentGatewayConfiguration } from "./external-component";

function externalComponentGatewayIdentity(
  component: ExternalComponentGatewayConfiguration,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify(
        "interceptor" in component
          ? validateExternalComponentGatewaySettings(component)
          : [component.componentId, component.interceptorSocketPath],
      ),
    )
    .digest("hex");
}

function fileIdentity(stats: fs.Stats): FileIdentity {
  return { dev: stats.dev, ino: stats.ino, mode: stats.mode & 0o777, uid: stats.uid };
}

function sameFileIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.uid === right.uid
  );
}

function assertStateDirectoryIdentity(stateDir: string, expected: FileIdentity): void {
  const current = fs.lstatSync(stateDir);
  if (
    !current.isDirectory() ||
    current.isSymbolicLink() ||
    !sameFileIdentity(fileIdentity(current), expected)
  ) {
    throw new Error(
      `Gateway state directory changed during legacy identity validation: ${stateDir}`,
    );
  }
}

function assertRegularFileProof(proof: RegularFileProof): void {
  const current = fs.lstatSync(proof.path);
  if (!sameFileIdentity(fileIdentity(current), proof.identity)) {
    throw new Error(`File changed during gateway identity validation: ${proof.path}`);
  }
  if (!proof.file.readBytes(64 * 1024).equals(proof.bytes)) {
    throw new Error(`File contents changed during gateway identity validation: ${proof.path}`);
  }
}

function closeRegularFileProof(proof: RegularFileProof): void {
  proof.file.close();
}

function asGatewayStateConflict<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof GatewayStateConflictError) throw error;
    throw new GatewayStateConflictError(error instanceof Error ? error.message : String(error));
  }
}

function assertExistingConfigProof(proof: ExistingConfigProof): void {
  asGatewayStateConflict(() => {
    assertStateDirectoryIdentity(proof.stateDir, proof.stateDirIdentity);
    assertRegularFileProof(proof);
  });
}

function closeLegacyJwtBundleProof(proof: LegacyJwtBundleProof): void {
  for (const file of proof.files) closeRegularFileProof(file);
}

function assertLegacyJwtBundleProof(proof: LegacyJwtBundleProof): void {
  asGatewayStateConflict(() => {
    const currentDirectory = fs.lstatSync(proof.jwtDir);
    if (!sameFileIdentity(fileIdentity(currentDirectory), proof.directoryIdentity)) {
      throw new Error(`Legacy gateway JWT directory changed during validation: ${proof.jwtDir}`);
    }
    for (const file of proof.files) assertRegularFileProof(file);
  });
}

function openOwnedLegacyJwtBundle(stateDir: string, ownerUid: number): LegacyJwtBundleProof {
  const jwtDir = path.join(stateDir, "jwt");
  let directoryState: fs.Stats;
  try {
    directoryState = fs.lstatSync(jwtDir);
  } catch (error) {
    throw new Error(`Legacy gateway JWT bundle is incomplete or unsafe: ${jwtDir}`, {
      cause: error,
    });
  }
  if (
    !directoryState.isDirectory() ||
    directoryState.isSymbolicLink() ||
    directoryState.uid !== ownerUid ||
    (directoryState.mode & 0o077) !== 0
  ) {
    throw new Error(`Legacy gateway JWT directory is not private and owner-controlled: ${jwtDir}`);
  }
  const directoryIdentity = fileIdentity(directoryState);
  const files: RegularFileProof[] = [];
  const contents = new Map<string, Buffer>();
  try {
    for (const candidate of Object.values(gatewayJwtBundlePaths(stateDir))) {
      let file: OpenRegularFile;
      try {
        file = openRegularFileNoFollow(candidate);
      } catch (error) {
        throw new Error(`Legacy gateway JWT bundle is incomplete or unsafe: ${candidate}`, {
          cause: error,
        });
      }
      try {
        const state = fs.lstatSync(candidate);
        if (state.uid !== ownerUid || (state.mode & 0o077) !== 0) {
          throw new Error(
            `Legacy gateway JWT file is not private and owner-controlled: ${candidate}`,
          );
        }
        const bytes = file.readBytes(64 * 1024);
        if (bytes.length === 0) {
          throw new Error(`Legacy gateway JWT file is empty: ${candidate}`);
        }
        files.push({ bytes, file, identity: fileIdentity(state), path: candidate });
        contents.set(candidate, bytes);
      } catch (error) {
        file.close();
        throw error;
      }
    }
    const bundle = gatewayJwtBundlePaths(stateDir);
    try {
      const privateKey = createPrivateKey(contents.get(bundle.signingKeyPath) ?? Buffer.alloc(0));
      const publicKey = createPublicKey(contents.get(bundle.publicKeyPath) ?? Buffer.alloc(0));
      const kid = contents.get(bundle.kidPath)?.toString("utf-8").trim();
      const payload = Buffer.from("nemoclaw-legacy-gateway-jwt-bundle-check", "utf-8");
      if (
        !kid ||
        privateKey.asymmetricKeyType !== "ed25519" ||
        publicKey.asymmetricKeyType !== "ed25519" ||
        !verify(null, payload, publicKey, sign(null, payload, privateKey))
      ) {
        throw new Error("the keypair or key id is invalid");
      }
    } catch (error) {
      throw new Error(`Legacy gateway JWT bundle is invalid: ${jwtDir}`, { cause: error });
    }
    const proof = {
      bundle,
      directoryIdentity,
      files,
      jwtDir,
    };
    assertLegacyJwtBundleProof(proof);
    return proof;
  } catch (error) {
    for (const file of files) closeRegularFileProof(file);
    throw error;
  }
}

function gatewayStateHasDurableIdentityEvidence(
  stateDir: string,
  names: readonly string[],
): boolean {
  // A PID file and runtime marker describe a launch, not a durable gateway
  // identity. Pre-config OpenShell releases legitimately leave those files
  // behind when the installer retires their process. Only the database or JWT
  // bundle makes generating a new identity ambiguous.
  for (const name of names) {
    try {
      fs.lstatSync(path.join(stateDir, name));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
    }
  }
  return false;
}

function hasOwnedPreAuthGatewayDatabaseState(stateDir: string, state: fs.Stats): boolean {
  if (
    typeof process.getuid !== "function" ||
    state.uid !== process.getuid() ||
    (state.mode & 0o777) !== 0o700
  ) {
    return false;
  }

  const databasePath = path.join(stateDir, "openshell.db");
  const markerPath = path.join(stateDir, "runtime.json");
  let database: OpenRegularFile | null = null;
  let marker: OpenRegularFile | null = null;
  try {
    database = openRegularFileNoFollow(databasePath);
    marker = openRegularFileNoFollow(markerPath);
    const databaseState = fs.lstatSync(databasePath);
    const markerState = fs.lstatSync(markerPath);
    if (
      databaseState.uid !== state.uid ||
      markerState.uid !== state.uid ||
      (markerState.mode & 0o077) !== 0
    ) {
      return false;
    }
    return (
      parseDockerDriverGatewayRuntimeMarker(marker.readUtf8(64 * 1024))?.openshellVersion ===
      PRE_AUTH_DOCKER_DRIVER_GATEWAY_VERSION
    );
  } catch {
    return false;
  } finally {
    database?.close();
    marker?.close();
  }
}

function ambiguousGatewayConfig(configPath: string, detail: string): Error {
  return new GatewayStateConflictError(
    `Refusing to rewrite ${configPath}: NemoClaw cannot prove its generated gateway identity (${detail})`,
  );
}

/**
 * The gateway state directory is shared by port, not by driver (#10071): a
 * Docker-driver gateway and the portable profile's Podman-driver gateway
 * resolve to the same default state directory when they use the same port.
 * A well-formed NemoClaw config generated for the other driver is not
 * evidence of tampering or corruption — it is the ordinary result of
 * switching profiles on a host that already onboarded with the other
 * driver. Distinguish that case from a genuinely ambiguous config so the
 * error names a concrete recovery path instead of a generic schema
 * complaint, and so the suggested recovery does not just repeat the exact
 * command that failed.
 */
function crossDriverGatewayConflict(
  configPath: string,
  stateDir: string,
  requestedDriver: string,
  configuredDriver: string,
): Error {
  return new GatewayStateConflictError(
    `Refusing to rewrite ${configPath}: it already configures a '${configuredDriver}'-driver ` +
      `OpenShell gateway, but this run selected the '${requestedDriver}' driver. NemoClaw does not ` +
      `share one gateway state directory between driver types. To switch drivers for NemoClaw-managed state, ` +
      `run the applicable \`nemoclaw uninstall\` path, then retry. Uninstall preserves externally managed ` +
      `or supervised state; resolve that state through its lifecycle authority instead. To run both drivers ` +
      `concurrently, select an unused port with NEMOCLAW_GATEWAY_PORT=<port> and a separate state ` +
      `directory with NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR=<path>. State directory: ${stateDir}`,
    { hasRecoveryGuidance: true },
  );
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function writeRestrictedFile(filePath: string, value: string, mode = 0o600): void {
  fs.writeFileSync(filePath, value, { encoding: "utf-8", mode });
  fs.chmodSync(filePath, mode);
}

function writeRestrictedFileAtomic(
  filePath: string,
  value: string,
  mode = 0o600,
  beforeCommit?: () => void,
): void {
  const dir = path.dirname(filePath);
  const basename = path.basename(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  cleanupStaleAtomicFileTemps(dir, basename);
  const tmpPath = path.join(
    dir,
    `.${basename}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  let committed = false;
  try {
    writeRestrictedFile(tmpPath, value, mode);
    beforeCommit?.();
    fs.renameSync(tmpPath, filePath);
    fs.chmodSync(filePath, mode);
    committed = true;
  } finally {
    if (!committed) fs.rmSync(tmpPath, { force: true });
  }
}

function cleanupStaleAtomicFileTemps(dir: string, basename: string): void {
  const prefix = `.${basename}.tmp-`;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.startsWith(prefix)) {
      fs.rmSync(path.join(dir, entry.name), { force: true });
    }
  }
}

function legacyGatewayIdForStateDir(stateDir: string): string {
  const leaf = path.basename(path.resolve(stateDir)).replace(/[^A-Za-z0-9_.-]/g, "-");
  return leaf ? `nemoclaw-${leaf}` : "nemoclaw";
}

function gatewayJwtBundlePaths(stateDir: string): DockerDriverGatewayJwtBundle {
  const jwtDir = path.join(stateDir, "jwt");
  return {
    signingKeyPath: path.join(jwtDir, "signing.pem"),
    publicKeyPath: path.join(jwtDir, "public.pem"),
    kidPath: path.join(jwtDir, "kid"),
  };
}

function asTomlTable(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseExternalComponentGatewayConfiguration(
  value: unknown,
): ExternalComponentGatewayConfiguration | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length !== 1) {
    throw new Error("the interceptor configuration is invalid");
  }
  const interceptor = asTomlTable(value[0]);
  const bindings = Array.isArray(interceptor?.bindings) ? interceptor.bindings : null;
  const create = asTomlTable(bindings?.[0]);
  const update = asTomlTable(bindings?.[1]);
  if (
    !interceptor ||
    Object.keys(interceptor).sort().join(",") !==
      [
        "binding_policy",
        "bindings",
        "failure_policy",
        "grpc_endpoint",
        "max_patches",
        "max_response_bytes",
        "name",
        "order",
        "timeout",
      ]
        .sort()
        .join(",") ||
    typeof interceptor.name !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(interceptor.name) ||
    typeof interceptor.grpc_endpoint !== "string" ||
    !interceptor.grpc_endpoint.startsWith("unix:///") ||
    interceptor.order !== 10 ||
    interceptor.failure_policy !== "fail_closed" ||
    interceptor.binding_policy !== "exact" ||
    interceptor.timeout !== "500ms" ||
    interceptor.max_response_bytes !== 1_048_576 ||
    interceptor.max_patches !== 32 ||
    bindings?.length !== 2 ||
    !create ||
    create.rpc !== "openshell.v1.OpenShell/CreateSandbox" ||
    !isDeepStrictEqual(create.phases, ["modify_operation", "validate"]) ||
    !update ||
    update.rpc !== "openshell.v1.OpenShell/UpdateConfig" ||
    !isDeepStrictEqual(update.phases, ["validate"])
  ) {
    throw new Error("the interceptor configuration is invalid");
  }
  const interceptorSocketPath = interceptor.grpc_endpoint.slice("unix://".length);
  if (
    interceptorSocketPath.length === 0 ||
    interceptorSocketPath.length > 4096 ||
    interceptorSocketPath.includes("\0") ||
    !path.isAbsolute(interceptorSocketPath) ||
    path.normalize(interceptorSocketPath) !== interceptorSocketPath
  ) {
    throw new Error("the interceptor configuration is invalid");
  }
  return { componentId: interceptor.name, interceptorSocketPath };
}

function assignStringEnv(env: Record<string, string>, key: string, value: unknown): void {
  if (typeof value === "string") env[key] = value;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function existingGatewayIdentityFromConfig(
  stateDir: string,
  runtime: RuntimeProviderGatewayHostRuntime,
  allowOpenShell0044PreAuthDatabase = false,
): DockerDriverGatewayIdentity | null {
  const configPath = path.join(stateDir, DOCKER_DRIVER_GATEWAY_CONFIG_NAME);
  const driver = runtime.openShellDriver;
  let configFile: OpenRegularFile | null = null;
  let configProof: ExistingConfigProof | null = null;
  let state: fs.Stats;
  try {
    state = fs.lstatSync(stateDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }

  if (!state.isDirectory() || state.isSymbolicLink()) {
    throw ambiguousGatewayConfig(configPath, "the state path is not a real directory");
  }

  let config: fs.Stats;
  try {
    config = fs.lstatSync(configPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const approvedPreAuthDatabase =
      allowOpenShell0044PreAuthDatabase && hasOwnedPreAuthGatewayDatabaseState(stateDir, state);
    if (
      gatewayStateHasDurableIdentityEvidence(
        stateDir,
        approvedPreAuthDatabase ? ["jwt"] : ["jwt", "openshell.db"],
      )
    ) {
      throw ambiguousGatewayConfig(configPath, "durable gateway state exists without a config");
    }
    return null;
  }

  if (typeof process.getuid !== "function") {
    throw ambiguousGatewayConfig(configPath, "ownership verification is unavailable");
  }
  if (state.uid !== process.getuid() || (state.mode & 0o777) !== 0o700) {
    throw ambiguousGatewayConfig(
      configPath,
      "the state directory is not owner-controlled with mode 0700",
    );
  }

  try {
    if (
      !config.isFile() ||
      config.isSymbolicLink() ||
      config.nlink !== 1 ||
      config.uid !== state.uid ||
      (config.mode & 0o077) !== 0
    ) {
      throw ambiguousGatewayConfig(configPath, "the config is not a private owned regular file");
    }
    try {
      configFile = openRegularFileNoFollow(configPath);
    } catch (error) {
      throw ambiguousGatewayConfig(
        configPath,
        `the config could not be opened safely: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const openedConfig = fs.lstatSync(configPath);
    if (
      openedConfig.uid !== state.uid ||
      openedConfig.dev !== config.dev ||
      openedConfig.ino !== config.ino ||
      openedConfig.mode !== config.mode
    ) {
      throw ambiguousGatewayConfig(configPath, "the config changed while it was opened");
    }
    let originalToml: string;
    try {
      originalToml = configFile.readBytes(64 * 1024).toString("utf-8");
    } catch (error) {
      throw ambiguousGatewayConfig(
        configPath,
        `the config could not be read safely: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    configProof = {
      bytes: Buffer.from(originalToml, "utf-8"),
      file: configFile,
      identity: fileIdentity(openedConfig),
      path: configPath,
      stateDir,
      stateDirIdentity: fileIdentity(state),
    };
    configFile = null;
    let parsed: Record<string, unknown> | null;
    try {
      parsed = asTomlTable(parseToml(originalToml));
    } catch (error) {
      throw ambiguousGatewayConfig(
        configPath,
        `the config is not valid TOML: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const openshell = asTomlTable(parsed?.openshell);
    const gateway = asTomlTable(openshell?.gateway);
    const gatewayJwt = asTomlTable(gateway?.gateway_jwt);
    const drivers = asTomlTable(openshell?.drivers);
    const driverConfig = asTomlTable(drivers?.[driver]);
    let externalComponent: ExternalComponentGatewayConfiguration | null;
    try {
      const interceptors = gateway?.interceptors;
      const first = Array.isArray(interceptors) ? asTomlTable(interceptors[0]) : null;
      externalComponent =
        typeof first?.grpc_endpoint === "string" && first.grpc_endpoint.startsWith("https://")
          ? parseExternalComponentConnections(openshell!)
          : parseExternalComponentGatewayConfiguration(interceptors);
    } catch {
      throw ambiguousGatewayConfig(configPath, "the interceptor configuration is invalid");
    }
    if (!driverConfig && parsed && openshell && gateway && gatewayJwt && drivers) {
      const configuredDriver = Object.entries(drivers).find(
        ([candidate, config]) => candidate !== driver && asTomlTable(config) !== null,
      );
      if (configuredDriver) {
        const [otherDriver, otherDriverConfigValue] = configuredDriver;
        const otherDriverConfig = asTomlTable(otherDriverConfigValue);
        if (!otherDriverConfig) throw new Error("unreachable gateway driver classification");
        let otherIdentity: DockerDriverGatewayIdentity | null = null;
        try {
          const otherRuntime = alternateGatewayRuntimeProjection(
            runtime,
            otherDriver,
            otherDriverConfig,
          );
          otherIdentity = existingGatewayIdentityFromConfig(
            stateDir,
            otherRuntime,
            allowOpenShell0044PreAuthDatabase,
          );
          if (otherIdentity) {
            throw crossDriverGatewayConflict(configPath, stateDir, driver, otherDriver);
          }
        } finally {
          if (otherIdentity?.kind === "legacy") closeLegacyJwtBundleProof(otherIdentity.jwtProof);
          if (otherIdentity?.configProof) closeRegularFileProof(otherIdentity.configProof);
        }
      }
    }
    if (!parsed || !openshell || !gateway || !gatewayJwt || !drivers || !driverConfig) {
      throw ambiguousGatewayConfig(configPath, "the config does not match NemoClaw's schema");
    }
    const supervisor = asTomlTable(openshell.supervisor);
    const networkTrust = readGatewayNetworkTrust(
      stateDir,
      asTomlTable(supervisor?.network)?.additional_ca_bundle,
    );
    const schemaVersion = openshell.version;
    if (schemaVersion !== 1 && schemaVersion !== 2) {
      throw ambiguousGatewayConfig(configPath, "unsupported gateway schema version");
    }
    const legacyDriver =
      schemaVersion === 1 || runtime.gatewayConfig.driverConfigLayout === "inline-supervisor";
    const requiredDriverFields = [
      "grpc_endpoint",
      ...(!legacyDriver || runtime.gatewayConfig.hostGatewayIp === null ? [] : ["host_gateway_ip"]),
      ...(runtime.socketPath === null ? [] : ["socket_path"]),
      ...(legacyDriver ? ["network_name"] : []),
      "supervisor_image",
    ];
    if (!requiredDriverFields.every((field) => isNonEmptyString(driverConfig[field]))) {
      throw ambiguousGatewayConfig(configPath, "the driver config is incomplete");
    }

    const guestTlsOwner = schemaVersion === 1 ? driverConfig : gateway;
    const legacyGuestCredentials =
      schemaVersion === 1 ||
      guestTlsOwner.guest_tls_cert !== undefined ||
      guestTlsOwner.guest_tls_key !== undefined;
    const requiredGuestTlsFields = legacyGuestCredentials
      ? ["guest_tls_ca", "guest_tls_cert", "guest_tls_key"]
      : ["guest_tls_ca"];
    if (!requiredGuestTlsFields.every((field) => isNonEmptyString(guestTlsOwner[field]))) {
      throw ambiguousGatewayConfig(configPath, "the guest TLS config is incomplete");
    }

    const configuredGatewayId = gatewayJwt.gateway_id;
    const configuredGatewayJwtTtl = gatewayJwt.ttl_secs;
    const namespace =
      schemaVersion === 2 ? driverConfig.sandbox_label : driverConfig.sandbox_namespace;
    const legacyGatewayId = legacyGatewayIdForStateDir(stateDir);
    const scopedGatewayId = gatewayIdForStateDir(stateDir);
    const hasLegacyNamespace =
      runtime.gatewayConfig.sandboxNamespace === "scoped"
        ? namespace === undefined || namespace === "default"
        : namespace === undefined;
    const hasScopedNamespace =
      runtime.gatewayConfig.sandboxNamespace === "scoped"
        ? namespace === scopedGatewayId
        : namespace === undefined;
    const isLegacy = configuredGatewayId === legacyGatewayId && hasLegacyNamespace;
    const isScoped = configuredGatewayId === scopedGatewayId && hasScopedNamespace;
    if (!isLegacy && !isScoped) {
      throw ambiguousGatewayConfig(
        configPath,
        "the JWT issuer and sandbox namespace are neither the legacy nor scoped identity",
      );
    }
    const canonicalGatewayJwtTtl =
      isLegacy && configuredGatewayJwtTtl === LEGACY_DOCKER_DRIVER_GATEWAY_JWT_TTL_SECS
        ? LEGACY_DOCKER_DRIVER_GATEWAY_JWT_TTL_SECS
        : DOCKER_DRIVER_GATEWAY_JWT_TTL_SECS;

    const parsedEnv: Record<string, string> = {
      OPENSHELL_LOCAL_TLS_DIR: path.join(stateDir, "tls"),
      OPENSHELL_DRIVERS: runtime.openShellDriver,
    };
    if (driverConfig.enable_bind_mounts === true) {
      parsedEnv.NEMOCLAW_DOCKER_ENABLE_BIND_MOUNTS = "1";
    }
    assignStringEnv(parsedEnv, "OPENSHELL_GRPC_ENDPOINT", driverConfig.grpc_endpoint);
    assignStringEnv(parsedEnv, "OPENSHELL_PODMAN_SOCKET", driverConfig.socket_path);
    // Docker 0.1.2 rejects network_name as a driver setting. Keep the
    // component's inspected host bridge as canonical NemoClaw metadata instead.
    const componentNetwork = legacyDriver
      ? driverConfig.network_name
      : originalToml.match(
          /^# nemoclaw-external-component-network = "([a-zA-Z0-9][a-zA-Z0-9_.-]{0,254})"$/mu,
        )?.[1];
    assignStringEnv(parsedEnv, "OPENSHELL_DOCKER_NETWORK_NAME", componentNetwork);
    assignStringEnv(parsedEnv, "OPENSHELL_DOCKER_SUPERVISOR_IMAGE", driverConfig.supervisor_image);
    assignStringEnv(
      parsedEnv,
      "OPENSHELL_SANDBOX_RUNTIME_IMAGE",
      driverConfig.sandbox_runtime_image,
    );
    const configuredSandboxBin =
      typeof driverConfig.supervisor_bin === "string" ? driverConfig.supervisor_bin : undefined;
    const configuredRuntime = {
      ...runtime,
      socketPath: typeof driverConfig.socket_path === "string" ? driverConfig.socket_path : null,
    } satisfies RuntimeProviderGatewayHostRuntime;
    const canonicalToml = buildDockerDriverGatewayConfigTomlForIdentity(
      parsedEnv,
      configuredSandboxBin,
      gatewayJwtBundlePaths(stateDir),
      String(configuredGatewayId),
      typeof namespace === "string" ? namespace : null,
      canonicalGatewayJwtTtl,
      configuredRuntime,
      externalComponent,
      schemaVersion,
      legacyGuestCredentials,
      networkTrust?.path,
    );
    if (originalToml !== canonicalToml) {
      throw ambiguousGatewayConfig(
        configPath,
        "the config does not match NemoClaw's generated form",
      );
    }

    if (isLegacy) {
      const identity: LegacyGatewayIdentity = {
        configProof,
        externalComponent,
        networkTrust,
        gatewayId: legacyGatewayId,
        jwtProof: asGatewayStateConflict(() => openOwnedLegacyJwtBundle(stateDir, state.uid)),
        kind: "legacy",
        sandboxNamespace: "default",
      };
      configProof = null;
      return identity;
    }

    if (isScoped) {
      const identity: DockerDriverGatewayIdentity = {
        configProof,
        externalComponent,
        networkTrust,
        gatewayId: scopedGatewayId,
        kind: "scoped",
        sandboxNamespace: scopedGatewayId,
      };
      configProof = null;
      return identity;
    }

    throw new Error("unreachable gateway identity classification");
  } finally {
    configFile?.close();
    if (configProof) closeRegularFileProof(configProof);
  }
}

function resolveDockerDriverGatewayIdentity(
  stateDir: string,
  gatewayEnv: Record<string, string>,
  runtime: RuntimeProviderGatewayHostRuntime,
  allowOpenShell0044PreAuthDatabase = false,
): DockerDriverGatewayIdentity {
  const existing = existingGatewayIdentityFromConfig(
    stateDir,
    runtime,
    allowOpenShell0044PreAuthDatabase,
  );
  if (existing) return existing;
  const gatewayId = gatewayIdForStateDir(stateDir);
  return {
    configProof: null,
    externalComponent: null,
    networkTrust: null,
    kind: "scoped",
    gatewayId,
    sandboxNamespace: gatewayId,
  };
}

/**
 * Prove from `openshell/gateway.env` text, the packaged unit's EnvironmentFile,
 * that the unit runs the gateway config of this state directory.
 */
export function gatewayEnvSelectsStateConfig(envText: string, stateDir: string): boolean {
  const assignments = envText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("OPENSHELL_GATEWAY_CONFIG="));
  // systemd applies the last assignment of a variable in an EnvironmentFile.
  return (
    assignments.at(-1) ===
    `OPENSHELL_GATEWAY_CONFIG=${path.join(stateDir, DOCKER_DRIVER_GATEWAY_CONFIG_NAME)}`
  );
}

/** Prove that a NemoClaw-owned Docker gateway config uses its state-scoped namespace. */
export function hasStateScopedSandboxNamespace(stateDir: string): boolean {
  let identity: DockerDriverGatewayIdentity | null = null;
  try {
    const runtime = resolveGatewayRuntimeProjection({});
    identity = existingGatewayIdentityFromConfig(stateDir, runtime);
    return runtime.gatewayConfig.sandboxNamespace === "scoped" && identity?.kind === "scoped";
  } catch {
    return false;
  } finally {
    if (identity?.kind === "legacy") closeLegacyJwtBundleProof(identity.jwtProof);
    if (identity?.configProof) closeRegularFileProof(identity.configProof);
  }
}

function gatewayLocalTlsDir(gatewayEnv: Record<string, string>): string {
  const localTlsDir = gatewayEnv.OPENSHELL_LOCAL_TLS_DIR?.trim();
  if (!localTlsDir) {
    throw new Error("OpenShell Docker-driver gateway mTLS requires OPENSHELL_LOCAL_TLS_DIR");
  }
  return localTlsDir;
}

function buildDockerDriverGatewayConfigTomlForIdentity(
  gatewayEnv: Record<string, string>,
  sandboxBin?: string | null,
  jwtBundle?: DockerDriverGatewayJwtBundle | null,
  gatewayId = "nemoclaw",
  sandboxNamespace: string | null = gatewayId,
  gatewayJwtTtlSecs = DOCKER_DRIVER_GATEWAY_JWT_TTL_SECS,
  projectedRuntime?: RuntimeProviderGatewayHostRuntime,
  externalComponent?: ExternalComponentGatewayConfiguration | null,
  schemaVersion: 1 | 2 = usesOpenShellNativeProjection(SUPPORTED_OPENSHELL_FALLBACK_VERSION)
    ? 2
    : 1,
  legacyGuestCredentials = schemaVersion === 1,
  additionalCaBundle?: string,
): string {
  const runtime = resolveGatewayRuntimeProjection(gatewayEnv, projectedRuntime);
  const driver = runtime.openShellDriver;
  const legacyDriver =
    schemaVersion === 1 || runtime.gatewayConfig.driverConfigLayout === "inline-supervisor";
  const localTlsDir = jwtBundle ? gatewayLocalTlsDir(gatewayEnv) : undefined;
  const guestTlsConfig = localTlsDir
    ? [
        `guest_tls_ca = ${tomlString(path.join(localTlsDir, "ca.crt"))}`,
        // Reconstruct old bytes only for ownership verification, never for a new config.
        ...(legacyGuestCredentials
          ? [
              `guest_tls_cert = ${tomlString(path.join(localTlsDir, "client", "tls.crt"))}`,
              `guest_tls_key = ${tomlString(path.join(localTlsDir, "client", "tls.key"))}`,
            ]
          : []),
      ]
    : [];
  const enableBindMounts = gatewayEnv.NEMOCLAW_DOCKER_ENABLE_BIND_MOUNTS === "1";
  const dockerEntries: [string, string | boolean | undefined][] = [
    // NemoClaw create plans use driver JSON for managed state, tmpfs and GPU selection.
    // Opt in on our gateway only; upstream gates remain unless host mounts are requested.
    ["allow_driver_config", schemaVersion === 2 ? true : undefined],
    ["enable_bind_mounts", enableBindMounts || undefined],
    [
      schemaVersion === 2 ? "sandbox_label" : "sandbox_namespace",
      runtime.gatewayConfig.sandboxNamespace === "scoped"
        ? (sandboxNamespace ?? undefined)
        : undefined,
    ],
    ["grpc_endpoint", gatewayEnv.OPENSHELL_GRPC_ENDPOINT],
    [
      "host_gateway_ip",
      legacyDriver ? (runtime.gatewayConfig.hostGatewayIp ?? undefined) : undefined,
    ],
    [
      "socket_path",
      externalComponent && "interceptor" in externalComponent
        ? externalComponentDockerSocket(runtime, gatewayEnv)
        : (runtime.socketPath ?? undefined),
    ],
    ["network_name", legacyDriver ? gatewayEnv.OPENSHELL_DOCKER_NETWORK_NAME : undefined],
    ["supervisor_image", gatewayEnv.OPENSHELL_DOCKER_SUPERVISOR_IMAGE],
    // Compute drivers have their own release cadence. Pin the sandbox executable
    // separately so their compiled-in image default cannot select an older core.
    ["sandbox_runtime_image", gatewayEnv.OPENSHELL_SANDBOX_RUNTIME_IMAGE],
    // OpenShell 0.0.99 accepts supervisor_bin only for the Docker driver.
    // The Podman schema rejects the entire driver table when this Docker-only
    // field is present, so portable onboarding uses the pinned runtime images.
    [
      "supervisor_bin",
      runtime.gatewayConfig.includeSupervisorBin ? (sandboxBin ?? undefined) : undefined,
    ],
  ];
  const dockerConfig = dockerEntries
    .filter(
      (entry): entry is [string, string | boolean] =>
        typeof entry[1] === "boolean" || (typeof entry[1] === "string" && entry[1].trim() !== ""),
    )
    .map(
      ([key, value]) =>
        `${key} = ${typeof value === "boolean" ? String(value) : tomlString(value)}`,
    )
    .join("\n");

  const sections = [
    "[openshell]",
    `version = ${schemaVersion}`,
    "",
    "[openshell.gateway]",
    schemaVersion === 2
      ? `compute_driver = ${tomlString(driver)}`
      : `compute_drivers = [${tomlString(driver)}]`,
    "disable_tls = false",
    ...(schemaVersion === 2 ? guestTlsConfig : []),
    "",
  ];
  if (
    externalComponent &&
    "interceptor" in externalComponent &&
    externalComponent.providerProfileSource
  ) {
    sections.push(
      `provider_profile_sources = [{ type = "interceptor", name = ${tomlString(externalComponent.providerProfileSource)} }]`,
      "",
    );
  }

  if (jwtBundle) {
    const tlsDir = localTlsDir ?? gatewayLocalTlsDir(gatewayEnv);
    sections.push(
      "[openshell.gateway.tls]",
      `cert_path = ${tomlString(path.join(tlsDir, "server", "tls.crt"))}`,
      `key_path = ${tomlString(path.join(tlsDir, "server", "tls.key"))}`,
      `client_ca_path = ${tomlString(path.join(tlsDir, "ca.crt"))}`,
      ...(schemaVersion === 1 ? ["require_client_auth = true"] : []),
      "",
      "[openshell.gateway.mtls_auth]",
      "enabled = true",
      "",
      "[openshell.gateway.gateway_jwt]",
      `signing_key_path = ${tomlString(jwtBundle.signingKeyPath)}`,
      `public_key_path = ${tomlString(jwtBundle.publicKeyPath)}`,
      `kid_path = ${tomlString(jwtBundle.kidPath)}`,
      `gateway_id = ${tomlString(gatewayId)}`,
      // Schema 2 omits TTL for non-expiring sandbox sessions; explicit zero is invalid.
      ...(schemaVersion === 1 ? [`ttl_secs = ${gatewayJwtTtlSecs}`] : []),
      "",
      "[openshell.gateway.auth]",
      "allow_unauthenticated_users = false",
      "",
    );
  }

  if (externalComponent && "interceptor" in externalComponent) {
    if (!jwtBundle) throw new ExternalComponentContractError("declaration_invalid");
    const settings = validateExternalComponentGatewaySettings(externalComponent);
    const network = externalComponentGatewayNetwork(gatewayEnv, runtime, settings);
    if (!legacyDriver)
      sections.push(`# nemoclaw-external-component-network = ${tomlString(network.name)}`);
    sections.push(...renderExternalComponentConnections(settings, network.gatewayIp));
  } else if (externalComponent) {
    sections.push(
      "[[openshell.gateway.interceptors]]",
      `name = ${tomlString(externalComponent.componentId)}`,
      `grpc_endpoint = ${tomlString(`unix://${externalComponent.interceptorSocketPath}`)}`,
      "order = 10",
      'failure_policy = "fail_closed"',
      'binding_policy = "exact"',
      'timeout = "500ms"',
      "max_response_bytes = 1048576",
      "max_patches = 32",
      "",
      "[[openshell.gateway.interceptors.bindings]]",
      'rpc = "openshell.v1.OpenShell/CreateSandbox"',
      'phases = ["modify_operation", "validate"]',
      "",
      "[[openshell.gateway.interceptors.bindings]]",
      'rpc = "openshell.v1.OpenShell/UpdateConfig"',
      'phases = ["validate"]',
      "",
    );
  }

  if (additionalCaBundle) {
    sections.push(
      "[openshell.supervisor.network]",
      `additional_ca_bundle = ${tomlString(additionalCaBundle)}`,
      "",
    );
  }
  sections.push(`[openshell.drivers.${driver}]`);
  if (dockerConfig) sections.push(dockerConfig);
  if (schemaVersion === 1) sections.push(...guestTlsConfig);
  sections.push("");
  if (schemaVersion === 2 && enableBindMounts) {
    // Host paths have no labels to check, so OpenShell refuses them while admission is on.
    sections.push(`[openshell.drivers.${driver}.resource_admission]`, "enabled = false", "");
  }

  return sections.join("\n");
}

export function buildDockerDriverGatewayConfigToml(
  gatewayEnv: Record<string, string>,
  sandboxBin?: string | null,
  jwtBundle?: DockerDriverGatewayJwtBundle | null,
  gatewayId = "nemoclaw",
  runtime?: RuntimeProviderGatewayHostRuntime,
  externalComponent?: ExternalComponentGatewayConfiguration | null,
): string {
  return buildDockerDriverGatewayConfigTomlForIdentity(
    gatewayEnv,
    sandboxBin,
    jwtBundle,
    gatewayId,
    gatewayId,
    DOCKER_DRIVER_GATEWAY_JWT_TTL_SECS,
    runtime,
    externalComponent,
  );
}

function writeDockerDriverGatewayConfigWithIdentity(
  stateDir: string,
  gatewayEnv: Record<string, string>,
  sandboxBin: string | null | undefined,
  identity: DockerDriverGatewayIdentity,
  runtime: RuntimeProviderGatewayHostRuntime,
  requestedExternalComponent?: ExternalComponentGatewayConfiguration | null,
  corporateCa?: ResolvedCorporateCa | null,
): string {
  const configPath = path.join(stateDir, DOCKER_DRIVER_GATEWAY_CONFIG_NAME);
  const externalComponent =
    requestedExternalComponent === undefined
      ? identity.externalComponent
      : requestedExternalComponent;
  try {
    const assertIdentity = () => {
      if (identity.configProof) assertExistingConfigProof(identity.configProof);
      if (identity.kind === "legacy") assertLegacyJwtBundleProof(identity.jwtProof);
      if (identity.networkTrust) readGatewayNetworkTrust(stateDir, identity.networkTrust.path);
    };
    assertIdentity();
    const expectedTrust = gatewayEnv[NEMOCLAW_GATEWAY_NETWORK_TRUST_SHA256_ENV];
    if (
      corporateCa === undefined &&
      expectedTrust !== undefined &&
      expectedTrust !== (identity.networkTrust?.sha256 ?? "none")
    ) {
      throw ambiguousGatewayConfig(configPath, "the network trust configuration changed");
    }
    const networkTrust =
      corporateCa === undefined
        ? identity.networkTrust
        : corporateCa === null
          ? null
          : stageGatewayNetworkTrust(stateDir, corporateCa.pem);
    const jwtBundle =
      identity.kind === "legacy"
        ? identity.jwtProof.bundle
        : ensureDockerDriverGatewayJwtBundle(stateDir);
    writeRestrictedFileAtomic(
      configPath,
      buildDockerDriverGatewayConfigTomlForIdentity(
        gatewayEnv,
        sandboxBin,
        jwtBundle,
        identity.gatewayId,
        identity.sandboxNamespace,
        DOCKER_DRIVER_GATEWAY_JWT_TTL_SECS,
        runtime,
        externalComponent,
        undefined,
        undefined,
        networkTrust?.path,
      ),
      0o600,
      () => {
        assertIdentity();
        if (networkTrust) readGatewayNetworkTrust(stateDir, networkTrust.path);
      },
    );
    // Include absence so runtime comparison also detects removal of destination trust.
    gatewayEnv[NEMOCLAW_GATEWAY_NETWORK_TRUST_SHA256_ENV] = networkTrust?.sha256 ?? "none";
    return configPath;
  } finally {
    if (identity.configProof) closeRegularFileProof(identity.configProof);
    if (identity.kind === "legacy") closeLegacyJwtBundleProof(identity.jwtProof);
  }
}

export function writeDockerDriverGatewayConfig(
  stateDir: string,
  gatewayEnv: Record<string, string>,
  sandboxBin?: string | null,
  projectedRuntime?: RuntimeProviderGatewayHostRuntime,
  externalComponent?: ExternalComponentGatewayConfiguration | null,
): string {
  const runtime = resolveGatewayRuntimeProjection(gatewayEnv, projectedRuntime);
  return writeDockerDriverGatewayConfigWithIdentity(
    stateDir,
    gatewayEnv,
    sandboxBin,
    resolveDockerDriverGatewayIdentity(stateDir, gatewayEnv, runtime),
    runtime,
    externalComponent,
  );
}

export function readExternalComponentGatewayPreparation(
  gatewayEnv: Record<string, string>,
  component: ExternalComponentGatewayConfiguration,
  projectedRuntime?: RuntimeProviderGatewayHostRuntime,
): ExternalComponentGatewayPreparation {
  if (!("interceptor" in component) || !gatewayEnv.OPENSHELL_GATEWAY_CONFIG) {
    throw new ExternalComponentContractError("preparation_failed");
  }
  const env = { ...gatewayEnv };
  const stateDir = path.dirname(env.OPENSHELL_GATEWAY_CONFIG!);
  const runtime = resolveGatewayRuntimeProjection(env, projectedRuntime);
  const snapshot = () => {
    const identity = resolveDockerDriverGatewayIdentity(stateDir, env, runtime);
    let keys: LegacyJwtBundleProof | undefined;
    try {
      if (
        !identity.configProof ||
        !identity.externalComponent ||
        externalComponentGatewayIdentity(identity.externalComponent) !==
          externalComponentGatewayIdentity(component)
      ) {
        throw new Error("component configuration changed");
      }
      keys = openOwnedLegacyJwtBundle(stateDir, identity.configProof.stateDirIdentity.uid);
      const read = (filePath: string) =>
        keys!.files.find((file) => file.path === filePath)!.bytes.toString("utf-8");
      return {
        gateway: {
          id: identity.gatewayId,
          issuer: `openshell-gateway:${identity.gatewayId}`,
          publicKeyPem: read(keys.bundle.publicKeyPath),
          kid: read(keys.bundle.kidPath).trim(),
          extensionTokenTtlSecs: 900 as const,
        },
        network: externalComponentGatewayNetwork(env, runtime, component),
        config: identity.configProof.bytes.toString("utf-8"),
      };
    } finally {
      if (keys) closeLegacyJwtBundleProof(keys);
      if (identity.configProof) closeRegularFileProof(identity.configProof);
      if (identity.kind === "legacy") closeLegacyJwtBundleProof(identity.jwtProof);
    }
  };
  try {
    const expected = snapshot();
    return {
      gateway: expected.gateway,
      network: { gatewayIp: expected.network.gatewayIp, subnet: expected.network.subnet },
      revalidate() {
        try {
          if (!isDeepStrictEqual(snapshot(), expected))
            throw new Error("gateway preparation changed");
        } catch {
          throw new ExternalComponentContractError("preparation_failed");
        }
      },
    };
  } catch {
    throw new ExternalComponentContractError("preparation_failed");
  }
}

export function prepareDockerDriverGatewayConfigEnv(
  gatewayEnv: Record<string, string>,
  stateDir: string,
  sandboxBin?: string | null,
  options: {
    corporateCa?: ResolvedCorporateCa | null;
    allowOpenShell0044PreAuthDatabase?: boolean;
    gatewayRuntime?: RuntimeProviderGatewayHostRuntime;
    externalComponent?: ExternalComponentGatewayConfiguration | null;
  } = {},
): Record<string, string> {
  return prepareNativeGatewayCreation(stateDir, gatewayEnv.OPENSHELL_GRPC_ENDPOINT ?? "", () =>
    prepareGatewayConfig(gatewayEnv, stateDir, sandboxBin, options),
  );
}

function prepareGatewayConfig(
  gatewayEnv: Record<string, string>,
  stateDir: string,
  sandboxBin: string | null | undefined,
  options: {
    corporateCa?: ResolvedCorporateCa | null;
    allowOpenShell0044PreAuthDatabase?: boolean;
    gatewayRuntime?: RuntimeProviderGatewayHostRuntime;
    externalComponent?: ExternalComponentGatewayConfiguration | null;
  },
): Record<string, string> {
  const runtime = resolveGatewayRuntimeProjection(gatewayEnv, options.gatewayRuntime);
  const identity = resolveDockerDriverGatewayIdentity(
    stateDir,
    gatewayEnv,
    runtime,
    options.allowOpenShell0044PreAuthDatabase === true,
  );
  const externalComponent =
    options.externalComponent === undefined
      ? identity.externalComponent
      : options.externalComponent;
  const observedComponentIdentity = externalComponent
    ? externalComponentGatewayIdentity(externalComponent)
    : NO_EXTERNAL_COMPONENT_GATEWAY_IDENTITY;
  const expectedComponentIdentity = gatewayEnv[NEMOCLAW_EXTERNAL_COMPONENT_GATEWAY_IDENTITY_ENV];
  if (
    options.externalComponent === undefined &&
    expectedComponentIdentity !== undefined &&
    expectedComponentIdentity !== observedComponentIdentity
  ) {
    if (identity.configProof) closeRegularFileProof(identity.configProof);
    if (identity.kind === "legacy") closeLegacyJwtBundleProof(identity.jwtProof);
    throw ambiguousGatewayConfig(
      path.join(stateDir, DOCKER_DRIVER_GATEWAY_CONFIG_NAME),
      "the external component configuration changed",
    );
  }
  gatewayEnv.OPENSHELL_GATEWAY_CONFIG = writeDockerDriverGatewayConfigWithIdentity(
    stateDir,
    gatewayEnv,
    sandboxBin,
    identity,
    runtime,
    externalComponent,
    options.corporateCa,
  );
  // OpenShell 0.1.13 auto-loads adjacent drop-ins; only this generated config is managed.
  gatewayEnv.OPENSHELL_GATEWAY_CONFIG_DIR = "";
  // An explicit absence lets the existing runtime comparison detect removal.
  gatewayEnv[NEMOCLAW_EXTERNAL_COMPONENT_GATEWAY_IDENTITY_ENV] = observedComponentIdentity;
  if (runtime.gatewayConfig.sandboxNamespace === "omitted") {
    delete gatewayEnv[NEMOCLAW_OPENSHELL_SANDBOX_NAMESPACE_ENV];
  } else {
    gatewayEnv[NEMOCLAW_OPENSHELL_SANDBOX_NAMESPACE_ENV] = identity.sandboxNamespace;
  }
  return gatewayEnv;
}

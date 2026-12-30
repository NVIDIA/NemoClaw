// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type * as TypeBoxModule from "typebox" with { "resolution-mode": "import" };
import type * as TypeBoxValueModule from "typebox/value" with { "resolution-mode": "import" };
import { dockerCapture } from "../../adapters/docker/local-model-runtime";
import { isImmutableImageReference } from "../../config/model";
import {
  ManagedVllmExportServingSchema,
  UnsupportedExportSourceError,
  type ObservedManagedVllmRuntime,
} from "../../domain/config/export-evidence";
import { buildVllmServeCommand } from "../vllm-models";
import { detectNvidiaPlatform, listGpus, type HostGpu, type NvidiaPlatform } from "../nim";
import { inspectVllmContainerOwnershipInDockerEnv } from "../vllm";
import { buildLocalManagedVllmDockerEnv } from "../vllm-docker-env";
import {
  getManagedInferenceVllmInstallPolicy,
  isHostLocalInferenceServingRecipe,
} from "./adapter-registry";
import { managedInferenceDigest } from "./catalog-integrity";
import { loadManagedInferenceCatalog, loadServingCatalog } from "./catalog-loader";
import { materializeHostLocalVllmModel } from "./host-local-vllm-selection";
import { parseServingProfileProvenance, servingProfileProvenance } from "./profile-provenance";
import { hostLocalVllmGpuMemoryUtilization } from "./host-local-vllm-materialization";
import type { ServingPreset, ServingProfileProvenance } from "./types";
import {
  HOST_LOCAL_VLLM_AUTH_LABEL,
  HOST_LOCAL_VLLM_CATALOG_LABEL,
  HOST_LOCAL_VLLM_CONTAINER_NAME,
  HOST_LOCAL_VLLM_MANAGED_LABEL,
  HOST_LOCAL_VLLM_PRESET_DIGEST_LABEL,
  HOST_LOCAL_VLLM_PRESET_LABEL,
  HOST_LOCAL_VLLM_RECIPE_DIGEST_LABEL,
  HOST_LOCAL_VLLM_RECIPE_LABEL,
  hasPrivateVllmBindings,
  recoverHostLocalManagedVllmEndpoint,
  type RecoverHostLocalManagedVllmOptions,
} from "./vllm-host-local-lifecycle";
import { validateManagedVllmBridgeHost } from "./vllm-host-local-network";

const { Type } = require("typebox") as typeof TypeBoxModule;
const { Check } = require("typebox/value") as typeof TypeBoxValueModule;
const MAX_INSPECTION_BYTES = 64 * 1024;
const INSPECTION_TIMEOUT_MS = 5_000;
/** Why v1 cannot run a Classic vLLM deployment. The CLI shows these messages. */
const UNSUPPORTED = {
  notManaged:
    "NemoClaw does not manage the vLLM server behind this sandbox. The export supports only vLLM that NemoClaw started.",
  twoMachines: "This vLLM model runs across two machines. v1 runs vLLM on one machine only.",
  cpuOffload:
    "This vLLM model keeps part of its weights in CPU memory. v1 has no setting for that.",
  customLaunch:
    "NemoClaw started this vLLM server with custom or older settings. The export supports only the settings in this version's model list.",
  n1x: "This machine is an RTX Spark (N1X). The export does not support it yet.",
  mixedGpus:
    "This machine has different GPU models, and the export cannot tell which one vLLM uses.",
} as const;
const Id = Type.String({ pattern: "^[a-f0-9]{64}$" });
const ImageId = Type.String({ pattern: "^sha256:[a-f0-9]{64}$" });
const Text = Type.String({ maxLength: 8192 });
const PresetSchema = Type.String({ pattern: "^([a-z][a-z0-9.-]{0,199})?$" });
const ImageSchema = Type.Object(
  {
    Id: ImageId,
    Os: Type.Literal("linux"),
    Architecture: Type.Enum(["amd64", "arm64"]),
    Environment: Type.Array(Text, { maxItems: 128 }),
  },
  { additionalProperties: false },
);
const NetworkSchema = Type.Object(
  {
    Id,
    Name: Type.Literal("openshell-docker"),
    Driver: Type.Literal("bridge"),
    Config: Type.Array(Type.Object({ Gateway: Text, Subnet: Text }), { minItems: 1, maxItems: 1 }),
  },
  { additionalProperties: false },
);
const ContainerSchema = Type.Object(
  {
    Id,
    Name: Type.Literal("/nemoclaw-vllm"),
    Image: ImageId,
    StartedAt: Type.String({ minLength: 1, maxLength: 64 }),
    Matches: Type.Literal(true),
    State: Type.Object({ Running: Type.Literal(true) }),
    Config: Type.Object({
      // The managed key. Classic runs many models without one.
      Env: Type.Array(Type.String({ pattern: "^VLLM_API_KEY=[a-f0-9]{64}$" }), { maxItems: 1 }),
      Labels: Type.Record(Type.String(), Type.String({ maxLength: 512 })),
    }),
    NetworkSettings: Type.Object({
      Ports: Type.Object(
        {
          "8000/tcp": Type.Array(Type.Object({ HostIp: Text, HostPort: Text }), {
            minItems: 2,
            maxItems: 2,
          }),
        },
        { additionalProperties: false },
      ),
    }),
  },
  { additionalProperties: false },
);

export interface VllmExportRuntimeOptions {
  readonly capture?: typeof dockerCapture;
  readonly platform?: string;
  readonly architecture?: string;
  readonly homeDirectory?: string;
  readonly gpus?: () => readonly HostGpu[];
  readonly nvidiaPlatform?: () => NvidiaPlatform;
  readonly ownership?: typeof inspectVllmContainerOwnershipInDockerEnv;
  /** Test seam; production authentication remains inside the existing lifecycle owner. */
  readonly authentication?: Pick<RecoverHostLocalManagedVllmOptions, "stateDir" | "loadApiKey">;
}

function fail(): never {
  throw new Error("The managed vLLM runtime could not be verified for export.");
}

function parse<T extends TypeBoxModule.Type.TSchema>(
  source: string,
  schema: T,
): TypeBoxModule.Type.Static<T> {
  if (!source || Buffer.byteLength(source) > MAX_INSPECTION_BYTES) fail();
  const value: unknown = JSON.parse(source);
  if (!Check(schema, value)) fail();
  return value;
}

function equalJson(expression: string, expected: unknown): string {
  // Go quoted strings contain only validated catalog/image data, never credentials.
  return `(eq (json ${expression}) ${JSON.stringify(JSON.stringify(expected))})`;
}

function emptyArray(expression: string): string {
  return `(or ${equalJson(expression, null)} ${equalJson(expression, [])})`;
}

function recordedLaunchCatalog(
  recorded: ServingProfileProvenance | undefined,
  current: ServingProfileProvenance,
): string | undefined {
  if (recorded === undefined) return undefined;
  const parsed = parseServingProfileProvenance(recorded);
  // A CLI upgrade changes the catalog digest even when the serving profile is identical.
  // Match the recorded launch catalog against the authenticated receipt below.
  if (!parsed || !isDeepStrictEqual(parsed, { ...current, catalogDigest: parsed.catalogDigest })) {
    fail();
  }
  return parsed.catalogDigest;
}

/** What Classic runs for a catalog preset on one machine, or `undefined` for two machines. */
function catalogLaunch(preset: ServingPreset) {
  const recipe = loadManagedInferenceCatalog().recipes.find(
    ({ metadata }) => metadata.id === preset.spec.plan.recipeRef,
  );
  if (!recipe) fail();
  if (!isHostLocalInferenceServingRecipe(recipe)) return undefined;
  const installPolicy = preset.spec.plan.installPolicyRef;
  const directInstall = installPolicy
    ? getManagedInferenceVllmInstallPolicy(installPolicy)
    : recipe.spec.serve.directInstall;
  if (!directInstall) fail();
  const platform = preset.spec.plan.platform ?? "linux";
  const model = materializeHostLocalVllmModel(recipe, directInstall, platform);
  return { recipe, directInstall, platform, model, command: buildVllmServeCommand(model, {}) };
}

/**
 * A Docker format that prints the catalog preset of the container, or an empty string.
 *
 * Classic labels a container only when it uses a key. Without the label, the exact launch
 * command selects the preset. DGX Spark and DGX Station share commands, so the host decides.
 */
function presetFormat(platform: NvidiaPlatform, architecture: string): string {
  const matches = loadServingCatalog().presets.flatMap((preset) => {
    if ((preset.spec.plan.platform ?? "linux") !== platform) return [];
    const launch = catalogLaunch(preset);
    if (
      launch?.directInstall.authentication !== "none" ||
      launch.recipe.spec.runtime.architecture !== architecture
    ) {
      return [];
    }
    return `{{if eq . ${JSON.stringify(launch.command)}}}{{$preset = ${JSON.stringify(preset.metadata.id)}}}{{end}}`;
  });
  return `{{$preset := or (index .Config.Labels ${JSON.stringify(HOST_LOCAL_VLLM_PRESET_LABEL)}) ""}}{{if not $preset}}{{range .Config.Cmd}}${matches.join("")}{{end}}{{end}}{{json $preset}}`;
}

function expectedRuntime(
  recorded: ServingProfileProvenance | undefined,
  presetId: string,
  architecture: string,
) {
  const catalog = loadServingCatalog();
  const current = servingProfileProvenance(catalog, presetId);
  const recordedCatalogDigest = recordedLaunchCatalog(recorded, current);
  const preset = catalog.presets.find(({ metadata }) => metadata.id === current.preset.id);
  if (!preset) fail();
  const launch = catalogLaunch(preset);
  if (!launch) throw new UnsupportedExportSourceError(UNSUPPORTED.twoMachines);
  const { recipe, directInstall, platform, model } = launch;
  if (platform === "n1x") throw new UnsupportedExportSourceError(UNSUPPORTED.n1x);
  if (recipe.spec.serve.arguments.some(({ name }) => name === "--cpu-offload-gb")) {
    throw new UnsupportedExportSourceError(UNSUPPORTED.cpuOffload);
  }
  const imageRef = current.runtimeImage;
  const keyless = directInstall.authentication === "none";
  if (
    current.preset.supportState === "disabled" ||
    recipe.spec.runtime.architecture !== architecture ||
    recipe.spec.runtime.ipcMode !== "host" ||
    (!keyless && !(directInstall.fixedArguments && directInstall.catalogReceipt)) ||
    recipe.spec.runtime.temporaryFilesystems.length !== 0 ||
    recipe.spec.runtime.devices.length !== 0 ||
    recipe.spec.runtime.gpuRequest !== "all" ||
    !isImmutableImageReference(imageRef)
  )
    fail();
  return {
    current,
    recordedCatalogDigest,
    platform,
    recipe,
    imageRef,
    keyless,
    runtimeRecipeDigest: managedInferenceDigest(recipe),
    command: launch.command,
    contextTokens: model.maxModelLen,
    // Classic adds this flag to every command that it does not fix.
    trustRemoteCode: !model.fixedServeCommand && model.trustRemoteCode !== false,
  };
}

function exportSettings(expected: ReturnType<typeof expectedRuntime>) {
  const { recipe } = expected;
  const args = new Map(recipe.spec.serve.arguments.map(({ name, value }) => [name, value]));
  const omitted = new Set(args.keys());
  const take = (name: string) => {
    omitted.delete(name);
    return args.get(name);
  };
  const integer = (name: string) => {
    const value = take(name);
    if (value === undefined && !args.has(name)) return undefined;
    if (typeof value !== "number" && (typeof value !== "string" || !/^\d+$/u.test(value))) fail();
    const result = Number(value);
    if (!Number.isSafeInteger(result)) fail();
    return result;
  };
  const parser = (name: string) => {
    const value = take(name);
    if (value !== undefined && typeof value !== "string") fail();
    return value;
  };
  const toolParser = parser("--tool-call-parser");
  const reasoningParser = parser("--reasoning-parser");
  const maxSequences = integer("--max-num-seqs");
  const batchTokens = integer("--max-num-batched-tokens");
  const speculativeTokens = integer("--spec-tokens") ?? 0;
  const mambaBackend = args.get("--mamba-backend") === "flashinfer" ? "flashinfer" : undefined;
  if (mambaBackend) omitted.delete("--mamba-backend");
  const enforceEager = args.has("--enforce-eager");
  if (toolParser) omitted.delete("--enable-auto-tool-choice");
  if (args.get("--spec-method") === "mtp") omitted.delete("--spec-method");
  for (const name of ["--max-model-len", "--gpu-memory-utilization", "--enforce-eager"])
    omitted.delete(name);
  const mediaLimits = args.get("--limit-mm-per-prompt");
  return {
    settings: {
      contextTokens: expected.contextTokens,
      ...(maxSequences === undefined ? {} : { maxSequences }),
      ...(batchTokens === undefined ? {} : { batchTokens }),
      startupTimeoutSeconds: recipe.spec.readiness.timeoutSeconds,
      speculativeTokens,
      ...(mambaBackend ? { mambaBackend } : {}),
      ...(toolParser ? { toolParser } : {}),
      ...(reasoningParser ? { reasoningParser } : {}),
      enforceEager,
      gpuMemoryUtilization: hostLocalVllmGpuMemoryUtilization(recipe),
    },
    unmappedArguments: [...omitted, ...(expected.trustRemoteCode ? ["--trust-remote-code"] : [])],
    ...(typeof mediaLimits === "string" ? { mediaLimits: JSON.parse(mediaLimits) as unknown } : {}),
  };
}

function containerFormat(
  expected: ReturnType<typeof expectedRuntime>,
  image: TypeBoxModule.Type.Static<typeof ImageSchema>,
  homeDirectory: string,
  gpuDevices: readonly string[] | undefined,
): string {
  const { runtime } = expected.recipe.spec;
  // Compare image defaults in Docker. A modified container environment never leaves the daemon,
  // except for the single managed key consumed by the existing private authentication verifier.
  const environmentCheck = image.Environment.map(
    (value) =>
      `{{$found := false}}{{range .Config.Env}}{{if eq . ${JSON.stringify(value)}}}{{$found = true}}{{end}}{{end}}{{if not $found}}{{$environment = false}}{{end}}`,
  ).join("");
  const allowedEnvironmentCheck = `{{range .Config.Env}}{{$entry := .}}{{$allowed := false}}{{if eq (index (split $entry "=") 0) "VLLM_API_KEY"}}{{$allowed = true}}{{end}}{{if eq $entry ${JSON.stringify(`HF_HOME=${runtime.modelCache.target}`)}}}{{$allowed = true}}{{end}}${image.Environment.map((value) => `{{if eq $entry ${JSON.stringify(value)}}}{{$allowed = true}}{{end}}`).join("")}{{if not $allowed}}{{$environment = false}}{{end}}{{end}}`;
  const labels = [
    HOST_LOCAL_VLLM_AUTH_LABEL,
    HOST_LOCAL_VLLM_CATALOG_LABEL,
    HOST_LOCAL_VLLM_MANAGED_LABEL,
    HOST_LOCAL_VLLM_PRESET_DIGEST_LABEL,
    HOST_LOCAL_VLLM_PRESET_LABEL,
    HOST_LOCAL_VLLM_RECIPE_DIGEST_LABEL,
    HOST_LOCAL_VLLM_RECIPE_LABEL,
    "com.nvidia.nemoclaw.vllm-role",
  ]
    .map(
      (key) =>
        `${JSON.stringify(key)}:{{json (or (index .Config.Labels ${JSON.stringify(key)}) "")}}`,
    )
    .join(",");
  const ulimitCheck = [
    ["memlock", runtime.ulimits.memlock === "unlimited" ? -1 : runtime.ulimits.memlock],
    ["stack", runtime.ulimits.stackBytes],
  ]
    .map(
      ([name, value]) =>
        `{{$found := false}}{{range .HostConfig.Ulimits}}{{if and (eq .Name ${JSON.stringify(name)}) ${equalJson(".Hard", value)} ${equalJson(".Soft", value)}}}{{$found = true}}{{end}}{{end}}{{if not $found}}{{$ulimits = false}}{{end}}`,
    )
    .join("");
  const securityOptions = '(index .HostConfig "SecurityOpt")';
  const ulimits = '(index .HostConfig "Ulimits")';
  const cacheRoot = path.join(homeDirectory, ".cache/huggingface");
  const cacheTarget = runtime.modelCache.target;
  // Docker normalizes host IPC and the current launcher/materializer cache mounts differently.
  // Admit only the two exact managed shapes observed from those owners.
  const conditions = [
    `(eq (len .Config.Cmd) 2)`,
    `(eq (index .Config.Cmd 0) "-lc")`,
    `(eq (index .Config.Cmd 1) ${JSON.stringify(expected.command)})`,
    equalJson(".Config.Entrypoint", ["/bin/bash"]),
    `(eq .Config.Image ${JSON.stringify(expected.current.runtimeImage)})`,
    `(eq .Image ${JSON.stringify(image.Id)})`,
    `(eq .HostConfig.NetworkMode "bridge")`,
    `(eq .HostConfig.IpcMode ${JSON.stringify(runtime.ipcMode)})`,
    `(or ${equalJson(".HostConfig.ShmSize", runtime.sharedMemoryBytes)} ${equalJson(".HostConfig.ShmSize", 64 * 1024 * 1024)})`,
    `(eq .HostConfig.RestartPolicy.Name "unless-stopped")`,
    `.HostConfig.Init`,
    `(not .HostConfig.Privileged)`,
    emptyArray('(index .HostConfig "Devices")'),
    emptyArray('(index .HostConfig "CapAdd")'),
    `(or ${emptyArray(securityOptions)} ${equalJson(securityOptions, ["label=disable"])})`,
    `(or ${equalJson(ulimits, null)} (and (eq (len ${ulimits}) 2) $ulimits))`,
    `(or ${equalJson('(index .HostConfig "Tmpfs")', null)} ${equalJson('(index .HostConfig "Tmpfs")', {})})`,
    equalJson(".HostConfig.Memory", 0),
    equalJson(".HostConfig.NanoCpus", 0),
    `(eq (len .HostConfig.DeviceRequests) 1)`,
    equalJson("(index .HostConfig.DeviceRequests 0).Count", gpuDevices ? 0 : -1),
    gpuDevices
      ? equalJson("(index .HostConfig.DeviceRequests 0).DeviceIDs", gpuDevices)
      : emptyArray("(index .HostConfig.DeviceRequests 0).DeviceIDs"),
    equalJson("(index .HostConfig.DeviceRequests 0).Capabilities", [["gpu"]]),
    `(eq (len .Mounts) 1)`,
    `(eq (index .Mounts 0).Type "bind")`,
    `(or (and (eq (index .Mounts 0).Source ${JSON.stringify(cacheRoot)}) (eq (index .Mounts 0).Destination ${JSON.stringify(cacheTarget)}) (index .Mounts 0).RW) (and (eq (index .Mounts 0).Source ${JSON.stringify(`${cacheRoot}/hub`)}) (eq (index .Mounts 0).Destination ${JSON.stringify(`${cacheTarget}/hub`)}) (not (index .Mounts 0).RW)))`,
    "$environment",
  ];
  return `{{$environment := true}}{{$ulimits := true}}${environmentCheck}${allowedEnvironmentCheck}${ulimitCheck}{"Id":{{json .Id}},"Name":{{json .Name}},"Image":{{json .Image}},"StartedAt":{{json .State.StartedAt}},"Matches":{{and ${conditions.join(" ")}}},"State":{"Running":{{json .State.Running}}},"Config":{"Labels":{${labels}},"Env":[{{range .Config.Env}}{{if eq (index (split . "=") 0) "VLLM_API_KEY"}}{{json .}}{{end}}{{end}}]},"NetworkSettings":{"Ports":{{json .NetworkSettings.Ports}}}}`;
}

/** The GPU that serves the model. Classic recipes use one GPU, and vLLM takes the first one. */
function servingGpu(platform: string, gpus: readonly HostGpu[]): HostGpu | undefined {
  if (platform === "spark") return undefined;
  const candidates =
    platform === "station" ? gpus.filter(({ name }) => /GB300/iu.test(name)) : gpus;
  const [gpu] = candidates;
  if (!gpu || (platform === "station" && candidates.length > 1)) fail();
  if (candidates.some(({ name }) => name !== gpu.name)) {
    throw new UnsupportedExportSourceError(UNSUPPORTED.mixedGpus);
  }
  return gpu;
}

type ObservedContainer = TypeBoxModule.Type.Static<typeof ContainerSchema>;

/** Check the container's private receipt and key through the lifecycle owner. */
function authenticatedLaunch(
  expected: ReturnType<typeof expectedRuntime>,
  row: ObservedContainer,
  bridge: string,
  authentication: VllmExportRuntimeOptions["authentication"],
): { catalogDigest: string; hostPort: number } {
  const recovered = recoverHostLocalManagedVllmEndpoint({
    ...authentication,
    dockerInspect: () => JSON.stringify([row]),
    resolveBridgeHost: () => bridge,
  });
  if (!recovered?.serving || recovered.containerId !== row.Id) fail();
  const launch = recovered.serving;
  if (
    (expected.recordedCatalogDigest !== undefined &&
      launch.catalogDigest !== expected.recordedCatalogDigest) ||
    launch.presetId !== expected.current.preset.id ||
    launch.presetDigest !== expected.current.preset.digest ||
    launch.recipeId !== expected.current.recipe.id ||
    launch.recipeDigest !== expected.runtimeRecipeDigest
  )
    fail();
  return { catalogDigest: launch.catalogDigest, hostPort: Number(new URL(recovered.baseUrl).port) };
}

/** Classic writes no receipt without a key. The launch checks above identify the container. */
function keylessLaunch(
  expected: ReturnType<typeof expectedRuntime>,
  row: ObservedContainer,
  bridge: string,
): { catalogDigest: string; hostPort: number } {
  const bindings = row.NetworkSettings.Ports["8000/tcp"];
  const hostPort = Number(bindings[0]!.HostPort);
  if (
    row.Config.Env.length !== 0 ||
    !Object.entries(row.Config.Labels).every(
      ([label, value]) => value === (label === HOST_LOCAL_VLLM_MANAGED_LABEL ? "true" : ""),
    ) ||
    !hasPrivateVllmBindings(bindings, hostPort, bridge)
  )
    fail();
  return {
    catalogDigest: expected.recordedCatalogDigest ?? expected.current.catalogDigest,
    hostPort,
  };
}

function dockerInspector(options: VllmExportRuntimeOptions) {
  const capture = options.capture ?? dockerCapture;
  const env = buildLocalManagedVllmDockerEnv();
  return (kind: string, name: string, format: string) =>
    capture([kind, "inspect", "--format", format, name], {
      env,
      timeout: INSPECTION_TIMEOUT_MS,
      maxBuffer: MAX_INSPECTION_BYTES,
    });
}

/** The catalog preset that the container runs, or an empty string. */
function containerPreset(options: VllmExportRuntimeOptions, architecture: string): string {
  const platform = (options.nvidiaPlatform ?? detectNvidiaPlatform)();
  return parse(
    dockerInspector(options)(
      "container",
      HOST_LOCAL_VLLM_CONTAINER_NAME,
      presetFormat(platform, architecture),
    ),
    PresetSchema,
  );
}

function hostArchitecture(options: VllmExportRuntimeOptions): "amd64" | "arm64" {
  const architecture = options.architecture ?? process.arch;
  if ((options.platform ?? process.platform) !== "linux") fail();
  if (architecture === "x64") return "amd64";
  return architecture === "arm64" ? "arm64" : fail();
}

/** Explain a failed verification when the container shows a setup that v1 cannot run. */
function unsupportedReason(
  recorded: ServingProfileProvenance | undefined,
  options: VllmExportRuntimeOptions,
): string | undefined {
  const { kind } = (options.ownership ?? inspectVllmContainerOwnershipInDockerEnv)(
    HOST_LOCAL_VLLM_CONTAINER_NAME,
    buildLocalManagedVllmDockerEnv(),
  );
  if (kind === "dual-managed") return UNSUPPORTED.twoMachines;
  // Recorded provenance means that NemoClaw started a container that is now missing.
  if (kind === "foreign" || (kind === "absent" && recorded === undefined)) {
    return UNSUPPORTED.notManaged;
  }
  if (kind !== "managed") return undefined;
  return containerPreset(options, hostArchitecture(options)) ? undefined : UNSUPPORTED.customLaunch;
}

/** Read the managed runtime; authentication stays inside existing private lifecycle verification. */
export function observeManagedVllmForExport(
  recorded: ServingProfileProvenance | undefined,
  options: VllmExportRuntimeOptions = {},
): ObservedManagedVllmRuntime {
  try {
    const architecture = hostArchitecture(options);
    const inspect = dockerInspector(options);
    // This only selects a catalog entry. The second inspection must match the full launch
    // contract and, for a container with a key, the private receipt and its authentication.
    const presetId = recorded?.preset.id ?? containerPreset(options, architecture);
    if (!presetId) fail();
    const expected = expectedRuntime(recorded, presetId, architecture);
    const { platform } = expected;
    const gpus = platform === "spark" ? [] : (options.gpus ?? listGpus)();
    const gpu = servingGpu(platform, gpus);
    const gpuDevices = gpu && [String(gpu.index)];
    // Classic pins the container to one GPU on DGX Station only. v1 needs one GPU everywhere.
    const launchDevices = platform === "station" ? gpuDevices : undefined;
    const image = parse(
      inspect(
        "image",
        expected.imageRef,
        '{"Id":{{json .Id}},"Os":{{json .Os}},"Architecture":{{json .Architecture}},"Environment":{{json .Config.Env}}}',
      ),
      ImageSchema,
    );
    if (
      image.Architecture !== architecture ||
      new Set(image.Environment).size !== image.Environment.length ||
      image.Environment.some((value) => value.startsWith("VLLM_API_KEY="))
    )
      fail();
    const network = parse(
      inspect(
        "network",
        "openshell-docker",
        '{"Id":{{json .Id}},"Name":{{json .Name}},"Driver":{{json .Driver}},"Config":{{json .IPAM.Config}}}',
      ),
      NetworkSchema,
    );
    const bridge = validateManagedVllmBridgeHost(network.Config[0]!.Gateway);
    const row = parse(
      inspect(
        "container",
        HOST_LOCAL_VLLM_CONTAINER_NAME,
        containerFormat(expected, image, options.homeDirectory ?? os.homedir(), launchDevices),
      ),
      ContainerSchema,
    );
    if (row.Image !== image.Id) fail();
    const { catalogDigest, hostPort } = expected.keyless
      ? keylessLaunch(expected, row, bridge)
      : authenticatedLaunch(expected, row, bridge, options.authentication);
    const { sharedMemoryBytes, minimumGpuMemoryBytes } = expected.recipe.spec.runtime;
    const sharedMemoryGiB = sharedMemoryBytes / 2 ** 30;
    const serving = {
      backend: "vllm",
      authentication: expected.keyless ? "none" : "bearer",
      catalogDigest,
      profile: { id: expected.current.preset.id, digest: expected.current.preset.digest },
      recipe: { id: expected.current.recipe.id, digest: expected.current.recipe.digest },
      model: { ...expected.current.model, servedName: expected.recipe.spec.model.servedName },
      runtime: { image: { ref: expected.imageRef } },
      hostPort,
      hardware: {
        platform,
        architecture,
        ...(platform === "linux" && gpu ? { gpuName: gpu.name } : {}),
        ...(minimumGpuMemoryBytes ? { minGpuMemoryBytes: minimumGpuMemoryBytes } : {}),
      },
      container: {
        ipc: "host",
        ...(sharedMemoryGiB >= 1 ? { sharedMemoryGiB } : {}),
        ...(launchDevices || gpus.length > 1 ? { gpuDevices } : {}),
      },
      modelBytes: expected.recipe.spec.model.downloadSizeBytes,
      ...exportSettings(expected),
    };
    if (
      !Check(ManagedVllmExportServingSchema, serving) ||
      !isDeepStrictEqual(expected.current.model, {
        id: expected.recipe.spec.model.id,
        revision: expected.recipe.spec.model.revision,
      })
    )
      fail();
    return {
      serving,
      containerId: row.Id,
      imageId: row.Image,
      networkId: network.Id,
      startedAt: row.StartedAt,
    };
  } catch (error) {
    if (error instanceof UnsupportedExportSourceError) throw error;
    let reason: string | undefined;
    try {
      reason = unsupportedReason(recorded, options);
    } catch {
      // Without an explanation, the failure below stays generic and holds no Docker output.
    }
    if (reason) throw new UnsupportedExportSourceError(reason);
    fail();
  }
}

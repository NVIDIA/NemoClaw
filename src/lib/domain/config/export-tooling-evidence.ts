// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import type * as TypeBoxModule from "typebox" with { "resolution-mode": "import" };
import {
  BoundedTextSchema,
  CredentialEnvironmentReferenceNameSchema,
  isCredentialEnvironmentReferenceName,
  isValidNemoClawBoundedText,
} from "../../config/model";

const { Type } = require("typebox") as typeof TypeBoxModule;

export const MCP_BRIDGE_PROVIDER_PROFILE_ID = "nemoclaw-mcp-v1" as const;
export const HERMES_TOOL_GATEWAY_PROFILE_ID = "nemoclaw-hermes-tool-gateway-v1" as const;
export const HERMES_TOOL_GATEWAY_CREDENTIAL_ENV =
  "NEMOCLAW_HERMES_TOOL_GATEWAY_REFRESH_TOKEN" as const;

export const HERMES_TOOL_GATEWAY_PRESETS = [
  "nous-web",
  "nous-image",
  "nous-audio",
  "nous-browser",
  "nous-code",
] as const;
export type HermesToolGatewayPreset = (typeof HERMES_TOOL_GATEWAY_PRESETS)[number];

const HERMES_TOOL_GATEWAY_SET = new Set<string>(HERMES_TOOL_GATEWAY_PRESETS);

export function isHermesToolGatewayPreset(value: unknown): value is HermesToolGatewayPreset {
  return typeof value === "string" && HERMES_TOOL_GATEWAY_SET.has(value);
}

const BoundedString = Type.Refine(BoundedTextSchema, isValidNemoClawBoundedText);
const BoundedProseString = Type.String({
  minLength: 1,
  maxLength: 512,
  pattern: "^[^\\r\\n\\u0000]+$",
});
const SafeEnvRefSchema = Type.Refine(
  CredentialEnvironmentReferenceNameSchema,
  isCredentialEnvironmentReferenceName,
);

export const VerifiedSkillEntrySchema = Type.Object(
  {
    name: BoundedString,
    path: BoundedProseString,
    files: Type.Array(BoundedProseString, { maxItems: 1024 }),
  },
  { additionalProperties: false },
);

export const UnresolvedSkillDirectorySchema = Type.Object(
  {
    field: BoundedString,
    path: BoundedProseString,
    reason: BoundedProseString,
  },
  { additionalProperties: false },
);

export const DisabledSkillEntrySchema = Type.Object(
  {
    field: BoundedString,
    name: BoundedString,
  },
  { additionalProperties: false },
);

export const BundledSkillSelectionSchema = Type.Object(
  {
    enabled: Type.Optional(Type.Boolean()),
    include: Type.Optional(Type.Array(BoundedString, { maxItems: 128 })),
    exclude: Type.Optional(Type.Array(BoundedString, { maxItems: 128 })),
  },
  { additionalProperties: false },
);

export const VerifiedExportSkillsSchema = Type.Object(
  {
    enabledSkills: Type.Array(VerifiedSkillEntrySchema, { maxItems: 128 }),
    configuredFolders: Type.Array(BoundedProseString, { maxItems: 64 }),
    unresolvedDirectories: Type.Array(UnresolvedSkillDirectorySchema, { maxItems: 64 }),
    disabledSkills: Type.Array(DisabledSkillEntrySchema, { maxItems: 128 }),
    bundled: Type.Optional(BundledSkillSelectionSchema),
    unsupportedBundledReason: Type.Optional(BoundedProseString),
  },
  { additionalProperties: false },
);

export const VerifiedMcpApiRuleSchema = Type.Object(
  {
    allow: Type.Object(
      {
        method: BoundedString,
        path: BoundedProseString,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const VerifiedRemoteMcpServerSchema = Type.Object(
  {
    kind: Type.Literal("remote"),
    name: BoundedString,
    sourceField: BoundedString,
    transport: Type.Union([Type.Literal("streamable-http"), Type.Literal("sse")]),
    url: Type.String({ minLength: 1, maxLength: 2048 }),
    credential: Type.Optional(
      Type.Object(
        {
          env: SafeEnvRefSchema,
          integrationName: BoundedString,
          sandboxEnv: SafeEnvRefSchema,
          authStyle: Type.Union([Type.Literal("bearer"), Type.Literal("header")]),
          headerName: BoundedString,
          endpointOrigin: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
          rules: Type.Optional(Type.Array(VerifiedMcpApiRuleSchema, { minItems: 1, maxItems: 64 })),
        },
        { additionalProperties: false },
      ),
    ),
    migratedBridgePolicyKey: Type.Optional(BoundedString),
    customHeaders: Type.Record(BoundedString, Type.String({ minLength: 1, maxLength: 512 })),
    networkGranted: Type.Boolean(),
    omittedHeadersCount: Type.Integer({ minimum: 0 }),
    oauthOmitted: Type.Boolean(),
  },
  { additionalProperties: false },
);

export const VerifiedStdioMcpServerSchema = Type.Object(
  {
    kind: Type.Literal("stdio"),
    name: BoundedString,
    sourceField: BoundedString,
    command: Type.String({ minLength: 1, maxLength: 1024 }),
    args: Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), { maxItems: 128 }),
    env: Type.Record(BoundedString, Type.String({ maxLength: 1024 })),
    omittedEnvCount: Type.Integer({ minimum: 0 }),
    requiredFiles: Type.Array(BoundedProseString, { maxItems: 64 }),
    missingFiles: Type.Array(BoundedProseString, { maxItems: 64 }),
  },
  { additionalProperties: false },
);

export const OmittedMcpServerSchema = Type.Object(
  {
    name: BoundedString,
    sourceField: BoundedString,
    transport: BoundedProseString,
    endpoint: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
    reason: BoundedProseString,
  },
  { additionalProperties: false },
);

export const VerifiedMcpConfigSchema = Type.Object(
  {
    servers: Type.Array(Type.Union([VerifiedRemoteMcpServerSchema, VerifiedStdioMcpServerSchema]), {
      maxItems: 64,
    }),
    omittedServers: Type.Array(OmittedMcpServerSchema, { maxItems: 64 }),
  },
  { additionalProperties: false },
);

export const HermesPluginControlsSchema = Type.Object(
  {
    auto_apply: Type.Optional(Type.Boolean()),
    auto_update_check_hours: Type.Optional(Type.Number({ minimum: 0 })),
    clone_timeout_seconds: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 3600 })),
    hook_callback_timeout: Type.Optional(Type.Number({ minimum: 0, maximum: 600 })),
    isolation: Type.Optional(Type.Union([Type.Literal("in_process"), Type.Literal("host")])),
    load_timeout_seconds: Type.Optional(Type.Number({ minimum: 0, maximum: 600 })),
  },
  { additionalProperties: false },
);

export const OmittedPluginEntrySchema = Type.Object(
  {
    id: BoundedProseString,
    sourceField: BoundedProseString,
    path: Type.Optional(BoundedProseString),
    reason: BoundedProseString,
  },
  { additionalProperties: false },
);

export const VerifiedToolSettingsSchema = Type.Object(
  {
    enabledTools: Type.Optional(Type.Array(BoundedString, { maxItems: 128 })),
    blockedTools: Type.Array(BoundedString, { maxItems: 128 }),
    openclawCodeMode: Type.Optional(Type.Boolean()),
    openclawNotifyOnExit: Type.Optional(Type.Boolean()),
    memoryCoreDreaming: Type.Optional(Type.Boolean()),
    hermesPluginControls: Type.Optional(HermesPluginControlsSchema),
    omittedToolSettings: Type.Array(
      Type.Object(
        { field: BoundedString, reason: BoundedProseString },
        { additionalProperties: false },
      ),
      { maxItems: 64 },
    ),
    omittedPlugins: Type.Array(OmittedPluginEntrySchema, { maxItems: 64 }),
  },
  { additionalProperties: false },
);

export const VerifiedExportAgentToolingSchema = Type.Object(
  {
    skills: VerifiedExportSkillsSchema,
    mcp: VerifiedMcpConfigSchema,
    toolSettings: VerifiedToolSettingsSchema,
  },
  { additionalProperties: false },
);

type Primitive = bigint | boolean | null | number | string | symbol | undefined;
type DeepReadonly<Value> = Value extends Primitive
  ? Value
  : Value extends readonly (infer Item)[]
    ? readonly DeepReadonly<Item>[]
    : Value extends object
      ? { readonly [Key in keyof Value]: DeepReadonly<Value[Key]> }
      : Value;

export type VerifiedExportAgentTooling = DeepReadonly<
  TypeBoxModule.Type.Static<typeof VerifiedExportAgentToolingSchema>
>;
export type VerifiedRemoteMcpServer = DeepReadonly<
  TypeBoxModule.Type.Static<typeof VerifiedRemoteMcpServerSchema>
>;
export type VerifiedStdioMcpServer = DeepReadonly<
  TypeBoxModule.Type.Static<typeof VerifiedStdioMcpServerSchema>
>;

export interface ObservedSkillEntry {
  readonly name: string;
  readonly path: string;
  readonly files: readonly string[];
}

export interface ObservedRemoteMcpServer {
  readonly kind: "remote";
  readonly name: string;
  readonly sourceField: string;
  readonly sourceKind: "native" | "legacy";
  readonly enabled: boolean;
  readonly transport: string;
  readonly url: string;
  readonly embeddedCredentials?: boolean;
  readonly credentialEnv?: string;
  readonly credentialOrigin?: "openshell-placeholder" | "env-template";
  readonly authStyle?: "bearer" | "header";
  readonly headerName?: string;
  readonly safeCustomHeaders: Readonly<Record<string, string>>;
  readonly literalSecretHeaderCount: number;
  readonly oauthConfigured: boolean;
}

export interface ObservedStdioMcpServer {
  readonly kind: "stdio";
  readonly name: string;
  readonly sourceField: string;
  readonly sourceKind: "native" | "legacy";
  readonly enabled: boolean;
  readonly command: string;
  readonly args: readonly string[];
  readonly embeddedSecretArg?: boolean;
  readonly safeEnv: Readonly<Record<string, string>>;
  readonly secretEnvCount: number;
  readonly requiredFiles: readonly string[];
  readonly missingFiles: readonly string[];
}

export type ObservedMcpServer = ObservedRemoteMcpServer | ObservedStdioMcpServer;

export interface ObservedExportAgentTooling {
  readonly skills: Readonly<{
    enabledSkills: readonly ObservedSkillEntry[];
    configuredFolders: readonly string[];
    unresolvedDirectories: readonly Readonly<{ field: string; path: string; reason: string }>[];
    disabledSkills: readonly Readonly<{ field: string; name: string }>[];
    bundled?: Readonly<{
      enabled?: boolean;
      include?: readonly string[];
      exclude?: readonly string[];
    }>;
    unsupportedBundledReason?: string;
  }>;
  readonly mcpServers: readonly ObservedMcpServer[];
  readonly legacyMcpConflict?: string;
  readonly toolSettings: Readonly<{
    enabledTools?: readonly string[];
    blockedTools: readonly string[];
    openclawCodeMode?: boolean;
    openclawNotifyOnExit?: boolean;
    memoryCoreDreaming?: boolean;
    hermesPluginControls?: Readonly<TypeBoxModule.Type.Static<typeof HermesPluginControlsSchema>>;
    omittedToolSettings: readonly Readonly<{ field: string; reason: string }>[];
    omittedPlugins: readonly Readonly<{
      id: string;
      sourceField: string;
      path?: string;
      reason: string;
    }>[];
  }>;
}

export interface ObservedExportMcpProvider {
  readonly gatewayName: string;
  readonly workspace: string;
  readonly name: string;
  readonly id: string;
  readonly resourceVersion: string;
  readonly type: string;
  readonly credentialKeys: readonly string[];
  readonly configKeys: readonly string[];
}

export function hermesToolGatewayProviderName(sandboxName: string): string {
  return `${sandboxName}-hermes-tool-gateway`;
}

export function isMcpBridgeProviderCandidate(sandboxName: string, providerName: string): boolean {
  return (
    providerName.startsWith(`${sandboxName}-mcp-`) && providerName.length > sandboxName.length + 5
  );
}

export function mcpBridgePolicyKey(serverName: string): string {
  return `mcp_bridge_${serverName.toLowerCase().replace(/[^a-z0-9]+/gu, "_")}`;
}

export function defaultMcpBridgeProviderName(sandboxName: string, server: string): string {
  const serverSlug = server
    .toLowerCase()
    .replace(/_/gu, "-")
    .replace(/[^a-z0-9-]/gu, "-");
  const rawBase = `${sandboxName}-mcp-${server}`;
  const base = `${sandboxName}-mcp-${serverSlug}`.replace(/-+/gu, "-").replace(/^-|-$/gu, "");
  if (base.length <= 63 && base === rawBase) return base;
  const hash = createHash("sha256")
    .update(`${sandboxName}:${server}:stable`)
    .digest("hex")
    .slice(0, 16);
  const suffix = `-${hash}`;
  return `${base.slice(0, 63 - suffix.length).replace(/-+$/gu, "")}${suffix}`;
}

export function mcpIntegrationSlug(serverName: string, taken: ReadonlySet<string>): string {
  const normalized = serverName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/gu, "");
  const base = `mcp-${normalized || "server"}`.slice(0, 40).replace(/[^a-z0-9]+$/gu, "");
  if (!taken.has(base)) return base;
  const hash = createHash("sha256").update(serverName, "utf8").digest("hex").slice(0, 8);
  return `${base.slice(0, 31).replace(/[^a-z0-9]+$/gu, "")}-${hash}`;
}

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type * as TypeBoxModule from "typebox" with { "resolution-mode": "import" };
import { BoundedTextSchema, isValidNemoClawBoundedText } from "../../config/model";

const { Type } = require("typebox") as typeof TypeBoxModule;

const BoundedString = Type.Refine(BoundedTextSchema, isValidNemoClawBoundedText);
const BoundedProseString = Type.String({
  minLength: 1,
  maxLength: 512,
  pattern: "^[^\\r\\n\\u0000]+$",
});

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

export const HermesPluginControlsSchema = Type.Object(
  {
    auto_apply: Type.Optional(Type.Boolean()),
    auto_update_check_hours: Type.Optional(Type.Number()),
    clone_timeout_seconds: Type.Optional(Type.Number()),
    hook_callback_timeout: Type.Optional(Type.Number()),
    isolation: Type.Optional(Type.Union([Type.Literal("in_process"), Type.Literal("host")])),
    load_timeout_seconds: Type.Optional(Type.Number()),
  },
  { additionalProperties: false },
);

export const OmittedPluginEntrySchema = Type.Object(
  {
    id: BoundedString,
    sourceField: BoundedString,
    path: Type.Optional(BoundedProseString),
    reason: BoundedProseString,
  },
  { additionalProperties: false },
);

export const VerifiedToolSettingsSchema = Type.Object(
  {
    enabledTools: Type.Optional(Type.Array(BoundedString, { maxItems: 256 })),
    blockedTools: Type.Array(BoundedString, { maxItems: 256 }),
    openclawToolSearch: Type.Optional(Type.Boolean()),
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
    omittedPlugins: Type.Array(OmittedPluginEntrySchema, { maxItems: 128 }),
  },
  { additionalProperties: false },
);

export const V1_CONFIGURING_MCP_SERVERS_URL =
  "https://github.com/NVIDIA/NemoClaw/blob/v1/docs/agents-inference/agents.md#configuring-mcp-servers";

export const VerifiedExportMcpServerSchema = Type.Object(
  {
    server: BoundedString,
    integrationName: BoundedString,
    url: BoundedProseString,
    credentialEnv: BoundedString,
    policyKey: BoundedString,
    allowedMethods: Type.Array(BoundedString, { minItems: 1, maxItems: 64 }),
    hasAllowedIps: Type.Boolean(),
    hasMaxBodyBytes: Type.Boolean(),
  },
  { additionalProperties: false },
);

export const VerifiedOmittedMcpServerSchema = Type.Object(
  {
    server: BoundedString,
    sourceField: BoundedString,
    reason: BoundedProseString,
  },
  { additionalProperties: false },
);

export const VerifiedExportMcpStateSchema = Type.Object(
  {
    servers: Type.Array(VerifiedExportMcpServerSchema, { maxItems: 64 }),
    omitted: Type.Array(VerifiedOmittedMcpServerSchema, { maxItems: 128 }),
    droppedPolicyKeys: Type.Array(BoundedString, { maxItems: 64 }),
  },
  { additionalProperties: false },
);

export const VerifiedExportAgentToolingSchema = Type.Object(
  {
    skills: VerifiedExportSkillsSchema,
    toolSettings: VerifiedToolSettingsSchema,
    mcp: Type.Optional(VerifiedExportMcpStateSchema),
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

export interface ObservedSkillEntry {
  readonly name: string;
  readonly path: string;
  readonly files: readonly string[];
}

export interface ObservedExportMcpBridge {
  readonly server: string;
  readonly integrationName: string;
  readonly url: string;
  readonly credentialEnv: string;
  readonly providerName: string;
  readonly providerId?: string;
  readonly policyKey: string;
  readonly allowedMethods: readonly string[];
  readonly hasAllowedIps: boolean;
  readonly hasMaxBodyBytes: boolean;
  readonly denyTools: readonly string[];
  readonly trustedPrivateHost?: string;
  readonly policyConflict?: string;
}

export interface ObservedOmittedMcpServer {
  readonly server: string;
  readonly sourceField: string;
  readonly reason: string;
}

export interface ObservedExportMcpState {
  readonly bridges: readonly ObservedExportMcpBridge[];
  readonly omitted: readonly ObservedOmittedMcpServer[];
  readonly omittedProviderNames?: readonly string[];
  readonly omittedPolicyKeys?: readonly string[];
}

export interface ObservedExportAgentTooling {
  readonly skills: Readonly<{
    enabledSkills: readonly ObservedSkillEntry[];
    configuredFolders: readonly string[];
    unresolvedDirectories: readonly Readonly<{
      field: string;
      path: string;
      reason: string;
    }>[];
    disabledSkills: readonly Readonly<{ field: string; name: string }>[];
    bundled?: Readonly<{
      enabled?: boolean;
      include?: readonly string[];
      exclude?: readonly string[];
    }>;
    unsupportedBundledReason?: string;
  }>;
  readonly toolSettings: Readonly<{
    enabledTools?: readonly string[];
    blockedTools: readonly string[];
    openclawToolSearch?: boolean;
    openclawCodeMode?: boolean;
    openclawNotifyOnExit?: boolean;
    memoryCoreDreaming?: boolean;
    hermesPluginControls?: Readonly<{
      auto_apply?: boolean;
      auto_update_check_hours?: number;
      clone_timeout_seconds?: number;
      hook_callback_timeout?: number;
      isolation?: "in_process" | "host";
      load_timeout_seconds?: number;
    }>;
    omittedToolSettings: readonly Readonly<{ field: string; reason: string }>[];
    omittedPlugins: readonly Readonly<{
      id: string;
      sourceField: string;
      path?: string;
      reason: string;
    }>[];
  }>;
  readonly configuredMcpServers?: readonly Readonly<{
    server: string;
    sourceField: string;
  }>[];
  readonly mcp?: ObservedExportMcpState;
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

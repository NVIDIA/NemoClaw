// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { isDeepStrictEqual } from "node:util";
import type {
  V1Alpha1ExportChannelSecretRef,
  V1Alpha1ExportExternalPlugin,
  V1Alpha1ExportIntegration,
  V1Alpha1ExportMessagingSettings,
} from "../../config/v1alpha1-export";
import type { VerifiedExportMessagingChannel } from "./export-evidence";

export type Channel = VerifiedExportMessagingChannel;
/** One endpoint of an OpenShell network policy entry. */
export type PolicyEndpoint = Readonly<Record<string, unknown>>;
export type MessagingAgent = "openclaw" | "hermes";

/** One channel written to the YAML: its native settings, its key, and what the operator checks. */
export interface ChannelExport {
  readonly settings: V1Alpha1ExportMessagingSettings;
  readonly integration: Omit<V1Alpha1ExportIntegration, "credential">;
  /** Slack's app-level token, which v1 holds as an integration of its own. */
  readonly appIntegration?: Omit<V1Alpha1ExportIntegration, "credential">;
  /** The host variable that holds the key, when the harness reads it from another variable. */
  readonly credentialEnv?: string;
  /** The sandbox port of the channel's webhook, which the gateway serves under this name. */
  readonly serviceExposure?: { readonly name: string; readonly targetPort: number };
  /** Endpoints the export writes in the channel's policy entry, beside the integration. */
  readonly policyEndpoints?: readonly PolicyEndpoint[];
  /** What the integration grants in place of the channel's provider-bound policy endpoints. */
  readonly policyNote: string;
  /** A step the operator takes that the YAML cannot carry. */
  readonly operatorNote: string;
  /** Source settings by path that the export does not carry, when the channel has any. */
  readonly sourceOnly?: Readonly<Record<string, unknown>>;
  /**
   * What the source image's patch of the channel's OpenClaw plugin does, when it changes how the
   * channel behaves. v1's image has no NemoClaw patch, and the plugin comes from the volume as
   * published.
   */
  readonly imagePatch?: string;
  /** An OpenClaw plugin that v1's image lacks, which the operator prepares in a volume. */
  readonly plugin?: {
    readonly id: V1Alpha1ExportExternalPlugin;
    readonly package: string;
    /** What the plugin's folder needs beyond the package itself. */
    readonly preparation?: string;
  };
}

/** The request rules of the Slack and Teams presets' REST endpoints. */
export const GET_AND_POST = [
  { allow: { method: "GET", path: "/**" } },
  { allow: { method: "POST", path: "/**" } },
] as const;

/** A mapper returns the channel's export, or the reason the target cannot express it. */
export type ChannelMapper = (channel: Channel, agent: MessagingAgent) => ChannelExport | string;

export const UNKNOWN_SETTING = "it has a setting with no confirmed v1 equivalent.";
export const MISSING_CREDENTIAL = "its credential is not available in the source sandbox.";

/** OpenClaw's native agent ID in a v1 deployment, which every channel binding must name. */
export const OPENCLAW_AGENT_ID = "default";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The object the source wrote at `path`. The source can write several fragments to one path;
 * they merge when their keys differ. Returns undefined for no object or for a repeated key.
 */
export function fragment(channel: Channel, path: string): Record<string, unknown> | undefined {
  const values = channel.render.filter((entry) => entry.path === path).map(({ value }) => value);
  if (values.length === 0 || !values.every(isRecord)) return undefined;
  const merged: Record<string, unknown> = Object.assign({}, ...values);
  const keys = values.reduce((count, value) => count + Object.keys(value).length, 0);
  return keys === Object.keys(merged).length ? merged : undefined;
}

/**
 * True when the source wrote the channel's settings only at the listed fragment paths and
 * `fragment` can read each one, so no fragment is dropped silently.
 */
export function rendersOnly(channel: Channel, paths: readonly string[]): boolean {
  return channel.render.every(
    (entry) => paths.includes(entry.path) && fragment(channel, entry.path) !== undefined,
  );
}

/** True when the source wrote exactly `{ enabled: true }` at `path`. */
export function enablesAt(channel: Channel, path: string): boolean {
  return isDeepStrictEqual(fragment(channel, path), { enabled: true });
}

/**
 * Split a rendered object into the settings the export carries. Returns null when it has a
 * setting that is neither carried nor known to be source-only, so nothing is dropped silently.
 */
export function carried(
  value: Record<string, unknown>,
  carry: readonly string[],
  sourceOnly: readonly string[],
): Record<string, unknown> | null {
  const known = new Set([...carry, ...sourceOnly]);
  if (Object.keys(value).some((key) => !known.has(key))) return null;
  return Object.fromEntries(carry.flatMap((key) => (key in value ? [[key, value[key]]] : [])));
}

/** The channel's environment lines by variable name, or null when a variable is not `known`. */
export function envSettings(
  channel: Channel,
  known: readonly string[],
): Record<string, string> | null {
  const entries = channel.envLines.map((line) => {
    const at = line.indexOf("=");
    return at > 0 ? ([line.slice(0, at), line.slice(at + 1)] as const) : ([line, ""] as const);
  });
  return entries.every(([name]) => known.includes(name)) ? Object.fromEntries(entries) : null;
}

/** The IDs in a comma-separated list, without empty items. */
export function listedIds(csv: string | undefined): string[] {
  return (csv ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

export function secretRef(env: string): V1Alpha1ExportChannelSecretRef {
  return { source: "env", provider: "default", id: env };
}

/** Account settings that point a source OpenClaw channel account at the source sandbox. */
const OPENCLAW_ACCOUNT_SOURCE_ONLY = ["healthMonitor", "proxy"];

/**
 * A source OpenClaw channel account, which the source keeps under `accounts.default`: the access
 * settings named in `carry`, and the settings that serve the source sandbox by their source path.
 * Returns null when the channel has another account or the account has an unknown setting.
 */
export function openClawAccount(
  channelId: string,
  root: Record<string, unknown>,
  carry: readonly string[],
): { access: Record<string, unknown>; sourceOnly: Record<string, unknown> } | null {
  const accounts = root.accounts;
  const account = isRecord(accounts) ? carried(accounts, ["default"], [])?.default : undefined;
  // The export writes the channel enabled, so a channel or account switched off has no mapping.
  if (!isRecord(account) || root.enabled === false || account.enabled === false) return null;
  const access = carried(account, carry, ["enabled", ...OPENCLAW_ACCOUNT_SOURCE_ONLY]);
  if (!access) return null;
  const sourceOnly = Object.fromEntries(
    OPENCLAW_ACCOUNT_SOURCE_ONLY.flatMap((key) =>
      key in account ? [[`channels.${channelId}.accounts.default.${key}`, account[key]]] : [],
    ),
  );
  return { access, sourceOnly };
}

/** True for a policy endpoint that binds a provider of the source sandbox. */
export function isProviderBoundEndpoint(endpoint: unknown): boolean {
  return isRecord(endpoint) && "credential_binding" in endpoint;
}

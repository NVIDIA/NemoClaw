// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { requireHermesPublicPins } from "./hermes-pins";
import { customNativeProvider, isCustomNativeProviderName } from "./custom";
import { normalizeNativeProviderAttachment, type NativeProviderAttachment } from "./contract";
import {
  HOSTED_NATIVE_PROVIDERS,
  hostedNativeProvider,
  type HostedProviderDefinition,
} from "./hosted";

function validatedHostedAttachment(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const receipt = value as Record<string, unknown>;
  if (receipt.custom !== undefined) {
    try {
      const definition = customNativeProvider(receipt.custom);
      const attachment = normalizeNativeProviderAttachment(value, definition);
      return attachment ? { definition, attachment } : undefined;
    } catch {
      return undefined;
    }
  }
  for (const fixed of HOSTED_NATIVE_PROVIDERS) {
    let definition: HostedProviderDefinition;
    try {
      definition = hostedNativeProvider(
        fixed.logicalProvider,
        fixed.logicalProvider === "hermes-provider" && typeof receipt.endpointUrl === "string"
          ? receipt.endpointUrl
          : undefined,
      )!;
      if (definition.endpointUrl) {
        definition = { ...definition, allowedIps: requireHermesPublicPins(receipt.allowedIps) };
      }
    } catch {
      continue;
    }
    const attachment = normalizeNativeProviderAttachment(value, definition);
    if (attachment) return { definition, attachment };
  }
  return undefined;
}

export function hostedNativeProviderForAttachment(
  value: unknown,
): HostedProviderDefinition | undefined {
  return validatedHostedAttachment(value)?.definition;
}

export function normalizeHostedProviderAttachment(
  value: unknown,
): NativeProviderAttachment | undefined {
  return validatedHostedAttachment(value)?.attachment;
}

export function requireHostedProviderAttachment(
  value: unknown,
  provider: string | null | undefined,
): NativeProviderAttachment | undefined {
  if (value === undefined) return undefined;
  const validated = validatedHostedAttachment(value);
  if (!validated || validated.definition.logicalProvider !== provider?.trim())
    throw new Error("Invalid native hosted provider attachment for the selected provider");
  return validated.attachment;
}

export function isNativeHostedProviderName(name: string | null | undefined): boolean {
  return (
    !!name &&
    (isCustomNativeProviderName(name) ||
      HOSTED_NATIVE_PROVIDERS.some((definition) => definition.providerName === name) ||
      /^nemoclaw-hermes-[a-f0-9]{20}-v1$/u.test(name))
  );
}

/** Match a fixed resource name when no endpoint-bound attachment was recorded. */
export function hostedNativeProviderForName(name: string): HostedProviderDefinition | undefined {
  return HOSTED_NATIVE_PROVIDERS.find((entry) => entry.providerName === name);
}

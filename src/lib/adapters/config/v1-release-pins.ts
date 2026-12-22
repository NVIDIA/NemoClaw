// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type * as TypeBoxModule from "typebox" with { "resolution-mode": "import" };
import type * as TypeBoxValue from "typebox/value" with { "resolution-mode": "import" };
import { isImmutableImageReference, type ImmutableImageReference } from "../../config/model";
import type { V1Alpha1FabricHarnessKind } from "../../config/v1alpha1-export";

const { Type } = require("typebox") as typeof TypeBoxModule;
const { Check } = require("typebox/value") as typeof TypeBoxValue;

const RELEASES = "https://github.com/NVIDIA/NemoClaw/releases/download";
const LATEST_RELEASE = "https://github.com/NVIDIA/NemoClaw/releases/latest";
const LATEST_RELEASE_TAG =
  /^https:\/\/github\.com\/NVIDIA\/NemoClaw\/releases\/tag\/(v\d+\.\d+\.\d+)$/u;
const RELEASE_TAG = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const RELEASE_ASSET_ORIGIN = "https://release-assets.githubusercontent.com";
const RELEASE_IMAGE_PREFIX = "ghcr.io/nvidia/nemoclaw/v1/";
const MAX_PINS_BYTES = 1024 * 1024;
const PINS_TIMEOUT_MS = 5_000;

const ReleasePinsSchema = Type.Object({ release: Type.String() });
const AgentPinsSchema = Type.Object({
  agentImages: Type.Array(
    Type.Object({ reference: Type.String(), adapters: Type.Array(Type.String()) }),
  ),
  components: Type.Optional(
    Type.Record(Type.String(), Type.Object({ image: Type.Optional(Type.String()) })),
  ),
});

const VllmPinSchema = Type.Object({
  components: Type.Object({
    vllm: Type.Object({ version: Type.String(), image: Type.String() }),
  }),
});

/** The release's `ollama-proxy` component: the proxy v1 runs in front of an existing Ollama. */
const OLLAMA_PROXY_IMAGE_PREFIX = `${RELEASE_IMAGE_PREFIX}ollama-proxy@`;

export type V1ImagePin =
  | {
      readonly kind: "pinned";
      readonly reference: ImmutableImageReference;
      readonly ollamaProxyReference?: string;
    }
  | { readonly kind: "asset-unavailable" | "no-suitable-pin" };

const noSuitablePin = { kind: "no-suitable-pin" } as const;
const assetUnavailable = { kind: "asset-unavailable" } as const;

export interface V1ImagePins {
  readonly agent: V1ImagePin;
  readonly vllm: V1ImagePin;
}

async function downloadPins(release: string): Promise<unknown> {
  const options = {
    redirect: "manual",
    credentials: "omit",
    signal: AbortSignal.timeout(PINS_TIMEOUT_MS),
  } as const;
  let response = await fetch(
    `${RELEASES}/${encodeURIComponent(release)}/version-pins.json`,
    options,
  );
  if (response.status === 302) {
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (location === null || new URL(location).origin !== RELEASE_ASSET_ORIGIN) return undefined;
    response = await fetch(location, options);
  }
  if (!response.ok || response.body === null) {
    await response.body?.cancel();
    return undefined;
  }
  return parsePinsBody(response.body);
}

async function parsePinsBody(body: NonNullable<Response["body"]>): Promise<unknown> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PINS_BYTES) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks, size).toString("utf8")) as unknown;
}

/** Whether a value is an Agent Configs release tag, such as `v0.1.1` or `v0.1.2-rc.3`. */
export function isV1ReleaseTag(value: string): boolean {
  return RELEASE_TAG.test(value);
}

/** Read the latest published (non-prerelease) release tag from GitHub's redirect. */
export async function latestV1Release(): Promise<string | undefined> {
  try {
    const response = await fetch(LATEST_RELEASE, {
      method: "HEAD",
      redirect: "manual",
      credentials: "omit",
      signal: AbortSignal.timeout(PINS_TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (response.status !== 302) return undefined;
    return LATEST_RELEASE_TAG.exec(response.headers.get("location") ?? "")?.[1];
  } catch {
    return undefined;
  }
}

function agentImagePin(pins: unknown, adapter: V1Alpha1FabricHarnessKind): V1ImagePin {
  if (!Check(AgentPinsSchema, pins)) return noSuitablePin;
  const matches = new Set(
    pins.agentImages
      .filter(({ adapters }) => adapters.includes(adapter))
      .map(({ reference }) => reference),
  );
  const [reference] = matches;
  return matches.size === 1 &&
    isImmutableImageReference(reference) &&
    reference.startsWith(RELEASE_IMAGE_PREFIX)
    ? { kind: "pinned", reference, ...ollamaProxyPin(pins) }
    : noSuitablePin;
}

function ollamaProxyPin(pins: TypeBoxModule.Static<typeof AgentPinsSchema>): {
  readonly ollamaProxyReference?: string;
} {
  const image = pins.components?.["ollama-proxy"]?.image;
  return isImmutableImageReference(image) && image.startsWith(OLLAMA_PROXY_IMAGE_PREFIX)
    ? { ollamaProxyReference: image }
    : {};
}

function vllmImagePin(pins: unknown, release: string): V1ImagePin {
  if (!Check(VllmPinSchema, pins)) return noSuitablePin;
  const { image, version } = pins.components.vllm;
  return version === release &&
    isImmutableImageReference(image) &&
    image.startsWith(`${RELEASE_IMAGE_PREFIX}vllm@sha256:`)
    ? { kind: "pinned", reference: image }
    : noSuitablePin;
}

export async function lookupV1ImagePins(
  release: string,
  adapter: V1Alpha1FabricHarnessKind,
): Promise<V1ImagePins> {
  // Never build a request URL from a value that isn't a release tag.
  if (!isV1ReleaseTag(release)) return { agent: assetUnavailable, vllm: assetUnavailable };
  let pins: unknown;
  try {
    pins = await downloadPins(release);
  } catch {
    return { agent: assetUnavailable, vllm: assetUnavailable };
  }
  if (pins === undefined) return { agent: assetUnavailable, vllm: assetUnavailable };
  if (!Check(ReleasePinsSchema, pins) || pins.release !== release) {
    return { agent: noSuitablePin, vllm: noSuitablePin };
  }
  return { agent: agentImagePin(pins, adapter), vllm: vllmImagePin(pins, release) };
}

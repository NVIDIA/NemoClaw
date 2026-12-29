// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  assertSwitchyardInferenceAuthority,
  validateSwitchyardBindingState,
} from "../../hermes-switchyard-routing";

/** Bind provider-role observations to the same selection that the registry publishes. */
export function requireSwitchyardBindingForSelection(
  entry: Pick<
    SandboxEntry,
    | "provider"
    | "model"
    | "hermesSwitchyard"
    | "registeredInferenceProviderAttachment"
    | "nativeLocalProviderAttachment"
    | "nativeNvidiaProviderAttachment"
    | "nativeHostedProviderAttachment"
  >,
): SandboxEntry["hermesSwitchyard"] {
  assertSwitchyardInferenceAuthority(entry);
  if (entry.hermesSwitchyard === undefined) return undefined;
  const state = validateSwitchyardBindingState(entry.hermesSwitchyard);
  if (
    entry.provider !== state.routing.capable.provider ||
    entry.model !== state.routing.capable.model
  )
    throw new Error("Switchyard selection does not match its provider binding state.");
  return state;
}

import {
  normalizeNativeLocalProviderAttachment,
  usesNativeLocalInference,
  usesNativeLocalInferenceForAgent,
} from "../../inference/native-local/contract";

import { isDeepStrictEqual } from "node:util";

import { normalizeInferenceSelection, type InferenceSelection } from "../../inference/selection";
import { recordedNativeProviderAttachment } from "../../inference/native-provider/recorded-selection";
import { recordedRegisteredInferenceProviderAttachment } from "../../inference/native-provider/registered";
import { hostedNativeProvider } from "../../inference/native-provider/hosted";
import { requireHostedProviderAttachment } from "../../inference/native-provider/hosted-attachment";
import { normalizeNativeNvidiaProviderAttachment } from "../../inference/native-nvidia";
import { isWebSearchProvider } from "../../inference/web-search/provider";
import {
  normalizePendingSandboxCreateIdentity,
  pendingCreateCleanupAuthorityMatches,
  withVerifiedCreateCheckpoint,
} from "./pending-create-identity";
import type { SandboxEntry } from "./types";

const ROUTE_RESERVATION_KEYS = new Set<keyof SandboxEntry>([
  "credentialEnv",
  "agent",
  "hostMounts",
  "dashboardPort",
  "endpointSource",
  "endpointUrl",
  "gatewayName",
  "gatewayPort",
  "hostLocalInferenceProvenance",
  "hostLocalInferenceReceipt",
  "lifecycleGeneration",
  "lifecycleLiveIdentityFingerprint",
  "model",
  "name",
  "nativeLocalProviderAttachment",
  "nativeNvidiaProviderAttachment",
  "nativeHostedProviderAttachment",
  "registeredInferenceProviderAttachment",
  "hermesSwitchyard",
  "openshellDriver",
  "pendingRouteReservation",
  "pendingCreateIdentity",
  "preferredInferenceApi",
  "provider",
  "reservationSessionId",
  "webSearchEnabled",
  "webSearchProvider",
]);

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;

function verifiedCreateCheckpointClass(
  entry: SandboxEntry,
): "absent" | "valid" | "malformed" | "sandbox-authority" {
  let checkpoint;
  try {
    checkpoint = normalizePendingSandboxCreateIdentity(entry.pendingCreateIdentity);
  } catch {
    return "malformed";
  }
  const hasLifecycleAuthority =
    entry.lifecycleGeneration !== undefined ||
    entry.lifecycleLiveIdentityFingerprint !== undefined ||
    entry.agent !== undefined ||
    entry.hostMounts !== undefined;
  if (!checkpoint) return hasLifecycleAuthority ? "sandbox-authority" : "absent";
  if (
    !pendingCreateCleanupAuthorityMatches(checkpoint, entry) ||
    (checkpoint.cleanupAuthority === undefined &&
      (entry.agent !== undefined || entry.hostMounts !== undefined)) ||
    (checkpoint.cleanupAuthority !== undefined && entry.hostMounts === undefined)
  )
    return "malformed";
  return entry.name === checkpoint.sandboxName &&
    entry.gatewayName === checkpoint.gatewayName &&
    entry.gatewayPort === checkpoint.gatewayPort &&
    entry.lifecycleGeneration === checkpoint.lifecycleGeneration &&
    entry.lifecycleLiveIdentityFingerprint === checkpoint.sandboxIdentityFingerprint
    ? "valid"
    : "malformed";
}

function validCarriedRouteMetadata(entry: SandboxEntry): boolean {
  try {
    requireHostedProviderAttachment(entry.nativeHostedProviderAttachment, entry.provider);
    recordedRegisteredInferenceProviderAttachment(entry);
  } catch {
    return false;
  }

  if (
    entry.dashboardPort !== undefined &&
    entry.dashboardPort !== null &&
    (!Number.isSafeInteger(entry.dashboardPort) ||
      entry.dashboardPort < 1 ||
      entry.dashboardPort > 65_535)
  ) {
    return false;
  }
  if (entry.webSearchEnabled !== undefined && typeof entry.webSearchEnabled !== "boolean") {
    return false;
  }
  if (
    entry.nativeLocalProviderAttachment !== undefined &&
    !normalizeNativeLocalProviderAttachment(entry.nativeLocalProviderAttachment)
  )
    return false;
  if (
    entry.nativeNvidiaProviderAttachment !== undefined &&
    !normalizeNativeNvidiaProviderAttachment(entry.nativeNvidiaProviderAttachment)
  ) {
    return false;
  }
  return (
    entry.webSearchProvider === undefined ||
    entry.webSearchProvider === null ||
    isWebSearchProvider(entry.webSearchProvider)
  );
}

export interface SandboxInferenceRouteReservationAuthority {
  readonly sandboxName: string;
  readonly gatewayName: string;
  readonly sessionId: string;
  readonly selection: InferenceSelection;
}

export interface QualifiedSandboxInferenceRouteReservation {
  readonly authority: SandboxInferenceRouteReservationAuthority;
  readonly entry: SandboxEntry;
}

/** Exact pending row admitted for one sandbox create transaction. */
export interface QualifiedPendingSandboxCreateReservation {
  readonly authority: SandboxInferenceRouteReservationAuthority;
  readonly entry: SandboxEntry;
}

export type SandboxInferenceRouteReservationDisposition =
  | { readonly kind: "missing" }
  | {
      readonly kind: "owned";
      readonly reservation: QualifiedSandboxInferenceRouteReservation;
    }
  | { readonly kind: "not-reservation" }
  | { readonly kind: "conflict"; readonly detail: string };

export function normalizeSandboxInferenceRouteSelection(input: InferenceSelection) {
  const normalized = normalizeInferenceSelection(input);
  return {
    provider: normalized.provider,
    model: normalized.model,
    endpointUrl: normalized.endpointUrl,
    endpointSource: normalized.endpointSource,
    credentialEnv: normalized.credentialEnv,
    preferredInferenceApi: normalized.preferredInferenceApi,
  };
}

/** Admit the full pending row used by a create, including preserved rebuild metadata. */
export function qualifyPendingSandboxCreateReservation(
  authority: SandboxInferenceRouteReservationAuthority,
  entry: SandboxEntry | null,
): QualifiedPendingSandboxCreateReservation {
  if (
    !entry ||
    entry.pendingRouteReservation !== true ||
    !authority.sessionId ||
    entry.reservationSessionId !== authority.sessionId ||
    entry.name !== authority.sandboxName ||
    entry.gatewayName !== authority.gatewayName ||
    !isDeepStrictEqual(
      normalizeSandboxInferenceRouteSelection(normalizeInferenceSelection(entry)),
      normalizeSandboxInferenceRouteSelection(authority.selection),
    )
  ) {
    throw new Error("The sandbox create route reservation is not owned by this onboarding session");
  }
  return {
    authority: structuredClone(authority),
    entry: structuredClone(entry),
  };
}

/** Compare the complete admitted create reservation before its first checkpoint write. */
export function isCurrentPendingSandboxCreateReservation(
  reservation: QualifiedPendingSandboxCreateReservation,
  entry: SandboxEntry | null,
): boolean {
  if (!entry) return false;
  try {
    const qualified = qualifyPendingSandboxCreateReservation(reservation.authority, entry);
    return isDeepStrictEqual(qualified.entry, reservation.entry);
  } catch {
    return false;
  }
}

/**
 * True only for an inference route reserved before sandbox registration.
 *
 * Structural parameter (only the two fields it reads) so display-layer entry
 * types that omit the rest of the durable registry shape can reuse this single
 * source of truth instead of re-deriving the predicate (#7609).
 */
export function isRouteOnlySandboxReservation(entry: {
  pendingRouteReservation?: true;
  createdAt?: string;
}): boolean {
  return entry.pendingRouteReservation === true && entry.createdAt === undefined;
}

/** True only for a completed registry entry available to normal sandbox consumers. */
export function isPublishedSandboxRegistration(entry: { pendingRouteReservation?: true }): boolean {
  return entry.pendingRouteReservation !== true;
}

/** True when an entry participates in the inference route shared by its gateway. */
export function isSharedGatewayRouteParticipant(entry: {
  nativeLocalProviderAttachment?: unknown;
  registeredInferenceProviderAttachment?: unknown;
  name?: string;
  gatewayName?: string | null;
  endpointUrl?: string | null;
  preferredInferenceApi?: string | null;
  credentialEnv?: string | null;
  nimContainer?: string | null;
  pendingRouteReservation?: true;
  createdAt?: string;
  provider?: string | null;
  model?: string | null;
}): boolean {
  try {
    if (recordedRegisteredInferenceProviderAttachment(entry)) return false;
  } catch {
    // Unproven native identity must not bypass shared-route conflict checks.
    return true;
  }
  const ownedLocalNim = entry.provider === "vllm-local" && Boolean(entry.nimContainer?.trim());
  if (!ownedLocalNim && normalizeNativeLocalProviderAttachment(entry.nativeLocalProviderAttachment))
    return false;
  if (isPublishedSandboxRegistration(entry)) return true;
  return (
    isRouteOnlySandboxReservation(entry) &&
    typeof entry.provider === "string" &&
    entry.provider.trim().length > 0 &&
    typeof entry.model === "string" &&
    entry.model.trim().length > 0
  );
}

/** Return true only when the pending inference route reservation belongs to the exact onboarding session. */
export function isPendingReservationForSession(
  entry: {
    pendingRouteReservation?: true;
    reservationSessionId?: string;
  } | null,
  sessionId: string | null | undefined,
): boolean {
  return (
    entry?.pendingRouteReservation === true &&
    Boolean(sessionId) &&
    entry.reservationSessionId === sessionId
  );
}

/** Qualify one exact pending route reservation without granting sandbox authority. */
export function classifySandboxInferenceRouteReservation(
  authority: SandboxInferenceRouteReservationAuthority,
  entry: SandboxEntry | null,
): SandboxInferenceRouteReservationDisposition {
  if (!entry) return { kind: "missing" };
  if (entry.pendingRouteReservation !== true) return { kind: "not-reservation" };
  if (!isRouteOnlySandboxReservation(entry)) {
    return {
      kind: "conflict",
      detail: "the inference route reservation is already completed",
    };
  }
  if (!isPendingReservationForSession(entry, authority.sessionId)) {
    return {
      kind: "conflict",
      detail: "the inference route reservation belongs to another onboarding session",
    };
  }
  if (Object.keys(entry).some((key) => !ROUTE_RESERVATION_KEYS.has(key as keyof SandboxEntry))) {
    return {
      kind: "conflict",
      detail: "the inference route reservation has sandbox authority",
    };
  }
  const checkpointClass = verifiedCreateCheckpointClass(entry);
  if (checkpointClass === "sandbox-authority") {
    return {
      kind: "conflict",
      detail: "the inference route reservation has sandbox authority",
    };
  }
  if (checkpointClass === "malformed") {
    return {
      kind: "conflict",
      detail: "the inference route reservation verified create checkpoint is malformed",
    };
  }
  if (!validCarriedRouteMetadata(entry)) {
    return {
      kind: "conflict",
      detail: "the inference route reservation carry metadata is malformed",
    };
  }
  if (entry.name !== authority.sandboxName || entry.gatewayName !== authority.gatewayName) {
    return {
      kind: "conflict",
      detail: "the inference route reservation has another sandbox or gateway",
    };
  }
  const expectedSelection = normalizeSandboxInferenceRouteSelection(authority.selection);
  if (
    !authority.sessionId ||
    authority.sessionId.length > 256 ||
    CONTROL_CHARACTER.test(authority.sessionId) ||
    !expectedSelection.provider ||
    !expectedSelection.model ||
    !isDeepStrictEqual(
      normalizeSandboxInferenceRouteSelection(normalizeInferenceSelection(entry)),
      expectedSelection,
    )
  ) {
    return {
      kind: "conflict",
      detail: "the inference route reservation has another route",
    };
  }
  if (
    (entry.gatewayPort !== undefined &&
      (typeof entry.gatewayPort !== "number" ||
        !Number.isSafeInteger(entry.gatewayPort) ||
        entry.gatewayPort < 1 ||
        entry.gatewayPort > 65_535)) ||
    (entry.openshellDriver !== undefined &&
      (typeof entry.openshellDriver !== "string" || entry.openshellDriver.length === 0)) ||
    (entry.hostLocalInferenceReceipt !== undefined &&
      entry.hostLocalInferenceReceipt !== null &&
      (typeof entry.hostLocalInferenceReceipt !== "string" ||
        entry.hostLocalInferenceReceipt.length === 0)) ||
    (entry.hostLocalInferenceProvenance !== undefined &&
      (typeof entry.hostLocalInferenceProvenance !== "object" ||
        entry.hostLocalInferenceProvenance === null ||
        Array.isArray(entry.hostLocalInferenceProvenance) ||
        typeof entry.hostLocalInferenceReceipt !== "string"))
  ) {
    return {
      kind: "conflict",
      detail: "the inference route reservation is malformed",
    };
  }
  return {
    kind: "owned",
    reservation: {
      authority: {
        ...authority,
        selection: { ...authority.selection },
      },
      entry: structuredClone(entry),
    },
  };
}

/** Requalify the same reservation generation before a protected operation. */
export function isCurrentSandboxInferenceRouteReservation(
  reservation: QualifiedSandboxInferenceRouteReservation,
  entry: SandboxEntry | null,
): boolean {
  const current = classifySandboxInferenceRouteReservation(reservation.authority, entry);
  if (current.kind !== "owned") return false;
  let checkpoint;
  let admittedCheckpoint;
  try {
    checkpoint = normalizePendingSandboxCreateIdentity(
      current.reservation.entry.pendingCreateIdentity,
    );
    admittedCheckpoint = normalizePendingSandboxCreateIdentity(
      reservation.entry.pendingCreateIdentity,
    );
  } catch {
    return false;
  }
  if (admittedCheckpoint) {
    return isDeepStrictEqual(current.reservation.entry, reservation.entry);
  }
  try {
    const expected = checkpoint
      ? withVerifiedCreateCheckpoint(reservation.entry, checkpoint)
      : reservation.entry;
    return isDeepStrictEqual(current.reservation.entry, expected);
  } catch {
    return false;
  }
}

/** Require the final registration to preserve the route selected by the reservation. */
export function sandboxRegistrationMatchesInferenceRouteReservation(
  entry: SandboxEntry,
  reservation: QualifiedSandboxInferenceRouteReservation,
): boolean {
  return (
    entry.name === reservation.authority.sandboxName &&
    entry.gatewayName === reservation.authority.gatewayName &&
    entry.pendingRouteReservation !== true &&
    isDeepStrictEqual(
      normalizeSandboxInferenceRouteSelection(normalizeInferenceSelection(entry)),
      normalizeSandboxInferenceRouteSelection(reservation.authority.selection),
    )
  );
}

export { normalizeNativeLocalProviderAttachment };

/** A model-only reservation keeps the selected operator provider's binding. */
export function retainedRegisteredInferenceProviderAttachment(
  existing: SandboxEntry | undefined,
  selection: Pick<
    SandboxEntry,
    "provider" | "endpointUrl" | "credentialEnv" | "preferredInferenceApi" | "gatewayName"
  >,
): SandboxEntry["registeredInferenceProviderAttachment"] {
  if (!existing?.registeredInferenceProviderAttachment) return undefined;
  try {
    return recordedRegisteredInferenceProviderAttachment({ ...existing, ...selection });
  } catch {
    return undefined;
  }
}

/** Keep a native attachment only when reusing its recorded route and gateway. */
export function retainedNativeLocalProviderAttachment(
  existing: SandboxEntry | undefined,
  selection: Pick<InferenceSelection, "provider" | "endpointUrl"> & {
    gatewayName: string;
  },
): SandboxEntry["nativeLocalProviderAttachment"] {
  return existing &&
    !(selection.provider === "vllm-local" && existing.nimContainer) &&
    (usesNativeLocalInference(selection.provider, selection.endpointUrl) ||
      usesNativeLocalInferenceForAgent(
        existing.agent,
        selection.provider,
        selection.endpointUrl,
      )) &&
    selection.provider === existing.provider &&
    selection.endpointUrl === existing.endpointUrl &&
    selection.gatewayName === existing.gatewayName
    ? existing.nativeLocalProviderAttachment
    : undefined;
}

/** Preserve only the selected hosted provider's validated registration/reservation identity. */
export function nativeHostedReservationAttachment(
  value: unknown,
  provider: string | null | undefined,
  previous?: SandboxEntry,
  selection?: Pick<
    SandboxEntry,
    "provider" | "endpointUrl" | "credentialEnv" | "preferredInferenceApi" | "gatewayName"
  >,
) {
  const receipt = requireHostedProviderAttachment(value, provider);
  if (receipt) return receipt;
  if (!previous || previous.provider !== provider) return undefined;
  const retained = requireHostedProviderAttachment(
    previous.nativeHostedProviderAttachment,
    provider,
  );
  if (retained?.custom) {
    if (
      !selection?.endpointUrl ||
      !selection.credentialEnv ||
      !selection.preferredInferenceApi ||
      selection.gatewayName !== previous.gatewayName
    )
      return undefined;
    try {
      return recordedNativeProviderAttachment({
        ...selection,
        nativeHostedProviderAttachment: retained,
      });
    } catch {
      // A changed binding needs new authority from provider setup.
      return undefined;
    }
  }
  return hostedNativeProvider(provider) ? retained : undefined;
}

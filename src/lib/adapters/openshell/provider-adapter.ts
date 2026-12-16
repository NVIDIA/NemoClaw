// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { CheckedInProviderProfileContract } from "./provider-profile";

import type { OpenShellGatewayTarget } from "./sandbox-observer";

export type OpenShellProviderCommandReason =
  | "already_exists"
  | "attached"
  | "conflict"
  | "failed"
  | "invalid_request"
  | "not_found"
  | "profile_incompatible"
  | "sandbox_not_found"
  | "uncertain";

export type OpenShellProviderTransportReason =
  | "connection_loss"
  | "identity_mismatch"
  | "process_start"
  | "unreachable";

export type OpenShellProviderError =
  | Readonly<{
      kind: "authentication" | "schema" | "timeout" | "validation";
      message: string;
    }>
  | Readonly<{
      kind: "transport";
      reason: OpenShellProviderTransportReason;
      message: string;
    }>
  | Readonly<{
      kind: "command";
      reason: OpenShellProviderCommandReason;
      message: string;
      attachedSandboxes?: readonly string[];
    }>;

export type OpenShellProviderResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; error: OpenShellProviderError }>;

export type OpenShellProviderMutationResult =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; error: OpenShellProviderError }>;

export type OpenShellProviderProfileOperation = "read" | "inspect" | "import" | "verify";

export type OpenShellProviderProfileMutationResult =
  | Readonly<{ ok: true }>
  | Readonly<{
      ok: false;
      error: OpenShellProviderError;
      operation?: OpenShellProviderProfileOperation;
    }>;

export type OpenShellProviderRequest = Readonly<{
  target: OpenShellGatewayTarget;
  timeoutMs?: number;
}>;

export type OpenShellProviderInventory = Readonly<{
  names: readonly string[];
}>;

export type OpenShellProviderAttachmentInventory = Readonly<{
  names: readonly string[];
}>;

export type OpenShellProviderDetach = Readonly<{
  changed: boolean;
}>;

export type OpenShellProviderMetadata = Readonly<{
  name: string;
  type: string;
  credentialKeys: readonly string[];
  configKeys: readonly string[];
  /** Present only when the caller requests OpenShell's non-secret expiry metadata. */
  credentialExpiresAtMs?: Readonly<Record<string, number>>;
  revision?: Readonly<{
    id: string;
    resourceVersion: number;
  }> | null;
}>;

export type OpenShellProviderProfileInspection = Readonly<{
  credentialKeys: readonly string[];
}>;

export type CreateOpenShellProviderRequest = OpenShellProviderRequest &
  Readonly<{
    name: string;
    type: string;
    credentials: readonly Readonly<{ name: string; value: string }>[];
    config: readonly Readonly<{ key: string; value: string }>[];
    fromExisting: boolean;
  }>;

export type GetOpenShellProviderRequest = OpenShellProviderRequest &
  Readonly<{
    providerName: string;
    includeCredentialExpirations?: boolean;
  }>;

export type UpdateOpenShellProviderRequest = OpenShellProviderRequest &
  Readonly<{
    providerName: string;
    credentials: readonly Readonly<{ name: string; value: string }>[];
    config: readonly Readonly<{ key: string; value: string }>[];
  }>;

export type ImportOpenShellProviderProfileRequest = OpenShellProviderRequest &
  Readonly<{
    profilePath: string;
  }>;

export type InspectOpenShellProviderProfileRequest = OpenShellProviderRequest &
  Readonly<{
    profileType: string;
    expectedProfile?: CheckedInProviderProfileContract;
    /** Verify operator-owned registration inputs and retain an advisory profile snapshot. */
    registrationCredentials?: readonly string[] | "from-existing";
  }>;

export type DeleteOpenShellProviderRequest = OpenShellProviderRequest &
  Readonly<{
    providerName: string;
  }>;

export type DetachOpenShellProviderRequest = DeleteOpenShellProviderRequest &
  Readonly<{
    sandboxName: string;
  }>;

export type AttachOpenShellProviderRequest = DetachOpenShellProviderRequest;

export type ListOpenShellProviderAttachmentsRequest = OpenShellProviderRequest &
  Readonly<{
    sandboxName: string;
  }>;

export type ConfigureOpenShellProviderRefreshRequest = GetOpenShellProviderRequest &
  Readonly<{
    credentialKey: string;
    strategy: string;
    material: readonly Readonly<{ key: string; value: string }>[];
    secretMaterial: readonly Readonly<{ key: string; value: string }>[];
  }>;

export type GetOpenShellProviderRefreshStatusRequest = GetOpenShellProviderRequest &
  Readonly<{
    credentialKey: string;
  }>;

export type RotateOpenShellProviderRefreshRequest = GetOpenShellProviderRefreshStatusRequest;

export type OpenShellProviderRefreshStatus = Readonly<{
  status: string | null;
}>;

/** Transport-neutral provider operations used by NemoClaw consumers. */
export interface OpenShellProviderAdapter {
  ensureProviderPolicyComposition(
    request: OpenShellProviderRequest,
  ): Promise<OpenShellProviderResult<void>>;
  listProviders(
    request: OpenShellProviderRequest,
  ): Promise<OpenShellProviderResult<OpenShellProviderInventory>>;

  createProvider(request: CreateOpenShellProviderRequest): Promise<OpenShellProviderMutationResult>;

  getProvider(
    request: GetOpenShellProviderRequest,
  ): Promise<OpenShellProviderResult<OpenShellProviderMetadata>>;

  updateProvider(request: UpdateOpenShellProviderRequest): Promise<OpenShellProviderMutationResult>;

  importProviderProfile(
    request: ImportOpenShellProviderProfileRequest,
  ): OpenShellProviderProfileMutationResult | Promise<OpenShellProviderProfileMutationResult>;

  inspectProviderProfile(
    request: InspectOpenShellProviderProfileRequest,
  ): Promise<OpenShellProviderResult<OpenShellProviderProfileInspection>>;

  deleteProvider(request: DeleteOpenShellProviderRequest): Promise<OpenShellProviderMutationResult>;

  detachProvider(
    request: DetachOpenShellProviderRequest,
  ): Promise<OpenShellProviderResult<OpenShellProviderDetach>>;

  attachProvider(request: AttachOpenShellProviderRequest): Promise<OpenShellProviderMutationResult>;

  listProviderAttachments(
    request: ListOpenShellProviderAttachmentsRequest,
  ): Promise<OpenShellProviderResult<OpenShellProviderAttachmentInventory>>;

  configureProviderRefresh(
    request: ConfigureOpenShellProviderRefreshRequest,
  ): Promise<OpenShellProviderMutationResult>;

  getProviderRefreshStatus(
    request: GetOpenShellProviderRefreshStatusRequest,
  ): Promise<OpenShellProviderResult<OpenShellProviderRefreshStatus>>;

  /** Optional: only the messaging applier needs it. */
  rotateProviderRefresh?(
    request: RotateOpenShellProviderRefreshRequest,
  ): Promise<OpenShellProviderMutationResult>;
}

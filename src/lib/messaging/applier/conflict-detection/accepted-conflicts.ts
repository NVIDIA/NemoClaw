// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Shared-credential conflicts that `channels add --force` accepted for one
 * sandbox, carried into the rebuild that command offers so the rebuild's
 * conflict checks apply the forced channel instead of refusing it (#14072).
 *
 * Only that offered rebuild opens this scope. Standalone `rebuild` and
 * `onboard` run outside it, and incomplete checks and pre-enable hook
 * conflicts still abort inside it. This module stays dependency-free so the
 * policy-channel boundary can load it without the onboarding graph.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import type { ConflictMatch } from "./types";

export type AcceptedMessagingConflict = ConflictMatch & { readonly reason: "matching-token" };

// Keep credential evidence out of the public conflict record, logs and serialized plans.
const verifiedCredentials = new WeakMap<ConflictMatch, ReadonlyMap<string, string>>();

export function verifiedCredentialConflict(
  channel: string,
  sandbox: string,
  credentials: ReadonlyMap<string, string>,
): AcceptedMessagingConflict {
  const conflict = Object.freeze({ channel, sandbox, reason: "matching-token" } as const);
  verifiedCredentials.set(conflict, new Map(credentials));
  return conflict;
}

export function hasVerifiedCredentialMatch(
  conflict: ConflictMatch,
): conflict is AcceptedMessagingConflict {
  return (verifiedCredentials.get(conflict)?.size ?? 0) > 0;
}

interface AcceptedMessagingConflictScope {
  readonly sandboxName: string;
  readonly conflicts: readonly {
    readonly channel: string;
    readonly sandbox: string;
    readonly credentials: ReadonlyMap<string, string> | undefined;
  }[];
}

const acceptedConflictScope = new AsyncLocalStorage<AcceptedMessagingConflictScope>();

export function withAcceptedMessagingConflicts<T>(
  sandboxName: string,
  conflicts: readonly AcceptedMessagingConflict[],
  operation: () => Promise<T>,
): Promise<T> {
  return acceptedConflictScope.run(
    {
      sandboxName,
      conflicts: conflicts.map((conflict) => ({
        channel: conflict.channel,
        sandbox: conflict.sandbox,
        credentials: verifiedCredentials.get(conflict),
      })),
    },
    operation,
  );
}

export function isAcceptedMessagingConflict(sandboxName: string, conflict: ConflictMatch): boolean {
  const scope = acceptedConflictScope.getStore();
  const observed = verifiedCredentials.get(conflict);
  if (conflict.reason !== "matching-token" || scope?.sandboxName !== sandboxName || !observed?.size)
    return false;
  return scope.conflicts.some(
    (accepted) =>
      accepted.channel === conflict.channel &&
      accepted.sandbox === conflict.sandbox &&
      accepted.credentials?.size === observed.size &&
      [...observed].every(([key, hash]) => accepted.credentials?.get(key) === hash),
  );
}

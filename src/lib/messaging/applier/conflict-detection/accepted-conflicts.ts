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

interface AcceptedMessagingConflictScope {
  readonly sandboxName: string;
  readonly conflicts: readonly AcceptedMessagingConflict[];
}

const acceptedConflictScope = new AsyncLocalStorage<AcceptedMessagingConflictScope>();

export function withAcceptedMessagingConflicts<T>(
  sandboxName: string,
  conflicts: readonly AcceptedMessagingConflict[],
  operation: () => Promise<T>,
): Promise<T> {
  const scope = {
    sandboxName,
    conflicts: conflicts.map((conflict) => ({ ...conflict })),
  };
  return acceptedConflictScope.run(scope, operation);
}

export function isAcceptedMessagingConflict(sandboxName: string, conflict: ConflictMatch): boolean {
  const scope = acceptedConflictScope.getStore();
  return (
    conflict.reason === "matching-token" &&
    scope?.sandboxName === sandboxName &&
    scope.conflicts.some(
      (accepted) =>
        accepted.channel === conflict.channel &&
        accepted.sandbox === conflict.sandbox &&
        accepted.reason === conflict.reason,
    )
  );
}

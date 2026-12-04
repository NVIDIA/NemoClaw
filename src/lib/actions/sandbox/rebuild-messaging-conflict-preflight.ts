// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Rebuild-time messaging credential conflict preflight (#5954).
 *
 * Check the staged plan before backup and deletion so a conflict leaves the
 * original sandbox intact (#2273). Recreation checks the credentials again.
 * Both checks run non-interactively. Only the rebuild offered by
 * `channels add --force` can carry a verified match for the accepted peer,
 * channel and credential hashes through both checks. An unaccepted match,
 * an incomplete required check or a pre-enable hook conflict stops the rebuild.
 */

import type { SandboxMessagingPlan } from "../../messaging/manifest";
import type { MessagingHookRegistry } from "../../messaging/hooks";
import type { OpenShellRuntimeSelection } from "../../adapters/openshell/runtime-selection";
import { createMessagingHostForwardPreEnableHookRegistry } from "../../onboard/messaging-host-forward";
import {
  enforceMessagingChannelConflicts as defaultEnforceMessagingChannelConflicts,
  type MessagingConflictGuardDeps,
} from "../../onboard/messaging-conflict-guard";

export interface RebuildMessagingConflictPreflightDeps {
  readonly sandboxName: string;
  /** OpenShell gateway registration name this sandbox is bound to. */
  readonly gatewayName: string;
  readonly registry: MessagingConflictGuardDeps["registry"];
  readonly cliName: () => string;
  readonly log: (message: string) => void;
  readonly error: (message: string) => void;
  readonly preEnableHookRegistry?: MessagingHookRegistry;
  readonly runtimeSelection?: OpenShellRuntimeSelection;
  /**
   * Abort the rebuild while leaving the sandbox intact (rebuild's `bail`).
   * Must not return — it either throws or exits the process.
   */
  readonly bail: (message: string, code?: number) => never;
  /** Injectable for tests; defaults to the shared onboard conflict guard. */
  readonly enforceMessagingChannelConflicts?: (deps: MessagingConflictGuardDeps) => Promise<void>;
}

export async function preflightRebuildMessagingConflicts(
  plan: SandboxMessagingPlan | null,
  deps: RebuildMessagingConflictPreflightDeps,
): Promise<void> {
  if (!plan) return;

  const enforce = deps.enforceMessagingChannelConflicts ?? defaultEnforceMessagingChannelConflicts;

  await enforce({
    sandboxName: deps.sandboxName,
    gatewayName: deps.gatewayName,
    currentPlan: plan,
    // The staged plan already carries this sandbox's `channels stop` set in
    // `plan.disabledChannels`, which the guard folds in; nothing extra to add.
    registry: deps.registry,
    isNonInteractive: () => true,
    promptContinue: async () => false,
    cliName: deps.cliName,
    log: deps.log,
    error: deps.error,
    preEnableHookRegistry:
      deps.preEnableHookRegistry ??
      createMessagingHostForwardPreEnableHookRegistry({
        runtimeSelection: deps.runtimeSelection,
      }),
    exit: (code: number) => deps.bail("Rebuild aborted: messaging channel conflict.", code),
  });
}

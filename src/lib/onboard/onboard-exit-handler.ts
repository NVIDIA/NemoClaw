// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type {
  ExitStepFailureSessionDeps,
  OnboardExitFailureProcessLike,
} from "./exit-step-failure";
import {
  markLastStartedStepFailed,
  registerIncompleteOnboardExitFailureHandler,
} from "./exit-step-failure";
import { OnboardSnapshotRestoreIncompleteError } from "./sandbox-create/identity-boundary";
import { shouldPreserveIncompleteOnboardSession } from "./session-bootstrap";

const INCOMPLETE_ONBOARD_EXIT_MESSAGE = "Onboarding exited before the step completed.";

/** Finalize caught restore failure and return the existing deferred-session preservation decision. */
export function finalizeCaughtOnboardFailure(
  deps: ExitStepFailureSessionDeps,
  error: unknown,
): boolean {
  if (error instanceof OnboardSnapshotRestoreIncompleteError) {
    // The catch caller still has its JSONL observer attached. The process-exit
    // backstop runs after a rejected command closes it and would lose events.
    markLastStartedStepFailed(deps, error.message);
  }
  return shouldPreserveIncompleteOnboardSession(error);
}

export function registerIncompleteOnboardExitHandlerForSession(
  deps: ExitStepFailureSessionDeps,
  isComplete: () => boolean,
  processLike?: OnboardExitFailureProcessLike,
): void {
  registerIncompleteOnboardExitFailureHandler(
    deps,
    isComplete,
    INCOMPLETE_ONBOARD_EXIT_MESSAGE,
    processLike,
  );
}

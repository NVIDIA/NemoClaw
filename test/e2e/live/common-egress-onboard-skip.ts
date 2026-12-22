// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { ArtifactSink } from "../fixtures/artifacts.ts";
import type { ShellProbeResult } from "../fixtures/shell-probe.ts";
import { classifyPreContractProviderValidationSkip } from "./common-egress-agent-helpers.ts";

export async function skipUnavailableCommonEgressProvider(
  onboard: ShellProbeResult,
  args: { artifacts: ArtifactSink; sandboxName: string; skip: (note?: string) => never },
  tail: (value: string) => string,
): Promise<void> {
  const preContractProviderSkip = classifyPreContractProviderValidationSkip(onboard);
  if (onboard.exitCode !== 0 && preContractProviderSkip.matches) {
    // Invalid state: external NVIDIA endpoint validation failed before the
    // migrated common-egress contract reached sandbox policy or agent checks.
    // Source boundary: hosted provider availability/rate limiting outside this
    // repo. Removal condition: endpoint validation becomes stable in CI for a
    // release cycle or NemoClaw gains a hermetic provider-validation fixture.
    await args.artifacts.writeJson(`onboard-common-egress-${args.sandboxName}.skip.json`, {
      id: "common-egress-agent",
      sandboxName: args.sandboxName,
      status: "skipped",
      reason: "provider-validation-unavailable-before-common-egress-contract",
      sourceBoundary: "external NVIDIA Endpoints validation before sandbox common-egress contract",
      removalCondition:
        "remove once CI endpoint validation is stable for a release cycle or covered by a hermetic provider-validation fixture",
      classifier: preContractProviderSkip,
      onboardExitCode: onboard.exitCode,
      onboardSignal: onboard.signal,
      onboardTimedOut: onboard.timedOut,
      stdoutTail: tail(onboard.stdout),
      stderrTail: tail(onboard.stderr),
    });
    args.skip(
      "NVIDIA endpoint validation was unavailable/rate-limited before common-egress assertions",
    );
  }
}

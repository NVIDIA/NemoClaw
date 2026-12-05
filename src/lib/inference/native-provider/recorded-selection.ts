// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { fixedNativeProviderForAttachment } from "./fixed";
import { recordedNativeProviderAttachment } from "./recorded-attachment";
import { nativeProviderLifecycle } from "./index";
import type {
  OpenShellGatewayTarget,
  OpenShellProviderAdapter,
} from "../../adapters/openshell/sandbox-observer";

export {
  recordedNativeProviderAttachment,
  matchesRecordedNativeProviderEndpoint,
} from "./recorded-attachment";

/** Verify persisted authority against its canonical profile and exact sandbox attachment. */
export async function verifyRecordedNativeProviderAttachment(
  selection: Parameters<typeof recordedNativeProviderAttachment>[0],
  input: {
    adapter: OpenShellProviderAdapter;
    target: OpenShellGatewayTarget;
    sandboxName: string;
  },
): Promise<void> {
  const expected = recordedNativeProviderAttachment(selection);
  if (!expected) throw new Error("Missing recorded native provider attachment.");
  const definition = fixedNativeProviderForAttachment(expected);
  await nativeProviderLifecycle(definition).verifyNativeProviderAttachment({ ...input, expected });
}

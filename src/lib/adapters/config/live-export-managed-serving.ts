// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  EXPORTED_LLAMA_CPP_PROFILE_ID,
  type ObservedManagedServingRuntime,
} from "../../domain/config/export-evidence";
import { observeManagedLlamaCppForExport } from "../../inference/llama-cpp/export-runtime";
import { observeManagedVllmForExport } from "../../inference/serving/vllm-export-runtime";
import type { SandboxEntry } from "../../state/registry/types";

/**
 * Read the managed model service behind a sandbox. Managed llama.cpp is read only for the profile
 * that export admits, on the sandbox that owns the runtime; verification reports any other
 * recorded profile or a clone that shares the runtime as unsupported.
 */
export function observeManagedServing(
  entry: Readonly<SandboxEntry>,
): ObservedManagedServingRuntime | undefined {
  if (entry.provider === "vllm-local") {
    return observeManagedVllmForExport(entry.servingProfileProvenance);
  }
  if (
    entry.provider === "llama-cpp-local" &&
    entry.servingProfileProvenance?.preset.id === EXPORTED_LLAMA_CPP_PROFILE_ID &&
    entry.hostLocalInferenceProvenance?.runtimeOwnerSandboxName === entry.name
  ) {
    return observeManagedLlamaCppForExport(entry);
  }
  return undefined;
}

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { CredentialFindingRule } from "../../security/credential-filter.js";

export interface NativeCredentialFinding {
  rule: CredentialFindingRule;
  threadId?: string;
}

export type SqliteInspectionFailure =
  | "integrity-check"
  | "table-name"
  | "sqlite-query"
  | "file-access";

export type NativeScanDiagnostic =
  | { kind: "credential-content"; finding?: NativeCredentialFinding }
  | { kind: "sqlite-inspection"; reason: SqliteInspectionFailure }
  | { kind: "extraction" | "archive-inspection" | "deadline-expiry" };

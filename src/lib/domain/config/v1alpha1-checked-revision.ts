// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The v1 revision the export is checked against (the compatibility tests parse with its SDK). v1 supplies no per-harness defaults, so the
 * exporter keeps no table of them: it passes observed v0 values through and reports what v1
 * cannot hold.
 */
export const V1ALPHA1_CHECKED_REVISION = "88144d9e0c59045b2590d4987563453873ae442c" as const;

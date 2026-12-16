---
name: scope-feature
description: Define the smallest testable change for a NemoClaw v1 feature. Use when drafting or refining a feature issue, assessing a Classic parity gap, or deciding whether to split an epic.
---

<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Scope a Feature

Read the request and any linked issue, including later decisions in comments and sub-issues.
Separate agreed scope from open product decisions.

1. **Name the outcome.** Who needs to do what, and what prevents it today? For Classic parity, [map the user task](../../../docs/get-started/migration.md#mapping-the-user-task) to v1 before carrying over commands or fields.
2. **Find the owner.** Trace the task through v1. Identify where the behavior belongs, such as configuration authoring, plan, apply, or runtime. Answer the [upstream boundary questions](../../../internal-docs/design/scope.md#upstream-boundaries) in the issue.
3. **Check what exists.** Follow the current code and tests through the relevant component. Check the version NemoClaw ships. Distinguish what upstream offers, what v1 exposes, and what a run has verified.
4. **Describe the gap.** Reuse existing behavior and name only the work left for NemoClaw. Cite the evidence that changes the scope. If v1 already meets the need, show how. If upstream blocks it, name the missing capability and its owner.
5. **Define done.** Give the starting condition, user action, and observable result. Include a failure case when it changes what the user can do next.

Keep the issue short. State what falls outside the request.
Split only when each part delivers an independently useful outcome with its own acceptance check.
Treat environments that exercise the same behavior as test cases.

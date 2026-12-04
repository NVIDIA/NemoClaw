# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

output "gateway" {
  description = "The gateway's ref, which every OpenShell and Fabric object takes."
  value       = data.openshell_gateway.current.ref
}
output "workspace" {
  description = "The workspace's ref, which registrations and sandboxes take."
  value       = openshell_workspace.team.ref
}

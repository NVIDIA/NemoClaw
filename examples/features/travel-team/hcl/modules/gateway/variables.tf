# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

variable "endpoint" {
  description = "OpenShell gateway endpoint."
  type        = string
}
variable "workspace" {
  description = "Name of the OpenShell workspace that holds the team's registrations and sandboxes."
  type        = string
}

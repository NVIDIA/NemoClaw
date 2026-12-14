# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

FROM ghcr.io/nvidia/nemoclaw/v1/hermes@sha256:afc4eef5866e2d717fd9a2e7d2d28368b8adde107770af030f9863140a1a2359

# Name the endpoint before OpenShell starts Fabric. Otherwise OpenShell 0.1.12
# injects compression=none, which Relay 0.11.0's Rust OTLP exporter rejects.
# Leave it blank so only Fabric's explicit, uncompressed exporter runs.
ENV OTEL_EXPORTER_OTLP_ENDPOINT=""

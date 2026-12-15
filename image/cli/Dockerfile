# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# Helm needs public trust roots to fetch the gateway chart over HTTPS.
FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5 AS certificates
FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391
COPY --from=certificates /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt

# The CLI verifies the bundle relative to its executable. Copy the complete
# tree without running target-platform code or rebuilding any of its files.
ARG TARGETARCH
COPY --from=bundles /linux_${TARGETARCH}/ /opt/nemoclaw/
ENV PATH="/opt/nemoclaw/bin:${PATH}" HOME=/tmp
WORKDIR /tmp
USER 10001:10001
ENTRYPOINT ["/opt/nemoclaw/bin/nemoclaw"]

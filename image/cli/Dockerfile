# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# Helm needs public trust roots to fetch the gateway chart over HTTPS.
FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5 AS certificates
FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends --only-upgrade \
        login=1:4.13+dfsg1-4ubuntu3.4 passwd=1:4.13+dfsg1-4ubuntu3.4 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=certificates /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt

# The CLI verifies the bundle relative to its executable. Copy the complete
# tree without running or rebuilding any of the bundled executables.
ARG TARGETARCH
COPY --from=bundles /linux_${TARGETARCH}/ /opt/nemoclaw/
ENV PATH="/opt/nemoclaw/bin:${PATH}" HOME=/tmp
WORKDIR /tmp
USER 10001:10001
ENTRYPOINT ["/opt/nemoclaw/bin/nemoclaw"]

# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# A digest-pinned native NIM image and the model it serves, which each `nim`
# Bake target sets; the defaults are Nemotron 3 Nano's. Native scripts, models
# and licenses stay upstream-owned.
ARG NIM_BASE=nvcr.io/nim/nvidia/nemotron-3-nano@sha256:71363c50373d899102e7fd9360b2b8d73488799995b938b352f64ac8ef51d159
FROM ${NIM_BASE}
ARG NIM_MODEL=nvidia/nemotron-3-nano
USER 0:0
RUN mkdir -p /data /credentials && chown 1000:0 /data /credentials && chmod 0700 /data /credentials
COPY --from=supervisor /nemoclaw-runtime /usr/local/bin/nemoclaw-runtime
COPY --from=supervisor /supervisor-source.tar.gz /opt/nemoclaw/source/
COPY --from=supervisor /Cargo.lock /opt/nemoclaw/source/supervisor/Cargo.lock
COPY LICENSE /opt/nemoclaw/source/LICENSE
COPY image/supervisor/Dockerfile /opt/nemoclaw/source/supervisor.Dockerfile
COPY image/nim/NOTICE.md image/nim/Dockerfile /opt/nemoclaw/source/
USER 1000:0
ENTRYPOINT ["/usr/local/bin/nemoclaw-runtime"]
CMD []
LABEL org.nemoclaw.inference.authentication="bearer-v1" \
      org.nemoclaw.backend="nim" \
      org.nemoclaw.nim.model="${NIM_MODEL}"

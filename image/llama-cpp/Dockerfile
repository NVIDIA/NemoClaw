# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# Bake supplies the supervisor context from image/supervisor/Dockerfile, and
# the sources context from `cargo images fetch`, as versions.json pins them.
# llama.cpp's server-cuda13-v1.1.1 image: CUDA 13.5, source 1579b02545274244eb159d204218d8dfab37baf0.
FROM ghcr.io/ggml-org/llama.cpp@sha256:48f9775defb9f661099330bd5ca1ffdfedb06d40a1ec27df3752c4381b4d24b0
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends --only-upgrade \
        apt=2.8.4ubuntu0.1 libapt-pkg6.0t64=2.8.4ubuntu0.1 \
        dbus=1.14.10-4ubuntu4.2 dbus-bin=1.14.10-4ubuntu4.2 dbus-daemon=1.14.10-4ubuntu4.2 \
        dbus-session-bus-common=1.14.10-4ubuntu4.2 dbus-system-bus-common=1.14.10-4ubuntu4.2 \
        dbus-user-session=1.14.10-4ubuntu4.2 libdbus-1-3=1.14.10-4ubuntu4.2 \
        libc-bin=2.39-0ubuntu8.13 libc6=2.39-0ubuntu8.13 \
        login=1:4.13+dfsg1-4ubuntu3.4 passwd=1:4.13+dfsg1-4ubuntu3.4 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=supervisor /nemoclaw-runtime /usr/local/bin/nemoclaw-runtime
COPY --from=supervisor /supervisor-source.tar.gz /rust-COPYRIGHT-library.html /opt/nemoclaw/source/
COPY --from=supervisor /Cargo.lock /opt/nemoclaw/source/supervisor/Cargo.lock
COPY LICENSE /opt/nemoclaw/source/LICENSE
COPY image/supervisor/Dockerfile /opt/nemoclaw/source/supervisor.Dockerfile
COPY image/llama-cpp/NOTICE.md image/llama-cpp/Dockerfile /opt/nemoclaw/source/
COPY image/llama-cpp/llama-ui-NOTICES.md /opt/nemoclaw/source/
COPY --from=sources --chmod=0644 /llama-source.tar.gz /opt/nemoclaw/source/
COPY --from=sources --chmod=0644 /llama.cpp-LICENSE /nlohmann-json-LICENSE /cpp-httplib-LICENSE /rotate-bits-LICENSE.md /xxhash-LICENSE /opt/nemoclaw/source/
COPY --from=sources --chmod=0644 /llama-brand-LICENSE /llama-brand-BRAND-USAGE.md /llama-brand-fonts-OFL.txt /llama-brand-css-LICENSE /llama-ui-big-integer-LICENSE /llama-ui-nerdamer-LICENSE /llama-ui-decimal-js-LICENCE.md /opt/nemoclaw/source/
ENTRYPOINT ["/usr/local/bin/nemoclaw-runtime"]
CMD []
LABEL org.nemoclaw.inference.authentication="bearer-v1" \
      org.nemoclaw.backend="llama-cpp"

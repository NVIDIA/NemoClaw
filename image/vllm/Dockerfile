# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# Bake supplies the supervisor context from image/supervisor/Dockerfile.
# Retain uv's original release source and locked dependency sources without
# replacing the executable inherited from the upstream image.
ARG RUST_IMAGE=rust:1.100.0-bookworm@sha256:1b9dc70890ec494e466c87f5ad41ad544bfb30ea6acc99a3e068c47a4ae3f23e
FROM ${RUST_IMAGE} AS uv-source
ARG SOURCE_DATE_EPOCH
WORKDIR /source
COPY --from=sources --chmod=u=rwX,go=rX /uv-source.tar.gz /out/uv-source.tar.gz
COPY --from=sources --chmod=u=rwX,go=rX \
    /rust-notice-rusticata--asn1-rs--a20e5f7319c896737ad0f2557037817b91ad854f--LICENSE-APACHE \
    /rust-notice-rusticata--asn1-rs--a20e5f7319c896737ad0f2557037817b91ad854f--LICENSE-MIT \
    /rust-notice-axodotdev--axoupdater--752f746fb72fdfab65b23bd02a6e2b0efe242bb8--LICENSE-APACHE \
    /rust-notice-axodotdev--axoupdater--752f746fb72fdfab65b23bd02a6e2b0efe242bb8--LICENSE-MIT \
    /rust-notice-dimakudosh--difflib--f035fb8e656f27119e23eca9d5b996df14f3885e--LICENSE \
    /rust-notice-redox-os--seahash--74c02182146d1edd7c91a9e6eddefc7390682a70--LICENSE \
    /source/upstream-notices/
# Setting any http.* option makes Cargo fetch git dependencies through its
# curl transport, which gives up below 10 B/s for 30 s; libgit2's own
# transport has no timeout. The value restates the default for crates.
# From Cargo 1.101, which fetches with the git CLI where git is installed, as
# here, the GIT_HTTP_LOW_SPEED settings bound those fetches instead.
ENV CARGO_NET_RETRY=10 CARGO_HTTP_TIMEOUT=30 GIT_HTTP_LOW_SPEED_LIMIT=1000 GIT_HTTP_LOW_SPEED_TIME=60
# Cargo locks its package cache outside this mount, so steps that run at the
# same time get separate caches instead of unpacking the same crates together.
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=private \
    set -eu; \
    tar -xzf /out/uv-source.tar.gz -C /source --strip-components=1; \
    mkdir .cargo; \
    RUSTUP_TOOLCHAIN=1.100.0 cargo vendor --locked --versioned-dirs vendor > .cargo/config.toml; \
    tar --sort=name --mtime="@${SOURCE_DATE_EPOCH}" --owner=0 --group=0 --numeric-owner -cf - \
      Cargo.lock .cargo vendor upstream-notices | gzip -n > /out/uv-cargo-source.tar.gz

FROM vllm/vllm-openai@sha256:690e6f539ad5745f0637f6eb0aff180733778e80c3a15fbed66952b131456aa2
ARG TARGETARCH
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends --only-upgrade \
        apt=2.8.4ubuntu0.1 libapt-pkg6.0t64=2.8.4ubuntu0.1 \
        dbus=1.14.10-4ubuntu4.2 dbus-bin=1.14.10-4ubuntu4.2 dbus-daemon=1.14.10-4ubuntu4.2 \
        dbus-session-bus-common=1.14.10-4ubuntu4.2 dbus-system-bus-common=1.14.10-4ubuntu4.2 \
        libdbus-1-3=1.14.10-4ubuntu4.2 \
        libc-bin=2.39-0ubuntu8.14 libc-dev-bin=2.39-0ubuntu8.14 \
        libc6=2.39-0ubuntu8.14 libc6-dev=2.39-0ubuntu8.14 \
        libssl3t64=3.0.13-0ubuntu3.18 openssl=3.0.13-0ubuntu3.18 \
        gnupg=2.4.4-2ubuntu17.7 \
        login=1:4.13+dfsg1-4ubuntu3.4 passwd=1:4.13+dfsg1-4ubuntu3.4 \
    && rm -rf /var/lib/apt/lists/*
# Bring amd64 Python wheels into parity with the v0.36.0 arm64 image
# (fixes pyasn1, dnspython, fsspec, and ffmpeg 8.0.1 advisories).
RUN --mount=type=bind,from=sources,source=/,target=/mnt/sources \
    if [ "$TARGETARCH" = "amd64" ]; then \
        uv pip install --system --no-deps --no-cache --no-index --reinstall \
            /mnt/sources/dnspython-2.9.2-py3-none-any.whl \
            /mnt/sources/fsspec-2026.9.0-py3-none-any.whl \
            /mnt/sources/pyasn1-0.6.5-py3-none-any.whl \
            /mnt/sources/opencv_python_headless-5.1.0.95-cp37-abi3-manylinux_2_28_x86_64.whl; \
    fi
COPY --from=uv-source --chmod=u=rwX,go=rX /out/uv-source.tar.gz /out/uv-cargo-source.tar.gz /opt/nemoclaw/source/
COPY --from=sources --chmod=u=rwX,go=rX /tokenizers-source.tar.gz /opt/nemoclaw/source/tokenizers/
COPY --from=sources --chmod=u=rwX,go=rX /orjson-source.tar.gz /opt/nemoclaw/source/orjson/
COPY --from=sources --chmod=u=rwX,go=rX /mooncake-LICENSE /opt/nemoclaw/source/mooncake/
COPY --from=sources --chmod=u=rwX,go=rX \
    /mooncake-go-github.com--coreos--go-semver--v0.3.0.zip \
    /mooncake-go-github.com--coreos--go-systemd--v22--v22.3.2.zip \
    /mooncake-go-github.com--gogo--protobuf--v1.3.2.zip \
    /mooncake-go-github.com--golang--protobuf--v1.5.4.zip \
    /mooncake-go-go.etcd.io--etcd--api--v3--v3.5.34.zip \
    /mooncake-go-go.etcd.io--etcd--client--pkg--v3--v3.5.34.zip \
    /mooncake-go-go.etcd.io--etcd--client--v3--v3.5.34.zip \
    /mooncake-go-go.uber.org--atomic--v1.7.0.zip \
    /mooncake-go-go.uber.org--multierr--v1.6.0.zip \
    /mooncake-go-go.uber.org--zap--v1.17.0.zip \
    /mooncake-go-golang.org--x--net--v0.60.0.zip \
    /mooncake-go-golang.org--x--sys--v0.48.0.zip \
    /mooncake-go-golang.org--x--text--v0.42.0.zip \
    /mooncake-go-google.golang.org--genproto--googleapis--api--v0.0.0-20260526163538-3dc84a4a5aaa.zip \
    /mooncake-go-google.golang.org--genproto--googleapis--rpc--v0.0.0-20260526163538-3dc84a4a5aaa.zip \
    /mooncake-go-google.golang.org--grpc--v1.83.2.zip \
    /mooncake-go-google.golang.org--protobuf--v1.36.12.zip \
    /opt/nemoclaw/source/mooncake/go/
COPY --from=supervisor /nemoclaw-runtime /usr/local/bin/nemoclaw-runtime
COPY --from=supervisor /supervisor-source.tar.gz /rust-COPYRIGHT-library.html /opt/nemoclaw/source/
COPY --from=supervisor /Cargo.lock /opt/nemoclaw/source/supervisor/Cargo.lock
COPY LICENSE /opt/nemoclaw/source/LICENSE
COPY image/supervisor/Dockerfile /opt/nemoclaw/source/supervisor.Dockerfile
COPY image/vllm/NOTICE.md image/vllm/Dockerfile /opt/nemoclaw/source/
ENTRYPOINT ["/usr/local/bin/nemoclaw-runtime"]
CMD []
LABEL org.nemoclaw.inference.authentication="bearer-v1" \
      org.nemoclaw.inference.routes="openai-v2" \
      org.nemoclaw.backend="vllm" \
      org.nemoclaw.recipe.protocol="v1"

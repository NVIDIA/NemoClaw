# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
ARG RUST_IMAGE=rust:1.100.0-alpine@sha256:8d0e82abfdf9a38071e07cabc5afba4ddbe077631a80e4e742a760c38beadc33

# Package the proxy and its locked dependency sources before compiling it.
FROM ${RUST_IMAGE} AS source
ARG SOURCE_DATE_EPOCH=1789689600
RUN apk add --no-cache tar gzip
WORKDIR /src
COPY Cargo.toml Cargo.lock rust-toolchain.toml LICENSE ./
COPY crates/ crates/
COPY image/SOURCES.md /source-instructions.md
COPY image/ollama-proxy/Dockerfile /proxy.Dockerfile
# Setting any http.* option makes Cargo fetch git dependencies through its
# curl transport, which gives up below 10 B/s for 30 s; libgit2's own
# transport has no timeout. The value restates the default for crates.
ENV CARGO_NET_RETRY=10 CARGO_HTTP_TIMEOUT=30
# Cargo locks its package cache outside these mounts, so steps that run at the
# same time get separate caches instead of unpacking the same crates together.
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=private --mount=type=cache,target=/usr/local/cargo/git,sharing=private \
    install -D -m 0644 LICENSE /out/usr/share/doc/nemoclaw-ollama-proxy/LICENSE \
    && cargo package --locked --no-verify --allow-dirty -p nemoclaw-ollama-proxy --target-dir /tmp/package \
    && mkdir /tmp/proxy-source \
    && tar -xzf /tmp/package/package/nemoclaw-ollama-proxy-*.crate -C /tmp/proxy-source --strip-components=1 \
    && install -m 0644 /tmp/proxy-source/Cargo.lock /out/usr/share/doc/nemoclaw-ollama-proxy/Cargo.lock \
    && install -m 0644 "$(rustc --print sysroot)/share/doc/rust/COPYRIGHT-library.html" \
        /out/usr/share/doc/nemoclaw-ollama-proxy/rust-COPYRIGHT-library.html \
    && cp LICENSE rust-toolchain.toml /tmp/proxy-source/ \
    && cp /source-instructions.md /tmp/proxy-source/SOURCES.md \
    && cp /proxy.Dockerfile /tmp/proxy-source/Dockerfile \
    && install -m 0644 /source-instructions.md /out/usr/share/doc/nemoclaw-ollama-proxy/SOURCES.md \
    && cd /tmp/proxy-source && mkdir .cargo \
    && cargo vendor --locked --versioned-dirs vendor > .cargo/config.toml \
    && rm -f .cargo_vcs_info.json \
    && tar --sort=name --mtime="@${SOURCE_DATE_EPOCH}" --owner=0 --group=0 --numeric-owner \
        -I 'gzip -n' -cf /out/usr/share/doc/nemoclaw-ollama-proxy/proxy-source.tar.gz . \
    && cd vendor && find . -mindepth 2 -maxdepth 2 -type f \( -name Cargo.toml -o -iname 'LICEN[CS]E*' \
        -o -iname 'COPYING*' -o -iname 'COPYRIGHT*' -o -iname 'NOTICE*' -o -iname 'UNLICENSE*' \) \
        -exec install -D -m 0644 {} /out/usr/share/doc/nemoclaw-ollama-proxy/dependencies/{} \;

# Compile exactly the retained archive, with musl, without dependency downloads.
FROM ${RUST_IMAGE} AS build
RUN apk add --no-cache musl-dev
COPY --from=source /out/ /out/
WORKDIR /proxy
# Prepare the archived toolchain's components before disabling networking.
RUN tar -xzf /out/usr/share/doc/nemoclaw-ollama-proxy/proxy-source.tar.gz -C /proxy \
    && rustup show active-toolchain
RUN --network=none --mount=type=cache,target=/target \
    cargo build --locked --offline --release --target-dir /target \
    && install -D -m 0755 /target/release/nemoclaw-ollama-proxy /out/usr/local/bin/nemoclaw-ollama-proxy

FROM build AS test
RUN --network=none --mount=type=cache,target=/target \
    cargo test --locked --offline --release --target-dir /target

FROM scratch AS runtime
LABEL org.nemoclaw.backend="ollama-proxy"
COPY --from=build /out/ /
ENTRYPOINT ["/usr/local/bin/nemoclaw-ollama-proxy"]

<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Rebuilding Bun for OpenCode and OpenClaw

NemoClaw v0.1.0-rc.8 ships Bun 1.4.5 at `/usr/local/bin/bun`. Both Linux executables match the corresponding upstream binaries at revision `a7733435cf40429e3b35c36072769df2052b80f1`. RC8 contains the Bun license at `/opt/nemoclaw/source/bun-LICENSE.md`. The source directory described below first appears in images built with this packaging change.

OpenClaw images with Claude-Mem use the same Bun build and relinking kit. For OpenClaw, use `/app/claude-mem/bun` as the executable path throughout.

Set `image` to the relevant image reference from the release inventory. Copy the kit to the host without starting the adapter.

```sh
container=$(docker create "$image")
docker cp "$container:/opt/nemoclaw/source/bun" ./bun-kit
docker rm "$container"
kit=$(cd bun-kit && pwd)
```

The kit is under `/opt/nemoclaw/source/bun/`. It contains the Bun source, the JavaScriptCore build tree from Bun's pinned WebKit fork, the native dependency archives under their upstream build-cache names, the Rust standard-library source, the original registry crates from both Cargo locks, and the Linux npm packages from the root, node-fallbacks and bun-error locks. The npm archives under `npm/` follow the registry's directory layout and match the locks' SHA-512 integrity values. Bun's source archive includes the build scripts, dependency patches, and JavaScript package locks.

Use a Linux builder of the target architecture. Install Bun 1.4.5, LLVM 23.1.1, Rust nightly-2026-09-15 with rust-src, GCC 13 C++ headers, CMake, Ninja, Go, Ruby, Perl, Python, ICU development archives and the native build tools listed by the [matched upstream revision](https://github.com/oven-sh/bun/tree/a7733435cf40429e3b35c36072769df2052b80f1). The normal upstream build still uses npm and Cargo registries and downloads build tools. Allow network access for those prerequisites.

Keep `kit` set to the absolute path above and run the following commands in an empty working directory.

```sh
export GIT_SHA=a7733435cf40429e3b35c36072769df2052b80f1
export RUSTUP_TOOLCHAIN=nightly-2026-09-15
test "$(cat "$kit/WEBKIT_REVISION")" = d6375c72affe0f70222cdcb45012b10f0bf3a9d5
tar -xzf "$kit/bun.tar.gz" --strip-components=1
mkdir -p vendor/WebKit
tar -xzf "$kit/webkit.tar.gz" -C vendor/WebKit
export BUN_BUILD_CACHE_DIR="$PWD/build-cache"
mkdir -p "$BUN_BUILD_CACHE_DIR/tarballs"
cp "$kit"/tarballs/*.tar.gz "$BUN_BUILD_CACHE_DIR/tarballs/"
```

Edit the desired library source in `vendor/WebKit`. To exercise a visible change, append a marker to the invalid-radix error in `Source/JavaScriptCore/runtime/NumberPrototype.cpp`.

The shipped runtime reports ICU 78.3. The kit includes its original `icu4c-78.3-sources.tgz` and WebKit's matching `icu/` patch, compression script and data selection. The Linux release steps are in WebKit's top-level `Dockerfile`. The local Linux build uses system ICU. The validation builder used Ubuntu 22.04 ICU 70. When the builder's ICU differs from the target image, link the builder's static ICU archives by replacing the Linux ICU link flags in `scripts/build/bun.ts` as follows.

```sh
sed -i 's/libs.push("-licudata", "-licui18n", "-licuuc");/libs.push("-Wl,-Bstatic,--start-group", "-licui18n", "-licuuc", "-licudata", "-Wl,--end-group,-Bdynamic");/' scripts/build/bun.ts
bun scripts/build.ts --profile=release-local --build-dir=build/relinked --lto=off --asan=off
build/relinked/bun --revision
build/relinked/bun -e 'try { (7).toString(1) } catch (e) { console.log(e.message) }'
```

The registry packages under `npm/` retain their original tarball layout. To reuse the supplied Cargo archives with the default crates.io sparse registry, create `${CARGO_HOME:-$HOME/.cargo}/registry/cache/index.crates.io-1949cf8c6b5b557f/` and extract `cargo-sources.tar.gz` there. Cargo still needs the registry index. `bun-rust-src.tar.xz` contains the standard library that the nightly toolchain builds.

The release-local profile embeds its JavaScript builtins and labels the executable `1.4.5-canary.1+a7733435c`. To run OpenCode with the rebuilt runtime, mount the executable read-only over `/usr/local/bin/bun` in a disposable container of the matching architecture.

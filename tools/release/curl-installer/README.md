<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Curl Installer

[`install.sh`](install.sh) installs a release's Linux or Apple silicon macOS archive for the current user and then starts `nemoclaw onboard`.
Release staging attaches it to each release as `nemoclaw-install.sh`, with that release's tag written on its `release_tag=` line, so a release's copy installs that release by default.
An unstamped copy, such as this file, installs the latest release.
[Installing the CLI](../../../docs/get-started/install.md#installing-with-one-command) documents the command.

## What It Changes

The script runs on Linux AMD64, Linux ARM64 with glibc 2.35 or later, and Apple silicon macOS.
It refuses other hosts before downloading anything.

1. It downloads the archive and `SHA256SUMS` and checks the archive's checksum.
   When GitHub CLI is installed and signed in, it also verifies both files' attestations, which only final releases have.
   `--require-attestation` stops the install when it can't.
2. It unpacks the archive into `~/.local/opt/nemoclaw/TAG`, the directory the manual procedure uses, through a temporary directory beside it, and checks that the CLI reports the release's version.
   An existing release directory is reused when it holds that release's bundle; otherwise the script stops without changing it.
3. It points the `current` link at the release's `dist/PLATFORM` directory.
   The CLI finds its bundle from its own path, and macOS reports a program run through a symbolic link by the link's path, so the link names the bundle directory, never the executable.
   Earlier releases stay installed for the deployments they created.
4. It adds `current/bin` to `PATH` in the shell's startup file, once.
   When another `nemoclaw` that isn't an Agent Configs bundle comes first on `PATH`, such as NemoClaw Classic's, it leaves `PATH` unchanged and prints both paths.
5. With a terminal on standard error and `/dev/tty`, it runs `nemoclaw onboard` with `/dev/tty` as standard input, since standard input is the script under `curl | sh`.
   Onboarding saves `deployment.yaml` in the current directory. Without a terminal, the script prints the command instead.

The script doesn't install Docker or other prerequisites, and doesn't plan or apply a deployment.

## Testing

[`tests.rs`](tests.rs) runs the script as `curl | sh` runs it, against stand-in releases served over local HTTP through `NEMOCLAW_RELEASE_URL`, with stand-ins for `uname`, `getconf`, `sysctl`, and `gh` where a test needs another host or tool.
Compile and run it from the repository root:

```sh
rustc --edition=2021 -D warnings --test tools/release/curl-installer/tests.rs -o target/curl-installer-tests
target/curl-installer-tests
```

Its ignored test installs a real bundle and compiles a document with the CLI that a new shell finds.
Set `NEMOCLAW_TEST_BUNDLE` to an extracted bundle's `dist/PLATFORM` directory for the host's platform and pass `--include-ignored`.
CI / Bundle's Curl installer jobs run every test on Linux AMD64 and macOS with that run's bundle.

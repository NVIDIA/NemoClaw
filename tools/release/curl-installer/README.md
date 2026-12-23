<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Curl Installer

[`install.sh`](install.sh) installs a release's Linux or Apple silicon macOS archive for the current user and then starts `nemoclaw onboard`.
Release staging runs [`stamp.sh`](stamp.sh) to attach it to each release as `nemoclaw-install.sh`, with the release's tag and the SHA-256 of each Linux and macOS archive written on its `release_tag=` and `release_sha256_PLATFORM=` lines, and lists it in `SHA256SUMS`.
A release's copy installs that release by default and accepts only the archives staging packed, even if the release's `SHA256SUMS` were replaced, as Classic's installer pins the OpenShell digests it accepts.
An unstamped copy, such as this file, installs the latest release, and any copy checks a release chosen with `--version` against that release's `SHA256SUMS`.
[Installing the CLI](../../../docs/get-started/install.md#installing-with-one-command) documents the command.

## What It Changes

The script runs on Linux AMD64, Linux ARM64 with glibc 2.35 or later, and Apple silicon macOS.
It refuses other hosts before downloading anything.

1. It downloads the archive and checks its checksum.
   It doesn't verify attestations; the [manual procedures](../../../docs/get-started/install.md#choosing-your-operating-system) do.
2. It unpacks the archive into `~/.local/opt/nemoclaw/TAG`, the directory the manual procedure uses, through a temporary directory beside it, and checks that the CLI reports the release's version.
   An interrupt, termination, or closed terminal removes the download and the temporary directory.
   An existing release directory is reused when it holds that release's bundle; otherwise the script stops without changing it.
3. It points the `current` link at the release's `dist/PLATFORM` directory.
   The CLI finds its bundle from its own path, and macOS reports a program run through a symbolic link by the link's path, so the link names the bundle directory, never the executable.
   Earlier releases stay installed for the deployments they created, and the script prints the earlier release's CLI path.
4. Unless the installed CLI already comes first on `PATH`, it adds a line that puts `current/bin` first to the startup file of the shell that `SHELL` names, or `~/.profile` without one, once, with the path quoted for that shell.
   For bash on macOS, that's the first of `~/.bash_profile`, `~/.bash_login`, and `~/.profile` that exists, since login shells read only that one.
   When another `nemoclaw` that isn't an Agent Configs bundle comes first on `PATH`, such as NemoClaw Classic's, it leaves `PATH` unchanged and prints both paths.
5. With a terminal on standard error, it runs `nemoclaw onboard` with that terminal as standard input, since standard input is the script under `curl | sh`.
   It doesn't use `/dev/tty`: on macOS, the CLI can't wait for input on it and fails with `Failed to initialize input reader`.
   Onboarding saves `deployment.yaml` in the current directory, previews the plan, and asks before applying. Without a terminal, the script prints the command instead.
   Onboarding never replaces `deployment.yaml`, so when one already exists in the current directory, as when the command is rerun to upgrade, the script skips onboarding and prints the `plan` and `apply` commands for it and how to onboard another deployment.
   When `nemoclaw` on the current `PATH` isn't the installed CLI, the script repeats the `PATH` command after onboarding, so the bare `nemoclaw` commands onboarding suggests work in that shell.

The script doesn't install Docker or other prerequisites.

## Testing

[`tests.rs`](tests.rs) runs the script as `curl | sh` runs it, against stand-in releases served over local HTTP through `NEMOCLAW_RELEASE_URL`, which accepts plain `http` only on this host, with stand-ins for `uname`, `getconf`, and `sysctl` where a test needs another host, and stamps copies with `stamp.sh` as staging does.
Compile and run it from the repository root:

```sh
rustc --edition=2021 -D warnings --test tools/release/curl-installer/tests.rs -o target/curl-installer-tests
target/curl-installer-tests
```

Its ignored tests install a real bundle: one writes a document out as an OpenTofu project with the CLI that a new shell finds, and one presses Enter in the onboarding that the installer starts, in a terminal that `script` provides, and expects the next question.
Set `NEMOCLAW_TEST_BUNDLE` to an extracted bundle's `dist/PLATFORM` directory for the host's platform and pass `--include-ignored`.
CI / Bundle runs every test with that run's bundle on Linux AMD64 (in `Curl installer`) and macOS (in `Installer`).

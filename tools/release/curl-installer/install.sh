#!/bin/sh
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Install a NemoClaw Agent Configs release for this user, then start
# `nemoclaw onboard`:
#
#   curl -fsSL https://github.com/NVIDIA/NemoClaw/releases/latest/download/nemoclaw-install.sh | sh
#
# Run with --help for the options. tools/release/curl-installer/README.md
# describes what the script changes and how its tests run.
#
# POSIX sh: `curl | sh` runs it with dash on Ubuntu.

set -eu

# Release staging (stamp.sh) writes the release's tag and the SHA-256 of each
# of its archives on these lines, so the script attached to a release installs
# that release by default and accepts only the archives staging packed, even
# if the release's SHA256SUMS were replaced. Empty selects the latest release,
# checked against its SHA256SUMS, as is another release chosen with --version.
release_tag=
release_sha256_linux_amd64=
release_sha256_linux_arm64=
release_sha256_darwin_arm64=

repository=NVIDIA/NemoClaw
docs=https://github.com/NVIDIA/NemoClaw/blob/v1/docs
# Tests serve stand-in releases from a local server.
release_url=${NEMOCLAW_RELEASE_URL:-https://github.com/$repository/releases}

usage() {
  cat <<EOF
Install a NemoClaw Agent Configs release, then start \`nemoclaw onboard\`.

Usage: curl -fsSL https://github.com/$repository/releases/latest/download/nemoclaw-install.sh | sh -s -- [OPTIONS]

Options:
  --version TAG          Install this release, such as v0.1.1, instead of ${release_tag:-the latest}.
  --install-dir DIR      Keep releases in DIR (default: ~/.local/opt/nemoclaw).
  --no-modify-path       Leave shell startup files unchanged.
  --no-onboard           Don't start onboarding after installing.
  -h, --help             Show this help.

Each option has an environment variable: NEMOCLAW_VERSION, NEMOCLAW_INSTALL_DIR,
NEMOCLAW_NO_MODIFY_PATH=1, NEMOCLAW_NO_ONBOARD=1.

Releases stay side by side in DIR/TAG, and DIR/current/bin holds the CLI that
new shells run. Installing never removes a release or a deployment.
EOF
}

say() { printf '%s\n' "$*"; }

fail() {
  printf 'Install failed: %s\n' "$1" >&2
  shift
  for line in "$@"; do printf '%s\n' "$line" >&2; done
  exit 1
}

refuse() {
  printf 'NemoClaw Agent Configs cannot be installed on this host: %s\n' "$1" >&2
  shift
  for line in "$@"; do printf '%s\n' "$line" >&2; done
  printf 'Nothing was downloaded or changed.\n' >&2
  exit 1
}

download_dir=
staging_dir=
cleanup() {
  [ -z "$download_dir" ] || rm -rf "$download_dir"
  [ -z "$staging_dir" ] || rm -rf "$staging_dir"
}
trap cleanup EXIT
# Exiting from a trap runs the EXIT trap, so a closed terminal or an interrupt
# leaves no download or partly unpacked release behind.
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

parse_options() {
  [ -n "${HOME:-}" ] || fail "HOME isn't set, so the installer can't choose where to install." \
    "Set HOME, or choose a directory with --install-dir."
  tag=${NEMOCLAW_VERSION:-$release_tag}
  prefix=${NEMOCLAW_INSTALL_DIR:-$HOME/.local/opt/nemoclaw}
  modify_path=true
  [ "${NEMOCLAW_NO_MODIFY_PATH:-}" != 1 ] || modify_path=false
  onboard=true
  [ "${NEMOCLAW_NO_ONBOARD:-}" != 1 ] || onboard=false
  while [ $# -gt 0 ]; do
    case $1 in
      --version)
        [ $# -ge 2 ] || fail "--version needs a release tag, such as v0.1.1."
        tag=$2
        shift
        ;;
      --version=*) tag=${1#*=} ;;
      --install-dir)
        [ $# -ge 2 ] || fail "--install-dir needs a directory."
        prefix=$2
        shift
        ;;
      --install-dir=*) prefix=${1#*=} ;;
      --no-modify-path) modify_path=false ;;
      --no-onboard) onboard=false ;;
      -h | --help)
        usage
        exit 0
        ;;
      *) fail "unknown option $1." "Run with --help for the options." ;;
    esac
    shift
  done
  case $prefix in
    /*) ;;
    *) prefix=$(pwd)/$prefix ;;
  esac
  case $prefix in
    *"
"*) fail "--install-dir can't contain a line break." ;;
  esac
  while [ "$prefix" != / ] && [ "${prefix%/}" != "$prefix" ]; do
    prefix=${prefix%/}
  done
}

# The release archives are linux_amd64, linux_arm64, and darwin_arm64; the
# Linux ones need glibc 2.35 or later.
detect_platform() {
  os=$(uname -s)
  arch=$(uname -m)
  case $os in
    Linux)
      case $arch in
        x86_64 | amd64) platform=linux_amd64 ;;
        aarch64 | arm64) platform=linux_arm64 ;;
        *) refuse "Linux on $arch has no release archive; releases support x86_64 and aarch64." ;;
      esac
      require_glibc
      ;;
    Darwin)
      # A Terminal running under Rosetta reports x86_64 on Apple silicon.
      if [ "$arch" = arm64 ] || [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
        platform=darwin_arm64
      else
        refuse "Intel Macs have no release archive." \
          "Build a darwin_amd64 bundle from source: $docs/build-deploy/build.md#building-a-native-bundle"
      fi
      ;;
    MINGW* | MSYS* | CYGWIN* | Windows_NT)
      refuse "this script installs the Linux and macOS releases." \
        "On Windows, run it in Ubuntu under WSL: $docs/get-started/prerequisites.md#preparing-windows-with-wsl2" \
        "or use the Windows installer: $docs/get-started/install.md?language=windows"
      ;;
    *) refuse "$os has no release archive; releases support Linux and Apple silicon macOS." ;;
  esac
}

require_glibc() {
  libc=$(getconf GNU_LIBC_VERSION 2>/dev/null || true)
  case $libc in
    "glibc "*) libc=${libc#glibc } ;;
    *) refuse "the Linux release needs glibc 2.35 or later, and this system's C library isn't glibc." ;;
  esac
  major=${libc%%.*}
  minor=${libc#*.}
  minor=${minor%%[!0-9]*}
  if [ "$major" -lt 2 ] || { [ "$major" -eq 2 ] && [ "${minor:-0}" -lt 35 ]; }; then
    refuse "the Linux release needs glibc 2.35 or later, and this system has glibc $libc." \
      "Ubuntu 22.04 is the oldest Ubuntu release with glibc 2.35."
  fi
}

require_tools() {
  for tool in curl tar gzip mktemp; do
    command -v "$tool" >/dev/null 2>&1 || refuse "$tool isn't installed. Install it and rerun the command."
  done
  if command -v sha256sum >/dev/null 2>&1; then
    hash_tool=sha256sum
  elif command -v shasum >/dev/null 2>&1; then
    hash_tool="shasum -a 256"
  else
    refuse "neither sha256sum nor shasum is installed, so the download can't be checked."
  fi
  # Plain http only reaches this host, which tests serve stand-in releases from.
  # curl reads what precedes an @ as credentials for the host after it.
  case $release_url in
    *@*) fail "NEMOCLAW_RELEASE_URL must be an https URL, or an http URL on this host, without credentials (@)." ;;
  esac
  case $release_url in
    https://*) protocols="=https" ;;
    http://127.0.0.1 | http://127.0.0.1[:/]* | http://localhost | http://localhost[:/]*) protocols="=http" ;;
    *) fail "NEMOCLAW_RELEASE_URL must be an https URL, or an http URL on this host." ;;
  esac
  [ -z "${NEMOCLAW_RELEASE_URL:-}" ] \
    || say "Downloading releases from $release_url (NEMOCLAW_RELEASE_URL) instead of GitHub"
}

# With --retry, curl 8.14.1, which macOS 27 ships, exits 0 after a failure that
# it doesn't retry, such as a 404, so only a 200 response counts as success.
# curl 8.15 fixes that: https://github.com/curl/curl/issues/17554
fetch() {
  response=$(curl -fsSL --proto "$protocols" --proto-redir "$protocols" --retry 3 \
    -w '%{http_code} %{url_effective}' "$@") || return 1
  fetched_url=${response#* }
  [ "${response%% *}" = 200 ]
}

# The archive takes a while, so a terminal shows curl's progress bar.
fetch_archive() {
  if [ -t 2 ]; then
    fetch --no-silent --progress-bar -o "$1" "$2"
  else
    fetch -o "$1" "$2"
  fi
}

# GitHub redirects releases/latest to the latest release's tag page.
resolve_tag() {
  if [ -n "$tag" ]; then
    latest=
    return
  fi
  if ! fetch -I -o /dev/null "$release_url/latest"; then
    fail "couldn't find the latest release at $release_url/latest." \
      "Check access to github.com, or choose a release with --version."
  fi
  tag=${fetched_url##*/}
  latest=" (latest)"
}

check_tag() {
  case $tag in
    *[!0-9A-Za-z.-]* | "") fail "$tag isn't a release tag, such as v0.1.1." ;;
    v0.0.*)
      fail "$tag is a NemoClaw Classic release; this script installs NemoClaw Agent Configs." \
        "To install Classic, use https://www.nvidia.com/nemoclaw.sh."
      ;;
    v[0-9]*.[0-9]*.[0-9]*) ;;
    *) fail "$tag isn't a release tag, such as v0.1.1." ;;
  esac
  version=${tag#v}
}

is_bundle_of() {
  [ -x "$1/bin/nemoclaw" ] && [ -f "$1/manifest.json" ] \
    && [ "$("$1/bin/nemoclaw" --version 2>/dev/null || true)" = "nemoclaw $version" ]
}

download_and_verify() {
  download_dir=$(mktemp -d "${TMPDIR:-/tmp}/nemoclaw-install.XXXXXX")
  base=$release_url/download/$tag
  if [ "$tag" = "$release_tag" ]; then
    case $platform in
      linux_amd64) expected=$release_sha256_linux_amd64 ;;
      linux_arm64) expected=$release_sha256_linux_arm64 ;;
      darwin_arm64) expected=$release_sha256_darwin_arm64 ;;
    esac
    [ -n "$expected" ] || fail "this installer has no checksum for $asset."
    checksums="the checksum that this installer carries for $tag"
  else
    fetch -o "$download_dir/SHA256SUMS" "$base/SHA256SUMS" \
      || fail "couldn't download $base/SHA256SUMS." "Check that release $tag exists and that github.com is reachable."
    expected=$(awk -v asset="$asset" '$2 == asset || $2 == "*" asset { print $1; count++ } END { if (count != 1) exit 1 }' \
      "$download_dir/SHA256SUMS") \
      || fail "the release's SHA256SUMS has no single checksum for $asset."
    checksums="the checksum in the release's SHA256SUMS"
  fi
  say "Downloading $asset"
  fetch_archive "$download_dir/$asset" "$base/$asset" \
    || fail "couldn't download $base/$asset." "Check that release $tag exists and has an archive for $platform."
  actual=$(cd "$download_dir" && $hash_tool "$asset" | awk '{ print $1 }')
  [ "$actual" = "$expected" ] \
    || fail "$asset doesn't match $checksums; the download is corrupted or isn't the released file." \
      "Nothing was installed. Rerun the command to download it again."
  say "Verified the archive against $checksums"
}

install_release() {
  bundle=$prefix/$tag/dist/$platform
  if [ -e "$prefix/$tag" ] || [ -L "$prefix/$tag" ]; then
    is_bundle_of "$bundle" \
      || fail "$prefix/$tag exists but doesn't hold the $tag bundle for $platform." \
        "Nothing was changed. Move it aside, or choose another directory with --install-dir."
    say "NemoClaw $tag is already installed at $bundle"
    return
  fi
  download_and_verify
  mkdir -p "$prefix" || fail "couldn't create $prefix."
  # Unpack beside the final directory, then rename it into place, so an
  # interrupted install never leaves a partial release under its tag.
  staging_dir=$(mktemp -d "$prefix/.$tag.XXXXXX")
  # mktemp makes the directory private; give it the mode mkdir would.
  chmod "$(umask -S)" "$staging_dir"
  tar -xzf "$download_dir/$asset" --no-same-owner -C "$staging_dir" || fail "couldn't unpack $asset."
  is_bundle_of "$staging_dir/dist/$platform" \
    || fail "$asset doesn't hold a $platform bundle whose CLI reports version $version." "Nothing was installed."
  mv "$staging_dir" "$prefix/$tag" || fail "couldn't move the release into $prefix/$tag."
  staging_dir=
  say "Installed NemoClaw $tag at $bundle"
}

# The CLI finds its bundle from its own path, and macOS reports a program run
# through a symbolic link by the link's path, so the link names the bundle
# directory rather than the executable.
select_current() {
  current=$prefix/current
  target=$tag/dist/$platform
  previous=
  if [ -L "$current" ]; then
    previous=$(readlink "$current")
  elif [ -e "$current" ]; then
    fail "$current exists and isn't a link that the installer made." "Move it aside and rerun the command."
  fi
  ln -sfn "$target" "$current"
  if [ -n "$previous" ] && [ "$previous" != "$target" ]; then
    say "The previous release stays at $prefix/$previous. For the deployments it created, run its CLI: $(quote "$prefix/$previous/bin/nemoclaw")"
  fi
}

# A path quoted for POSIX shells when it needs it, and for fish, as the
# startup line and the commands the installer prints use it.
quote() {
  case $1 in
    "" | *[!A-Za-z0-9_./:@%+=,-]*) printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")" ;;
    *) printf '%s' "$1" ;;
  esac
}
fish_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/[\\\\']/\\\\&/g")"
}

# The startup file an interactive shell reads. A bash login shell, as macOS
# Terminal starts, reads only the first of these that exists, so adding a new
# ~/.bash_profile would hide the others.
profile_file() {
  shell=${SHELL:-}
  case ${shell##*/} in
    zsh) printf '%s\n' "${ZDOTDIR:-$HOME}/.zshrc" ;;
    bash)
      if [ "$os" = Darwin ]; then
        for file in .bash_profile .bash_login .profile; do
          if [ -e "$HOME/$file" ]; then
            printf '%s\n' "$HOME/$file"
            return
          fi
        done
        printf '%s\n' "$HOME/.bash_profile"
      else
        printf '%s\n' "$HOME/.bashrc"
      fi
      ;;
    fish) printf '%s\n' "${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/nemoclaw.fish" ;;
    *) printf '%s\n' "$HOME/.profile" ;;
  esac
}

# Put current/bin first on PATH for new shells, unless this release already
# comes first. Another nemoclaw that isn't an Agent Configs bundle is most
# likely NemoClaw Classic, which also installs a command named nemoclaw; PATH
# stays unchanged then, so Classic keeps working.
update_path() {
  bin=$current/bin
  cli=$bin/nemoclaw
  run=nemoclaw
  path_command="export PATH=$(quote "$bin"):\"\$PATH\""
  other=$(command -v nemoclaw 2>/dev/null || true)
  [ "$other" != "$cli" ] || return 0
  run=$(quote "$cli")
  case $other in
    /*) ;;
    *) other= ;;
  esac
  if [ -n "$other" ] && [ ! -f "${other%/bin/nemoclaw}/manifest.json" ]; then
    say "Another nemoclaw comes first on PATH: $other"
    say "  It isn't a NemoClaw Agent Configs bundle, so it may be NemoClaw Classic. PATH is unchanged so it keeps working."
    say "  Run this release as $run, or put $bin first on PATH."
    return
  fi
  [ -z "$other" ] || say "Another NemoClaw Agent Configs CLI comes first on PATH in this shell: $other. It stays installed."
  if [ "$modify_path" = false ]; then
    say "PATH is unchanged (--no-modify-path). To run this release as nemoclaw, run: $path_command"
    return
  fi
  profile=$(profile_file)
  case $profile in
    *.fish) line="fish_add_path --global --move --prepend $(fish_quote "$bin")" ;;
    *) line=$path_command ;;
  esac
  if ! grep -qsF "$line" "$profile"; then
    mkdir -p "$(dirname "$profile")"
    printf '\n# Added by the NemoClaw Agent Configs installer\n%s\n' "$line" >>"$profile" \
      || fail "couldn't update $profile." "Add $bin to PATH yourself, or rerun with --no-modify-path."
    say "Added $bin to the start of PATH in $profile"
  fi
  say "Open a new shell to run this release as nemoclaw, or run: $path_command"
}

# Onboarding suggests commands that run nemoclaw by name, which this shell
# doesn't find this release by yet.
repeat_path_command() {
  [ "$run" = nemoclaw ] || say "To run this release as nemoclaw in this shell, run: $path_command"
}

# Onboarding never replaces deployment.yaml, so rerunning the installer to
# upgrade where it already exists skips onboarding and names the next steps.
keep_deployment() {
  say ""
  say "deployment.yaml already exists in $(pwd), so onboarding doesn't start. NemoClaw $tag is installed."
  if [ -n "$previous" ] && [ "$previous" != "$target" ]; then
    # A deployment stays with the release that created it.
    say "If the previous release created it, keep managing it with that release's CLI: $(quote "$prefix/$previous/bin/nemoclaw")"
  else
    say "To preview and apply it with this release, run:"
    say "  $run plan deployment.yaml"
    say "  $run apply deployment.yaml"
  fi
  # Another deployment needs its own state, which .nemoclaw here already holds.
  say "To onboard another deployment with this release, change to an empty directory and run: $run onboard"
  repeat_path_command
}

# Onboarding reads keys from standard input, which is this script under
# `curl | sh`, so it reads the terminal on standard error instead. Not
# /dev/tty: on macOS, the CLI's terminal library can't wait for input on a
# descriptor for /dev/tty and fails with "Failed to initialize input reader".
start_onboarding() {
  if [ -e deployment.yaml ] || [ -L deployment.yaml ]; then
    keep_deployment
    return 0
  fi
  if [ "$onboard" = false ]; then
    say "Next, create deployment YAML with: $run onboard"
    return 0
  fi
  if ! [ -t 2 ]; then
    say "Onboarding needs an interactive terminal. Next, run: $run onboard"
    return 0
  fi
  cleanup
  download_dir=
  staging_dir=
  say ""
  say "Starting onboarding in $(pwd). It saves deployment.yaml, previews the plan, and asks before applying."
  trap : INT
  status=0
  "$cli" onboard <&2 || status=$?
  trap 'exit 130' INT
  repeat_path_command
  if [ "$status" -ne 0 ]; then
    # Onboarding started without deployment.yaml, so one there now is its own.
    if [ -e "$(pwd)/deployment.yaml" ]; then
      printf 'Onboarding exited with status %s. NemoClaw %s stays installed, and deployment.yaml was saved in %s.\n' \
        "$status" "$tag" "$(pwd)" >&2
    else
      printf 'Onboarding exited with status %s. NemoClaw %s stays installed; rerun onboarding with: %s onboard\n' \
        "$status" "$tag" "$run" >&2
    fi
  fi
  return "$status"
}

main() {
  parse_options "$@"
  detect_platform
  require_tools
  resolve_tag
  check_tag
  asset=nemoclaw-$tag-$platform.tar.gz
  say "Installing NemoClaw Agent Configs $tag$latest for $platform"
  install_release
  select_current
  update_path
  start_onboarding
}

main "$@"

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

# Release staging writes the release's tag on this line, so the script attached
# to a release installs that release by default. Empty selects the latest.
release_tag=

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
  --require-attestation  Stop unless GitHub CLI can verify the release's attestations.
  -h, --help             Show this help.

Each option has an environment variable: NEMOCLAW_VERSION, NEMOCLAW_INSTALL_DIR,
NEMOCLAW_NO_MODIFY_PATH=1, NEMOCLAW_NO_ONBOARD=1, NEMOCLAW_REQUIRE_ATTESTATION=1.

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
trap 'exit 130' INT
trap 'exit 143' TERM

parse_options() {
  tag=${NEMOCLAW_VERSION:-$release_tag}
  prefix=${NEMOCLAW_INSTALL_DIR:-$HOME/.local/opt/nemoclaw}
  modify_path=true
  [ "${NEMOCLAW_NO_MODIFY_PATH:-}" != 1 ] || modify_path=false
  onboard=true
  [ "${NEMOCLAW_NO_ONBOARD:-}" != 1 ] || onboard=false
  require_attestation=false
  [ "${NEMOCLAW_REQUIRE_ATTESTATION:-}" != 1 ] || require_attestation=true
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
      --require-attestation) require_attestation=true ;;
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
  case $release_url in
    https://*) protocols="=https" ;;
    http://*) protocols="=http,https" ;;
    *) fail "NEMOCLAW_RELEASE_URL must be an http or https URL." ;;
  esac
}

fetch() {
  curl -fsSL --proto "$protocols" --proto-redir "$protocols" --retry 3 "$@"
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
  if ! page=$(fetch -I -o /dev/null -w '%{url_effective}' "$release_url/latest"); then
    fail "couldn't find the latest release at $release_url/latest." \
      "Check access to github.com, or choose a release with --version."
  fi
  tag=${page##*/}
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
  case $tag in
    *-*) candidate=true ;;
    *) candidate=false ;;
  esac
}

# Only final releases have attestations. Without a signed-in GitHub CLI the
# checksum still catches a corrupted download, but not a replaced release.
choose_attestation() {
  attest=false
  if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
    gh_ready=true
  else
    gh_ready=false
  fi
  if [ "$candidate" = true ]; then
    [ "$require_attestation" = false ] \
      || fail "$tag is a release candidate, and only final releases have attestations."
  elif [ "$gh_ready" = true ]; then
    attest=true
  elif [ "$require_attestation" = true ]; then
    fail "--require-attestation needs GitHub CLI, signed in to github.com." \
      "Install it from https://cli.github.com/, run 'gh auth login --hostname github.com', and rerun the command."
  fi
}

is_bundle_of() {
  [ -x "$1/bin/nemoclaw" ] && [ -f "$1/manifest.json" ] \
    && [ "$("$1/bin/nemoclaw" --version 2>/dev/null || true)" = "nemoclaw $version" ]
}

download_and_verify() {
  download_dir=$(mktemp -d "${TMPDIR:-/tmp}/nemoclaw-install.XXXXXX")
  base=$release_url/download/$tag
  say "Downloading $asset"
  fetch -o "$download_dir/SHA256SUMS" "$base/SHA256SUMS" \
    || fail "couldn't download $base/SHA256SUMS." "Check that release $tag exists and that github.com is reachable."
  fetch_archive "$download_dir/$asset" "$base/$asset" \
    || fail "couldn't download $base/$asset." "Check that release $tag exists and has an archive for $platform."
  expected=$(awk -v asset="$asset" '$2 == asset || $2 == "*" asset { print $1; count++ } END { if (count != 1) exit 1 }' \
    "$download_dir/SHA256SUMS") \
    || fail "the release's SHA256SUMS has no single checksum for $asset."
  actual=$(cd "$download_dir" && $hash_tool "$asset" | awk '{ print $1 }')
  [ "$actual" = "$expected" ] \
    || fail "$asset doesn't match its checksum in SHA256SUMS; the download is corrupted or isn't the released file." \
      "Nothing was installed. Rerun the command to download it again."
  say "Checksum verified against the release's SHA256SUMS"
  if [ "$attest" = true ]; then
    for file in SHA256SUMS "$asset"; do
      gh attestation verify "$download_dir/$file" --repo "$repository" >/dev/null 2>&1 \
        || fail "GitHub CLI couldn't verify the attestation for $file from $repository." \
          "Nothing was installed. Check 'gh attestation verify $file --repo $repository' on the downloaded file."
    done
    say "Attestations verified with GitHub CLI"
  elif [ "$candidate" = true ]; then
    say "Attestations not checked: release candidates have none"
  else
    say "Attestations not checked: GitHub CLI isn't installed or signed in."
    say "  The checksum catches a corrupted download, not a replaced release. To verify provenance too,"
    say "  install GitHub CLI, sign in with 'gh auth login', and rerun with --require-attestation."
  fi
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
  tar -xzf "$download_dir/$asset" -C "$staging_dir" || fail "couldn't unpack $asset."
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
    say "The previous release stays at $prefix/$previous for the deployments it created."
  fi
}

profile_file() {
  case ${SHELL##*/} in
    zsh) printf '%s\n' "${ZDOTDIR:-$HOME}/.zshrc" ;;
    bash)
      if [ "$os" = Darwin ]; then
        printf '%s\n' "$HOME/.bash_profile"
      else
        printf '%s\n' "$HOME/.bashrc"
      fi
      ;;
    fish) printf '%s\n' "${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/nemoclaw.fish" ;;
    *) printf '%s\n' "$HOME/.profile" ;;
  esac
}

# Another nemoclaw first on PATH that isn't an Agent Configs bundle is most
# likely NemoClaw Classic, which also installs a command named nemoclaw. Leave
# PATH alone then, so Classic keeps working.
update_path() {
  bin=$current/bin
  cli=$bin/nemoclaw
  run=nemoclaw
  other=$(command -v nemoclaw 2>/dev/null || true)
  case $other in
    "$cli" | "") other= ;;
    /*) ;;
    *) other= ;;
  esac
  if [ -n "$other" ] && [ ! -f "${other%/bin/nemoclaw}/manifest.json" ]; then
    say "Another nemoclaw comes first on PATH: $other"
    say "  It isn't a NemoClaw Agent Configs bundle, so it may be NemoClaw Classic. PATH is unchanged so it keeps working."
    say "  Run this release as $cli, or put $bin first on PATH."
    run=$cli
    return
  fi
  [ -z "$other" ] || say "New shells run this release instead of $other, which stays installed."
  case :$PATH: in
    *":$bin:"*) return ;;
  esac
  run=$cli
  if [ "$modify_path" = false ]; then
    say "PATH is unchanged (--no-modify-path). Add $bin to PATH to run nemoclaw."
    return
  fi
  profile=$(profile_file)
  case $profile in
    *.fish) line="fish_add_path --global --prepend '$bin'" ;;
    *) line="export PATH=\"$bin:\$PATH\"" ;;
  esac
  if ! grep -qsF "$line" "$profile"; then
    mkdir -p "$(dirname "$profile")"
    printf '\n# Added by the NemoClaw Agent Configs installer\n%s\n' "$line" >>"$profile" \
      || fail "couldn't update $profile." "Add $bin to PATH yourself, or rerun with --no-modify-path."
    say "Added $bin to PATH in $profile"
  fi
  say "Open a new shell to run nemoclaw, or run: export PATH=\"$bin:\$PATH\""
}

# Onboarding reads the terminal, not standard input, which is this script
# under `curl | sh`.
start_onboarding() {
  if [ "$onboard" = false ]; then
    say "Next, create deployment YAML with: $run onboard"
    return 0
  fi
  if ! [ -t 2 ] || ! { : </dev/tty; } 2>/dev/null; then
    say "Onboarding needs an interactive terminal. Next, run: $run onboard"
    return 0
  fi
  cleanup
  download_dir=
  staging_dir=
  say ""
  say "Starting onboarding. It saves deployment.yaml in $(pwd) and changes nothing else."
  trap : INT
  status=0
  "$cli" onboard </dev/tty || status=$?
  trap 'exit 130' INT
  if [ "$status" -ne 0 ]; then
    printf 'Onboarding exited with status %s. NemoClaw %s stays installed; rerun onboarding with: %s onboard\n' \
      "$status" "$tag" "$run" >&2
  fi
  return "$status"
}

main() {
  parse_options "$@"
  detect_platform
  require_tools
  resolve_tag
  check_tag
  choose_attestation
  asset=nemoclaw-$tag-$platform.tar.gz
  say "Installing NemoClaw Agent Configs $tag$latest for $platform"
  install_release
  select_current
  update_path
  start_onboarding
}

main "$@"

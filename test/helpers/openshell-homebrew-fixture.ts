// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import credentialBoundaryManifest from "../../src/lib/actions/sandbox/openshell-child-visible-credentials.v0.1.13.json";
import { prepareInstallerBin, writeExecutable } from "../support/openshell-installed-version";
import {
  OPENSHELL_FEATURE_MARKERS,
  PINNED_OPEN_SHELL_V0113_SHA256 as PINNED_OPEN_SHELL_SHA256,
} from "./openshell-release-fixtures";

const SCRIPT = path.join(import.meta.dirname, "../..", "scripts", "install-openshell.sh");
const REQUIRED_OPENSHELL_VERSION = credentialBoundaryManifest.openshellVersion;

export function createMacosHomebrewFixture(tmp: string) {
  const fakeBin = path.join(tmp, "bin");
  const homebrewPrefix = path.join(tmp, "homebrew");
  const tapRepo = path.join(tmp, "tap");
  const downloadLog = path.join(tmp, "downloads.log");
  const brewLog = path.join(tmp, "brew.log");
  const formulaTmpDir = path.join(tmp, "formula-tmp");
  const untrustCount = path.join(tmp, "untrust-count");
  prepareInstallerBin(fakeBin);
  fs.mkdirSync(path.join(homebrewPrefix, "bin"), { recursive: true });

  writeExecutable(
    path.join(fakeBin, "uname"),
    `#!/usr/bin/env bash
if [ "\${1:-}" = "-m" ]; then echo "arm64"; else echo "Darwin"; fi`,
  );
  writeExecutable(
    path.join(fakeBin, "openshell"),
    `#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then echo "openshell 0.0.36"; exit 0; fi
exit 99`,
  );
  writeExecutable(path.join(fakeBin, "gh"), "#!/usr/bin/env bash\nexit 1\n");
  writeExecutable(
    path.join(fakeBin, "mktemp"),
    `#!/usr/bin/env bash
if [ "$*" != "-d" ]; then exec /usr/bin/mktemp "$@"; fi
mkdir -p ${JSON.stringify(formulaTmpDir)}
printf '%s\\n' ${JSON.stringify(formulaTmpDir)}`,
  );
  writeExecutable(
    path.join(fakeBin, "curl"),
    `#!/usr/bin/env bash
echo "$@" >> ${JSON.stringify(downloadLog)}
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    shift; out="$1"
  fi
  shift || true
done
[ -n "$out" ] || exit 1
case "\${out##*/}" in
  openshell-driver-checksums-sha256.txt)
    printf '%s\\n' '${PINNED_OPEN_SHELL_SHA256.driverDockerDarwinArm64}  openshell-driver-docker-aarch64-apple-darwin.tar.gz' '${PINNED_OPEN_SHELL_SHA256.driverPodmanDarwinArm64}  openshell-driver-podman-aarch64-apple-darwin.tar.gz' '${PINNED_OPEN_SHELL_SHA256.driverVmDarwinArm64}  openshell-driver-vm-aarch64-apple-darwin.tar.gz' > "$out"
    exit 0 ;;
  openshell-driver-*.tar.gz)
    name="\${out##*/}"
    name="\${name%-aarch64-apple-darwin.tar.gz}"
    mkdir -p "$out.d"
    printf '#!/bin/sh\\necho "%s 0.1.12"\\n' "$name" > "$out.d/$name"
    chmod 755 "$out.d/$name"
    /usr/bin/tar -czf "$out" -C "$out.d" "$name"
    rm -rf "$out.d"
    exit 0 ;;
esac
cat > "$out" <<'EOF'
class Openshell < Formula
  def post_install
    entitlements.write <<~XML
      <plist/>
    XML
  end
end
EOF
exit 0`,
  );
  writeExecutable(
    path.join(fakeBin, "sha256sum"),
    `#!/usr/bin/env bash
if [ "$1" = "-c" ]; then cat >/dev/null; exit 0; fi
printf '%s  %s\\n' '${PINNED_OPEN_SHELL_SHA256.formula}' "$1"`,
  );
  writeExecutable(
    path.join(fakeBin, "brew"),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(brewLog)}
case "$*" in
  "tap-info nvidia/openshell")
    exit 1
    ;;
  "tap-new --no-git nvidia/openshell")
    mkdir -p ${JSON.stringify(path.join(tapRepo, "Formula"))}
    exit 0
    ;;
  "--repository nvidia/openshell")
    printf '%s\\n' ${JSON.stringify(tapRepo)}
    exit 0
    ;;
  "help trust")
    exit "\${NEMOCLAW_TEST_BREW_TRUST_HELP_STATUS:-0}"
    ;;
  "help untrust")
    exit "\${NEMOCLAW_TEST_BREW_UNTRUST_HELP_STATUS:-0}"
    ;;
  "trust --formula nvidia/openshell/openshell")
    exit "\${NEMOCLAW_TEST_BREW_TRUST_STATUS:-0}"
    ;;
  "untrust --formula nvidia/openshell/openshell")
    count=0
    if [ -f ${JSON.stringify(untrustCount)} ]; then
      count="$(cat ${JSON.stringify(untrustCount)})"
    fi
    count=$((count + 1))
    printf '%s\\n' "$count" > ${JSON.stringify(untrustCount)}
    if [ "$count" -gt 1 ]; then
      exit "\${NEMOCLAW_TEST_BREW_UNTRUST_CLEANUP_STATUS:-\${NEMOCLAW_TEST_BREW_UNTRUST_STATUS:-0}}"
    fi
    exit "\${NEMOCLAW_TEST_BREW_UNTRUST_STATUS:-0}"
    ;;
  "list --formula openshell")
    exit "\${NEMOCLAW_TEST_BREW_LIST_STATUS:-1}"
    ;;
  "install --formula nvidia/openshell/openshell"|"reinstall --formula nvidia/openshell/openshell")
    if [ "\${NEMOCLAW_TEST_BREW_INSTALL_STATUS:-0}" -ne 0 ]; then
      exit "$NEMOCLAW_TEST_BREW_INSTALL_STATUS"
    fi
    cat > ${JSON.stringify(path.join(homebrewPrefix, "bin", "openshell"))} <<'EOF'
#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then echo "openshell \${NEMOCLAW_TEST_INSTALLED_VERSION:-${REQUIRED_OPENSHELL_VERSION}}"; exit 0; fi
# ${OPENSHELL_FEATURE_MARKERS}
exit 0
EOF
    cat > ${JSON.stringify(path.join(homebrewPrefix, "bin", "openshell-gateway"))} <<'EOF'
#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then echo "openshell-gateway \${NEMOCLAW_TEST_INSTALLED_VERSION:-${REQUIRED_OPENSHELL_VERSION}}"; exit 0; fi
exit 0
EOF
    chmod 755 ${JSON.stringify(path.join(homebrewPrefix, "bin", "openshell"))} ${JSON.stringify(path.join(homebrewPrefix, "bin", "openshell-gateway"))}
    exit 0
    ;;
  "--prefix")
    printf '%s\\n' ${JSON.stringify(homebrewPrefix)}
    exit 0
    ;;
esac
exit 1`,
  );

  writeExecutable(
    path.join(fakeBin, "codesign"),
    '#!/bin/sh\n[ "$1" = "-d" ] && echo com.apple.security.hypervisor\nexit 0\n',
  );
  const runStable = (overrides: NodeJS.ProcessEnv = {}) =>
    spawnSync("bash", [SCRIPT], {
      env: {
        ...process.env,
        HOME: tmp,
        XDG_CONFIG_HOME: path.join(tmp, "config"),
        OPENSHELL_SYSTEM_GATEWAY_DIR: path.join(tmp, "system-openshell"),
        XDG_BIN_HOME: path.join(tmp, "local-bin"),
        NEMOCLAW_OPENSHELL_CHANNEL: "stable",
        PATH: `${fakeBin}:/usr/bin:/bin`,
        ...overrides,
      },
      encoding: "utf8",
    });
  return { homebrewPrefix, tapRepo, downloadLog, brewLog, formulaTmpDir, untrustCount, runStable };
}

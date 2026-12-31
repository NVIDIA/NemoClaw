// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TEST_SYSTEM_PATH } from "../helpers/installer-sourced-env";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const STATION_PREPARE = path.join(REPO_ROOT, "scripts", "prepare-dgx-station-host.sh");

function runSourced(body: string, extraEnv: Record<string, string> = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-station-package-state-"));
  const result = spawnSync(
    "bash",
    ["--noprofile", "--norc", "-c", `source "$STATION_PREPARE" >/dev/null\n${body}`],
    {
      cwd: REPO_ROOT,
      encoding: "utf-8",
      env: { HOME: home, PATH: TEST_SYSTEM_PATH, STATION_PREPARE, ...extraEnv },
      timeout: 15_000,
      killSignal: "SIGKILL",
    },
  );
  return { result, output: `${result.stdout}${result.stderr}` };
}

function runRealApplyPackagePreflight(body: string) {
  return runSourced(`
mkdir -p "$HOME/pci/0000:01:00.0"
printf '%s\n' 'ID=ubuntu' 'VERSION_ID="24.04"' 'PRETTY_NAME="Ubuntu 24.04 fixture"' >"$HOME/os-release"
printf 'NVIDIA DGX Station GB300\n' >"$HOME/product-name"
printf '0x10de\n' >"$HOME/pci/0000:01:00.0/vendor"
printf '0x31c2\n' >"$HOME/pci/0000:01:00.0/device"
printf '0x030200\n' >"$HOME/pci/0000:01:00.0/class"
station_os_release_path() { printf '%s\n' "$HOME/os-release"; }
station_product_name_path() { printf '%s\n' "$HOME/product-name"; }
station_pci_devices_path() { printf '%s\n' "$HOME/pci"; }
dgx_station_release_path() { printf '%s\n' "$HOME/no-dgx-release"; }
uname() {
  case "$1" in
    -m) printf 'aarch64\n' ;;
    -r) printf '6.8.0-fixture\n' ;;
    *) return 1 ;;
  esac
}
dpkg-query() { return 1; }
dpkg() { :; }
getent() { :; }
ps() { :; }
lslocks() { :; }
sha256sum() { :; }
ss() { :; }
systemctl() { :; }
mokutil() { printf 'SECURE_BOOT_CHECK_REACHED\n'; return 1; }
sudo() {
  if [[ "$*" == "-n true" ]]; then return 0; fi
  if [[ "$1" == "-n" && "$2" == "lslocks" ]]; then shift; "$@"; return; fi
  printf 'UNEXPECTED_SUDO %s\n' "$*"
  return 1
}
MODE='--apply'
${body}
run_apply
`);
}

function runPackageKitBoundary(body: string, extraEnv: Record<string, string> = {}) {
  return runSourced(
    `
CALLS="$HOME/packagekit-calls"
: >"$CALLS"
systemctl() {
  printf 'systemctl %s\n' "$*" >>"$CALLS"
  case "$*" in
    'show packagekit.service -p LoadState --value') printf 'loaded\n' ;;
    'show packagekit.service -p UnitFileState --value')
      if [[ -e "$HOME/packagekit-mask" ]]; then printf 'masked-runtime\n'; else printf 'static\n'; fi
      ;;
    'show packagekit.service -p ActiveState --value')
      if [[ -e "$HOME/packagekit-inactive" ]]; then printf 'inactive\n'; else printf 'active\n'; fi
      ;;
    'mask --runtime packagekit.service') : >"$HOME/packagekit-mask" ;;
    'unmask --runtime packagekit.service') rm -f "$HOME/packagekit-mask" ;;
    'start packagekit.service') rm -f "$HOME/packagekit-inactive" ;;
    *) return 1 ;;
  esac
}
busctl() {
  printf 'busctl %s\n' "$*" >>"$CALLS"
  case "$*" in
    *GetTransactionList) printf '%s\n' "$PACKAGEKIT_TRANSACTIONS" ;;
    *SuggestDaemonQuit)
      [[ "$PACKAGEKIT_QUIT_RESULT" == 'inactive' ]] && : >"$HOME/packagekit-inactive"
      return 0
      ;;
    *) return 1 ;;
  esac
}
sudo() { if [[ "$1" == '-n' ]]; then shift; fi; "$@"; }
sleep() { :; }
STATION_HOST_PROFILE=generic-ubuntu
MODE='--apply'
${body}
`,
    {
      PACKAGEKIT_TRANSACTIONS: "ao 0",
      PACKAGEKIT_QUIT_RESULT: "inactive",
      ...extraEnv,
    },
  );
}

describe("DGX Station package state", () => {
  const factoryBaseosServices = {
    CLOUD_INIT: "25.3-0ubuntu1~24.04.1",
    FLUENT_BIT: "4.2.1",
    SSSD_COMMON: "2.9.4-1.1ubuntu6.4",
  };
  const updatedBaseosServices = {
    CLOUD_INIT: "26.2-0ubuntu1~24.04.2",
    FLUENT_BIT: "5.1.5",
    SSSD_COMMON: "2.9.4-1.1ubuntu6.9",
  };

  it.each([
    {
      scenario: "the factory service versions",
      services: factoryBaseosServices,
      docker: "",
      status: 0,
      diagnostic: "baseos_packages=exact",
    },
    {
      scenario: "the updated service versions",
      services: updatedBaseosServices,
      docker: "",
      status: 0,
      diagnostic: "baseos_packages=exact",
    },
    {
      scenario: "mixed service versions",
      services: { ...updatedBaseosServices, FLUENT_BIT: factoryBaseosServices.FLUENT_BIT },
      docker: "",
      status: 1,
      diagnostic: "updated service packages: fluent-bit=5.1.5 (mismatch)",
    },
    {
      scenario: "an unqualified service version",
      services: { ...updatedBaseosServices, CLOUD_INIT: "27.0" },
      docker: "",
      status: 1,
      diagnostic: "updated service packages: cloud-init=26.2-0ubuntu1~24.04.2 (mismatch)",
    },
    {
      scenario: "Docker version drift",
      services: updatedBaseosServices,
      docker: "5:30.0.0-1~ubuntu.24.04~noble",
      status: 1,
      diagnostic: "docker-ce=5:29.2.1-1~ubuntu.24.04~noble (mismatch)",
    },
  ])("checks the Colossus BaseOS package inventory with $scenario", (testCase) => {
    const { result, output } = runSourced(
      `
installed_package_record() {
  if [[ "$1" == docker-ce && -n "$BASEOS_TEST_DOCKER_VERSION" ]]; then
    printf 'ii |arm64|%s' "$BASEOS_TEST_DOCKER_VERSION"
    return
  fi
  local spec
  for spec in "\${BASEOS_SHARED_PACKAGE_SPECS[@]}" \
    "cloud-init=$CLOUD_INIT" "fluent-bit=$FLUENT_BIT" "sssd-common=$SSSD_COMMON"; do
    if [[ "\${spec%%=*}" == "$1" ]]; then
      printf 'ii |arm64|%s' "\${spec#*=}"
      return
    fi
  done
  return 1
}
verify_baseos_packages
`,
      { ...testCase.services, BASEOS_TEST_DOCKER_VERSION: testCase.docker },
    );
    expect(result.status, output).toBe(testCase.status);
    expect(output).toContain(testCase.diagnostic);
  });

  it.each([
    { label: "missing", queryStatus: "1", record: "", expected: "missing" },
    {
      label: "native exact",
      queryStatus: "0",
      record: "ii |arm64|5:29.6.1-1~ubuntu.24.04~noble",
      expected: "exact",
    },
    {
      label: "architecture-independent exact",
      queryStatus: "0",
      record: "ii |all|5:29.6.1-1~ubuntu.24.04~noble",
      expected: "exact",
    },
    {
      label: "version mismatch",
      queryStatus: "0",
      record: "ii |arm64|5:30.0.0-1~ubuntu.24.04~noble",
      expected: "mismatch",
    },
    {
      label: "unpacked",
      queryStatus: "0",
      record: "iU |arm64|5:29.6.1-1~ubuntu.24.04~noble",
      expected: "unhealthy-status",
    },
    {
      label: "held",
      queryStatus: "0",
      record: "hi |arm64|5:29.6.1-1~ubuntu.24.04~noble",
      expected: "unhealthy-status",
    },
    {
      label: "foreign architecture",
      queryStatus: "0",
      record: "ii |amd64|5:29.6.1-1~ubuntu.24.04~noble",
      expected: "wrong-architecture",
    },
    { label: "empty record", queryStatus: "0", record: "", expected: "invalid-record" },
    {
      label: "multiple records",
      queryStatus: "0",
      record: "ii |arm64|5:29.6.1-1~ubuntu.24.04~noble\nii |all|5:29.6.1-1~ubuntu.24.04~noble",
      expected: "invalid-record",
    },
    { label: "query failure", queryStatus: "2", record: "", expected: "query-error" },
  ])("classifies $label package state as $expected", ({ queryStatus, record, expected }) => {
    const { result, output } = runSourced(
      `
installed_package_record() {
  if ((PACKAGE_QUERY_STATUS != 0)); then return "$PACKAGE_QUERY_STATUS"; fi
  printf '%s' "$PACKAGE_RECORD"
}
package_state 'docker-ce=5:29.6.1-1~ubuntu.24.04~noble'
`,
      { PACKAGE_QUERY_STATUS: queryStatus, PACKAGE_RECORD: record },
    );

    expect(result.status, output).toBe(0);
    expect(result.stdout.trim()).toBe(expected);
  });

  it.each([
    { queryStatus: 1, expected: "missing" },
    { queryStatus: 2, expected: "query-error" },
  ])(
    "maps dpkg-query status $queryStatus to $expected without triggering ERR",
    ({ queryStatus, expected }) => {
      const { result, output } = runSourced(
        `
dpkg-query() { return "$PACKAGE_QUERY_STATUS"; }
package_state 'docker-ce=5:29.6.1-1~ubuntu.24.04~noble'
`,
        { PACKAGE_QUERY_STATUS: String(queryStatus) },
      );

      expect(result.status, output).toBe(0);
      expect(result.stdout.trim()).toBe(expected);
      expect(output).not.toContain("command failed");
    },
  );

  it("allows only the reviewed factory DKMS transition", () => {
    const body = `
installed_package_record() {
  if [[ "$1" == "dkms" ]]; then printf 'ii |all|%s' "$DKMS_ACTUAL"; else return 1; fi
}
installed_version() { if [[ "$1" == "dkms" ]]; then printf '%s' "$DKMS_ACTUAL"; fi; }
package_state 'dkms=1:3.4.0-1ubuntu1'
assert_no_package_mismatches
`;
    const approved = runSourced(body, { DKMS_ACTUAL: "3.0.11-1ubuntu13" });
    expect(approved.result.status, approved.output).toBe(0);
    expect(approved.output).toContain("approved-transition");
    expect(approved.output).toContain("status=approved_transition");

    const arbitrary = runSourced(body, { DKMS_ACTUAL: "3.2.0-1" });
    expect(arbitrary.result.status, arbitrary.output).not.toBe(0);
    expect(arbitrary.output).toMatch(/dkms status=mismatch/);
  });

  it("refuses to change an existing mismatched prerequisite", () => {
    const { result, output } = runSourced(`
installed_package_record() {
  if [[ "$1" == "docker-ce" ]]; then printf 'ii |arm64|5:30.0.0-1~ubuntu.24.04~noble'; else return 1; fi
}
installed_version() { if [[ "$1" == "docker-ce" ]]; then printf '5:30.0.0-1~ubuntu.24.04~noble'; fi; }
assert_no_package_mismatches
`);

    expect(result.status, output).not.toBe(0);
    expect(output).toMatch(/docker-ce status=mismatch/);
    expect(output).toMatch(/package state is unhealthy or differs from the validated pins/);
  });

  it.each(["unattended-upgr", "apt.systemd.dai"])(
    "detects the Linux package-manager process name %s",
    (processName) => {
      const { result, output } = runSourced(
        `
STATION_HOST_PROFILE=generic-ubuntu
ps() { printf '4242 %s\n' "$PACKAGE_PROCESS"; }
lslocks() { :; }
check_package_managers_idle test
`,
        { PACKAGE_PROCESS: processName },
      );

      expect(result.status, output).not.toBe(0);
      expect(output).toContain(`4242 ${processName}`);
      expect(output).toMatch(/package-manager process is active/);
    },
  );

  it("allows an idle PackageKit daemon on generic Ubuntu", () => {
    const { result, output } = runSourced(
      `
STATION_HOST_PROFILE=generic-ubuntu
ps() { printf '4242 packagekitd\n'; }
lslocks() { :; }
check_package_managers_idle test
`,
    );

    expect(result.status, output).toBe(0);
    expect(output).toContain("package_manager=idle phase=test");
  });

  it("holds an idle PackageKit daemon outside the complete package critical section", () => {
    const { result, output } = runPackageKitBoundary(`
quiesce_packagekit_for_transaction
printf 'CRITICAL_SECTION\n' >>"$CALLS"
restore_packagekit_after_transaction
cat "$CALLS"
[[ ! -e "$HOME/packagekit-mask" ]]
[[ ! -e "$HOME/packagekit-inactive" ]]
`);

    expect(result.status, output).toBe(0);
    expect(output).toContain(
      "packagekit=quiesced scope=station_package_transaction mask=runtime_only",
    );
    expect(output).toContain("packagekit=runtime_state_restored");
    const mask = output.indexOf("systemctl mask --runtime packagekit.service");
    const inspect = output.indexOf("GetTransactionList");
    const quit = output.indexOf("SuggestDaemonQuit");
    const critical = output.indexOf("CRITICAL_SECTION");
    const unmask = output.indexOf("systemctl unmask --runtime packagekit.service");
    const restart = output.indexOf("systemctl start packagekit.service");
    expect(mask).toBeGreaterThanOrEqual(0);
    expect(inspect).toBeGreaterThan(mask);
    expect(quit).toBeGreaterThan(inspect);
    expect(critical).toBeGreaterThan(quit);
    expect(unmask).toBeGreaterThan(critical);
    expect(restart).toBeGreaterThan(unmask);
  });

  it("rejects an active lock-free PackageKit transaction before package mutation", () => {
    const { result, output } = runPackageKitBoundary(
      `
trap 'restore_packagekit_after_transaction || true; cat "$CALLS"' EXIT
quiesce_packagekit_for_transaction
printf 'PACKAGE_MUTATION\n' >>"$CALLS"
`,
      { PACKAGEKIT_TRANSACTIONS: 'ao 1 "/42_deadbeef"' },
    );

    expect(result.status, output).not.toBe(0);
    expect(output).toMatch(/active PackageKit transaction blocks Station package preparation/);
    expect(output).toContain("GetTransactionList");
    expect(output).toContain("systemctl unmask --runtime packagekit.service");
    expect(output).not.toContain("SuggestDaemonQuit");
    expect(output).not.toContain("PACKAGE_MUTATION");
  });

  it("rejects PackageKit activity that appears after the initial idle inspection", () => {
    const { result, output } = runPackageKitBoundary(
      `
ps() { printf '4242 packagekitd\n'; }
lslocks() { :; }
check_package_managers_idle 'initial Station package preflight'
trap 'restore_packagekit_after_transaction || true; cat "$CALLS"' EXIT
quiesce_packagekit_for_transaction
printf 'PACKAGE_MUTATION\n' >>"$CALLS"
`,
      { PACKAGEKIT_QUIT_RESULT: "active" },
    );

    expect(result.status, output).not.toBe(0);
    expect(output).toContain("package_manager=idle phase=initial_Station_package_preflight");
    expect(output).toMatch(/did not become inactive before the Station package critical section/);
    expect(output).toContain("systemctl unmask --runtime packagekit.service");
    expect(output).not.toContain("PACKAGE_MUTATION");
  });

  it("rejects PackageKit when it holds an APT lock", () => {
    const { result, output } = runSourced(`
STATION_HOST_PROFILE=generic-ubuntu
MODE='--apply'
ps() { printf '4242 packagekitd\n'; }
lslocks() { printf '4242 packagekitd /var/lib/apt/lists/lock\n'; }
sudo() { if [[ "$1" == "-n" ]]; then shift; fi; "$@"; }
check_package_managers_idle test
`);

    expect(result.status, output).not.toBe(0);
    expect(output).toContain("4242 packagekitd /var/lib/apt/lists/lock");
    expect(output).toMatch(/APT or dpkg lock is active/);
  });

  it("keeps PackageKit process detection fail-closed for BaseOS", () => {
    const { result, output } = runSourced(`
STATION_HOST_PROFILE=colossus-baseos
ps() { printf '4242 packagekitd\n'; }
check_package_managers_idle test
`);

    expect(result.status, output).not.toBe(0);
    expect(output).toContain("4242 packagekitd");
    expect(output).toMatch(/package-manager process is active/);
  });

  it.each(["stock-dgx-os", "ai-developer-tools"])(
    "allows idle PackageKit when %s preserves the factory package stack (#7417)",
    (profile) => {
      const { result, output } = runPackageKitBoundary(
        `
STATION_HOST_PROFILE="$FACTORY_PROFILE"
ps() { printf '4242 packagekitd\n'; }
check_package_managers_idle test
cat "$CALLS"
`,
        { FACTORY_PROFILE: profile },
      );

      expect(result.status, output).toBe(0);
      expect(output).toContain("GetTransactionList");
      expect(output).toContain("packagekit_transactions=none phase=test");
      expect(output).toContain("package_manager=idle phase=test");
    },
  );

  it.each(["stock-dgx-os", "ai-developer-tools"])(
    "rejects an active PackageKit transaction for %s before factory validation (#7417)",
    (profile) => {
      const { result, output } = runPackageKitBoundary(
        `
STATION_HOST_PROFILE="$FACTORY_PROFILE"
ps() { printf '4242 packagekitd\n'; }
trap 'cat "$CALLS"' EXIT
check_package_managers_idle 'initial Station package preflight'
printf 'FACTORY_VALIDATION\n' >>"$CALLS"
`,
        {
          FACTORY_PROFILE: profile,
          PACKAGEKIT_TRANSACTIONS: 'ao 1 "/42_deadbeef"',
        },
      );

      expect(result.status, output).not.toBe(0);
      expect(output).toContain("GetTransactionList");
      expect(output).toMatch(
        /active PackageKit transaction blocks initial Station package preflight/,
      );
      expect(output).not.toContain("FACTORY_VALIDATION");
    },
  );

  it.each(
    ["stock-dgx-os", "ai-developer-tools"].flatMap((profile) => [
      {
        label: "malformed",
        profile,
        transactionState: "unexpected reply",
        expectedError: /malformed transaction state/,
      },
      {
        label: "inconsistent empty",
        profile,
        transactionState: 'ao 0 "/42_deadbeef"',
        expectedError: /inconsistent empty transaction state/,
      },
    ]),
  )(
    "rejects $label PackageKit state for $profile before factory validation (#7417)",
    ({ expectedError, profile, transactionState }) => {
      const { result, output } = runPackageKitBoundary(
        `
STATION_HOST_PROFILE="$FACTORY_PROFILE"
ps() { printf '4242 packagekitd\n'; }
trap 'cat "$CALLS"' EXIT
check_package_managers_idle 'initial Station package preflight'
printf 'FACTORY_VALIDATION\n' >>"$CALLS"
`,
        {
          FACTORY_PROFILE: profile,
          PACKAGEKIT_TRANSACTIONS: transactionState,
        },
      );

      expect(result.status, output).not.toBe(0);
      expect(output).toContain("GetTransactionList");
      expect(output).toMatch(expectedError);
      expect(output).not.toContain("FACTORY_VALIDATION");
    },
  );

  it.each([
    "/var/lib/dpkg/lock-frontend",
    "/var/lib/dpkg/lock",
    "/var/cache/apt/archives/lock",
    "/var/lib/apt/lists/lock",
  ])("rejects active package lock %s even when no process name is visible", (lockPath) => {
    const { result, output } = runSourced(
      `
STATION_HOST_PROFILE=generic-ubuntu
MODE='--apply'
ps() { :; }
lslocks() { printf '4242 helper %s\n' "$PACKAGE_LOCK"; }
sudo() { if [[ "$1" == "-n" ]]; then shift; fi; "$@"; }
check_package_managers_idle test
`,
      { PACKAGE_LOCK: lockPath },
    );

    expect(result.status, output).not.toBe(0);
    expect(output).toContain(`4242 helper ${lockPath}`);
    expect(output).toMatch(/APT or dpkg lock is active/);
  });

  it("runs the real apply preflight and rejects unfinished dpkg work before later checks", () => {
    const { result, output } = runRealApplyPackagePreflight(`
dpkg() { [[ "$*" == "--audit" ]] && printf ' package is unpacked but not configured\n'; }
`);

    expect(result.status, output).not.toBe(0);
    expect(output).toMatch(/dpkg reports unfinished package work/);
    expect(output).not.toContain("SECURE_BOOT_CHECK_REACHED");
    expect(output).not.toContain("UNEXPECTED_SUDO");
  });

  it("fails closed when dpkg audit itself cannot run", () => {
    const { result, output } = runSourced(`
dpkg() { return 2; }
check_dpkg_database_health
`);

    expect(result.status, output).not.toBe(0);
    expect(output).toMatch(/Unable to audit the dpkg database/);
  });

  it("runs the real apply preflight and rejects an active package lock before mutation", () => {
    const { result, output } = runRealApplyPackagePreflight(`
lslocks() { printf '5151 apt-get /var/cache/apt/archives/lock\n'; }
`);

    expect(result.status, output).not.toBe(0);
    expect(output).toContain("5151 apt-get /var/cache/apt/archives/lock");
    expect(output).toMatch(/APT or dpkg lock is active/);
    expect(output).not.toContain("SECURE_BOOT_CHECK_REACHED");
    expect(output).not.toContain("UNEXPECTED_SUDO");
  });
});

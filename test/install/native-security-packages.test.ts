// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../..");
const BUILD_SCRIPT = path.join(ROOT, "scripts", "security", "build-native-security-packages.sh");
const LIBSSH2_PATCH = path.join(
  ROOT,
  "scripts",
  "security",
  "patches",
  "libssh2-1.11.1-cve-2026.patch",
);
const PYTHON_PATCH = path.join(
  ROOT,
  "scripts",
  "security",
  "patches",
  "python3.13-htmlparser-cve-2026-15308.patch",
);
const BASE_DOCKERFILES = [
  path.join(ROOT, "Dockerfile.base"),
  path.join(ROOT, "agents", "hermes", "Dockerfile.base"),
  path.join(ROOT, "agents", "langchain-deepagents-code", "Dockerfile.base"),
  path.join(ROOT, "agents", "pi", "Dockerfile.base"),
] as const;

function runLibssh2Harness(nestedFailure = false) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-libssh2-harness-"));
  const testsDir = path.join(fixture, "tests");
  const harnessLog = path.join(fixture, "harness-log");
  fs.mkdirSync(path.join(testsDir, "openssh_server"), { recursive: true });
  fs.mkdirSync(harnessLog);
  fs.writeFileSync(
    path.join(testsDir, "Makefile.inc"),
    [
      `DOCKER_TESTS = ${Array.from({ length: 22 }, (_, index) => `docker-${index + 1}`).join(" ")}`,
      "SSHD_TESTS = sshd-1 sshd-2",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(testsDir, "test_read_algos.txt"),
    `${Array.from({ length: 18 }, (_, index) => `algorithm-${index + 1}`).join("\n")}\n`,
  );
  fs.writeFileSync(path.join(testsDir, "openssh_server", "authorized_keys"), "fixture-key\n");
  fs.writeFileSync(
    path.join(testsDir, "test_sshd.test"),
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      'printf "%s\\n" "$USER|$LOGNAME|$SSHD_FLAGS" >"$HARNESS_LOG/environment"',
      'printf "%s\\n" "$@" >"$HARNESS_LOG/arguments"',
      'printf "1..25\\n"',
      'if [[ "${NESTED_FAILURE:-0}" == "1" ]]; then',
      '  printf "not ok 7 - nested algorithm\\n"',
      "else",
      '  printf "ok 25 - all upstream cases\\n"',
      "fi",
      "",
    ].join("\n"),
    { mode: 0o700 },
  );

  const result = spawnSync("bash", ["-s", "--", BUILD_SCRIPT, fixture], {
    input: [
      "set -euo pipefail",
      // Keep the sourced builder's temporary files inside this owned fixture.
      'mktemp() { command mktemp -d "$HARNESS_LOG/build.XXXXXX"; }',
      'source "$1"',
      "unset -f mktemp",
      'calls="$HARNESS_LOG/calls"',
      'mapfile() { local target="$2" line; eval "$target=()"; while IFS= read -r line; do eval "$target+=(\\"\\$line\\")"; done; }',
      'chmod() { printf "chmod %s\\n" "$*" >>"$calls"; }',
      "id() { return 0; }",
      'useradd() { printf "useradd %s\\n" "$*" >>"$calls"; }',
      'chpasswd() { cat >/dev/null; printf "chpasswd\\n" >>"$calls"; }',
      'install() { printf "install %s\\n" "$*" >>"$calls"; }',
      'sed() { printf "sed %s\\n" "$*" >>"$calls"; }',
      'make() { printf "make %s\\n" "$*" >>"$calls"; }',
      'run_libssh2_tests "$2"',
    ].join("\n"),
    encoding: "utf-8",
    env: {
      ...process.env,
      HARNESS_LOG: harnessLog,
      NESTED_FAILURE: nestedFailure ? "1" : "0",
    },
  });
  return { fixture, harnessLog, result };
}

function runPythonFixPackageHarness(architecture: "amd64" | "arm64", sourceHashFailure = false) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-python-fix-harness-"));
  const outputDir = path.join(fixture, "out");
  const harnessLog = path.join(fixture, "harness-log");
  fs.mkdirSync(outputDir);
  fs.mkdirSync(harnessLog);

  const result = spawnSync(
    "bash",
    [
      "-c",
      [
        "set -euo pipefail",
        'harness_output="$1"',
        'architecture="$2"',
        'set -- "$harness_output"',
        // Keep the sourced builder's temporary files inside this owned fixture.
        'mktemp() { command mktemp -d "$HARNESS_LOG/build.XXXXXX"; }',
        "source scripts/security/build-native-security-packages.sh",
        "unset -f mktemp",
        'download() { printf "download %s\\n" "$1" >>"$HARNESS_LOG/calls"; : >"$2"; }',
        'verify_sha256() { printf "verify %s %s\\n" "$1" "${2##*/}" >>"$HARNESS_LOG/calls"; if [[ "${FAIL_SOURCE_HASH:-0}" == "1" && "$2" == *python-stdlib-original.deb ]]; then return 1; fi; }',
        "dpkg-deb() {",
        '  case "$1" in',
        '    -x) mkdir -p "$3/usr/lib/python3.13/html"; printf "original parser\\n" >"$3/usr/lib/python3.13/html/parser.py" ;;',
        '    -f) if [[ "$3" == "Package" ]]; then printf "libpython3.13-stdlib\\n"; elif [[ "$2" == "$output_dir/nemoclaw-python3.13-htmlparser-fix.deb" ]]; then printf "%s\\n" "$PYTHON_FIX_VERSION"; else printf "%s\\n" "$PYTHON_DEBIAN_VERSION"; fi ;;',
        '    --build) : >"$4"; printf "build %s\\n" "${4##*/}" >>"$HARNESS_LOG/calls" ;;',
        "    *) return 64 ;;",
        "  esac",
        "}",
        'git() { printf "git %s\\n" "$*" >>"$HARNESS_LOG/calls"; }',
        "refresh_md5sums() { :; }",
        'build_python_fix_package "$architecture"',
        'cp "$build_root/python-htmlparser-fix/DEBIAN/control" "$HARNESS_LOG/control"',
      ].join("\n"),
      "python-fix-harness",
      outputDir,
      architecture,
    ],
    {
      cwd: ROOT,
      encoding: "utf-8",
      env: {
        ...process.env,
        FAIL_SOURCE_HASH: sourceHashFailure ? "1" : "0",
        HARNESS_LOG: harnessLog,
      },
    },
  );
  return { fixture, harnessLog, outputDir, result };
}

const ZLIB_HASHES = {
  amd64: "015be740d6236ad114582dea500c1d907f29e16d6db00566ca32fb68d71ac90d",
  arm64: "209aa5cf671e97b9eb0410844fa6df4cae2e75b0c72e7802ab6c8ece13e6ddef",
} as const;
const ZLIB_VERSION = "1:1.3.dfsg+really1.3.1-1+b1";
const ZLIB_SNAPSHOT_FILES = {
  amd64: "6521c4fb859cda27142c655d2aa30c9d31e40ff7",
  arm64: "37dbdb01f106b4b2246e8b4e2a09988081baae4d",
} as const;
const zlibSnapshotUrl = (arch: keyof typeof ZLIB_HASHES) =>
  `https://snapshot.debian.org/file/${ZLIB_SNAPSHOT_FILES[arch]}`;

function runZlibHarness(
  architecture: keyof typeof ZLIB_HASHES,
  original: { hash?: string; name?: string; version?: string } = {},
) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-zlib-"));
  try {
    const result = spawnSync(
      "bash",
      [
        "-c",
        String.raw`
set -euo pipefail
fixture="$1"
verified_deb=""
mktemp() { command mktemp -d "$fixture/build.XXXXXX"; }
source "$2" "$fixture"
download() { printf '%s\n' "$1" >"$2"; }
verify_sha256() {
  if [[ "$2" == *.deb ]]; then
    printf '%s %s\n' "$1" "$(cat "$2")"
    [[ "$1" == "$ORIGINAL_HASH" ]] || return 1
    verified_deb="$2"
  fi
}
tar() { printf "#!/bin/sh\nexit 0\n" >"$4/configure"; chmod +x "$4/configure"; touch "$4/libz.so.1.3.1"; }
make() { :; }
nproc() { echo 1; }
cc() { printf '#!/bin/sh\n[ -f patched ] || exit 4\n' >write-error-test; chmod +x write-error-test; }
git() { if [[ "$2" != --check ]]; then touch patched; fi; }
gcc() { echo fixture-multiarch; }
nm() { echo 'inflate T'; }
readelf() { echo '[libz.so.1]'; }
rewrite_control_field() { printf '%s\n' "$3" >"$1"; }
refresh_md5sums() { :; }
dpkg-deb() {
  if [[ "$1" == -R || ( "$1" == -f && "$2" != "$fixture/zlib1g.deb" ) ]]; then
    [[ "$2" == "$verified_deb" ]] || return 64
  fi
  case "$1" in
    -f) case "$3" in
      Package) echo "$ORIGINAL_NAME" ;;
      Version) if [[ "$2" == "$fixture/zlib1g.deb" ]]; then cat "$2"; else echo "$ORIGINAL_VERSION"; fi ;;
      *) return 64 ;;
    esac ;;
    -R) echo unpack; mkdir -p "$3/DEBIAN" "$3/usr/lib/fixture-multiarch"; touch "$3/usr/lib/fixture-multiarch/libz.so.1.3.1" ;;
    --build) cp "$3/DEBIAN/control" "$4" ;;
    *) return 64 ;;
  esac
}
build_zlib_package "$ARCHITECTURE"
`,
        "zlib-harness",
        fixture,
        BUILD_SCRIPT,
      ],
      {
        encoding: "utf-8",
        env: {
          ...process.env,
          ARCHITECTURE: architecture,
          ORIGINAL_HASH: original.hash ?? ZLIB_HASHES[architecture],
          ORIGINAL_NAME: original.name ?? "zlib1g",
          ORIGINAL_VERSION: original.version ?? ZLIB_VERSION,
        },
      },
    );
    const deb = path.join(fixture, "zlib1g.deb");
    return {
      status: result.status,
      stderr: result.stderr,
      calls: result.stdout.trim().split("\n"),
      output: fs.existsSync(deb) ? fs.readFileSync(deb, "utf-8").trim() : null,
    };
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}

describe("native security package remediation", () => {
  it.each(["amd64", "arm64"] as const)(
    "builds zlib from the pinned %s snapshot package",
    (architecture) => {
      expect(runZlibHarness(architecture)).toEqual({
        status: 0,
        stderr: "",
        calls: [`${ZLIB_HASHES[architecture]} ${zlibSnapshotUrl(architecture)}`, "unpack"],
        output: `${ZLIB_VERSION}+nemoclaw1`,
      });
    },
  );

  it.each([
    ["hash", { hash: "0".repeat(64) }],
    ["package name", { name: "zlib1g-dev" }],
    ["version", { version: "1:1.3.1-1" }],
  ] as const)("rejects the wrong zlib %s before unpacking or building", (_, original) => {
    const { status, calls, output } = runZlibHarness("arm64", original);
    expect(status).toBe(1);
    expect(calls).toEqual([`${ZLIB_HASHES.arm64} ${zlibSnapshotUrl("arm64")}`]);
    expect(output).toBeNull();
  });

  it("keeps the package builder syntactically valid", () => {
    const result = spawnSync("bash", ["-n", BUILD_SCRIPT], { encoding: "utf-8" });
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
  });

  it("runs every upstream libssh2 case against the local OpenSSH fixture", () => {
    const { fixture, harnessLog, result } = runLibssh2Harness();
    try {
      expect({ status: result.status, stderr: result.stderr }).toEqual({
        status: 0,
        stderr: "",
      });
      expect(result.stdout).toContain("ok 25 - all upstream cases");
      expect(fs.readFileSync(path.join(harnessLog, "calls"), "utf-8")).toContain("make check");
      const argumentsList = fs
        .readFileSync(path.join(harnessLog, "arguments"), "utf-8")
        .trim()
        .split("\n");
      expect(argumentsList).toEqual([
        ...Array.from({ length: 22 }, (_, index) => `./docker-${index + 1}`),
        "./sshd-1",
        "./sshd-2",
        "./test_read_algos.test",
      ]);
      expect(fs.readFileSync(path.join(harnessLog, "environment"), "utf-8").trim()).toBe(
        "libssh2|libssh2|-o UsePAM=yes -o KbdInteractiveAuthentication=yes -o PasswordAuthentication=yes -o PerSourcePenalties=no",
      );
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("rejects a nested libssh2 TAP failure", () => {
    const { fixture, result } = runLibssh2Harness(true);
    try {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("A nested libssh2 TAP test reported a failure.");
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it.each([
    ["amd64", "db161322a3481d2c0c3b9a3b9a03c3ab0e2b1718f54b88755fb4a3f939165b84"],
    ["arm64", "d1178d24e4d143cc6c577d9dc0f26dd982efccc2e600d25ce86361f168a22be0"],
  ] as const)(
    "builds the Python fix from the reviewed %s Debian artifact",
    (architecture, hash) => {
      const { fixture, harnessLog, outputDir, result } = runPythonFixPackageHarness(architecture);
      try {
        expect({ status: result.status, stderr: result.stderr }).toEqual({
          status: 0,
          stderr: "",
        });
        const calls = fs.readFileSync(path.join(harnessLog, "calls"), "utf-8");
        expect(calls).toContain(
          `download https://deb.debian.org/debian/pool/main/p/python3.13/libpython3.13-stdlib_3.13.5-2+deb13u5_${architecture}.deb`,
        );
        expect(calls).toContain(`verify ${hash} python-stdlib-original.deb`);
        expect(calls).toContain(
          "verify f91ec3de6331206bbe2ec3e54a05f646bd23d3c61a18d4a01b25164e070bacc9 parser.py",
        );
        expect(calls).toContain(
          "verify 4ff43a8578bda2f14686c67911b64c18e869841973722b1c623b5727491bdaf7 parser.py",
        );
        expect(calls).toContain("build nemoclaw-python3.13-htmlparser-fix.deb");
        expect(fs.readFileSync(path.join(harnessLog, "control"), "utf-8")).toContain(
          "Depends: libpython3.13-stdlib (= 3.13.5-2+deb13u5)",
        );
        expect(fs.existsSync(path.join(outputDir, "nemoclaw-python3.13-htmlparser-fix.deb"))).toBe(
          true,
        );
      } finally {
        fs.rmSync(fixture, { recursive: true, force: true });
      }
    },
  );

  it("stops before producing a Python fix package when the source hash is invalid", () => {
    const { fixture, outputDir, result } = runPythonFixPackageHarness("amd64", true);
    try {
      expect(result.status).toBe(1);
      expect(fs.existsSync(path.join(outputDir, "nemoclaw-python3.13-htmlparser-fix.deb"))).toBe(
        false,
      );
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("records every reviewed upstream fix at the patch boundary", () => {
    const libssh2Patch = fs.readFileSync(LIBSSH2_PATCH, "utf-8");
    expect(
      [
        "5e4776146552d898b9c0e1b313cd093fa8dc92d0",
        "a2ed82d40964bbc0d64cd717aa0a5a892117d2e6",
        "a13bb6c773f0d55ad1628cede57e99803cd898d9",
        "42e33d81577ed4b95d4b4f6f845e5ee8efe5eeb4",
        "a9758da45a52bc8c630ec9493804d0c6ea30b24a",
        "7c8a170c6dca3cd4cf24de836f43ba1a20e662d5",
        "34497525929b9a47f03dfb81887ac896202b7e12",
      ].every((commit) => libssh2Patch.includes(commit)),
    ).toBe(true);
    expect(libssh2Patch).toContain("blocksize > sizeof(buf)");
    expect(libssh2Patch).toContain("pkey->listFetch_s + comment_len");
    expect(libssh2Patch).toContain("data = NULL");
    expect(libssh2Patch).toContain("p->total_num < mac_len + 4 + (size_t)blocksize");
    expect(libssh2Patch).toContain("memset(&list[keys], 0, sizeof(list[keys]))");
    expect(
      (
        [
          ["Public key description too large", 2],
          ["Public key language too large", 2],
          ["Public key comment too large", 1],
          ["Public key name too large", 2],
          ["Public key blob too large", 2],
          ["Public key attribute name too large", 1],
          ["Public key attribute value too large", 1],
        ] as const
      ).every(
        ([rejectedElement, expectedChecks]) =>
          libssh2Patch.split(rejectedElement).length === expectedChecks + 1,
      ),
    ).toBe(true);

    const pythonPatch = fs.readFileSync(PYTHON_PATCH, "utf-8");
    expect(pythonPatch).toContain("7933f4bf7131aa4140750f9404f5de0aa2969ced");
    expect(pythonPatch).toContain("if not data:");
    expect(pythonPatch).toContain("self._pending_len += len(data)");
    expect(pythonPatch).toContain("self._parse_threshold = len(self.rawdata)");
  });

  it.each(BASE_DOCKERFILES)("wires both native packages into %s", (dockerfile) => {
    const content = fs.readFileSync(dockerfile, "utf-8");
    expect(content).toContain("AS native-security-builder");
    expect(content).toContain(
      "COPY scripts/security/build-native-security-packages.sh /scripts/security/build-native-security-packages.sh",
    );
    expect(content).toContain(
      "COPY scripts/security/patches/libssh2-1.11.1-cve-2026.patch /scripts/security/patches/libssh2-1.11.1-cve-2026.patch",
    );
    expect(content).toContain(
      "COPY scripts/security/patches/python3.13-htmlparser-cve-2026-15308.patch /scripts/security/patches/python3.13-htmlparser-cve-2026-15308.patch",
    );
    expect(content).toContain("bash /scripts/security/build-native-security-packages.sh /out");
    expect(content).toContain("openssh-server=1:10.0p1-7+deb13u4");
    expect(content).toContain("/tmp/nemoclaw-native-security/libssh2-1t64.deb");
    expect(content).toContain(
      "/tmp/nemoclaw-native-security/nemoclaw-python3.13-htmlparser-fix.deb",
    );
    expect(content).toContain("libssl3t64=3.5.10-1~deb13u1");
    expect(content).toContain("4ff43a8578bda2f14686c67911b64c18e869841973722b1c623b5727491bdaf7");
    expect(content).toContain("[p.feed('') for _ in range(20000)]");
    expect(content).toContain("or sys.exit('empty feeds accumulated pending entries')");
    expect(content).toContain(
      "lib.libssh2_version(0) == b'1.11.1' or sys.exit('unexpected libssh2 runtime version')",
    );
  });
});

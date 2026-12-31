// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  OPENCLAW_SANDBOX_BASE_SECURITY_PACKAGE_INVENTORY,
  SANDBOX_BASE_SECURITY_PACKAGE_INVENTORY,
} from "../../../src/lib/sandbox-base-image/security-inventory";
import {
  PINNED_HERMES_BASE_SECURITY_PACKAGE_INVENTORY,
  SANDBOX_BASE_NODE_VERSION,
  securityInventoryProbe,
} from "../../../src/lib/sandbox-base-image/security-package-specs";
import {
  BASE_APT_SECURITY_HASHES,
  baseAptSecurityFunctions,
  VIM_COMMON_SNAPSHOT_FILE,
} from "../../helpers/base-apt-security-functions";
import { dockerRunCommandBetween, runLoggedDockerShell } from "../../helpers/dockerfile-run-shell";
import { stagePipSecurityFixture } from "../../helpers/pip-security-fixture";
import {
  stageFixedParser,
  useRealPatchedParser,
} from "../../helpers/python-parser-security-fixture";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const SECURITY_IMAGES = [
  {
    name: "OpenClaw",
    dockerfile: path.join(ROOT, "Dockerfile.base"),
    finalDockerfile: path.join(ROOT, "Dockerfile"),
    startMarker: "# Trixie has not published fixes",
    additionalStartMarker:
      "# Finish the security inventory after installing the reviewed Perl packages.",
    endMarker: "# setpriv runtime contract",
    expectedInventory: OPENCLAW_SANDBOX_BASE_SECURITY_PACKAGE_INVENTORY,
  },
  {
    name: "Hermes",
    dockerfile: path.join(ROOT, "agents", "hermes", "Dockerfile.base"),
    finalDockerfile: path.join(ROOT, "agents", "hermes", "Dockerfile"),
    startMarker: "# Install the reviewed libexpat, jq, and Vim packages",
    additionalStartMarker: null,
    endMarker: "COPY scripts/lib/reviewed-npm-archive.mts",
    expectedInventory: SANDBOX_BASE_SECURITY_PACKAGE_INVENTORY,
  },
  {
    name: "Deep Agents Code",
    dockerfile: path.join(ROOT, "agents", "langchain-deepagents-code", "Dockerfile.base"),
    finalDockerfile: path.join(ROOT, "agents", "langchain-deepagents-code", "Dockerfile"),
    startMarker: "# Install the reviewed libexpat, jq, and Vim packages",
    additionalStartMarker: null,
    endMarker: "# Node remains available",
    expectedInventory: SANDBOX_BASE_SECURITY_PACKAGE_INVENTORY,
  },
  {
    name: "Pi",
    dockerfile: path.join(ROOT, "agents", "pi", "Dockerfile.base"),
    finalDockerfile: path.join(ROOT, "agents", "pi", "Dockerfile"),
    startMarker: "# Install the reviewed libexpat, jq, and Vim packages",
    additionalStartMarker: null,
    endMarker: "# Pi runs on Node.js",
    expectedInventory: SANDBOX_BASE_SECURITY_PACKAGE_INVENTORY,
  },
] as const;
const ARCHITECTURES = ["amd64", "arm64"] as const;
const EXPECTED_SECURITY_PACKAGE_INVENTORY = [
  "zlib1g=1:1.3.dfsg+really1.3.1-1+b1+nemoclaw1",
  "libc6=2.41-12+deb13u6",
  "libc-bin=2.41-12+deb13u6",
  "bsdutils=1:2.41.5-0+deb13u1",
  "login=1:4.16.0-2+really2.41.5-0+deb13u1",
  "mount=2.41.5-0+deb13u1",
  "util-linux=2.41.5-0+deb13u1",
  "libblkid1=2.41.5-0+deb13u1",
  "liblastlog2-2=2.41.5-0+deb13u1",
  "libmount1=2.41.5-0+deb13u1",
  "libsmartcols1=2.41.5-0+deb13u1",
  "libuuid1=2.41.5-0+deb13u1",
  "libpcre2-8-0=10.46-1~deb13u3",
  "libsqlite3-0=3.46.1-7+deb13u2",
  "gzip=1.13-1+deb13u1",
  "libexpat1=2.8.3-1",
  "libonig5=6.9.9-1+b1",
  "libjq1=1.8.2-1",
  "jq=1.8.2-1",
  "vim-common=2:9.2.0858-1",
  "vim-tiny=2:9.2.0858-1",
  "libssh2-1t64=1.11.1-1+deb13u2+nemoclaw2",
  "libssl3t64=3.5.10-1~deb13u1",
  "nemoclaw-python3.13-htmlparser-fix=3.13.5-2+deb13u5+nemoclaw1",
  "perl-base=5.44.0-1nemoclaw1",
  "perl=5.44.0-1nemoclaw1",
] as const;
const EXPECTED_OPENCLAW_SECURITY_PACKAGE_INVENTORY = [
  ...EXPECTED_SECURITY_PACKAGE_INVENTORY,
  "libevent-core-2.1-7t64=2.1.13-stable-1",
] as const;
const PUBLISHED_HERMES_SECURITY_PACKAGE_INVENTORY = [
  "zlib1g=1:1.3.dfsg+really1.3.1-1+b1+nemoclaw1",
  "libc6=2.41-12+deb13u4",
  "libc-bin=2.41-12+deb13u4",
  "bsdutils=1:2.41.5-0+deb13u1",
  "login=1:4.16.0-2+really2.41.5-0+deb13u1",
  "mount=2.41.5-0+deb13u1",
  "util-linux=2.41.5-0+deb13u1",
  "libblkid1=2.41.5-0+deb13u1",
  "liblastlog2-2=2.41.5-0+deb13u1",
  "libmount1=2.41.5-0+deb13u1",
  "libsmartcols1=2.41.5-0+deb13u1",
  "libuuid1=2.41.5-0+deb13u1",
  "libpcre2-8-0=10.46-1~deb13u3",
  "libsqlite3-0=3.46.1-7+deb13u2",
  "gzip=1.13-1+deb13u1",
  "libexpat1=2.8.3-1",
  "libonig5=6.9.9-1+b1",
  "libjq1=1.8.2-1",
  "jq=1.8.2-1",
  "vim-common=2:9.2.0858-1",
  "vim-tiny=2:9.2.0858-1",
  "libssh2-1t64=1.11.1-1+deb13u2+nemoclaw2",
  "libssl3t64=3.5.7-1~deb13u3",
  "nemoclaw-python3.13-htmlparser-fix=3.13.5-2+deb13u4+nemoclaw1",
  "perl-base=5.44.0-1nemoclaw1",
  "perl=5.44.0-1nemoclaw1",
] as const;
const SECURITY_CASES = SECURITY_IMAGES.flatMap((image) =>
  ARCHITECTURES.map((architecture) => [image.name, architecture, image] as const),
);
const OPENCLAW_SECURITY_CASES = SECURITY_CASES.filter(([name]) => name === "OpenClaw");

const REDUCED_CONTEXT_PROFILES = [
  ["shared", SANDBOX_BASE_SECURITY_PACKAGE_INVENTORY, undefined],
  ["openclaw", OPENCLAW_SANDBOX_BASE_SECURITY_PACKAGE_INVENTORY, undefined],
  [
    "hermes-compatible",
    SANDBOX_BASE_SECURITY_PACKAGE_INVENTORY,
    PINNED_HERMES_BASE_SECURITY_PACKAGE_INVENTORY,
  ],
] as const;

function runReducedContextRenderer(...args: string[]) {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-security-renderer-"));
  const renderer = path.join(temporaryDirectory, "security-package-inventory.mts");
  fs.copyFileSync(
    path.join(ROOT, "scripts/security/standalone-security-package-inventory.mts"),
    renderer,
  );
  try {
    return spawnSync(process.execPath, [renderer, ...args], { encoding: "utf8" });
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

it.each(REDUCED_CONTEXT_PROFILES)(
  "renders the canonical %s probe from the reduced Launchable context",
  (profile, inventory, compatibleInventory) => {
    const result = runReducedContextRenderer("probe", profile);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(securityInventoryProbe(inventory, compatibleInventory) + "\n");
  },
);

it.each(
  REDUCED_CONTEXT_PROFILES.flatMap(([profile, inventory]) =>
    ARCHITECTURES.map((architecture) => [profile, architecture, inventory] as const),
  ),
)("renders the canonical %s inventory for %s", (profile, architecture, inventory) => {
  const result = runReducedContextRenderer("inventory", profile, architecture);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe([`architecture=${architecture}`, ...inventory, ""].join("\n"));
});

function quoteShell(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function stageInventoryRenderer(
  command: string,
  inventory: string,
  baseImage = false,
  nodeVersion = SANDBOX_BASE_NODE_VERSION,
): string {
  const renderer = path.join(ROOT, "scripts/security/security-package-inventory.mts");
  const mountedRenderer = "/tmp/nemoclaw-security/scripts/security/security-package-inventory.mts";
  // Execute the real renderer with the fixture's simulated installed packages.
  // A child shell preserves errexit when the Dockerfile invokes the probe in &&.
  const staged = command.replace(
    /\$\(node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \/(?:tmp|opt)\/nemoclaw-security\/scripts\/security\/security-package-inventory\.mts probe ([a-z-]+)\)/g,
    (_match, profile: string) => {
      const rendered = spawnSync(process.execPath, [renderer, "probe", profile], {
        encoding: "utf8",
      });
      expect(rendered.status, rendered.stderr).toBe(0);
      const probe = rendered.stdout.replaceAll(
        "/usr/local/share/nemoclaw/security-packages.txt",
        inventory,
      );
      return `$(printf '%s' ${quoteShell(probe)})`;
    },
  );
  return [
    `node() { if [[ "$#" -eq 2 && "$1" == "-p" && "$2" == "process.versions.node" ]]; then printf '%s' ${quoteShell(nodeVersion)}; else command node "$@"; fi; }`,
    // chown is simulated by the base fixture; final-image tests supply their
    // own stricter stat stub.
    baseImage ? 'stat() { printf "0:0:444\\n"; }' : "",
    staged
      .replaceAll(mountedRenderer, quoteShell(renderer))
      .replaceAll(
        'sh -ec "$security_probe"',
        'bash -ec "$(declare -f dpkg dpkg-query stat node); $(declare -p perl_base_installed perl_installed); $security_probe"',
      ),
  ].join("\n");
}

function sandboxSecurityCommand(
  image: (typeof SECURITY_IMAGES)[number],
  tmp: string,
  includeAdditionalLayer = true,
): {
  command: string;
  inventory: string;
  debianSecurityDebs: string;
  nativeSecurityDebs: string;
  pythonShim: string;
} {
  const lists = path.join(tmp, "apt-lists");
  const debianSecurityDebs = path.join(tmp, "debian-security-debs");
  const nativeSecurityDebs = path.join(tmp, "native-security-debs");
  const inventoryDirectory = path.join(tmp, "security-inventory");
  const inventory = path.join(inventoryDirectory, "security-packages.txt");
  const fakePythonLink = path.join(tmp, "usr-local-bin", "python");
  const { fixedParser, pythonShim } = stageFixedParser(tmp);
  fs.mkdirSync(lists);
  fs.mkdirSync(debianSecurityDebs);
  fs.mkdirSync(nativeSecurityDebs);
  fs.mkdirSync(path.dirname(fakePythonLink), { recursive: true });
  fs.writeFileSync(path.join(nativeSecurityDebs, "libssh2-1t64.deb"), "fixed libssh2");
  fs.writeFileSync(path.join(nativeSecurityDebs, "zlib1g.deb"), "fixed zlib");
  fs.writeFileSync(
    path.join(nativeSecurityDebs, "nemoclaw-python3.13-htmlparser-fix.deb"),
    "fixed parser package",
  );

  const dockerfile = fs.readFileSync(image.dockerfile, "utf-8");
  const commands = [
    dockerRunCommandBetween(dockerfile, image.startMarker, image.endMarker),
    image.additionalStartMarker === null || !includeAdditionalLayer
      ? ""
      : dockerRunCommandBetween(dockerfile, image.additionalStartMarker, image.endMarker),
  ];
  const command = stagePipSecurityFixture(
    image.name,
    commands.filter(Boolean).join("\n"),
    nativeSecurityDebs,
  )
    .replaceAll("/var/lib/apt/lists", lists)
    .replaceAll("/tmp/nemoclaw-debian-security", debianSecurityDebs)
    .replaceAll("/tmp/nemoclaw-native-security", nativeSecurityDebs)
    .replaceAll("/usr/local/share/nemoclaw/security-packages.txt", inventory)
    .replaceAll("/usr/local/share/nemoclaw", inventoryDirectory)
    .replaceAll("/usr/local/bin/python", fakePythonLink)
    .replaceAll("/usr/bin/python3", pythonShim)
    .replaceAll("/usr/lib/python3.13/html/parser.py", fixedParser);
  return {
    command: stageInventoryRenderer(command, inventory, true),
    inventory,
    debianSecurityDebs,
    nativeSecurityDebs,
    pythonShim,
  };
}

function securityInventory(
  architecture: (typeof ARCHITECTURES)[number],
  packageInventory: readonly string[],
): string {
  return `${[`architecture=${architecture}`, ...packageInventory].join("\n")}\n`;
}

function baseAptSecurityFunctionsWithVimPatchRange(
  architecture: (typeof ARCHITECTURES)[number],
  patchRange: string,
): string[] {
  return baseAptSecurityFunctions(architecture).map((definition) =>
    definition.replace("Included patches: 1-858", `Included patches: ${patchRange}`),
  );
}

function baseAptSecurityFunctionsWithLibeventVersion(
  architecture: (typeof ARCHITECTURES)[number],
  version: string,
): string[] {
  return baseAptSecurityFunctions(architecture).map((definition) =>
    definition.replace(
      'libevent-core-2.1-7t64) printf "2.1.13-stable-1"',
      `libevent-core-2.1-7t64) printf "${version}"`,
    ),
  );
}

function baseAptSecurityFunctionsForPublishedHermes(
  architecture: (typeof ARCHITECTURES)[number],
  glibcVersion: string,
): string[] {
  return baseAptSecurityFunctions(architecture).map((definition) =>
    definition
      .replaceAll("2.41-12+deb13u6", glibcVersion)
      .replace(
        'nemoclaw-python3.13-htmlparser-fix) printf "3.13.5-2+deb13u5+nemoclaw1"',
        'nemoclaw-python3.13-htmlparser-fix) printf "3.13.5-2+deb13u4+nemoclaw1"',
      ),
  );
}

function completedImageSecurityCommand(
  image: (typeof SECURITY_IMAGES)[number],
  tmp: string,
  architecture: (typeof ARCHITECTURES)[number],
  packageInventory: readonly string[] = image.expectedInventory,
  nodeVersion = SANDBOX_BASE_NODE_VERSION,
): { command: string; inventory: string; pythonShim: string } {
  const inventory = path.join(tmp, "security-packages.txt");
  const { fixedParser, pythonShim } = stageFixedParser(tmp);
  fs.writeFileSync(inventory, securityInventory(architecture, packageInventory), {
    mode: 0o444,
  });
  const dockerfile = fs.readFileSync(image.finalDockerfile, "utf-8");
  const command = dockerRunCommandBetween(
    dockerfile,
    "# Verify the immutable security package inventory in the completed image.",
    "# End completed-image security package verification.",
  )
    .replaceAll("/usr/local/share/nemoclaw/security-packages.txt", inventory)
    .replaceAll("/usr/lib/python3.13/html/parser.py", fixedParser);
  return {
    command: stageInventoryRenderer(command, inventory, false, nodeVersion),
    inventory,
    pythonShim,
  };
}

describe("sandbox base security packages", () => {
  it.each(SECURITY_CASES)(
    "rejects vulnerable Node despite a current package inventory for %s on %s",
    (_name, architecture, image) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-stale-node-"));
      const prepared = completedImageSecurityCommand(
        image,
        tmp,
        architecture,
        image.expectedInventory,
        "24.18.1",
      );
      try {
        const { result } = runLoggedDockerShell(
          prepared.command,
          tmp,
          [
            "perl_base_installed=1",
            "perl_installed=1",
            'stat() { printf "0:0:444\\n"; }',
            ...useRealPatchedParser(baseAptSecurityFunctions(architecture), prepared.pythonShim),
          ],
          { timeoutMs: 15_000 },
        );
        expect(result.status).not.toBe(0);
        expect(result.stdout).not.toContain("nemoclaw-security-inventory-ok");
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  const stalePackageCases = [
    ["libc6", "2.41-12+deb13u5"],
    ["libc-bin", "2.41-12+deb13u5"],
    ["util-linux", "2.41-5"],
    ["login", "1:4.16.0-2+really2.41-5"],
    ["libpcre2-8-0", "10.46-1~deb13u1"],
    ["libsqlite3-0", "3.46.1-7+deb13u1"],
    ["gzip", "1.13-1"],
    ["zlib1g", "1:1.3.dfsg+really1.3.1-1+b1"],
    ["libssh2-1t64", "1.11.1-1+deb13u2+nemoclaw1"],
  ] as const;
  it.each(
    stalePackageCases.flatMap(([packageName, staleVersion]) =>
      SECURITY_CASES.map(
        ([name, architecture, image]) =>
          [packageName, name, architecture, staleVersion, image] as const,
      ),
    ),
  )(
    "rejects stale %s despite a current inventory for %s on %s",
    (packageName, _name, architecture, staleVersion, image) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-stale-security-package-"));
      const prepared = completedImageSecurityCommand(image, tmp, architecture);
      const fixedSpec = image.expectedInventory.find((entry) =>
        entry.startsWith(`${packageName}=`),
      )!;
      const fixedVersion = fixedSpec.slice(packageName.length + 1);
      const functions = baseAptSecurityFunctions(architecture).map((definition) =>
        definition.replace(
          `${packageName}) printf "${fixedVersion}"`,
          `${packageName}) printf "${staleVersion}"`,
        ),
      );
      try {
        expect(functions).not.toEqual(baseAptSecurityFunctions(architecture));
        const { result } = runLoggedDockerShell(
          prepared.command,
          tmp,
          [
            "perl_base_installed=1",
            "perl_installed=1",
            'stat() { printf "0:0:444\\n"; }',
            ...useRealPatchedParser(functions, prepared.pythonShim),
          ],
          { timeoutMs: 15_000 },
        );
        expect(result.status).not.toBe(0);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it("keeps runtime validation aligned with the independent image inventory", () => {
    expect(SANDBOX_BASE_NODE_VERSION).toBe(
      JSON.parse(fs.readFileSync(path.join(ROOT, "ci/reviewed-npm-audit.json"), "utf8"))
        .nodeVersion,
    );
    expect(SANDBOX_BASE_SECURITY_PACKAGE_INVENTORY).toEqual(EXPECTED_SECURITY_PACKAGE_INVENTORY);
    expect(OPENCLAW_SANDBOX_BASE_SECURITY_PACKAGE_INVENTORY).toEqual(
      EXPECTED_OPENCLAW_SECURITY_PACKAGE_INVENTORY,
    );
  });

  it.each(SECURITY_CASES)(
    "executes the exact security package contract for %s on %s",
    (_name, architecture, image) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-base-security-"));
      const prepared = sandboxSecurityCommand(image, tmp);

      try {
        const { calls, result } = runLoggedDockerShell(
          prepared.command,
          tmp,
          [
            "perl_base_installed=0",
            "perl_installed=0",
            'apt-get() { printf "apt-get %s\\n" "$*" >> "$call_log"; [[ "$*" != *"/perl-base.deb"* ]] || perl_base_installed=1; [[ "$*" != *"/perl.deb"* ]] || perl_installed=1; }',
            'install() { [[ "$#" -eq 8 && "$1" == "-d" && "$2" == "-o" && "$3" == "root" && "$4" == "-g" && "$5" == "root" && "$6" == "-m" && "$7" == "0755" ]] || return 64; mkdir -p "$8"; }',
            'chown() { [[ "$#" -eq 2 && "$1" == "root:root" ]] || return 64; }',
            ...useRealPatchedParser(baseAptSecurityFunctions(architecture), prepared.pythonShim),
          ],
          { timeoutMs: 15_000 },
        );
        expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
        expect(calls).toContain("dpkg-install");
        const firstInstall = calls.split("\n").find((line) => line.startsWith("apt-get install "));
        expect(
          firstInstall?.split(" ").filter((arg) => /\/python3-pip(?:-whl)?\.deb$/.test(arg)),
        ).toEqual(
          image.name === "Hermes"
            ? [
                path.join(prepared.nativeSecurityDebs, "python3-pip.deb"),
                path.join(prepared.nativeSecurityDebs, "python3-pip-whl.deb"),
              ]
            : [],
        );
        expect(calls).toContain(
          `download https://snapshot-cloudflare.debian.org/archive/debian/20260811T082421Z/pool/main/e/expat/libexpat1_2.8.3-1_${architecture}.deb`,
        );
        expect(calls).toContain(
          `download https://snapshot.debian.org/file/${VIM_COMMON_SNAPSHOT_FILE}`,
        );
        expect(calls).toContain(
          `download https://snapshot.debian.org/file/${BASE_APT_SECURITY_HASHES[architecture].vimTinySnapshotFile}`,
        );
        expect(fs.readFileSync(prepared.inventory, "utf-8")).toBe(
          securityInventory(architecture, image.expectedInventory),
        );
        expect(fs.statSync(prepared.inventory).mode & 0o777).toBe(0o444);
        expect(
          calls
            .split("\n")
            .filter((line) => line.startsWith("download "))
            .map((line) => line.slice(line.lastIndexOf("/") + 1)),
        ).toEqual([
          `libexpat1_2.8.3-1_${architecture}.deb`,
          ...(image.name === "OpenClaw"
            ? [`libevent-core-2.1-7t64_2.1.13-stable-1_${architecture}.deb`]
            : []),
          `libonig5_6.9.9-1+b1_${architecture}.deb`,
          `libjq1_1.8.2-1_${architecture}.deb`,
          `jq_1.8.2-1_${architecture}.deb`,
          VIM_COMMON_SNAPSHOT_FILE,
          BASE_APT_SECURITY_HASHES[architecture].vimTinySnapshotFile,
        ]);
        expect(prepared.debianSecurityDebs).not.toBe(prepared.nativeSecurityDebs);
        expect(fs.existsSync(prepared.debianSecurityDebs)).toBe(false);
        expect(fs.existsSync(prepared.nativeSecurityDebs)).toBe(false);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each(SECURITY_CASES)(
    "installs dos2unix from the runtime apt layer for %s on %s (#8691)",
    (_name, architecture, image) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-base-dos2unix-"));
      const prepared = sandboxSecurityCommand(image, tmp);

      try {
        const { calls, result } = runLoggedDockerShell(
          prepared.command,
          tmp,
          [
            "perl_base_installed=0",
            "perl_installed=0",
            'apt-get() { printf "apt-get %s\\n" "$*" >> "$call_log"; [[ "$*" != *"/perl-base.deb"* ]] || perl_base_installed=1; [[ "$*" != *"/perl.deb"* ]] || perl_installed=1; }',
            'install() { [[ "$#" -eq 8 && "$1" == "-d" && "$2" == "-o" && "$3" == "root" && "$4" == "-g" && "$5" == "root" && "$6" == "-m" && "$7" == "0755" ]] || return 64; mkdir -p "$8"; }',
            'chown() { [[ "$#" -eq 2 && "$1" == "root:root" ]] || return 64; }',
            ...useRealPatchedParser(baseAptSecurityFunctions(architecture), prepared.pythonShim),
          ],
          { timeoutMs: 15_000 },
        );

        expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
        expect(
          calls
            .split("\n")
            .filter((line) => line.startsWith("apt-get install"))
            .flatMap((line) => line.split(" "))
            .filter((argument) => argument.startsWith("dos2unix")),
        ).toEqual(["dos2unix=7.5.2-1*"]);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each(SECURITY_CASES)(
    "executes the completed-image package contract for %s on %s",
    (_name, architecture, image) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-final-security-"));
      const prepared = completedImageSecurityCommand(image, tmp, architecture);

      try {
        const { result } = runLoggedDockerShell(
          prepared.command,
          tmp,
          [
            "perl_base_installed=1",
            "perl_installed=1",
            [
              "stat() {",
              `  [[ "$#" -eq 3 && "$1" == "-c" && "$2" == "%u:%g:%a" && "$3" == ${JSON.stringify(prepared.inventory)} ]] || return 64`,
              '  printf "0:0:444\\n"',
              "}",
            ].join("\n"),
            ...useRealPatchedParser(baseAptSecurityFunctions(architecture), prepared.pythonShim),
          ],
          { timeoutMs: 15_000 },
        );
        expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each(ARCHITECTURES)(
    "rejects Hermes inventory with superseded glibc and pinned Python on %s",
    (architecture) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hermes-published-security-"));
      const hermes = SECURITY_IMAGES.find((image) => image.name === "Hermes")!;
      const prepared = completedImageSecurityCommand(
        hermes,
        tmp,
        architecture,
        PUBLISHED_HERMES_SECURITY_PACKAGE_INVENTORY,
      );

      try {
        const { result } = runLoggedDockerShell(
          prepared.command,
          tmp,
          [
            "perl_base_installed=1",
            "perl_installed=1",
            [
              "stat() {",
              `  [[ "$#" -eq 3 && "$1" == "-c" && "$2" == "%u:%g:%a" && "$3" == ${JSON.stringify(prepared.inventory)} ]] || return 64`,
              '  printf "0:0:444\\n"',
              "}",
            ].join("\n"),
            ...useRealPatchedParser(
              baseAptSecurityFunctionsForPublishedHermes(architecture, "2.41-12+deb13u4"),
              prepared.pythonShim,
            ),
          ],
          { timeoutMs: 15_000 },
        );
        expect(result.status).not.toBe(0);
        expect(result.stdout).not.toContain("nemoclaw-security-inventory-ok");
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each(
    ARCHITECTURES.flatMap((architecture) =>
      ["3.5.7-1~deb13u3", "3.5.10-1~deb13u1"].map((openssl) => [architecture, openssl] as const),
    ),
  )(
    "checks the OpenSSL floor with refreshed glibc and pinned Python on %s with %s",
    (architecture, openssl) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hermes-published-security-"));
      const hermes = SECURITY_IMAGES.find((image) => image.name === "Hermes")!;
      const prepared = completedImageSecurityCommand(
        hermes,
        tmp,
        architecture,
        PUBLISHED_HERMES_SECURITY_PACKAGE_INVENTORY.map((spec) =>
          spec.replace("2.41-12+deb13u4", "2.41-12+deb13u6").replace("3.5.7-1~deb13u3", openssl),
        ),
      );

      try {
        const { result } = runLoggedDockerShell(
          prepared.command,
          tmp,
          [
            "perl_base_installed=1",
            "perl_installed=1",
            [
              "stat() {",
              `  [[ "$#" -eq 3 && "$1" == "-c" && "$2" == "%u:%g:%a" && "$3" == ${JSON.stringify(prepared.inventory)} ]] || return 64`,
              '  printf "0:0:444\\n"',
              "}",
            ].join("\n"),
            ...useRealPatchedParser(
              baseAptSecurityFunctionsForPublishedHermes(architecture, "2.41-12+deb13u6"),
              prepared.pythonShim,
            ),
          ],
          { timeoutMs: 15_000 },
        );
        expect(result.status === 0, result.stderr).toBe(openssl === "3.5.10-1~deb13u1");
        expect(result.stderr).toBe("");
        expect(result.stdout.includes("nemoclaw-security-inventory-ok")).toBe(
          openssl === "3.5.10-1~deb13u1",
        );
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each(SECURITY_CASES)(
    "rejects a stale Vim patch range in the base image for %s on %s",
    (_name, architecture, image) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-base-vim-patch-range-"));
      const prepared = sandboxSecurityCommand(image, tmp);

      try {
        const { result } = runLoggedDockerShell(
          prepared.command,
          tmp,
          [
            "perl_base_installed=0",
            "perl_installed=0",
            'apt-get() { [[ "$*" != *"/perl-base.deb"* ]] || perl_base_installed=1; [[ "$*" != *"/perl.deb"* ]] || perl_installed=1; }',
            'install() { [[ "$#" -eq 8 && "$1" == "-d" && "$2" == "-o" && "$3" == "root" && "$4" == "-g" && "$5" == "root" && "$6" == "-m" && "$7" == "0755" ]] || return 64; mkdir -p "$8"; }',
            'chown() { [[ "$#" -eq 2 && "$1" == "root:root" ]] || return 64; }',
            ...useRealPatchedParser(
              baseAptSecurityFunctionsWithVimPatchRange(architecture, "1-857"),
              prepared.pythonShim,
            ),
          ],
          { timeoutMs: 15_000 },
        );
        expect(result.status).not.toBe(0);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each(SECURITY_CASES)(
    "rejects a stale Vim patch range in the completed image for %s on %s",
    (_name, architecture, image) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-final-vim-patch-range-"));
      const prepared = completedImageSecurityCommand(image, tmp, architecture);

      try {
        const { result } = runLoggedDockerShell(
          prepared.command,
          tmp,
          [
            "perl_base_installed=1",
            "perl_installed=1",
            [
              "stat() {",
              `  [[ "$#" -eq 3 && "$1" == "-c" && "$2" == "%u:%g:%a" && "$3" == ${JSON.stringify(prepared.inventory)} ]] || return 64`,
              '  printf "0:0:444\\n"',
              "}",
            ].join("\n"),
            ...useRealPatchedParser(
              baseAptSecurityFunctionsWithVimPatchRange(architecture, "1-857"),
              prepared.pythonShim,
            ),
          ],
          { timeoutMs: 15_000 },
        );
        expect(result.status).not.toBe(0);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each(OPENCLAW_SECURITY_CASES)(
    "rejects a stale libevent package in the OpenClaw base image on %s",
    (_name, architecture, image) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-base-libevent-version-"));
      const prepared = sandboxSecurityCommand(image, tmp);

      try {
        const { result } = runLoggedDockerShell(
          prepared.command,
          tmp,
          [
            "perl_base_installed=0",
            "perl_installed=0",
            'apt-get() { [[ "$*" != *"/perl-base.deb"* ]] || perl_base_installed=1; [[ "$*" != *"/perl.deb"* ]] || perl_installed=1; }',
            'install() { [[ "$#" -eq 8 && "$1" == "-d" && "$2" == "-o" && "$3" == "root" && "$4" == "-g" && "$5" == "root" && "$6" == "-m" && "$7" == "0755" ]] || return 64; mkdir -p "$8"; }',
            'chown() { [[ "$#" -eq 2 && "$1" == "root:root" ]] || return 64; }',
            ...useRealPatchedParser(
              baseAptSecurityFunctionsWithLibeventVersion(architecture, "2.1.12-stable-10+b1"),
              prepared.pythonShim,
            ),
          ],
          { timeoutMs: 15_000 },
        );
        expect(result.status).not.toBe(0);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each(OPENCLAW_SECURITY_CASES)(
    "rejects a stale libevent package in the completed OpenClaw image on %s",
    (_name, architecture, image) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-final-libevent-version-"));
      const prepared = completedImageSecurityCommand(image, tmp, architecture);

      try {
        const { result } = runLoggedDockerShell(
          prepared.command,
          tmp,
          [
            "perl_base_installed=1",
            "perl_installed=1",
            [
              "stat() {",
              `  [[ "$#" -eq 3 && "$1" == "-c" && "$2" == "%u:%g:%a" && "$3" == ${JSON.stringify(prepared.inventory)} ]] || return 64`,
              '  printf "0:0:444\\n"',
              "}",
            ].join("\n"),
            ...useRealPatchedParser(
              baseAptSecurityFunctionsWithLibeventVersion(architecture, "2.1.12-stable-10+b1"),
              prepared.pythonShim,
            ),
          ],
          { timeoutMs: 15_000 },
        );
        expect(result.status).not.toBe(0);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each(SECURITY_CASES)(
    "rejects changed Vim package content before installing packages for %s on %s",
    (_name, architecture, image) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-base-vim-checksum-"));
      const prepared = sandboxSecurityCommand(image, tmp, false);
      const command = prepared.command.replace(
        BASE_APT_SECURITY_HASHES[architecture].vimTiny,
        "0".repeat(64),
      );

      try {
        const { calls, result } = runLoggedDockerShell(
          command,
          tmp,
          [
            'apt-get() { printf "apt-get %s\\n" "$*" >> "$call_log"; }',
            ...useRealPatchedParser(baseAptSecurityFunctions(architecture), prepared.pythonShim),
          ],
          { timeoutMs: 15_000 },
        );
        expect(result.status).not.toBe(0);
        expect(calls).not.toContain("dpkg-install");
        expect(fs.existsSync(prepared.debianSecurityDebs)).toBe(true);
        expect(fs.existsSync(prepared.nativeSecurityDebs)).toBe(true);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each(OPENCLAW_SECURITY_CASES)(
    "rejects changed libevent package content before installation on %s",
    (_name, architecture, image) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-base-libevent-checksum-"));
      const prepared = sandboxSecurityCommand(image, tmp, false);
      const command = prepared.command.replace(
        BASE_APT_SECURITY_HASHES[architecture].libeventCore,
        "0".repeat(64),
      );

      try {
        const { calls, result } = runLoggedDockerShell(
          command,
          tmp,
          [
            'apt-get() { printf "apt-get %s\\n" "$*" >> "$call_log"; }',
            ...useRealPatchedParser(baseAptSecurityFunctions(architecture), prepared.pythonShim),
          ],
          { timeoutMs: 15_000 },
        );
        expect(result.status).not.toBe(0);
        expect(calls).not.toContain("dpkg-install");
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each(OPENCLAW_SECURITY_CASES)(
    "rejects a duplicate checksum record that omits libevent before installation on %s",
    (_name, architecture, image) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-base-libevent-checksum-set-"));
      const prepared = sandboxSecurityCommand(image, tmp, false);
      const command = prepared.command.replace(
        '"$libevent_core_sha256" "$security_deb_dir/libevent-core-2.1-7t64.deb"',
        '"$libexpat_sha256" "$security_deb_dir/libexpat1.deb"',
      );

      try {
        const { calls, result } = runLoggedDockerShell(
          command,
          tmp,
          [
            'apt-get() { printf "apt-get %s\\n" "$*" >> "$call_log"; }',
            ...useRealPatchedParser(baseAptSecurityFunctions(architecture), prepared.pythonShim),
          ],
          { timeoutMs: 15_000 },
        );
        expect(result.status).not.toBe(0);
        expect(calls).not.toContain("dpkg-install");
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each(SECURITY_IMAGES)("rejects unsupported package architecture for $name", (image) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-base-unsupported-arch-"));
    const prepared = sandboxSecurityCommand(image, tmp, false);

    try {
      const { calls, result } = runLoggedDockerShell(
        prepared.command,
        tmp,
        [
          'apt-get() { printf "apt-get %s\\n" "$*" >> "$call_log"; }',
          [
            "dpkg() {",
            '  [[ "$#" -eq 1 && "$1" == "--print-architecture" ]] || return 64',
            '  printf "riscv64\\n"',
            "}",
          ].join("\n"),
        ],
        { timeoutMs: 15_000 },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("Unsupported architecture for Debian security packages");
      expect(calls).not.toContain("download ");
      expect(calls).not.toContain("dpkg-install");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

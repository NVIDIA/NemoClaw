// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { writeSnapshotRegistry } from "../support/native-snapshot.ts";

const ORIGINAL_HOME = process.env.HOME;
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-dep-refusal-msg-"));
process.env.HOME = TMP_HOME;
const sandboxState = await import("../../src/lib/state/sandbox");

const TIDELIFT_PYPI_METADATA = [
  "Metadata-Version: 2.1",
  "Name: importlib_metadata",
  "Version: 8.7.1",
  `   :target: https://tidelift.com/subscription/pkg/${"pypi"}-importlib-metadata?utm_source=${"pypi"}-importlib-metadata`,
].join("\n");
const PILLOW_AWS_SHAPED_BYTES = ["AKIA", "AAB0AAAAAAAAAKMA"].join("");
const CRYPTOGRAPHY_SSH_SOURCE =
  ".hermes/lazy-packages/cryptography/hazmat/primitives/serialization/ssh.py";
const OPENSSH_PRIVATE_KEY_BEGIN = ["-----BEGIN", "OPENSSH PRIVATE KEY-----"].join(" ");
const OPENSSH_PRIVATE_KEY_END = ["-----END", "OPENSSH PRIVATE KEY-----"].join(" ");
const CRYPTOGRAPHY_OPENSSH_DELIMITERS = `_SK_START = b"${OPENSSH_PRIVATE_KEY_BEGIN}"\n_SK_END = b"${OPENSSH_PRIVATE_KEY_END}"`;
const GOOGLE_AUTH_RSA_SOURCE = ".hermes/lazy-packages/google/auth/crypt/_python_rsa.py";
const GOOGLE_AUTH_GDCH_SOURCE = ".hermes/lazy-packages/google/oauth2/gdch_credentials.py";
const GOOGLE_AUTH_GDCH_EXAMPLE = `${["-----BEGIN", "EC PRIVATE KEY-----"].join(" ")}\\n<key bytes>\\n${["-----END", "EC PRIVATE KEY-----"].join(" ")}`;
const GOOGLE_AUTH_DELIMITERS = ["RSA PRIVATE KEY", "PRIVATE KEY"].map((label) => {
  const begin = ["-----BEGIN", `${label}-----`].join(" ");
  const end = ["-----END", `${label}-----`].join(" ");
  return `_PKCS_MARKER = ("${begin}", "${end}")`;
});
const SYNTHETIC_TOKEN = ["ghp_", "0123456789abcdef"].join("");

function restoreEnv(name: string, value: string | undefined): void {
  value === undefined
    ? Reflect.deleteProperty(process.env, name)
    : Reflect.set(process.env, name, value);
}

function writeNativeFile(root: string, relativePath: string, content: string): void {
  const full = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

afterAll(() => {
  restoreEnv("HOME", ORIGINAL_HOME);
  fs.rmSync(TMP_HOME, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(path.join(TMP_HOME, ".nemoclaw", "rebuild-backups"), {
    recursive: true,
    force: true,
  });
});

describe("native backup credential refusal diagnostics (#14987)", () => {
  it.each([
    [
      "Hermes lazy-packages METADATA",
      "hermes" as const,
      ".hermes/lazy-packages/setuptools/_vendor/importlib_metadata-8.7.1.dist-info/METADATA",
      TIDELIFT_PYPI_METADATA,
      "importlib-metadata?utm_source",
    ],
    [
      "Python site-packages dependency file",
      null,
      ".local/lib/python3.13/site-packages/PIL/ImageFont.py",
      `FONT_BLOB = "${PILLOW_AWS_SHAPED_BYTES}"\n`,
      PILLOW_AWS_SHAPED_BYTES,
    ],
    [
      "node_modules dependency file",
      null,
      "workspace/app/node_modules/@anthropic-ai/sdk/resources.ts",
      `// authorization_token: 'ghp_${"exampletoken"}'\n`,
      `ghp_${"exampletoken"}`,
    ],
  ])(
    "reports rule and ordered dependency guidance without leaking matched bytes for %s",
    (_label, agent, relativePath, content, sensitiveFragment) => {
      const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-dep-refusal-"));
      try {
        const nativeRoot = path.join(fixture, "native-home");
        writeNativeFile(nativeRoot, relativePath, content);
        writeSnapshotRegistry(TMP_HOME, "alpha", agent);

        const backup = sandboxState.backupSandboxState("alpha", {
          nativeStateSource: {
            root: "/sandbox",
            directory: nativeRoot,
            assertCurrent: () => undefined,
          },
        });

        expect(backup.success).toBe(false);
        expect(backup.error).toContain("credential-bearing or uninspectable content");
        expect(backup.error).toContain(relativePath);
        expect(backup.error).toContain("(rule: credential-fingerprint)");
        expect(backup.error).toContain("record your installed requirements");
        expect(backup.error).toContain(
          "remove the flagged dependency before retrying backup or rebuild",
        );
        expect(backup.error).toContain("reinstall it after backup or rebuild succeeds");
        expect(backup.error).not.toContain(sensitiveFragment);
        expect(fs.readFileSync(path.join(nativeRoot, relativePath), "utf8")).toBe(content);
        const backupRoot = path.join(TMP_HOME, ".nemoclaw", "rebuild-backups", "alpha");
        expect(fs.existsSync(backupRoot) ? fs.readdirSync(backupRoot) : []).toEqual([]);
      } finally {
        fs.rmSync(fixture, { recursive: true, force: true });
      }
    },
  );

  it.each([
    [
      "dependency lockfile with fingerprint password",
      "node_modules/example/yarn.lock",
      `# yarn lockfile v1\n\nexample@1.0.0:\n  version "1.0.0"\n  resolved "https://build-user:ghp_${"abcdef0123456789"}@registry.example.test/example.tgz"\n`,
      `ghp_${"abcdef0123456789"}`,
      "(rule: credential-fingerprint)",
    ],
    [
      "dependency lockfile with malformed percent-encoded password",
      "node_modules/example/yarn.lock",
      `# yarn lockfile v1\n\nexample@1.0.0:\n  version "1.0.0"\n  resolved "https://build-user:bad%ZZpassword@registry.example.test/example.tgz"\n`,
      "bad%ZZpassword",
      "(rule: credential-assignment)",
    ],
    [
      "dependency lockfile with malformed percent-encoded fingerprint username",
      "node_modules/example/yarn.lock",
      `# yarn lockfile v1\n\nexample@1.0.0:\n  version "1.0.0"\n  resolved "https://ghp_${"abcdef0123456789"}%ZZ@registry.example.test/example.tgz"\n`,
      `ghp_${"abcdef0123456789"}`,
      "(rule: credential-fingerprint)",
    ],
    [
      "dependency lockfile with malformed-host URL password",
      "node_modules/example/yarn.lock",
      `# yarn lockfile v1\n\nexample@1.0.0:\n  version "1.0.0"\n  resolved "https://build-user:opaqueInvalidHostPass99@[invalid/example.tgz"\n`,
      "opaqueInvalidHostPass99",
      "(rule: credential-assignment)",
    ],
    [
      "dependency lockfile with malformed username and path fingerprint",
      "node_modules/example/package-lock.json",
      JSON.stringify({
        packages: {
          "node_modules/example": {
            resolved: `https://bad%ZZ@registry.example.test/ghp_${"abcdef0123456789"}.tgz`,
          },
        },
      }),
      `ghp_${"abcdef0123456789"}`,
      "(rule: credential-fingerprint)",
    ],
    [
      "node_modules package manifest with opaque URL password",
      "node_modules/example/package.json",
      JSON.stringify({
        repository: "https://build-user:opaquePassword1234@registry.example.test/pkg.git",
      }),
      "opaquePassword1234",
      "(rule: credential-assignment)",
    ],
    [
      "Hermes lazy-packages package manifest with opaque credential field",
      ".hermes/lazy-packages/example/package.json",
      JSON.stringify({
        config: { resolved: "https://build-user:opaqueLazyPass5678@registry.example.test/pkg.git" },
      }),
      "opaqueLazyPass5678",
      "(rule: credential-assignment)",
    ],
  ])(
    "reports matched rule for structured %s refusals instead of generic credential-content",
    (_label, relativePath, content, sensitiveFragment, expectedRule) => {
      const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-struct-dep-refusal-"));
      try {
        const nativeRoot = path.join(fixture, "native-home");
        writeNativeFile(nativeRoot, relativePath, content);
        writeSnapshotRegistry(TMP_HOME, "alpha", "hermes");

        const backup = sandboxState.backupSandboxState("alpha", {
          nativeStateSource: {
            root: "/sandbox",
            directory: nativeRoot,
            assertCurrent: () => undefined,
          },
        });

        expect(backup.success).toBe(false);
        expect(backup.error).toContain(relativePath);
        expect(backup.error).toContain(expectedRule);
        expect(backup.error).not.toContain("(rule: credential-content)");
        expect(backup.error).toContain(
          "remove the flagged dependency before retrying backup or rebuild",
        );
        expect(backup.error).not.toContain(sensitiveFragment);
        const backupRoot = path.join(TMP_HOME, ".nemoclaw", "rebuild-backups", "alpha");
        expect(fs.existsSync(backupRoot) ? fs.readdirSync(backupRoot) : []).toEqual([]);
      } finally {
        fs.rmSync(fixture, { recursive: true, force: true });
      }
    },
  );

  it("accepts a dependency lockfile with a credential-free resolved URL username", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-lockfile-ok-"));
    try {
      const nativeRoot = path.join(fixture, "native-home");
      writeNativeFile(
        nativeRoot,
        "node_modules/example/yarn.lock",
        `# yarn lockfile v1\n\nexample@1.0.0:\n  version "1.0.0"\n  resolved "https://build-user@registry.example.test/example.tgz"\n`,
      );
      writeSnapshotRegistry(TMP_HOME, "alpha", "hermes");

      const backup = sandboxState.backupSandboxState("alpha", {
        nativeStateSource: {
          root: "/sandbox",
          directory: nativeRoot,
          assertCurrent: () => undefined,
        },
      });

      expect(backup.success, backup.error).toBe(true);
      expect(backup.manifest?.backupPath).toBeTruthy();
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("accepts a credential-free package.json under .hermes/lazy-packages", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-lazy-pkg-ok-"));
    try {
      const nativeRoot = path.join(fixture, "native-home");
      writeNativeFile(
        nativeRoot,
        ".hermes/lazy-packages/example/package.json",
        JSON.stringify({ name: "example", version: "1.0.0", license: "MIT" }),
      );
      writeSnapshotRegistry(TMP_HOME, "alpha", "hermes");

      const backup = sandboxState.backupSandboxState("alpha", {
        nativeStateSource: {
          root: "/sandbox",
          directory: nativeRoot,
          assertCurrent: () => undefined,
        },
      });

      expect(backup.success, backup.error).toBe(true);
      expect(backup.manifest?.backupPath).toBeTruthy();
      sandboxState.inspectNativeSandboxState(backup.manifest!.backupPath, (root: string) => {
        const archived = JSON.parse(
          fs.readFileSync(path.join(root, ".hermes/lazy-packages/example/package.json"), "utf8"),
        );
        expect(archived).toEqual({ name: "example", version: "1.0.0", license: "MIT" });
      });
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it.each(
    [
      ["cryptography OpenSSH", CRYPTOGRAPHY_SSH_SOURCE, CRYPTOGRAPHY_OPENSSH_DELIMITERS],
      ["google-auth RSA", GOOGLE_AUTH_RSA_SOURCE, GOOGLE_AUTH_DELIMITERS[0]!],
      ["google-auth PKCS8", GOOGLE_AUTH_RSA_SOURCE, GOOGLE_AUTH_DELIMITERS[1]!],
      ["google-auth GDCH", GOOGLE_AUTH_GDCH_SOURCE, GOOGLE_AUTH_GDCH_EXAMPLE],
    ].flatMap(([name, relativePath, delimiters]) =>
      [0, 64 * 1024 - 40, 64 * 1024 - 4096 - 5].map((padding) => ({
        name,
        relativePath: relativePath!,
        delimiters,
        padding,
      })),
    ),
  )(
    "preserves public $name delimiter source at offset $padding",
    ({ relativePath, delimiters, padding }) => {
      const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-public-delimiters-"));
      try {
        const nativeRoot = path.join(fixture, "native-home");
        const content = `${"#".repeat(padding)}\n${delimiters}\n${"#".repeat(8192)}\n`;
        writeNativeFile(nativeRoot, relativePath, content);
        writeSnapshotRegistry(TMP_HOME, "alpha", "hermes");

        const backup = sandboxState.backupSandboxState("alpha", {
          nativeStateSource: {
            root: "/sandbox",
            directory: nativeRoot,
            assertCurrent: () => undefined,
          },
        });

        expect(backup.success, backup.error).toBe(true);
        sandboxState.inspectNativeSandboxState(backup.manifest!.backupPath, (root: string) => {
          expect(fs.readFileSync(path.join(root, relativePath), "utf8")).toBe(content);
        });
        expect(fs.readFileSync(path.join(nativeRoot, relativePath), "utf8")).toBe(content);
      } finally {
        fs.rmSync(fixture, { recursive: true, force: true });
      }
    },
  );

  it.each([
    [
      "a private-key block",
      `${CRYPTOGRAPHY_OPENSSH_DELIMITERS}\n${OPENSSH_PRIVATE_KEY_BEGIN}\nprivate-key-material\n${OPENSSH_PRIVATE_KEY_END}`,
      "private-key-material",
    ],
    [
      "a token split across a scan boundary",
      CRYPTOGRAPHY_OPENSSH_DELIMITERS.padEnd(64 * 1024 - 6, " ") + SYNTHETIC_TOKEN,
      SYNTHETIC_TOKEN,
    ],
    [
      "a token after the scan overlap",
      CRYPTOGRAPHY_OPENSSH_DELIMITERS.padEnd(64 * 1024 + 4096, " ") + SYNTHETIC_TOKEN,
      SYNTHETIC_TOKEN,
    ],
    ...GOOGLE_AUTH_DELIMITERS.map((delimiters, index) => [
      `a token after google-auth delimiter pair ${index + 1}`,
      delimiters.padEnd(64 * 1024 - 6, " ") + SYNTHETIC_TOKEN,
      SYNTHETIC_TOKEN,
      GOOGLE_AUTH_RSA_SOURCE,
    ]),
    [
      "a token after the google-auth GDCH example",
      GOOGLE_AUTH_GDCH_EXAMPLE.padEnd(64 * 1024 - 6, " ") + SYNTHETIC_TOKEN,
      SYNTHETIC_TOKEN,
      GOOGLE_AUTH_GDCH_SOURCE,
    ],
    [
      "key material substituted into the google-auth GDCH example",
      GOOGLE_AUTH_GDCH_EXAMPLE.replace("<key bytes>", "private-key-material"),
      "private-key-material",
      GOOGLE_AUTH_GDCH_SOURCE,
    ],
  ])(
    "refuses and removes a dependency archive with %s next to public delimiters",
    (_label, content, sensitiveFragment, relativePath = CRYPTOGRAPHY_SSH_SOURCE) => {
      const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-delimiter-credential-"));
      try {
        const nativeRoot = path.join(fixture, "native-home");
        writeNativeFile(nativeRoot, relativePath, content);
        writeSnapshotRegistry(TMP_HOME, "alpha", "hermes");

        const backup = sandboxState.backupSandboxState("alpha", {
          nativeStateSource: {
            root: "/sandbox",
            directory: nativeRoot,
            assertCurrent: () => undefined,
          },
        });

        expect(backup.success).toBe(false);
        expect(backup.error).toContain(relativePath);
        expect(backup.error).toContain("(rule: credential-fingerprint)");
        expect(backup.error).not.toContain(sensitiveFragment);
        expect(fs.readFileSync(path.join(nativeRoot, relativePath), "utf8")).toBe(content);
        const backupRoot = path.join(TMP_HOME, ".nemoclaw", "rebuild-backups", "alpha");
        expect(fs.existsSync(backupRoot) ? fs.readdirSync(backupRoot) : []).toEqual([]);
      } finally {
        fs.rmSync(fixture, { recursive: true, force: true });
      }
    },
  );

  it("reports rule without dependency-reinstall copy for non-dependency files", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-nondep-refusal-"));
    try {
      const nativeRoot = path.join(fixture, "native-home");
      const token = `ghp_${"0123456789abcdef"}`;
      writeNativeFile(nativeRoot, "workspace/notes.txt", `token=${token}\n`);
      writeSnapshotRegistry(TMP_HOME, "alpha", "hermes");

      const backup = sandboxState.backupSandboxState("alpha", {
        nativeStateSource: {
          root: "/sandbox",
          directory: nativeRoot,
          assertCurrent: () => undefined,
        },
      });

      expect(backup.success).toBe(false);
      expect(backup.error).toContain("credential-bearing or uninspectable content");
      expect(backup.error).toContain("./workspace/notes.txt");
      expect(backup.error).toContain("(rule: credential-fingerprint)");
      expect(backup.error).toContain("Move credentials to supported OpenShell credential storage");
      expect(backup.error).not.toContain("remove the flagged dependency");
      expect(backup.error).not.toContain(token);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("reports bearer-authorization rule without leaking bearer token values", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-bearer-refusal-"));
    try {
      const nativeRoot = path.join(fixture, "native-home");
      const token = "opaqueBearerTokenValue1234567890";
      writeNativeFile(nativeRoot, "workspace/headers.txt", `Authorization: Bearer ${token}\n`);
      writeSnapshotRegistry(TMP_HOME, "alpha", "hermes");

      const backup = sandboxState.backupSandboxState("alpha", {
        nativeStateSource: {
          root: "/sandbox",
          directory: nativeRoot,
          assertCurrent: () => undefined,
        },
      });

      expect(backup.success).toBe(false);
      expect(backup.error).toContain("credential-bearing or uninspectable content");
      expect(backup.error).toContain("./workspace/headers.txt");
      expect(backup.error).toContain("(rule: bearer-authorization)");
      expect(backup.error).toContain("Move credentials to supported OpenShell credential storage");
      expect(backup.error).not.toContain(token);
      const backupRoot = path.join(TMP_HOME, ".nemoclaw", "rebuild-backups", "alpha");
      expect(fs.existsSync(backupRoot) ? fs.readdirSync(backupRoot) : []).toEqual([]);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("reports credential-assignment rule for opaque .npmrc registry credentials", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-npmrc-refusal-"));
    try {
      const nativeRoot = path.join(fixture, "native-home");
      const token = "opaqueRegistryTokenValue1234567890";
      writeNativeFile(nativeRoot, ".npmrc", `//registry.example/:_authToken=${token}\n`);
      writeSnapshotRegistry(TMP_HOME, "alpha", "hermes");

      const backup = sandboxState.backupSandboxState("alpha", {
        nativeStateSource: {
          root: "/sandbox",
          directory: nativeRoot,
          assertCurrent: () => undefined,
        },
      });

      expect(backup.success).toBe(false);
      expect(backup.error).toContain("(rule: credential-assignment)");
      expect(backup.error).toContain("Move credentials to supported OpenShell credential storage");
      expect(backup.error).not.toContain(token);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("reports archive-inspection category for an oversize lockfile without blaming credentials", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-oversize-refusal-"));
    try {
      const nativeRoot = path.join(fixture, "native-home");
      const lockfile = path.join(nativeRoot, "workspace", "yarn.lock");
      fs.mkdirSync(path.dirname(lockfile), { recursive: true });
      fs.writeFileSync(lockfile, "a".repeat(16 * 1024 * 1024 + 16));
      writeSnapshotRegistry(TMP_HOME, "alpha", "hermes");

      const backup = sandboxState.backupSandboxState("alpha", {
        nativeStateSource: {
          root: "/sandbox",
          directory: nativeRoot,
          assertCurrent: () => undefined,
        },
      });

      expect(backup.success).toBe(false);
      expect(backup.error).toContain("credential-bearing or uninspectable content");
      expect(backup.error).toContain("./workspace/yarn.lock");
      expect(backup.error).toContain("(category: archive-inspection)");
      expect(backup.error).toContain("could not verify that the content is credential-free");
      expect(backup.error).not.toContain(
        "Move credentials to supported OpenShell credential storage",
      );
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it.each([
    ["malformed dependency lockfile", "node_modules/example/package-lock.json", "{not valid json"],
    [
      "malformed dependency package manifest",
      ".hermes/lazy-packages/example/package.json",
      "{not valid json",
    ],
  ])(
    "reports archive-inspection category for %s parser failures without dependency-removal guidance",
    (_label, relativePath, invalidContent) => {
      const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-malformed-dep-"));
      try {
        const nativeRoot = path.join(fixture, "native-home");
        writeNativeFile(nativeRoot, relativePath, invalidContent);
        writeSnapshotRegistry(TMP_HOME, "alpha", "hermes");

        const backup = sandboxState.backupSandboxState("alpha", {
          nativeStateSource: {
            root: "/sandbox",
            directory: nativeRoot,
            assertCurrent: () => undefined,
          },
        });

        expect(backup.success).toBe(false);
        expect(backup.error).toContain(relativePath);
        expect(backup.error).toContain("(category: archive-inspection)");
        expect(backup.error).not.toContain("(rule:");
        expect(backup.error).not.toContain(
          "remove the flagged dependency before retrying backup or rebuild",
        );
        expect(fs.readFileSync(path.join(nativeRoot, relativePath), "utf8")).toBe(invalidContent);
        const backupRoot = path.join(TMP_HOME, ".nemoclaw", "rebuild-backups", "alpha");
        expect(fs.existsSync(backupRoot) ? fs.readdirSync(backupRoot) : []).toEqual([]);
      } finally {
        fs.rmSync(fixture, { recursive: true, force: true });
      }
    },
  );
});

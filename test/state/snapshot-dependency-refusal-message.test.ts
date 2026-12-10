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
    "reports rule and dependency guidance without leaking matched bytes for %s",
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
        expect(backup.error).toContain(
          "remove and reinstall the dependency after backup or rebuild",
        );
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
      expect(backup.error).not.toContain("remove and reinstall the dependency");
      expect(backup.error).not.toContain(token);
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
});

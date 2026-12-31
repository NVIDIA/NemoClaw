// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hashPackageTree,
  patchOpenClawBundledWebSocket,
} from "../../../scripts/lib/openclaw-npm-remediation.mts";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

const temporaryDirectories: string[] = [];
const archiveFor = (version: string) =>
  path.resolve(import.meta.dirname, `../../fixtures/npm/ws-${version}/ws-${version}.tgz`);

function fixture(name: "discord" | "whatsapp", version = "2026.10.5") {
  // The remediation resolves real paths; macOS tmpdir() is a symlink.
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "nemoclaw-bundled-ws-")));
  const sourceWs = version === "2026.10.5" ? "8.22.0" : "8.21.3";
  temporaryDirectories.push(root);
  const plugin = path.join(root, "plugin");
  mkdirSync(plugin);
  writeFileSync(
    path.join(plugin, "package.json"),
    JSON.stringify({
      name: `@openclaw/${name}`,
      version,
      dependencies: name === "discord" ? { ws: sourceWs } : { baileys: "7.0.0-rc14" },
    }),
  );
  const owner = name === "discord" ? plugin : path.join(plugin, "node_modules/baileys");
  mkdirSync(owner, { recursive: true });
  writeFileSync(
    path.join(owner, "package.json"),
    JSON.stringify(
      {
        discord: {
          name: "@openclaw/discord",
          version,
          dependencies: { ws: sourceWs },
        },
        whatsapp: { name: "baileys", version: "7.0.0-rc14", dependencies: { ws: "^8.13.0" } },
      }[name],
    ),
  );
  const ws = path.join(owner, "node_modules/ws");
  mkdirSync(ws, { recursive: true });
  execFileSync("tar", ["-xzf", archiveFor(sourceWs), "--strip-components=1", "-C", ws]);
  const archives = path.join(root, "archives");
  mkdirSync(archives);
  copyFileSync(archiveFor("8.23.4"), path.join(archives, "ws-8.23.4.tgz"));
  return {
    root,
    plugin,
    owner,
    ws,
    archives,
    env: { PATH: process.env.PATH, NEMOCLAW_REVIEWED_NPM_ARCHIVE_DIR: archives },
  };
}

afterEach(() => {
  for (const root of temporaryDirectories.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("OpenClaw bundled WebSocket repair", () => {
  it.each(["discord", "whatsapp"] as const)(
    "replaces the %s consumer's private copy and tolerates repeat application",
    (name) => {
      const f = fixture(name);
      patchOpenClawBundledWebSocket(f.plugin, f.root, f.env);
      const consumerRequire = createRequire(path.join(f.owner, "package.json"));
      expect(consumerRequire.resolve("ws/package.json")).toBe(path.join(f.ws, "package.json"));
      expect(consumerRequire("ws/package.json").version).toBe("8.23.4");
      expect(typeof consumerRequire("ws").WebSocketServer).toBe("function");
      const repaired = hashPackageTree(f.plugin);
      patchOpenClawBundledWebSocket(f.plugin, f.root, f.env);
      expect(hashPackageTree(f.plugin)).toBe(repaired);
    },
  );

  it.each([
    ["discord", "2026.9.2"],
    ["discord", "2026.9.5"],
    ["whatsapp", "2026.9.2"],
    ["whatsapp", "2026.9.5"],
  ] as const)("replaces the retained %s %s copy of ws 8.21.3", (name, version) => {
    const f = fixture(name, version);
    patchOpenClawBundledWebSocket(f.plugin, f.root, f.env);
    const consumerRequire = createRequire(path.join(f.owner, "package.json"));
    expect(consumerRequire("ws/package.json").version).toBe("8.23.4");
    const repaired = hashPackageTree(f.plugin);
    patchOpenClawBundledWebSocket(f.plugin, f.root, f.env);
    expect(hashPackageTree(f.plugin)).toBe(repaired);
  });

  it.each([
    ["discord", "2026.10.5"],
    ["whatsapp", "2026.10.5"],
    ["discord", "2026.9.5"],
    ["whatsapp", "2026.9.5"],
  ] as const)(
    "upgrades an installed %s %s plugin already repaired with ws 8.23.0",
    (name, version) => {
      const f = fixture(name, version);
      rmSync(f.ws, { recursive: true });
      mkdirSync(f.ws);
      execFileSync("tar", ["-xzf", archiveFor("8.23.0"), "--strip-components=1", "-C", f.ws]);
      const ownerManifest = path.join(f.owner, "package.json");
      const manifest = JSON.parse(readFileSync(ownerManifest, "utf8"));
      const dependencies = name === "discord" ? { ws: "8.23.0" } : manifest.dependencies;
      writeFileSync(ownerManifest, JSON.stringify({ ...manifest, dependencies }));
      patchOpenClawBundledWebSocket(f.plugin, f.root, f.env);
      const consumerRequire = createRequire(path.join(f.owner, "package.json"));
      expect(consumerRequire("ws/package.json").version).toBe("8.23.4");
      const repaired = hashPackageTree(f.plugin);
      patchOpenClawBundledWebSocket(f.plugin, f.root, f.env);
      expect(hashPackageTree(f.plugin)).toBe(repaired);
    },
  );

  it.each([
    ["2026.10.5", "8.21.3"],
    ["2026.9.5", "8.22.0"],
  ] as const)("rejects a %s plugin carrying ws %s", (version, wrongWs) => {
    const f = fixture("whatsapp", version);
    rmSync(f.ws, { recursive: true });
    mkdirSync(f.ws);
    execFileSync("tar", ["-xzf", archiveFor(wrongWs), "--strip-components=1", "-C", f.ws]);
    const before = hashPackageTree(f.plugin);
    expect(() => patchOpenClawBundledWebSocket(f.plugin, f.root, f.env)).toThrow(
      "source integrity mismatch",
    );
    expect(hashPackageTree(f.plugin)).toBe(before);
  });

  it.each(["source", "archive"] as const)(
    "preserves the installed package when %s bytes fail verification",
    (corruption) => {
      const f = fixture("whatsapp");
      const target =
        corruption === "source"
          ? path.join(f.ws, "index.js")
          : path.join(f.archives, "ws-8.23.4.tgz");
      writeFileSync(target, "unreviewed bytes");
      const before = hashPackageTree(f.plugin);
      expect(() => patchOpenClawBundledWebSocket(f.plugin, f.root, f.env)).toThrow(
        "integrity mismatch",
      );
      expect(hashPackageTree(f.plugin)).toBe(before);
    },
  );

  it.each(["plugin", "consumer", "declaration"] as const)(
    "rejects an unexpected %s contract before changing installed bytes",
    (drift) => {
      const f = fixture("whatsapp");
      const filename = path.join(drift === "plugin" ? f.plugin : f.owner, "package.json");
      const metadata = JSON.parse(readFileSync(filename, "utf8"));
      Object.assign(
        metadata,
        {
          plugin: { version: "0.0.0" },
          consumer: { version: "0.0.0" },
          declaration: { dependencies: { ws: "*" } },
        }[drift],
      );
      writeFileSync(filename, JSON.stringify(metadata));
      const before = hashPackageTree(f.plugin);
      expect(() => patchOpenClawBundledWebSocket(f.plugin, f.root, f.env)).toThrow(
        drift === "consumer" ? "must be baileys@7.0.0-rc14" : "drifted",
      );
      expect(hashPackageTree(f.plugin)).toBe(before);
    },
  );

  it("rejects a linked dependency parent before changing its target", () => {
    const f = fixture("discord");
    const outside = path.join(f.root, "outside");
    renameSync(path.join(f.plugin, "node_modules"), outside);
    symlinkSync(outside, path.join(f.plugin, "node_modules"));
    const before = hashPackageTree(outside);
    expect(() => patchOpenClawBundledWebSocket(f.plugin, f.root, f.env)).toThrow(
      "real package directories",
    );
    expect(hashPackageTree(outside)).toBe(before);
  });

  it.each(["discord", "whatsapp"] as const)(
    "resumes the %s replacement after the original package was moved aside",
    (name) => {
      const f = fixture(name);
      const recovery = path.join(f.owner, "node_modules/.ws-replacement-interrupted");
      mkdirSync(recovery);
      renameSync(f.ws, path.join(recovery, "previous"));
      patchOpenClawBundledWebSocket(f.plugin, f.root, f.env);
      const consumerRequire = createRequire(path.join(f.owner, "package.json"));
      expect(consumerRequire("ws/package.json").version).toBe("8.23.4");
      expect(existsSync(recovery)).toBe(false);
      const repaired = hashPackageTree(f.plugin);
      patchOpenClawBundledWebSocket(f.plugin, f.root, f.env);
      expect(hashPackageTree(f.plugin)).toBe(repaired);
    },
  );

  it("reconciles a retained previous package after replacement activation", () => {
    const f = fixture("whatsapp");
    const original = path.join(f.root, "original");
    cpSync(f.ws, original, { recursive: true });
    patchOpenClawBundledWebSocket(f.plugin, f.root, f.env);
    const recovery = path.join(f.owner, "node_modules/.ws-replacement-interrupted");
    mkdirSync(recovery);
    renameSync(original, path.join(recovery, "previous"));
    const repaired = hashPackageTree(f.ws);
    patchOpenClawBundledWebSocket(f.plugin, f.root, f.env);
    expect(hashPackageTree(f.ws)).toBe(repaired);
    expect(existsSync(recovery)).toBe(false);
  });

  it("recovers after repeated interruptions leave multiple reviewed backups", () => {
    const f = fixture("whatsapp");
    const first = path.join(f.owner, "node_modules/.ws-replacement-first");
    const second = path.join(f.owner, "node_modules/.ws-replacement-second");
    const original = path.join(f.root, "original");
    cpSync(f.ws, original, { recursive: true });
    patchOpenClawBundledWebSocket(f.plugin, f.root, f.env);
    mkdirSync(first);
    mkdirSync(second);
    renameSync(original, path.join(first, "previous"));
    renameSync(f.ws, path.join(second, "previous"));
    expect(existsSync(path.join(first, "previous/package.json"))).toBe(true);
    expect(existsSync(path.join(second, "previous/package.json"))).toBe(true);
    patchOpenClawBundledWebSocket(f.plugin, f.root, f.env);
    const consumerRequire = createRequire(path.join(f.owner, "package.json"));
    expect(consumerRequire("ws/package.json").version).toBe("8.23.4");
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(false);
  });

  it("rejects an unreviewed backup even when another complete reviewed backup exists", () => {
    const f = fixture("whatsapp");
    const first = path.join(f.owner, "node_modules/.ws-replacement-first");
    const second = path.join(f.owner, "node_modules/.ws-replacement-second");
    mkdirSync(first);
    mkdirSync(second);
    cpSync(f.ws, path.join(first, "previous"), { recursive: true });
    renameSync(f.ws, path.join(second, "previous"));
    writeFileSync(path.join(first, "previous/index.js"), "unreviewed bytes");
    const before = hashPackageTree(f.plugin);
    expect(() => patchOpenClawBundledWebSocket(f.plugin, f.root, f.env)).toThrow(
      "source integrity mismatch",
    );
    expect(existsSync(f.ws)).toBe(false);
    expect(hashPackageTree(f.plugin)).toBe(before);
  });

  it("cleans an incomplete backup without replacing the verified active package", () => {
    const f = fixture("whatsapp");
    const original = path.join(f.root, "original");
    cpSync(f.ws, original, { recursive: true });
    patchOpenClawBundledWebSocket(f.plugin, f.root, f.env);
    const recovery = path.join(f.owner, "node_modules/.ws-replacement-interrupted");
    mkdirSync(recovery);
    renameSync(original, path.join(recovery, "previous"));
    rmSync(path.join(recovery, "previous/index.js"));
    const repaired = hashPackageTree(f.ws);
    vi.mocked(renameSync).mockClear();
    patchOpenClawBundledWebSocket(f.plugin, f.root, f.env);
    expect(vi.mocked(renameSync)).not.toHaveBeenCalled();
    expect(hashPackageTree(f.ws)).toBe(repaired);
    expect(existsSync(recovery)).toBe(false);
  });

  it("preserves an unreviewed recovery package without activating it", () => {
    const f = fixture("whatsapp");
    const recovery = path.join(f.owner, "node_modules/.ws-replacement-interrupted");
    mkdirSync(recovery);
    renameSync(f.ws, path.join(recovery, "previous"));
    writeFileSync(path.join(recovery, "previous/index.js"), "unreviewed bytes");
    const before = hashPackageTree(f.plugin);
    expect(() => patchOpenClawBundledWebSocket(f.plugin, f.root, f.env)).toThrow(
      "source integrity mismatch",
    );
    expect(existsSync(f.ws)).toBe(false);
    expect(hashPackageTree(f.plugin)).toBe(before);
  });

  it("rejects a missing package without a retained recovery package", () => {
    const f = fixture("whatsapp");
    rmSync(f.ws, { recursive: true });
    const before = hashPackageTree(f.plugin);
    expect(() => patchOpenClawBundledWebSocket(f.plugin, f.root, f.env)).toThrow(
      "a reviewed recovery package",
    );
    expect(hashPackageTree(f.plugin)).toBe(before);
  });

  it("restores the original package when replacement activation fails", async () => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const f = fixture("whatsapp");
    const before = hashPackageTree(f.plugin);
    vi.mocked(renameSync)
      .mockImplementationOnce(actual.renameSync)
      .mockImplementationOnce(() => {
        throw Object.assign(new Error("fixture activation denied"), { code: "EACCES" });
      });
    try {
      expect(() => patchOpenClawBundledWebSocket(f.plugin, f.root, f.env)).toThrow(
        "fixture activation denied",
      );
      expect(hashPackageTree(f.plugin)).toBe(before);
    } finally {
      vi.mocked(renameSync).mockReset().mockImplementation(actual.renameSync);
    }
  });
});

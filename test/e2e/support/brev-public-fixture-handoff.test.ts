// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { REPO_ROOT } from "../fixtures/paths.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function fixture(authenticatedName = false) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nc-fixture-handoff-"));
  roots.push(directory);
  const identity = path.join(directory, "identity");
  const sealed = path.join(directory, "forwarding-key.sealed.json");
  const key = randomBytes(32).toString("hex");
  const plaintext = "PRIVATE_FORWARDING_KEY_FOR_THIS_LANE";
  fs.writeFileSync(identity, plaintext, { mode: 0o600 });
  fs.writeFileSync(
    path.join(directory, "ownership.json"),
    JSON.stringify({
      name: `nc-e2e-public-123-1-mcp-openclaw${authenticatedName ? "-0123456789abcdef" : ""}`,
      id: "ownedvm",
      requested: true,
    }),
  );
  const run = (operation: string, selectedKey = key, lane = "mcp-openclaw", attempt = "1") =>
    spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "tools/e2e/brev-public-fixture-handoff.mts"),
        operation,
        directory,
        lane,
        "123",
        attempt,
      ],
      {
        encoding: "utf8",
        timeout: 5_000,
        env: { ...process.env, FIXTURE_HANDOFF_KEY: selectedKey },
      },
    );
  return { directory, identity, sealed, key, plaintext, run };
}
it.each([false, true])(
  "publishes ciphertext and restores the authenticated lane identity (tagged=%s)",
  (tagged) => {
    const f = fixture(tagged);
    expect(f.run("seal").status).toBe(0);
    expect(fs.existsSync(f.identity)).toBe(false);
    expect(fs.readFileSync(f.sealed, "utf8")).not.toContain(f.plaintext);
    expect(f.run("unseal").status).toBe(0);
    expect(fs.readFileSync(f.identity, "utf8")).toBe(f.plaintext);
    expect(fs.statSync(f.identity).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(f.sealed)).toBe(false);
  },
);
it.each(["wrong-key", "other-lane", "other-attempt"])(
  "rejects %s without creating a private identity",
  (kind) => {
    const f = fixture();
    expect(f.run("seal").status).toBe(0);
    const selectedKey = kind === "wrong-key" ? randomBytes(32).toString("hex") : f.key;
    const result = f.run(
      "unseal",
      selectedKey,
      kind === "other-lane" ? "mcp-hermes" : "mcp-openclaw",
      kind === "other-attempt" ? "2" : "1",
    );
    expect(result.status).not.toBe(0);
    expect(fs.existsSync(f.identity)).toBe(false);
    expect(result.stdout + result.stderr).not.toContain(f.key);
    expect(result.stdout + result.stderr).not.toContain(selectedKey);
    expect(result.stdout + result.stderr).not.toContain(f.plaintext);
  },
);
it("rejects tampered ciphertext without creating a private identity", () => {
  const f = fixture();
  expect(f.run("seal").status).toBe(0);
  const sealed = JSON.parse(fs.readFileSync(f.sealed, "utf8"));
  sealed.ciphertext = Buffer.from("substituted").toString("base64");
  fs.writeFileSync(f.sealed, JSON.stringify(sealed));
  const result = f.run("unseal");
  expect(result.status).not.toBe(0);
  expect(fs.existsSync(f.identity)).toBe(false);
  expect(result.stdout + result.stderr).not.toContain(f.key);
  expect(result.stdout + result.stderr).not.toContain(f.plaintext);
});
it("preserves ownership-only evidence after preparation failed before key generation", () => {
  const f = fixture();
  fs.rmSync(f.identity);
  const ownerFile = path.join(f.directory, "ownership.json");
  const ownership = fs.readFileSync(ownerFile, "utf8");
  expect(f.run("seal").status).toBe(0);
  expect(fs.readFileSync(ownerFile, "utf8")).toBe(ownership);
  expect(fs.existsSync(f.sealed)).toBe(false);
});

it("authenticates the VM ID after the ownership name check", () => {
  const f = fixture();
  expect(f.run("seal").status).toBe(0);
  const file = path.join(f.directory, "ownership.json");
  const owner = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...owner, id: "substituted-vm" }));
  const result = f.run("unseal");
  expect(result.status).not.toBe(0);
  expect(fs.existsSync(f.identity)).toBe(false);
  expect(result.stdout + result.stderr).not.toContain(f.key);
  expect(result.stdout + result.stderr).not.toContain(f.plaintext);
});

it.each(["\n", "0"])(
  "rejects a tagged ownership name with extra suffix %j before sealing",
  (suffix) => {
    const f = fixture(true);
    const file = path.join(f.directory, "ownership.json");
    const owner = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...owner, name: owner.name + suffix }));
    expect(f.run("seal").status).not.toBe(0);
    expect(fs.existsSync(f.sealed)).toBe(false);
    expect(fs.readFileSync(f.identity, "utf8")).toBe(f.plaintext);
  },
);

it("gives a consumer only its run-, attempt-, and lane-specific wrapping key", async () => {
  const { publicFixtureSessionKey } =
    await import("../../../tools/e2e/brev-public-fixture-ownership.mts");
  const f = fixture();
  const session = publicFixtureSessionKey("123", "1", "mcp-openclaw", f.key);
  expect(session).not.toBe(f.key);
  expect(publicFixtureSessionKey("123", "1", "mcp-openclaw", f.key)).toBe(session);
  expect(publicFixtureSessionKey("124", "1", "mcp-openclaw", f.key)).not.toBe(session);
  expect(publicFixtureSessionKey("123", "2", "mcp-openclaw", f.key)).not.toBe(session);
  expect(publicFixtureSessionKey("123", "1", "mcp-hermes", f.key)).not.toBe(session);
  expect(f.run("seal", session).status).toBe(0);
  expect(f.run("unseal", f.key).status).not.toBe(0);
  expect(fs.existsSync(f.identity)).toBe(false);
  expect(f.run("unseal", session).status).toBe(0);
  expect(fs.readFileSync(f.identity, "utf8")).toBe(f.plaintext);
});

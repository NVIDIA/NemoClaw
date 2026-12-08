// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

let fixture: string;
const helper = path.resolve(import.meta.dirname, "../../../scripts/lib/prepare-codex-acp-state.py");
beforeEach(() => {
  fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "acp-state-")));
});
afterEach(() => {
  fs.rmSync(fixture, { recursive: true, force: true });
});
function prepare(base: string) {
  return spawnSync(
    "python3",
    ["-c", "import runpy,sys; runpy.run_path(sys.argv[1])['prepare'](sys.argv[2])", helper, base],
    { encoding: "utf8" },
  );
}
it("creates private state and reuses the same user's configuration", () => {
  const base = path.join(fixture, "state");
  expect(prepare(base).status).toBe(0);
  const config = path.join(base, "codex", "config.toml");
  fs.writeFileSync(config, "model = 'test'\n");
  expect(prepare(base).status).toBe(0);
  expect(fs.readFileSync(config, "utf8")).toBe("model = 'test'\n");
  expect(fs.statSync(base).mode & 0o777).toBe(0o700);
});
it.each(["codex", "gitconfig"])("rejects a linked %s without changing its target", (entry) => {
  const base = path.join(fixture, "state");
  const outside = path.join(fixture, "outside");
  fs.mkdirSync(outside, { mode: 0o755 });
  fs.mkdirSync(base, { mode: 0o700 });
  fs.symlinkSync(outside, path.join(base, entry));
  expect(prepare(base).status).not.toBe(0);
  expect(fs.statSync(outside).mode & 0o777).toBe(0o755);
  expect(fs.readdirSync(outside)).toEqual([]);
});
it("rejects preexisting state writable by other users", () => {
  const base = path.join(fixture, "state");
  fs.mkdirSync(base);
  fs.chmodSync(base, 0o777);
  expect(prepare(base).status).not.toBe(0);
  expect(fs.statSync(base).mode & 0o777).toBe(0o777);
});

it("rejects a linked ACP home", () => {
  const outside = path.join(fixture, "outside");
  fs.mkdirSync(outside, { mode: 0o755 });
  const base = path.join(fixture, "state");
  fs.symlinkSync(outside, base);
  expect(prepare(base).status).not.toBe(0);
  expect(fs.readdirSync(outside)).toEqual([]);
});

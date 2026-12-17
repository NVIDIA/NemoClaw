// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { extractShellFunctionFromSource } from "../../helpers/shell-source";
const ROOT = path.resolve(import.meta.dirname, "../../..");
const START_SCRIPT = path.join(ROOT, "scripts/nemoclaw-start.sh");
const APPROVAL_POLICY_DIR = path.join(ROOT, "scripts/lib");
const JSON5_MODULE = path.join(ROOT, "nemoclaw/node_modules/json5");

// -------------------------------------------------------------------
// NC-2227-01: Legacy migration behavior
// -------------------------------------------------------------------
describe("NC-2227-01: legacy migration behavior", () => {
  const src = fs.readFileSync(START_SCRIPT, "utf-8");

  function migrationFunctions(source = src): string {
    return extractShellFunctionFromSource(source, "migrate_legacy_layout");
  }

  it.each(["scripts/nemoclaw-start.sh", "agents/hermes/start.sh"])(
    "%s isolates the migration interpreter from inherited Python configuration",
    (entrypoint) => {
      const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "migration-python-")));
      try {
        fs.mkdirSync(path.join(fixture, "config"));
        const marker = path.join(fixture, "imported");
        fs.writeFileSync(
          path.join(fixture, "sitecustomize.py"),
          "import os\nfrom pathlib import Path\nPath(os.environ['MIGRATION_IMPORT_MARKER']).touch()\n",
        );
        const result = spawnSync(
          "bash",
          [
            "-c",
            [
              "set -euo pipefail",
              migrationFunctions(fs.readFileSync(path.join(ROOT, entrypoint), "utf8")),
              'migrate_legacy_layout "$MIGRATION_CONFIG" "$MIGRATION_DATA"',
            ].join("\n"),
          ],
          {
            encoding: "utf8",
            timeout: 5000,
            env: {
              ...process.env,
              _SANDBOX_INIT: path.join(APPROVAL_POLICY_DIR, "sandbox-init.sh"),
              PYTHONPATH: fixture,
              MIGRATION_IMPORT_MARKER: marker,
              MIGRATION_CONFIG: path.join(fixture, "config"),
              MIGRATION_DATA: path.join(fixture, "absent-data"),
            },
          },
        );
        expect(result.status, result.stderr).toBe(0);
        expect(fs.existsSync(marker)).toBe(false);
      } finally {
        fs.rmSync(fixture, { recursive: true, force: true });
      }
    },
  );

  it.each(["absolute", "relative"])("rejects a dangling %s legacy bridge", (style) => {
    const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "migration-dangling-")));
    try {
      const config = path.join(fixture, "config");
      const data = path.join(fixture, "absent-data");
      fs.mkdirSync(config);
      fs.symlinkSync(
        style === "relative" ? "../absent-data/workspace" : path.join(data, "workspace"),
        path.join(config, "workspace"),
      );
      const result = spawnSync(
        "python3",
        ["-I", path.join(APPROVAL_POLICY_DIR, "migrate-legacy-layout.py"), config, data],
        { encoding: "utf8", timeout: 5000 },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("legacy link remains");
      expect(fs.lstatSync(path.join(config, "workspace")).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(path.join(config, ".migration-complete"))).toBe(false);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  function runMigration(
    configDir: string,
    dataDir: string,
    opts: {
      fakeRoot?: boolean;
      fakeSandboxOwner?: boolean;
      fakeRootConfigOwner?: boolean;
      missingSandboxGroup?: boolean;
      entrypoint?: "openclaw" | "hermes";
    } = {},
  ) {
    const script = path.join(path.dirname(configDir), `migration-${Date.now()}.sh`);
    // Exercise filesystem behavior as the fixture owner; actual root/sandbox
    // identity transitions are also checked in the Linux runtime fixture.
    const bootstrap = `
import os, pwd, runpy, sys, types
from unittest.mock import patch
uid, gid = os.geteuid(), os.getegid()
pwd.getpwnam = lambda name: types.SimpleNamespace(pw_uid=uid, pw_gid=gid)
os.geteuid = lambda: 0
fchown = os.fchown
os.fchown = lambda fd, user, group: fchown(fd, uid if user == 0 else user, group)
groups = [424242]
if ${opts.missingSandboxGroup ? "True" : "False"}:
    os.getgroups = lambda: groups[:]
    os.getegid = lambda: 424242
    os.setgroups = lambda requested: groups.__setitem__(slice(None), requested)
script = sys.argv.pop(1)
module = runpy.run_path(script)
publish = module["publish"]
def fixture_publish(*args, **kwargs):
    with patch("os.geteuid", return_value=uid):
        return publish(*args, **kwargs)
module["migrate"].__globals__["publish"] = fixture_publish
try:
    module["migrate"](sys.argv[1], sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else "openclaw")
except (OSError, ValueError) as error:
    sys.exit(f"cannot safely migrate: {error}")
if ${opts.missingSandboxGroup ? "True" : "False"}:
    assert groups == [424242, gid], groups
`;
    const prelude = [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      `_SANDBOX_INIT=${JSON.stringify(path.join(APPROVAL_POLICY_DIR, "sandbox-init.sh"))}`,
      `python3() { [ "$1" = -I ] && shift; command python3 -I -c ${"'" + bootstrap.replaceAll("'", "'\"'\"'") + "'"} "$@"; }`,
      migrationFunctions(
        opts.entrypoint === "hermes"
          ? fs.readFileSync(
              path.resolve(APPROVAL_POLICY_DIR, "../../agents/hermes/start.sh"),
              "utf8",
            )
          : src,
      ),
      `migrate_legacy_layout ${JSON.stringify(fs.realpathSync(path.dirname(configDir)) + "/" + path.basename(configDir))} ${JSON.stringify(fs.realpathSync(path.dirname(dataDir)) + "/" + path.basename(dataDir))} openclaw`,
    ];
    fs.writeFileSync(script, prelude.join("\n"), { mode: 0o700 });
    try {
      return spawnSync("bash", [script], { encoding: "utf-8", timeout: 5000 });
    } finally {
      fs.rmSync(script, { force: true });
    }
  }

  it.each([
    ["openclaw", "absolute", 0o770],
    ["openclaw", "relative", 0o770],
    ["hermes", "absolute", 0o770],
    ["hermes", "relative", 0o770],
    ["openclaw", "absolute", 0o2770],
    ["openclaw", "relative", 0o2770],
    ["hermes", "absolute", 0o3770],
    ["hermes", "relative", 0o3770],
  ] as const)(
    "%s migrates %s legacy links with parent mode %i and writes a read-only sentinel",
    (entrypoint, linkStyle, parentMode) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-migrate-"));
      const configDir = path.join(tmpDir, ".openclaw");
      const dataDir = path.join(tmpDir, ".openclaw-data");
      fs.mkdirSync(path.join(configDir, "workspace"), { recursive: true });
      fs.chmodSync(configDir, parentMode);
      fs.mkdirSync(path.join(dataDir, "workspace"), { recursive: true });
      fs.chmodSync(path.join(dataDir, "workspace"), 0o3770);
      const workspaceMode = fs.statSync(path.join(dataDir, "workspace")).mode & 0o7777;
      fs.writeFileSync(path.join(dataDir, "workspace", "note.txt"), "from legacy");
      fs.mkdirSync(path.join(dataDir, ".hidden"));
      fs.writeFileSync(path.join(dataDir, ".hidden", "secret.txt"), "secret");
      fs.rmSync(path.join(configDir, "workspace"), {
        recursive: true,
        force: true,
      });
      fs.symlinkSync(
        linkStyle === "relative" ? "../.openclaw-data/workspace" : path.join(dataDir, "workspace"),
        path.join(configDir, "workspace"),
      );

      try {
        const result = runMigration(configDir, dataDir, { fakeRoot: true, entrypoint });
        expect(result.status, result.stderr).toBe(0);
        expect(fs.existsSync(dataDir)).toBe(false);
        expect(fs.statSync(path.join(configDir, "workspace")).mode & 0o7777).toBe(workspaceMode);
        expect(fs.lstatSync(path.join(configDir, "workspace")).isSymbolicLink()).toBe(false);
        expect(fs.readFileSync(path.join(configDir, "workspace", "note.txt"), "utf-8")).toBe(
          "from legacy",
        );
        expect(fs.readFileSync(path.join(configDir, ".hidden", "secret.txt"), "utf-8")).toBe(
          "secret",
        );
        const sentinel = path.join(configDir, ".migration-complete");
        expect(fs.existsSync(sentinel)).toBe(true);
        expect((fs.statSync(sentinel).mode & 0o777).toString(8)).toBe("444");
      } finally {
        spawnSync(
          "bash",
          ["-lc", 'chmod -R u+rwx "$1" 2>/dev/null || true; rm -rf "$1"', "bash", tmpDir],
          {
            encoding: "utf-8",
            timeout: 5000,
          },
        );
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          /* best-effort cleanup on WSL/overlayfs can fail on chmod-preserved fixtures */
        }
      }
    },
  );

  it.each(["openclaw", "hermes"] as const)(
    "%s refuses nested destination links without changing outside state",
    (entrypoint) => {
      const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "migration-links-")));
      try {
        const configDir = path.join(tmpDir, "config");
        const dataDir = path.join(tmpDir, "data");
        const outside = path.join(tmpDir, "outside");
        fs.mkdirSync(path.join(configDir, "workspace"), { recursive: true });
        fs.mkdirSync(path.join(dataDir, "workspace", "nested"), { recursive: true });
        fs.mkdirSync(path.join(dataDir, "bridge"));
        fs.symlinkSync(path.join(dataDir, "bridge"), path.join(configDir, "bridge"));
        fs.mkdirSync(outside);
        fs.writeFileSync(path.join(outside, "note"), "unchanged");
        fs.writeFileSync(path.join(dataDir, "workspace", "nested", "note"), "legacy");
        fs.symlinkSync(outside, path.join(configDir, "workspace", "nested"));
        const result = runMigration(configDir, dataDir, { entrypoint });
        expect(result.status).toBe(1);
        expect(fs.readFileSync(path.join(outside, "note"), "utf8")).toBe("unchanged");
        expect(fs.existsSync(dataDir)).toBe(true);
        expect(fs.existsSync(path.join(configDir, ".migration-complete"))).toBe(false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it("preserves a nested migration marker as workspace data", () => {
    const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "migration-marker-")));
    try {
      const config = path.join(fixture, "config");
      const data = path.join(fixture, "data");
      fs.mkdirSync(config);
      fs.mkdirSync(path.join(data, "workspace"), { recursive: true });
      fs.symlinkSync(path.join(data, "workspace"), path.join(config, "workspace"));
      fs.writeFileSync(path.join(data, "workspace", ".migration-complete"), "workspace data");
      const result = runMigration(config, data);
      expect(result.status, result.stderr).toBe(0);
      expect(fs.readFileSync(path.join(config, "workspace", ".migration-complete"), "utf8")).toBe(
        "workspace data",
      );
      expect(fs.existsSync(data)).toBe(false);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it.each(["openclaw", "hermes"] as const)(
    "%s completes migration when a directory blocks the completion marker",
    (entrypoint) => {
      const fixture = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), "migration-sentinel-")),
      );
      try {
        const config = path.join(fixture, "config");
        const data = path.join(fixture, "data");
        fs.mkdirSync(path.join(config, ".migration-complete"), { recursive: true });
        fs.writeFileSync(path.join(config, ".migration-complete", "keep"), "unchanged");
        fs.mkdirSync(path.join(data, "workspace"), { recursive: true });
        fs.writeFileSync(path.join(data, "workspace", "note"), "legacy");
        fs.symlinkSync(path.join(data, "workspace"), path.join(config, "workspace"));
        const result = runMigration(config, data, { entrypoint });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toContain(
          "legacy state migrated; completion marker could not be written",
        );
        expect(fs.existsSync(data)).toBe(false);
        expect(fs.readFileSync(path.join(config, "workspace", "note"), "utf8")).toBe("legacy");
        expect(fs.readFileSync(path.join(config, ".migration-complete", "keep"), "utf8")).toBe(
          "unchanged",
        );
        const restart = spawnSync(
          "python3",
          [
            "-I",
            path.join(APPROVAL_POLICY_DIR, "migrate-legacy-layout.py"),
            config,
            data,
            entrypoint,
          ],
          { encoding: "utf8", timeout: 5000 },
        );
        expect(restart.status, restart.stderr).toBe(0);
      } finally {
        fs.rmSync(fixture, { recursive: true, force: true });
      }
    },
  );

  it("rejects non-root startup after interrupted copying and preserves both data trees", () => {
    const fixture = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "migration-interrupted-")),
    );
    try {
      const result = spawnSync(
        "python3",
        [
          "-I",
          "-c",
          `
import os, pathlib, runpy, sys
from unittest.mock import patch
module = runpy.run_path(sys.argv[1])
root = pathlib.Path(sys.argv[2])
source, target = root / "data", root / "config"
(source / "workspace").mkdir(parents=True)
(source / "workspace" / "note").write_text("legacy")
target.mkdir()
a = os.open(source, os.O_RDONLY | os.O_DIRECTORY)
b = os.open(target, os.O_RDONLY | os.O_DIRECTORY)
original = module["publish"]
def interrupt_copy(*args, **kwargs):
    original(*args, **kwargs)
    raise InterruptedError("copy interrupted")
module["merge"].__globals__["publish"] = interrupt_copy
try:
    try:
        module["merge"](a, b, (os.geteuid(), os.getegid()), str(source), str(target), [], "openclaw")
    except InterruptedError:
        pass
    else:
        raise AssertionError("missing interruption")
    assert (target / "workspace").stat().st_mode & 0o777 == 0o700
    # Exercise admission independently of the test runner's host UID.
    with patch("os.geteuid", return_value=12345):
        try:
            module["migrate"](str(target), str(source))
        except ValueError as error:
            assert "root entrypoint before non-root startup" in str(error), str(error)
        else:
            raise AssertionError("non-root retry was accepted")
    assert (source / "workspace" / "note").read_text() == "legacy"
    assert (target / "workspace" / "note").read_text() == "legacy"
    assert not (target / ".migration-complete").exists()
finally:
    os.close(a)
    os.close(b)
`,
          path.join(APPROVAL_POLICY_DIR, "migrate-legacy-layout.py"),
          fixture,
        ],
        {
          encoding: "utf8",
          timeout: 5000,
        },
      );
      expect(result.status, result.stderr).toBe(0);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  function runtimeFixture() {
    const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "migration-runtime-")));
    const config = path.join(fixture, "config");
    const data = path.join(fixture, "data");
    const runtime = path.join(config, "runtime");
    fs.mkdirSync(runtime, { recursive: true });
    fs.mkdirSync(path.join(data, "workspace"), { recursive: true });
    fs.symlinkSync(path.join(data, "workspace"), path.join(config, "workspace"));
    fs.symlinkSync("runtime/state.db", path.join(config, "state.db"));
    fs.writeFileSync(path.join(data, "state.db"), "legacy database");
    const outside = path.join(fixture, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "state.db"), "outside unchanged");
    return { fixture, config, data, runtime, outside };
  }

  it.each([
    { name: "absent", prepare: (_runtime: string) => {} },
    {
      name: "identical",
      prepare: (runtime: string) =>
        fs.writeFileSync(path.join(runtime, "state.db"), "legacy database"),
    },
  ])("preserves Hermes runtime links with $name native data", ({ prepare }) => {
    const { fixture, config, data, runtime } = runtimeFixture();
    try {
      prepare(runtime);
      const result = runMigration(config, data, { entrypoint: "hermes" });
      expect(result.status, result.stderr).toBe(0);
      expect(fs.readlinkSync(path.join(config, "state.db"))).toBe("runtime/state.db");
      expect(fs.readFileSync(path.join(runtime, "state.db"), "utf8")).toBe("legacy database");
      expect(fs.statSync(path.join(runtime, "state.db")).mode & 0o777).toBe(0o660);
      expect(fs.existsSync(data)).toBe(false);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: "conflicting native data",
      expected: "native database",
      prepare: (runtime: string, _outside: string) =>
        fs.writeFileSync(path.join(runtime, "state.db"), "native database"),
    },
    {
      name: "linked runtime directory",
      expected: "outside unchanged",
      prepare: (runtime: string, outside: string) => {
        fs.rmdirSync(runtime);
        fs.symlinkSync(outside, runtime);
      },
    },
    {
      name: "linked database",
      expected: "outside unchanged",
      prepare: (runtime: string, outside: string) =>
        fs.symlinkSync(path.join(outside, "state.db"), path.join(runtime, "state.db")),
    },
  ])("retains both database sources when Hermes has $name", ({ prepare, expected }) => {
    const { fixture, config, data, runtime, outside } = runtimeFixture();
    try {
      prepare(runtime, outside);
      const result = runMigration(config, data, { entrypoint: "hermes" });
      expect(result.status, result.stderr).toBe(1);
      expect(fs.readlinkSync(path.join(config, "state.db"))).toBe("runtime/state.db");
      expect(fs.readFileSync(path.join(outside, "state.db"), "utf8")).toBe("outside unchanged");
      expect(fs.readFileSync(path.join(data, "state.db"), "utf8")).toBe("legacy database");
      expect(fs.readFileSync(path.join(runtime, "state.db"), "utf8")).toBe(expected);
      expect(fs.existsSync(path.join(config, ".migration-complete"))).toBe(false);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("acquires missing shared-group access for the root migration helper", () => {
    const { fixture, config, data, runtime } = runtimeFixture();
    try {
      const result = runMigration(config, data, {
        entrypoint: "hermes",
        missingSandboxGroup: true,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(fs.readFileSync(path.join(runtime, "state.db"), "utf8")).toBe("legacy database");
      expect(fs.existsSync(data)).toBe(false);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it.each([0o770, 0o2770, 0o3770])(
    "retains group access when directory ownership handoff is interrupted [%s]",
    (mode) => {
      const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "migration-handoff-")));
      try {
        const result = spawnSync(
          "python3",
          [
            "-I",
            "-c",
            `
import os, pathlib, runpy, stat, sys
root = pathlib.Path(sys.argv[2])
mode = int(sys.argv[3])
source, target = root / "source", root / "target"
source.mkdir()
target.mkdir()
(source / "workspace").mkdir()
(source / "workspace").chmod(mode)
source_mode = stat.S_IMODE((source / "workspace").stat().st_mode)
(target / "workspace").mkdir(mode=0o700)
finish = runpy.run_path(sys.argv[1])["finish_directories"]
original_chown = os.fchown
def interrupted_chown(fd, uid, gid):
    original_chown(fd, uid, gid)
    assert stat.S_IMODE(os.fstat(fd).st_mode) & 0o777 == mode & 0o777
    raise InterruptedError("handoff interrupted")
a = os.open(source, os.O_RDONLY | os.O_DIRECTORY)
b = os.open(target, os.O_RDONLY | os.O_DIRECTORY)
try:
    os.fchown = interrupted_chown
    try:
        finish(a, b, (os.geteuid(), os.getegid()))
    except InterruptedError:
        pass
    else:
        raise AssertionError("missing interruption")
    os.fchown = original_chown
    finish(a, b, (os.geteuid(), os.getegid()))
    assert stat.S_IMODE((target / "workspace").stat().st_mode) == source_mode
finally:
    os.fchown = original_chown
    os.close(a)
    os.close(b)
`,
            path.join(APPROVAL_POLICY_DIR, "migrate-legacy-layout.py"),
            fixture,
            String(mode),
          ],
          { encoding: "utf8", timeout: 5000 },
        );
        expect(result.status, result.stderr).toBe(0);
      } finally {
        fs.rmSync(fixture, { recursive: true, force: true });
      }
    },
  );

  it("removes an unpublished payload after a partial copy and permits retry", () => {
    const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "migration-copy-")));
    try {
      const result = spawnSync(
        "python3",
        [
          "-I",
          "-c",
          `
import errno, io, os, runpy, sys
publish = runpy.run_path(sys.argv[1])["publish"]
class FailedCopy:
    count = 0
    def read(self, size):
        self.count += 1
        if self.count == 1:
            return b"x" * size
        raise OSError(errno.ENOSPC, "fixture full")
parent = os.open(sys.argv[2], os.O_RDONLY | os.O_DIRECTORY)
try:
    try:
        publish(parent, "result", FailedCopy(), 0o600)
    except OSError as error:
        assert error.errno == errno.ENOSPC
    else:
        raise AssertionError("copy unexpectedly succeeded")
    assert os.listdir(parent) == []
    publish(parent, "result", io.BytesIO(b"complete"), 0o600)
    assert os.listdir(parent) == ["result"]
finally:
    os.close(parent)
`,
          path.join(APPROVAL_POLICY_DIR, "migrate-legacy-layout.py"),
          fixture,
        ],
        { encoding: "utf8", timeout: 5000 },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(fs.readFileSync(path.join(fixture, "result"), "utf8")).toBe("complete");
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("refuses symlink and sandbox-owned untrusted migration inputs", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-migrate-guards-"));
    try {
      const configDir = path.join(tmpDir, "config");
      const dataDir = path.join(tmpDir, "data");
      fs.mkdirSync(configDir);
      fs.mkdirSync(dataDir);

      fs.symlinkSync(configDir, path.join(tmpDir, "config-link"));
      expect(
        runMigration(path.join(tmpDir, "config-link"), dataDir, {
          fakeRoot: true,
        }).status,
      ).toBe(1);

      fs.writeFileSync(path.join(dataDir, "evil"), "payload");
      fs.writeFileSync(path.join(tmpDir, "outside"), "unchanged");
      fs.mkdirSync(path.join(dataDir, "bridge"));
      fs.symlinkSync(path.join(dataDir, "bridge"), path.join(configDir, "bridge"));
      fs.symlinkSync(path.join(tmpDir, "outside"), path.join(dataDir, "linked-entry"));
      const linkedEntry = runMigration(configDir, dataDir, { fakeRoot: true });
      expect(linkedEntry.status).toBe(1);
      expect(linkedEntry.stderr).toContain(
        "legacy state must contain only directories and single-link regular files",
      );
      expect(fs.lstatSync(path.join(dataDir, "linked-entry")).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(tmpDir, "outside"), "utf8")).toBe("unchanged");
      fs.rmSync(path.join(configDir, "bridge"), { recursive: true, force: true });

      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.mkdirSync(dataDir);
      const sandboxOwned = runMigration(configDir, dataDir, {
        fakeRoot: true,
        fakeSandboxOwner: true,
      });
      expect(sandboxOwned.status).toBe(1);
      expect(sandboxOwned.stderr).toContain("no migration bridge");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.each(["workspace-existing", "workspace-main", "workspace-alpha", "workspace-beta"])(
    "provisions only canonical workspace paths from OpenClaw config [%s]",
    (name) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-workspaces-"));
      const configDir = path.join(tmpDir, ".openclaw");
      const script = path.join(tmpDir, "provision.sh");
      fs.mkdirSync(configDir, { recursive: true });
      fs.mkdirSync(path.join(configDir, "workspace-existing"));
      fs.symlinkSync(tmpDir, path.join(configDir, "workspace-linked"));
      fs.writeFileSync(
        path.join(configDir, "openclaw.json"),
        `// Native OpenClaw JSON5\n${JSON.stringify({
          agents: {
            defaults: { workspace: "main" },
            entries: {
              alpha: { workspace: path.join(configDir, "workspace-alpha") },
              beta: { workspace: "workspace-beta" },
              invalid: { workspace: "../escape" },
            },
          },
        })}`,
      );
      const body = [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        extractShellFunctionFromSource(src, "chown_tree_no_symlink_follow"),
        extractShellFunctionFromSource(src, "provision_agent_workspaces")
          .replaceAll("/sandbox/.openclaw", configDir)
          .replaceAll("/usr/local/lib/node_modules/openclaw/node_modules/json5", JSON5_MODULE),
        "provision_agent_workspaces",
      ].join("\n");
      fs.writeFileSync(script, body, { mode: 0o700 });
      try {
        const result = spawnSync("bash", [script], {
          encoding: "utf-8",
          timeout: 5000,
        });
        expect(result.status).toBe(0);

        expect(fs.statSync(path.join(configDir, name)).isDirectory()).toBe(true);

        expect(fs.existsSync(path.resolve(configDir, "../escape"))).toBe(false);
        expect(result.stderr).toContain("refusing symlinked workspace dir");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    15_000,
  );
});

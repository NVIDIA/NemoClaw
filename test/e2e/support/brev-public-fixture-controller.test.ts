// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { publicFixtureName } from "../../../tools/e2e/brev-public-fixture-ownership.mts";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, it } from "vitest";

import { REPO_ROOT } from "../fixtures/paths.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function fixture(name = "nc-e2e-public-controller-test", stateName = "state") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nc-brev-controller-"));
  roots.push(root);
  const bin = path.join(root, "brev");
  const inventory = path.join(root, "inventory.json");
  const calls = path.join(root, "calls.jsonl");
  const state = path.join(root, stateName);
  fs.writeFileSync(inventory, "[]");
  // Advance blocking backoffs without sleeping; keep the real operation deadline.
  const clock = path.join(root, "clock.cjs");
  fs.writeFileSync(
    clock,
    `const fs = require("node:fs");
const path = require("node:path");
const portMarker = path.join(process.env.NC_CONTROLLER_FIXTURE_ROOT, "port-rejected");
const visibilityFile = path.join(process.env.NC_CONTROLLER_FIXTURE_ROOT, "visibility-reads");
let elapsed = 0;
let reads = 0;
const now = Date.now;
Date.now = () => now() +
  (process.env.FIRST_PORT_BUDGET && fs.existsSync(portMarker) ? 356000 :
   process.env.FINAL_PORT_BUDGET && fs.existsSync(portMarker) && Number(fs.readFileSync(portMarker)) >= 4 ? 330000 : elapsed) +
  (process.env.SHORT_COMMAND_BUDGET && reads++ > 0 ? 359500 : 0) +
  (process.env.REVEAL_AFTER_EMPTY && fs.existsSync(visibilityFile) ? Number(process.env.ABSENCE_READ_ELAPSED ?? 121000) : 0);
Atomics.wait = (_array, _index, _value, ms) => { elapsed += ms; return 'timed-out'; };
const schedule = setTimeout;
global.setTimeout = (callback, ms, ...args) => {
  elapsed += process.env.RECOVERY_DEADLINE_ON_WAIT ? 180000 : ms;
  return schedule(callback, 0, ...args);
};`,
  );
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.FIXTURE_RECOVERY_KEY) { process.stderr.write('OWNERSHIP_KEY_LEAK'); process.exit(98); }
const rows = JSON.parse(fs.readFileSync(${JSON.stringify(inventory)}, 'utf8'));
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
const portFile = ${JSON.stringify(path.join(root, "ports.json"))};
const portRejected = ${JSON.stringify(path.join(root, "port-rejected"))};
const portRows = fs.existsSync(portFile) ? JSON.parse(fs.readFileSync(portFile, 'utf8')) : [];
const rateFile = ${JSON.stringify(path.join(root, "rate-rejected"))};
const rejections = fs.existsSync(rateFile) ? Number(fs.readFileSync(rateFile, 'utf8')) : 0;
if (args[0] === 'ls' && process.env.RATE_LIMIT_READ && (rejections < Number(process.env.RATE_LIMIT_READ) || process.env.RATE_LIMIT_READ === 'always')) {
  fs.writeFileSync(rateFile, String(rejections + 1));
  process.stderr.write('Too many requests. Please wait a few seconds and try again.\\n');
  process.exit(1);
}
if (args[0] === 'ls' && process.env.HANG_READ) { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); return; }
const visibilityFile = ${JSON.stringify(path.join(root, "visibility-reads"))};
const visibilityReads = fs.existsSync(visibilityFile) ? Number(fs.readFileSync(visibilityFile, 'utf8')) : 0;
if (args[0] === 'ls' && process.env.DELAY_RECOVERY_VISIBILITY && visibilityReads < Number(process.env.DELAY_RECOVERY_VISIBILITY)) {
  fs.writeFileSync(visibilityFile, String(visibilityReads + 1)); console.log(JSON.stringify({workspaces:[]})); return;
}
if (args[0] === 'ls') {
  fs.writeFileSync(visibilityFile, String(visibilityReads + 1));
  if (process.env.REVEAL_AFTER_EMPTY && visibilityReads === 0) {
    fs.writeFileSync(${JSON.stringify(inventory)}, JSON.stringify([{name:process.env.REVEAL_NAME,id:'ownedvm',shell_status:'READY'}]));
    console.log(JSON.stringify({workspaces:[]})); return;
  }
  if (process.env.INVENTORY_GAP_READ === String(visibilityReads)) { console.log(JSON.stringify({workspaces:[]})); return; }
  const visible = rows.filter(item => item.name !== process.env.DELAY_CURRENT_NAME || visibilityReads >= Number(process.env.DELAY_CURRENT_READS));
    if (process.env.PROVISIONING_PORT_READ && visibilityReads < 3) visible.forEach(item => item.shell_status = 'PROVISIONING');
    if (process.env.REPORTED_SHELL_STATUS) visible.forEach(item => item.shell_status = process.env.REPORTED_SHELL_STATUS);
  console.log(process.env.MALFORMED_INVENTORY ? 'PRIVATE_RESPONSE_CREDENTIAL' : JSON.stringify({workspaces: process.env.NULL_EMPTY_INVENTORY && visible.length === 0 ? null : visible}));
}
else if (args[0] === 'create') {
  const script = fs.readFileSync(args[args.indexOf('--startup-script') + 1].slice(1), 'utf8');
  fs.writeFileSync(${JSON.stringify(path.join(root, "guest-startup"))}, script);
  fs.writeFileSync(${JSON.stringify(inventory)}, JSON.stringify([{name: args[1], id: 'ownedvm', shell_status: 'READY'}]));
  if (process.env.FAIL_AFTER_CREATE) process.exit(1);
} else if (args[0] === 'exec') console.log('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeHostKey fixture');
else if (args[0] === 'ports' && args[1] === 'ls' && process.env.PROVISIONING_PORT_READ && visibilityReads < 3) { process.stderr.write('no Brev-managed network configuration is available'); process.exit(1); }
else if (args[0] === 'ports' && args[1] === 'ls') console.log(JSON.stringify([{destination_port:22, endpoint:'global.prd.ga.run.brev.nvidia.com:27081'}, ...portRows]));
else if (args[0] === 'ports' && args[1] === 'open') {
  const mapping = {destination_port:Number(args[3]), endpoint:'https://' + args[3] + '-ownedvm.gobrev.dev', allow_public_unauthenticated:true};
  const attempt = fs.existsSync(portRejected) ? Number(fs.readFileSync(portRejected, 'utf8')) + 1 : 1;
  const reject = process.env.RATE_LIMIT_PORT_OPEN === 'fourth' ? attempt <= 4 : process.env.RATE_LIMIT_PORT_OPEN && !fs.existsSync(portRejected);
  if (!reject || process.env.RATE_LIMIT_PORT_OPEN === 'after' || (process.env.RATE_LIMIT_PORT_OPEN === 'fourth' && attempt === 4)) fs.writeFileSync(portFile, JSON.stringify([...portRows, mapping]));
  if (reject) { fs.writeFileSync(portRejected, String(attempt)); process.stderr.write('Too many requests. Please wait a few seconds and try again.\\n'); process.exit(1); }
  console.log(JSON.stringify(mapping));
}
else if (args[0] === 'delete' && process.env.REJECT_DELETE && !fs.existsSync(${JSON.stringify(path.join(root, "delete-rejected"))})) {
  fs.writeFileSync(${JSON.stringify(path.join(root, "delete-rejected"))}, 'rejected');
  process.stderr.write('Too many requests. Please wait a few seconds and try again.\\n'); process.exit(1);
}
else if (args[0] === 'delete' && args[1] === process.env.STALLED_DELETE_ID) { process.stderr.write('deletion failed'); process.exit(1); }
else if (args[0] === 'delete' && process.env.REPLACE_ON_DELETE) fs.writeFileSync(${JSON.stringify(inventory)}, JSON.stringify([{name: rows[0].name, id:'replacement', shell_status:'READY'}]));
else if (args[0] === 'delete') fs.writeFileSync(${JSON.stringify(inventory)}, JSON.stringify(rows.filter(x => x.id !== args[1])));
else process.exit(99);
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(root, "ssh"),
    `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(['ssh', ...process.argv.slice(2)]) + '\\n');
process.exit(process.env.SSH_PROBE_EXIT ? Number(process.env.SSH_PROBE_EXIT) : process.env.ALLOW_SSH_COMMAND ? 0 : 1);
`,
    { mode: 0o755 },
  );
  const run = (operation: string, extra: Record<string, string> = {}) =>
    spawnSync(
      process.execPath,
      [
        "--require",
        clock,
        path.join(REPO_ROOT, "tools/e2e/brev-public-fixture.mts"),
        operation,
        name,
        state,
        "3",
      ],
      {
        encoding: "utf8",
        timeout: 15_000,
        env: {
          ...process.env,
          PATH: `${root}${path.delimiter}${process.env.PATH}`,
          BREV_BIN: bin,
          NC_CONTROLLER_FIXTURE_ROOT: root,
          BREV_API_KEY: "HOST_ONLY_API_SECRET",
          ...extra,
        },
      },
    );
  return { root, inventory, calls, state, name, run };
}

it("allocates distinct owned endpoints and removes only the owned VM and private key", () => {
  const f = fixture(undefined, "fixture state");
  expect(f.run("prepare").status).toBe(0);
  const config = JSON.parse(fs.readFileSync(path.join(f.state, "config.json"), "utf8"));
  expect(config.endpoints.map((endpoint: { origin: string }) => endpoint.origin)).toEqual([
    "https://43200-ownedvm.gobrev.dev",
    "https://43201-ownedvm.gobrev.dev",
    "https://43202-ownedvm.gobrev.dev",
  ]);
  expect(fs.readFileSync(path.join(f.root, "guest-startup"), "utf8")).not.toContain(
    "HOST_ONLY_API_SECRET",
  );
  expect(JSON.stringify(config)).not.toContain("HOST_ONLY_API_SECRET");
  expect(fs.existsSync(path.join(f.state, "host-identity"))).toBe(false);
  expect(fs.existsSync(path.join(f.state, "startup.sh"))).toBe(false);
  const hostPublicKey = fs.readFileSync(path.join(f.state, "host-identity.pub"), "utf8").trim();
  expect(fs.readFileSync(config.knownHostsFile, "utf8")).toContain(hostPublicKey);
  expect(fs.readFileSync(path.join(f.root, "guest-startup"), "utf8")).toContain(
    Buffer.from(hostPublicKey + "\n").toString("base64"),
  );
  expect(f.run("cleanup").status).toBe(0);
  expect(fs.existsSync(config.identityFile)).toBe(false);
  expect(JSON.parse(fs.readFileSync(path.join(f.state, "cleanup.json"), "utf8"))).toEqual({
    name: f.name,
    id: "ownedvm",
    absent: true,
  });
  expect(f.run("cleanup").status).toBe(0);
  const calls = fs
    .readFileSync(f.calls, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  expect(calls.filter((args) => args[0] === "create")).toHaveLength(1);
  expect(calls.find((args) => args[0] === "ssh")).toContain(
    `UserKnownHostsFile="${f.state}/known_hosts"`,
  );
  expect(calls.findIndex((args) => args[0] === "ports" && args[1] === "open")).toBeLessThan(
    calls.findIndex((args) => args[0] === "ssh"),
  );
  expect(calls.filter((args) => args[0] === "delete")).toEqual([["delete", "ownedvm"]]);
});

it("refuses a pre-existing VM before requesting creation or deletion", () => {
  const f = fixture();
  fs.writeFileSync(
    f.inventory,
    JSON.stringify([{ name: f.name, id: "someone-else", shell_status: "READY" }]),
  );
  expect(f.run("prepare").status).not.toBe(0);
  expect(fs.existsSync(path.join(f.state, "ownership.json"))).toBe(false);
  expect(f.run("cleanup").status).not.toBe(0);
  expect(JSON.parse(fs.readFileSync(f.inventory, "utf8"))[0].id).toBe("someone-else");
});

it("refuses cleanup when the named VM identity changes", () => {
  const f = fixture();
  expect(f.run("prepare").status).toBe(0);
  fs.writeFileSync(
    f.inventory,
    JSON.stringify([{ name: f.name, id: "replacement", shell_status: "READY" }]),
  );
  expect(f.run("cleanup").status).not.toBe(0);
  expect(JSON.parse(fs.readFileSync(f.inventory, "utf8"))[0].id).toBe("replacement");
});

it("reconciles an accepted creation after its command reports failure", () => {
  const f = fixture();
  expect(f.run("prepare", { FAIL_AFTER_CREATE: "1" }).status).not.toBe(0);
  expect(f.run("cleanup").status).toBe(0);
  expect(JSON.parse(fs.readFileSync(path.join(f.state, "cleanup.json"), "utf8"))).toEqual({
    name: f.name,
    id: "ownedvm",
    absent: true,
  });
});

it("rejects malformed inventory without exposing the response body", () => {
  const f = fixture();
  const result = f.run("prepare", { MALFORMED_INVENTORY: "1" });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("invalid public fixture control response");
  expect(result.stderr + result.stdout).not.toContain("PRIVATE_RESPONSE_CREDENTIAL");
  expect(fs.existsSync(path.join(f.state, "ownership.json"))).toBe(false);
});

it("recovers repeated explicit rate-limited inventory reads without repeating creation", () => {
  const f = fixture();
  expect(f.run("prepare", { RATE_LIMIT_READ: "3" }).status).toBe(0);
  const calls = fs
    .readFileSync(f.calls, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  expect(calls.filter((args) => args[0] === "create")).toHaveLength(1);
  expect(f.run("cleanup").status).toBe(0);
}, 20_000);

it("stops after bounded retries when inventory reads remain rate-limited", () => {
  const f = fixture();
  const result = f.run("prepare", { RATE_LIMIT_READ: "always" });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("rateLimited=true");
  const calls = fs
    .readFileSync(f.calls, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  expect(calls).toEqual([
    ["ls", "--json"],
    ["ls", "--json"],
    ["ls", "--json"],
    ["ls", "--json"],
  ]);
  expect(fs.existsSync(path.join(f.state, "ownership.json"))).toBe(false);
}, 20_000);

it("reconciles identity before retrying an explicitly rate-rejected deletion", () => {
  const f = fixture();
  expect(f.run("prepare").status).toBe(0);
  expect(f.run("cleanup", { REJECT_DELETE: "1" }).status).toBe(0);
  const calls = fs
    .readFileSync(f.calls, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  const deletions = calls.flatMap((args, index) => (args[0] === "delete" ? [index] : []));
  expect(deletions).toHaveLength(2);
  expect(calls.slice(deletions[0] + 1, deletions[1])).toContainEqual(["ls", "--json"]);
  expect(JSON.parse(fs.readFileSync(path.join(f.state, "cleanup.json"), "utf8")).absent).toBe(true);
});

it("refuses a host that accepts commands instead of enforcing the forwarding-only user", () => {
  const f = fixture();
  expect(f.run("prepare", { ALLOW_SSH_COMMAND: "1" }).status).not.toBe(0);
  expect(fs.existsSync(path.join(f.state, "config.json"))).toBe(false);
  expect(fs.existsSync(path.join(f.state, "host-identity"))).toBe(false);
  expect(fs.existsSync(path.join(f.state, "startup.sh"))).toBe(false);
  expect(f.run("cleanup").status).toBe(0);
});

it.each([
  ["a host that accepts the probe command", { ALLOW_SSH_COMMAND: "1" }, "accepted-command"],
  ["an unreachable SSH endpoint", { SSH_PROBE_EXIT: "255" }, "exit-255"],
])(
  "classifies a readiness timeout for %s without exposing output (#15276)",
  (_label, env, probe) => {
    const f = fixture();
    const result = f.run("prepare", env);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(
      /restricted public fixture host did not become ready \(polls=\d+, vm_seen=\d+s, shell=READY, shell_ready=\d+s, endpoints_opened=\d+s, ssh_endpoint=\d+s, probes=[1-9]\d*, last_probe=/u,
    );
    expect(result.stderr).toContain(`last_probe=${probe})`);
    const output = result.stdout + result.stderr;
    expect(output).not.toContain("HOST_ONLY_API_SECRET");
    expect(output).not.toContain(f.name);
    expect(output).not.toContain("ownedvm");
    expect(output).not.toContain("brev.nvidia.com");
    expect(output).not.toContain("FakeHostKey");
    expect(f.run("cleanup").status).toBe(0);
  },
);

it.each([
  ["PROVISIONING", "PROVISIONING"],
  ["a status outside the allowlist", "sk-private-token-123"],
])(
  "reports a VM that never reaches READY as %s without echoing its status (#15276)",
  (_label, status) => {
    const f = fixture();
    const result = f.run("prepare", { REPORTED_SHELL_STATUS: status });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(
      /did not become ready \(polls=\d+, vm_seen=\d+s, shell=(PROVISIONING|other), shell_ready=never, endpoints_opened=\d+s, ssh_endpoint=never, probes=0, last_probe=none\)/u,
    );
    expect(result.stdout + result.stderr).not.toContain("sk-private-token-123");
    expect(f.run("cleanup").status).toBe(0);
  },
);

it.each(["before", "after"])(
  "reconciles a port rate rejection %s acceptance before repeating a write",
  (acceptance) => {
    const f = fixture();
    expect(f.run("prepare", { RATE_LIMIT_PORT_OPEN: acceptance }).status).toBe(0);
    const calls = fs
      .readFileSync(f.calls, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    const firstPortWrites = calls.filter(
      (args) => args[0] === "ports" && args[1] === "open" && args[3] === "43200",
    );
    expect(firstPortWrites).toHaveLength(acceptance === "after" ? 1 : 2);
    const start = calls.findIndex((args) => args[0] === "ports" && args[1] === "open");
    expect(calls[start + 1]).toEqual(["ports", "ls", "ownedvm", "--json"]);
    expect(f.run("cleanup").status).toBe(0);
  },
);

it("fails cleanup when its ownership record disappears", () => {
  const f = fixture();
  expect(f.run("prepare").status).toBe(0);
  fs.unlinkSync(path.join(f.state, "ownership.json"));
  expect(f.run("cleanup").status).not.toBe(0);
  expect(JSON.parse(fs.readFileSync(f.inventory, "utf8"))[0].id).toBe("ownedvm");
});
it("verifies absence without deletion when trusted preparation never requested creation", () => {
  const f = fixture();
  fs.mkdirSync(f.state);
  fs.writeFileSync(
    path.join(f.state, "ownership.json"),
    JSON.stringify({ name: f.name, requested: false }),
  );
  expect(f.run("cleanup").status).toBe(0);
  expect(JSON.parse(fs.readFileSync(path.join(f.state, "cleanup.json"), "utf8"))).toEqual({
    name: f.name,
    requested: false,
    absent: true,
  });
});
it("prepares a fixture after its trusted intent was recorded", () => {
  const f = fixture();
  fs.mkdirSync(f.state);
  fs.writeFileSync(
    path.join(f.state, "ownership.json"),
    JSON.stringify({ name: f.name, requested: false }),
  );
  expect(f.run("prepare").status).toBe(0);
  expect(f.run("cleanup").status).toBe(0);
});
it("preserves a replacement that appears between inventory and deletion", () => {
  const f = fixture();
  expect(f.run("prepare").status).toBe(0);
  expect(f.run("cleanup", { REPLACE_ON_DELETE: "1" }).status).not.toBe(0);
  expect(JSON.parse(fs.readFileSync(f.inventory, "utf8"))[0].id).toBe("replacement");
  const calls = fs
    .readFileSync(f.calls, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(calls.filter((args) => args[0] === "delete")).toEqual([["delete", "ownedvm"]]);
});
it("kills an inventory child that ignores SIGTERM within the operation budget", () => {
  const f = fixture();
  const result = f.run("prepare", { SHORT_COMMAND_BUDGET: "1", HANG_READ: "1" });
  expect(result.error).toBeUndefined();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("timeout=true");
  expect(fs.existsSync(path.join(f.state, "ownership.json"))).toBe(false);
});

it("reconciles a port accepted on the final rate-rejected write", () => {
  const f = fixture();
  expect(f.run("prepare", { RATE_LIMIT_PORT_OPEN: "fourth", FINAL_PORT_BUDGET: "1" }).status).toBe(
    0,
  );
  const calls = fs
    .readFileSync(f.calls, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  expect(
    calls.filter((args) => args[0] === "ports" && args[1] === "open" && args[3] === "43200"),
  ).toHaveLength(4);
  expect(calls.filter((args) => args[0] === "ports").every((args) => args[2] === "ownedvm")).toBe(
    true,
  );
});
it("refuses new preparation while an earlier attempt still owns a VM", () => {
  const f = fixture("nc-e2e-public-123-2-mcp-openclaw");
  fs.writeFileSync(
    f.inventory,
    JSON.stringify([
      { name: "nc-e2e-public-123-1-mcp-hermes", id: "previousvm", shell_status: "READY" },
    ]),
  );
  const result = f.run("prepare");
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("previous public fixture attempt remains");
  const calls = fs
    .readFileSync(f.calls, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  expect(calls.some((args) => args[0] === "create" || args[0] === "delete")).toBe(false);
});

it("recovers a lost artifact across attempts without deleting another run or lane", () => {
  const key = randomBytes(32).toString("hex");
  const oldName = publicFixtureName("123", "1", "mcp-openclaw", key);
  const f = fixture(publicFixtureName("123", "2", "mcp-openclaw", key));
  const foreign = [
    {
      name: publicFixtureName("456", "1", "mcp-openclaw", key),
      id: "other-run",
      shell_status: "READY",
    },
    {
      name: publicFixtureName("123", "1", "mcp-hermes", key),
      id: "other-lane",
      shell_status: "READY",
    },
    {
      name: publicFixtureName("123", "3", "mcp-openclaw", key),
      id: "future-attempt",
      shell_status: "READY",
    },
    {
      name: publicFixtureName("123", "1", "mcp-openclaw", randomBytes(32).toString("hex")),
      id: "wrong-tag",
      shell_status: "READY",
    },
    { name: "nc-e2e-public-123-1-mcp-openclaw", id: "unsigned", shell_status: "READY" },
  ];
  fs.writeFileSync(
    f.inventory,
    JSON.stringify([{ name: oldName, id: "ownedvm", shell_status: "READY" }, ...foreign]),
  );
  expect(
    f.run("recover", { FIXTURE_RECOVERY_KEY: key, DELAY_RECOVERY_VISIBILITY: "2" }).status,
  ).toBe(0);
  expect(JSON.parse(fs.readFileSync(f.inventory, "utf8"))).toEqual(foreign);
  const receipt = JSON.parse(fs.readFileSync(path.join(f.state, "cleanup.json"), "utf8"));
  expect(receipt).toEqual({
    name: f.name,
    absent: true,
    recovered: [{ name: oldName, id: "ownedvm" }],
  });
  expect(f.run("recover", { FIXTURE_RECOVERY_KEY: key }).status).toBe(0);
  expect(
    fs
      .readFileSync(f.calls, "utf8")
      .split("\n")
      .filter((line) => line.includes('"delete"')),
  ).toHaveLength(1);
});
it("rejects unauthenticated lost-state recovery before reading inventory", () => {
  const key = randomBytes(32).toString("hex");
  const f = fixture(publicFixtureName("123", "1", "credential", key));
  const submittedKey = randomBytes(32).toString("hex");
  const result = f.run("recover", { FIXTURE_RECOVERY_KEY: submittedKey });
  expect(result.status).not.toBe(0);
  expect(fs.existsSync(f.calls)).toBe(false);
  expect(result.stdout + result.stderr).not.toContain(key);
  expect(result.stdout + result.stderr).not.toContain(submittedKey);
});
it("preserves a replacement encountered during authenticated recovery", () => {
  const key = randomBytes(32).toString("hex");
  const f = fixture(publicFixtureName("123", "1", "credential", key));
  fs.writeFileSync(
    f.inventory,
    JSON.stringify([{ name: f.name, id: "ownedvm", shell_status: "READY" }]),
  );
  expect(f.run("recover", { FIXTURE_RECOVERY_KEY: key, REPLACE_ON_DELETE: "1" }).status).not.toBe(
    0,
  );
  expect(JSON.parse(fs.readFileSync(f.inventory, "utf8"))[0].id).toBe("replacement");
  expect(fs.existsSync(path.join(f.state, "cleanup.json"))).toBe(false);
});
it("refuses ambiguous names during authenticated recovery", () => {
  const key = randomBytes(32).toString("hex");
  const f = fixture(publicFixtureName("123", "1", "credential", key));
  fs.writeFileSync(
    f.inventory,
    JSON.stringify(["one", "two"].map((id) => ({ name: f.name, id, shell_status: "READY" }))),
  );
  expect(f.run("recover", { FIXTURE_RECOVERY_KEY: key }).status).not.toBe(0);
  expect(fs.readFileSync(f.calls, "utf8")).not.toContain('"delete"');
});

it("does not report recovery absence after its visibility deadline expires", () => {
  const key = randomBytes(32).toString("hex");
  const f = fixture(publicFixtureName("123", "1", "credential", key));
  expect(
    f.run("recover", { FIXTURE_RECOVERY_KEY: key, RECOVERY_DEADLINE_ON_WAIT: "1" }).status,
  ).not.toBe(0);
  expect(fs.existsSync(path.join(f.state, "cleanup.json"))).toBe(false);
});

it("reconciles a late-visible current VM after deleting an earlier attempt", () => {
  const key = randomBytes(32).toString("hex");
  const f = fixture(publicFixtureName("123", "2", "mcp-openclaw", key));
  const previous = publicFixtureName("123", "1", "mcp-openclaw", key);
  fs.writeFileSync(
    f.inventory,
    JSON.stringify([
      { name: previous, id: "earlier", shell_status: "READY" },
      { name: f.name, id: "current", shell_status: "READY" },
    ]),
  );
  expect(
    f.run("recover", {
      FIXTURE_RECOVERY_KEY: key,
      DELAY_CURRENT_NAME: f.name,
      DELAY_CURRENT_READS: "12",
    }).status,
  ).toBe(0);
  expect(JSON.parse(fs.readFileSync(f.inventory, "utf8"))).toEqual([]);
  expect(JSON.parse(fs.readFileSync(path.join(f.state, "cleanup.json"), "utf8")).recovered).toEqual(
    [
      { name: previous, id: "earlier" },
      { name: f.name, id: "current" },
    ],
  );
});
it("reconciles earlier attempts when restored state contains only a new preparation intent", () => {
  const key = randomBytes(32).toString("hex");
  const f = fixture(publicFixtureName("123", "2", "credential", key));
  fs.mkdirSync(f.state);
  fs.writeFileSync(
    path.join(f.state, "ownership.json"),
    JSON.stringify({ name: f.name, requested: false }),
  );
  fs.writeFileSync(
    f.inventory,
    JSON.stringify([
      {
        name: publicFixtureName("123", "1", "credential", key),
        id: "earlier",
        shell_status: "READY",
      },
    ]),
  );
  expect(f.run("recover", { FIXTURE_RECOVERY_KEY: key }).status).toBe(0);
  expect(JSON.parse(fs.readFileSync(f.inventory, "utf8"))).toEqual([]);
  expect(JSON.parse(fs.readFileSync(path.join(f.state, "cleanup.json"), "utf8")).absent).toBe(true);
});
it("preserves the retained VM-ID binding during authenticated recovery", () => {
  const key = randomBytes(32).toString("hex");
  const f = fixture(publicFixtureName("123", "1", "credential", key));
  fs.mkdirSync(f.state);
  fs.writeFileSync(
    path.join(f.state, "ownership.json"),
    JSON.stringify({ name: f.name, id: "original", requested: true }),
  );
  fs.writeFileSync(
    f.inventory,
    JSON.stringify([{ name: f.name, id: "replacement", shell_status: "READY" }]),
  );
  expect(f.run("recover", { FIXTURE_RECOVERY_KEY: key }).status).not.toBe(0);
  expect(fs.readFileSync(f.calls, "utf8")).not.toContain('"delete"');
  expect(JSON.parse(fs.readFileSync(f.inventory, "utf8"))[0].id).toBe("replacement");
});
it("does not accept an empty snapshot whose read started before the visibility cutoff", () => {
  const f = fixture();
  fs.mkdirSync(f.state);
  fs.writeFileSync(
    path.join(f.state, "ownership.json"),
    JSON.stringify({ name: f.name, requested: true }),
  );
  expect(f.run("cleanup", { REVEAL_AFTER_EMPTY: "1", REVEAL_NAME: f.name }).status).toBe(0);
  expect(JSON.parse(fs.readFileSync(f.inventory, "utf8"))).toEqual([]);
  expect(fs.readFileSync(f.calls, "utf8")).toContain('["delete","ownedvm"]');
});
it("fails cleanup when no absence read completes within the deadline", () => {
  const f = fixture();
  fs.mkdirSync(f.state);
  fs.writeFileSync(
    path.join(f.state, "ownership.json"),
    JSON.stringify({ name: f.name, requested: true }),
  );
  expect(
    f.run("cleanup", {
      REVEAL_AFTER_EMPTY: "1",
      REVEAL_NAME: f.name,
      ABSENCE_READ_ELAPSED: "180001",
    }).status,
  ).not.toBe(0);
  expect(JSON.parse(fs.readFileSync(path.join(f.state, "cleanup.json"), "utf8")).absent).toBe(
    false,
  );
  expect(JSON.parse(fs.readFileSync(f.inventory, "utf8"))[0].id).toBe("ownedvm");
});
it("reconciles an accepted first port write before an unaffordable retry pause", () => {
  const f = fixture();
  expect(f.run("prepare", { RATE_LIMIT_PORT_OPEN: "after", FIRST_PORT_BUDGET: "1" }).status).toBe(
    0,
  );
  const calls = fs
    .readFileSync(f.calls, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  expect(
    calls.filter((args) => args[0] === "ports" && args[1] === "open" && args[3] === "43200"),
  ).toHaveLength(1);
  expect(calls.findIndex((args) => args[0] === "ports" && args[1] === "ls")).toBeGreaterThan(-1);
});

it("prepares the first workspace and confirms deletion of the last with a null inventory", () => {
  const f = fixture();
  expect(f.run("prepare", { NULL_EMPTY_INVENTORY: "1" }).status).toBe(0);
  expect(f.run("cleanup", { NULL_EMPTY_INVENTORY: "1" }).status).toBe(0);
  expect(JSON.parse(fs.readFileSync(path.join(f.state, "cleanup.json"), "utf8")).absent).toBe(true);
});
it("waits for provisioning before reading the SSH network configuration", () => {
  const f = fixture();
  expect(f.run("prepare", { PROVISIONING_PORT_READ: "1" }).status).toBe(0);
  expect(JSON.parse(fs.readFileSync(path.join(f.state, "config.json"), "utf8")).host).toBe(
    "global.prd.ga.run.brev.nvidia.com",
  );
});
it("requests both authenticated deletions when the first workspace remains", () => {
  const key = randomBytes(32).toString("hex");
  const f = fixture(publicFixtureName("123", "2", "mcp-openclaw", key));
  const previous = publicFixtureName("123", "1", "mcp-openclaw", key);
  fs.writeFileSync(
    f.inventory,
    JSON.stringify([
      { name: previous, id: "earlier", shell_status: "READY" },
      { name: f.name, id: "current", shell_status: "READY" },
    ]),
  );
  const result = f.run("recover", {
    FIXTURE_RECOVERY_KEY: key,
    STALLED_DELETE_ID: "earlier",
    RECOVERY_DEADLINE_ON_WAIT: "1",
  });
  expect(result.status).not.toBe(0);
  const calls = fs
    .readFileSync(f.calls, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  expect(calls.filter((args) => args[0] === "delete")).toEqual([
    ["delete", "earlier"],
    ["delete", "current"],
  ]);
  expect(JSON.parse(fs.readFileSync(f.inventory, "utf8"))).toEqual([
    { name: previous, id: "earlier", shell_status: "READY" },
  ]);
  expect(fs.existsSync(path.join(f.state, "cleanup.json"))).toBe(false);
});
it("requests deletion before accepting a temporary inventory gap during recovery", () => {
  const key = randomBytes(32).toString("hex");
  const f = fixture(publicFixtureName("123", "1", "credential", key));
  fs.writeFileSync(
    f.inventory,
    JSON.stringify([{ name: f.name, id: "ownedvm", shell_status: "READY" }]),
  );
  expect(f.run("recover", { FIXTURE_RECOVERY_KEY: key, INVENTORY_GAP_READ: "1" }).status).toBe(0);
  expect(fs.readFileSync(f.calls, "utf8")).toContain('["delete","ownedvm"]');
  expect(JSON.parse(fs.readFileSync(f.inventory, "utf8"))).toEqual([]);
  expect(JSON.parse(fs.readFileSync(path.join(f.state, "cleanup.json"), "utf8")).absent).toBe(true);
});

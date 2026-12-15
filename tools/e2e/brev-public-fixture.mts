// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFile } from "node:child_process";
import { randomInt } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as watchdog, clearTimeout as clearWatchdog } from "node:timers";
import { parsePublicFixtureName, publicFixtureName } from "./brev-public-fixture-ownership.mts";

interface Workspace {
  name: string;
  id: string;
  shell_status: string;
}
interface Ownership {
  name: string;
  requested: boolean;
  id?: string;
}

const [operation, name, directory, countText] = process.argv.slice(2);
if (
  !["prepare", "cleanup", "recover"].includes(operation ?? "") ||
  !/^nc-e2e-public-[a-z0-9-]{1,48}$/u.test(name ?? "") ||
  !directory ||
  !path.isAbsolute(directory)
)
  throw new Error("invalid public fixture controller arguments");
const brev = process.env.BREV_BIN ?? "brev";
const operationDeadline = Date.now() + (operation === "prepare" ? 6 : 3) * 60_000;
const ownerFile = path.join(directory, "ownership.json");
const write = (file: string, value: unknown): void => {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
};
function readJson<T>(source: string): T {
  try {
    return JSON.parse(source) as T;
  } catch {
    throw new Error("invalid public fixture control response");
  }
}
class ControlCommandError extends Error {
  readonly rateLimited: boolean;
  readonly exitCode: number | undefined;
  readonly timedOut: boolean;
  constructor(message: string, rateLimited: boolean, exitCode?: number, timedOut = false) {
    super(message);
    this.rateLimited = rateLimited;
    this.exitCode = exitCode;
    this.timedOut = timedOut;
  }
}
async function command(bin: string, args: string[], timeout = 60_000, retry = 0): Promise<string> {
  if (Date.now() >= operationDeadline) throw new Error("public fixture operation deadline expired");
  try {
    const budget = Math.max(1, Math.min(timeout, operationDeadline - Date.now()));
    return await new Promise<string>((resolve, reject) => {
      const child = execFile(
        bin,
        args,
        {
          encoding: "utf8",
          timeout: budget,
          maxBuffer: 1024 * 1024,
        },
        (error, stdout, stderr) => {
          clearWatchdog(hardKill);
          if (error) reject(Object.assign(error, { stderr }));
          else resolve(stdout);
        },
      );
      child.stdin?.end();
      // execFile sends SIGTERM at the command deadline. Bound an ignored signal.
      const hardKill = watchdog(() => child.kill("SIGKILL"), budget + 2_000);
    });
  } catch (error) {
    // Brev output can contain authentication and connection details.
    const failure = error as {
      status?: number;
      signal?: string;
      code?: string | number;
      stderr?: string;
    };
    const timedOut = failure.signal === "SIGTERM" || failure.signal === "SIGKILL";
    const exitCode = typeof failure.code === "number" ? failure.code : failure.status;
    const rateLimited =
      failure.stderr?.trim() === "Too many requests. Please wait a few seconds and try again.";
    const readOnly =
      bin === brev && (args[0] === "ls" || (args[0] === "ports" && args[1] === "ls"));
    const pause = randomInt(5_000, 10_001) * 2 ** retry;
    if (readOnly && rateLimited && retry < 3 && Date.now() + pause < operationDeadline) {
      // Retry only this explicit transient read rejection, within the original
      // operation deadline. Never repeat an ambiguous resource mutation.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause);
      return command(bin, args, timeout, retry + 1);
    }
    throw new ControlCommandError(
      `public fixture ${bin === brev ? `Brev ${args[0]}` : "host"} command failed (exit=${Number.isInteger(exitCode) ? exitCode : "unknown"}, timeout=${timedOut}, rateLimited=${rateLimited})`,
      rateLimited,
      exitCode,
      timedOut,
    );
  }
}
async function inventory(): Promise<Workspace[]> {
  const data = readJson<{ workspaces: Workspace[] | null }>(await command(brev, ["ls", "--json"]));
  if (data.workspaces === null) return [];
  if (!Array.isArray(data.workspaces)) throw new Error("invalid Brev inventory");
  return data.workspaces;
}
async function workspace(selectedName = name): Promise<Workspace | undefined> {
  const matches = (await inventory()).filter((item) => item.name === selectedName);
  if (matches.length > 1) throw new Error("ambiguous public fixture ownership");
  return matches[0];
}
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function cleanupOwnedFixture(
  owner: Ownership,
  name: string,
  directory: string,
): Promise<void> {
  const ownerFile = path.join(directory, "ownership.json");
  if (owner.name !== name || typeof owner.requested !== "boolean")
    throw new Error("public fixture is not owned");
  if (!owner.requested) {
    if (await workspace(name)) throw new Error("unowned public fixture already exists");
    write(path.join(directory, "cleanup.json"), { name, requested: false, absent: true });
    return;
  }
  let deleted = false;
  let observed = Boolean(owner.id);
  const deadline = operationDeadline;
  const reconcileAbsenceUntil = owner.id ? 0 : Math.min(deadline, Date.now() + 120_000);
  while (Date.now() < deadline) {
    const readStartedAt = Date.now();
    const current = await workspace(name);
    if (!current && !observed && readStartedAt < reconcileAbsenceUntil) {
      await delay(5_000);
      continue;
    }
    if (Date.now() >= deadline) break;
    if (!current) {
      write(path.join(directory, "cleanup.json"), { name, id: owner.id, absent: true });
      for (const file of ["identity", "host-identity", "startup.sh"])
        fs.rmSync(path.join(directory, file), { force: true });
      return;
    }
    observed = true;
    if (owner.id && owner.id !== current.id) throw new Error("public fixture identity changed");
    if (!owner.id) {
      owner.id = current.id;
      write(ownerFile, owner);
    }
    if (!deleted) {
      // One deletion request; reconcile its result even after a transport error.
      deleted = true;
      try {
        await command(brev, ["delete", owner.id]);
      } catch (error) {
        // Only an explicit rate rejection permits another delete, after a
        // fresh inventory read verifies this same owned identity. Ambiguous
        // transport failures still get one request and absence reconciliation.
        if (error instanceof ControlCommandError && error.rateLimited) {
          deleted = false;
          await delay(15_000);
        }
      }
      continue;
    }
    await delay(5_000);
  }
  write(path.join(directory, "cleanup.json"), { name, id: owner.id, absent: false });
  throw new Error("owned public fixture remains; cleanup is incomplete");
}

if (operation === "cleanup") {
  if (!fs.existsSync(ownerFile)) throw new Error("public fixture ownership record is missing");
  await cleanupOwnedFixture(
    readJson<Ownership>(fs.readFileSync(ownerFile, "utf8")),
    name,
    directory,
  );
  process.exit(0);
}
if (operation === "recover") {
  const key = process.env.FIXTURE_RECOVERY_KEY ?? "";
  delete process.env.FIXTURE_RECOVERY_KEY;
  const context = parsePublicFixtureName(name);
  if (!context || publicFixtureName(context.run, context.attempt, context.lane, key) !== name)
    throw new Error("public fixture recovery is not authenticated");
  const retained = fs.existsSync(ownerFile)
    ? readJson<Ownership>(fs.readFileSync(ownerFile, "utf8"))
    : undefined;
  if (retained && (retained.name !== name || typeof retained.requested !== "boolean"))
    throw new Error("public fixture recovery ownership mismatch");
  fs.rmSync(path.join(directory, "cleanup.json"), { force: true });
  const visibleUntil = Math.min(operationDeadline, Date.now() + 120_000);
  const recovered = new Map<
    string,
    { id: string; requested: boolean; confirmed: boolean; retryAfter: number }
  >();
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  while (Date.now() < operationDeadline) {
    const readStartedAt = Date.now();
    const matches = (await inventory()).filter((item) => {
      const owner = parsePublicFixtureName(item.name);
      return (
        owner &&
        owner.run === context.run &&
        owner.lane === context.lane &&
        BigInt(owner.attempt) <= BigInt(context.attempt) &&
        publicFixtureName(owner.run, owner.attempt, owner.lane, key) === item.name
      );
    });
    if (new Set(matches.map((item) => item.name)).size !== matches.length)
      throw new Error("ambiguous public fixture ownership");
    if (Date.now() >= operationDeadline) break;
    for (const [selectedName, state] of recovered)
      state.confirmed = state.requested && !matches.some((item) => item.name === selectedName);
    if (
      !matches.length &&
      readStartedAt >= visibleUntil &&
      [...recovered.values()].every((state) => state.confirmed)
    ) {
      const owner = retained ?? { name, requested: true };
      write(ownerFile, owner);
      write(path.join(directory, "cleanup.json"), {
        name,
        id: owner.id,
        absent: true,
        recovered: [...recovered].map(([name, state]) => ({ name, id: state.id })),
      });
      for (const file of ["identity", "host-identity", "startup.sh"])
        fs.rmSync(path.join(directory, file), { force: true });
      process.exit(0);
    }
    for (const current of matches) {
      const expectedId =
        recovered.get(current.name)?.id ?? (current.name === name ? retained?.id : undefined);
      if (expectedId && expectedId !== current.id)
        throw new Error("public fixture identity changed");
      if (!/^[a-zA-Z0-9_-]+$/u.test(current.id)) throw new Error("invalid public fixture identity");
      const state = recovered.get(current.name) ?? {
        id: current.id,
        requested: false,
        confirmed: false,
        retryAfter: 0,
      };
      recovered.set(current.name, state);
      if (state.requested || Date.now() < state.retryAfter) continue;
      // Request every visible owned deletion before polling any disappearance.
      // An ambiguous response is reconciled without repeating the mutation.
      state.requested = true;
      try {
        await command(brev, ["delete", state.id]);
      } catch (error) {
        if (error instanceof ControlCommandError && error.rateLimited) {
          state.requested = false;
          state.retryAfter = Date.now() + 15_000;
        }
      }
    }
    await delay(5_000);
  }
  throw new Error("public fixture recovery deadline expired");
}

const count = Number(countText);
if (!Number.isInteger(count) || count < 1 || count > 3) throw new Error("invalid fixture capacity");
fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
if (fs.existsSync(ownerFile)) {
  const intent = readJson<Ownership>(fs.readFileSync(ownerFile, "utf8"));
  if (intent.name !== name || intent.requested !== false || intent.id)
    throw new Error("public fixture already exists");
}
const existing = await inventory();
if (existing.some((item) => item.name === name)) throw new Error("public fixture already exists");
const runPrefix = name.match(/^(nc-e2e-public-[1-9][0-9]*-)([1-9][0-9]*)-/u);
if (
  runPrefix &&
  existing.some(
    (item) =>
      item.name.startsWith(runPrefix[1]) &&
      !item.name.startsWith(`${runPrefix[1]}${runPrefix[2]}-`),
  )
)
  throw new Error(
    "a previous public fixture attempt remains; reconcile cleanup before preparing again",
  );
const owner: Ownership = { name, requested: true };
write(ownerFile, owner);
const identityFile = path.join(directory, "identity");
await command("ssh-keygen", [
  "-q",
  "-t",
  "ed25519",
  "-N",
  "",
  "-C",
  "nemoclaw-e2e-public",
  "-f",
  identityFile,
]);
const publicKey = fs.readFileSync(identityFile + ".pub", "utf8").trim();
if (!/^ssh-ed25519 [A-Za-z0-9+/=]+(?: .*)?$/u.test(publicKey))
  throw new Error("invalid fixture key");
// Bind the server identity to this trusted create request before any connection.
const hostIdentity = path.join(directory, "host-identity");
await command("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", hostIdentity]);
const hostKey = fs.readFileSync(hostIdentity + ".pub", "utf8").trim();
const hostPrivateKey = fs.readFileSync(hostIdentity, "utf8");
const ports = Array.from({ length: count }, (_, index) => 43200 + index);
const sshd = [
  "Match User nclaw-fixture",
  "  AllowTcpForwarding remote",
  "  AllowStreamLocalForwarding no",
  "  PermitTunnel no",
  "  GatewayPorts clientspecified",
  `  PermitListen ${ports.map((port) => `0.0.0.0:${port}`).join(" ")}`,
  "  PermitOpen none",
  "  PermitTTY no",
  "  X11Forwarding no",
  "  AllowAgentForwarding no",
  "  PasswordAuthentication no",
  "  KbdInteractiveAuthentication no",
  "  ForceCommand /bin/false",
  "Match all",
  "",
].join("\n");
const encode = (value: string): string => Buffer.from(value).toString("base64");
const restrictionChecks = [
  "allowtcpforwarding remote",
  "allowstreamlocalforwarding no",
  "permittunnel no",
  "gatewayports clientspecified",
  `permitlisten ${ports.map((port) => `0.0.0.0:${port}`).join(" ")}`,
  "permitopen none",
  "permittty no",
  "x11forwarding no",
  "allowagentforwarding no",
  "passwordauthentication no",
  "kbdinteractiveauthentication no",
  "forcecommand /bin/false",
].map((line) => `printf '%s\\n' "$effective" | grep -Fx -- '${line}' >/dev/null`);
const startup =
  [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "id nclaw-fixture >/dev/null 2>&1 || sudo useradd --create-home --shell /bin/sh nclaw-fixture",
    "sudo usermod --password '*' nclaw-fixture",
    "sudo install -d -m 700 -o nclaw-fixture -g nclaw-fixture /home/nclaw-fixture/.ssh",
    `printf '%s' '${encode(publicKey + "\n")}' | base64 --decode | sudo tee /home/nclaw-fixture/.ssh/authorized_keys >/dev/null`,
    "sudo chown nclaw-fixture:nclaw-fixture /home/nclaw-fixture/.ssh/authorized_keys",
    "sudo chmod 600 /home/nclaw-fixture/.ssh/authorized_keys",
    `printf '%s' '${encode(sshd)}' | base64 --decode | sudo tee /etc/ssh/sshd_config.d/99-nemoclaw-fixture.conf >/dev/null`,
    `printf '%s' '${encode(hostPrivateKey)}' | base64 --decode | sudo tee /etc/ssh/ssh_host_ed25519_key >/dev/null`,
    `printf '%s' '${encode(hostKey + "\n")}' | base64 --decode | sudo tee /etc/ssh/ssh_host_ed25519_key.pub >/dev/null`,
    "sudo chown root:root /etc/ssh/ssh_host_ed25519_key /etc/ssh/ssh_host_ed25519_key.pub",
    "sudo chmod 600 /etc/ssh/ssh_host_ed25519_key",
    "sudo chmod 644 /etc/ssh/ssh_host_ed25519_key.pub",
    "sudo /usr/sbin/sshd -t",
    "effective=$(sudo /usr/sbin/sshd -T -C user=nclaw-fixture,host=localhost,addr=127.0.0.1)",
    ...restrictionChecks,
    "sudo systemctl reload ssh",
    "sudo touch /var/lib/nemoclaw-public-fixture-ready",
  ].join("\n") + "\n";
const startupFile = path.join(directory, "startup.sh");
fs.writeFileSync(startupFile, startup, { mode: 0o600 });
try {
  await command(
    brev,
    [
      "create",
      name,
      "--type",
      "n2d-standard-4",
      "--provider",
      "gcp",
      "--min-disk",
      "100",
      "--jupyter=false",
      "--detached",
      "--startup-script",
      "@" + startupFile,
    ],
    120_000,
  );
} finally {
  // Candidate tests need only the forwarding key and pinned public host key.
  fs.rmSync(hostIdentity, { force: true });
  fs.rmSync(startupFile, { force: true });
}
const deadline = operationDeadline;
// Bounded evidence for a readiness timeout. Record only counts, elapsed seconds
// and allowlisted categories. Never record Brev or SSH output, names, IDs or endpoints.
const readinessStartedAt = Date.now();
const elapsedSeconds = (): number => Math.round((Date.now() - readinessStartedAt) / 1000);
const evidence = {
  polls: 0,
  vmSeenAt: undefined as number | undefined,
  shell: "none",
  readyAt: undefined as number | undefined,
  endpointsOpenedAt: undefined as number | undefined,
  sshEndpointAt: undefined as number | undefined,
  probes: 0,
  lastProbe: "none",
};
const observedShell = (status: unknown): string =>
  typeof status === "string" && /^[A-Z][A-Z_ ]{0,23}$/u.test(status) ? status : "other";
const probeOutcome = (error: unknown): string => {
  if (!(error instanceof ControlCommandError)) return "error";
  if (error.timedOut) return "timeout";
  return Number.isInteger(error.exitCode) && error.exitCode! >= 0 && error.exitCode! <= 255
    ? `exit-${error.exitCode}`
    : "error";
};
const at = (seconds: number | undefined): string =>
  seconds === undefined ? "never" : `${seconds}s`;
let ready = false;
let endpoints: Array<{ origin: string; port: number }> | undefined;
let sshEndpoint: RegExpMatchArray | undefined;
const knownHostsFile = path.join(directory, "known_hosts");
while (Date.now() < deadline) {
  evidence.polls += 1;
  const current = await workspace();
  if (current) {
    evidence.vmSeenAt ??= elapsedSeconds();
    evidence.shell = observedShell(current.shell_status);
    if (current.shell_status === "READY") evidence.readyAt ??= elapsedSeconds();
    owner.id ??= current.id;
    if (owner.id !== current.id) throw new Error("public fixture identity changed");
    write(ownerFile, owner);
    // Port registration needs the owned VM identity, not its SSH listener.
    // Overlap it with boot so cold-start time cannot consume its setup window.
    endpoints ??= await openEndpoints();
    evidence.endpointsOpenedAt ??= elapsedSeconds();
    if (!sshEndpoint && current.shell_status === "READY") {
      const exposed = readJson<Array<{ destination_port: number; endpoint: string }>>(
        await command(brev, ["ports", "ls", owner.id, "--json"]),
      );
      const sshPorts = exposed.filter((entry) => entry.destination_port === 22);
      if (sshPorts.length > 1) throw new Error("public fixture SSH endpoint is ambiguous");
      if (sshPorts.length === 1) {
        const parsed = sshPorts[0].endpoint.match(/^([a-z0-9.-]+\.brev\.nvidia\.com):(\d{1,5})$/u);
        if (!parsed || Number(parsed[2]) < 1 || Number(parsed[2]) > 65535)
          throw new Error("invalid SSH endpoint");
        sshEndpoint = parsed;
        evidence.sshEndpointAt ??= elapsedSeconds();
        fs.writeFileSync(knownHostsFile, `[${parsed[1]}]:${parsed[2]} ${hostKey}\n`, {
          mode: 0o600,
        });
      }
    }
    if (current.shell_status === "READY" && sshEndpoint) {
      evidence.probes += 1;
      evidence.lastProbe = "accepted-command";
      try {
        // The generated host key becomes active only when startup has checked
        // all restrictions and reloaded sshd. ForceCommand must reject `true`.
        await command(
          "ssh",
          [
            "-F",
            "/dev/null",
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "IdentitiesOnly=yes",
            "-o",
            "IdentityAgent=none",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "ConnectTimeout=5",
            "-o",
            `UserKnownHostsFile="${knownHostsFile.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`,
            "-i",
            identityFile,
            "-p",
            sshEndpoint[2],
            `nclaw-fixture@${sshEndpoint[1]}`,
            "true",
          ],
          10_000,
        );
      } catch (error) {
        evidence.lastProbe = probeOutcome(error);
        if (error instanceof ControlCommandError && error.exitCode === 1) {
          ready = true;
          break;
        }
      }
    }
  }
  await delay(randomInt(15_000, 20_001));
}
if (!ready || !endpoints || !sshEndpoint)
  throw new Error(
    "restricted public fixture host did not become ready " +
      `(polls=${evidence.polls}, vm_seen=${at(evidence.vmSeenAt)}, shell=${evidence.shell}, ` +
      `shell_ready=${at(evidence.readyAt)}, endpoints_opened=${at(evidence.endpointsOpenedAt)}, ` +
      `ssh_endpoint=${at(evidence.sshEndpointAt)}, probes=${evidence.probes}, ` +
      `last_probe=${evidence.lastProbe})`,
  );
async function openEndpoints(): Promise<Array<{ origin: string; port: number }>> {
  const result: Array<{ origin: string; port: number }> = [];
  for (const port of ports) {
    type Mapping = {
      endpoint: string;
      destination_port: number;
      allow_public_unauthenticated: boolean;
    };
    let opened: Mapping | undefined;
    for (let attempt = 0; attempt < 4 && !opened; attempt += 1) {
      try {
        opened = readJson<Mapping>(
          await command(brev, [
            "ports",
            "open",
            owner.id!,
            String(port),
            "--protocol",
            "http",
            "--public",
            "--json",
          ]),
        );
      } catch (error) {
        if (!(error instanceof ControlCommandError) || !error.rateLimited) throw error;
        // A CLI rejection can follow an accepted API operation. Reconcile the
        // unique owned port before considering another explicitly rejected write.
        const matches = readJson<Mapping[]>(
          await command(brev, ["ports", "ls", owner.id!, "--json"]),
        ).filter((mapping) => mapping.destination_port === port);
        if (matches.length > 1) throw new Error("ambiguous managed public endpoint");
        opened = matches[0];
        if (!opened && attempt < 3) {
          const pause = randomInt(5_000, 10_001) * 2 ** attempt;
          if (Date.now() + pause >= operationDeadline) throw error;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause);
        }
      }
    }
    if (
      !opened ||
      opened.destination_port !== port ||
      !opened.allow_public_unauthenticated ||
      opened.endpoint !== `https://${port}-${owner.id}.gobrev.dev`
    ) {
      throw new Error("unexpected managed public endpoint");
    }
    result.push({ origin: opened.endpoint, port });
  }
  return result;
}
write(path.join(directory, "config.json"), {
  host: sshEndpoint[1],
  port: Number(sshEndpoint[2]),
  identityFile,
  knownHostsFile,
  endpoints,
});
console.log("Managed public fixtures prepared");

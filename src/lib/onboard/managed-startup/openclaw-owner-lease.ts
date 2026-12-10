// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import path from "node:path";
import { stripTypeScriptTypes } from "node:module";

const observerAssets = path.resolve(__dirname, "../../../../scripts/lib");

// Allow container and interpreter startup/teardown outside the native
// five-minute lease window. The observer itself still waits at most 300 seconds.
export const OPENCLAW_OWNER_LEASE_EXECUTION_TIMEOUT_MS = 330_000;

/**
 * Ship the shared native observer so installed images need no new helper API.
 * Older reviewed images retain the conservative descriptor-pinned lease wait.
 * Neither path reclaims locks or releases the startup hold.
 */
export function buildOpenClawOwnerLeaseObserver(): string {
  const reader = readFileSync(path.join(observerAssets, "openclaw_pairing_state.py"), "utf8");
  const nativeObserver = stripTypeScriptTypes(
    readFileSync(path.join(observerAssets, "openclaw-gateway-owner.mts"), "utf8"),
  );
  const nativeProgram = `${nativeObserver}
try {
  await waitForOpenClawGatewayOwner("/usr/local/lib/node_modules/openclaw", { budgetMs: 300_000 });
} catch {
  process.stderr.write("OpenClaw native ownership inspection failed\\n");
  process.exitCode = 1;
}
`;
  return `${reader}
import pwd
account = pwd.getpwnam("sandbox")
if os.geteuid() == 0:
    os.setgroups([])
    os.setgid(account.pw_gid)
    os.setuid(account.pw_uid)
# Never load runtime modules with root privileges or a host environment.
with open("/usr/local/lib/node_modules/openclaw/package.json", encoding="utf8") as package:
    runtime = json.load(package)
if runtime.get("name") != "openclaw":
    raise RuntimeError("Unexpected ownership runtime")
if runtime.get("version") == "2026.10.5":
    import subprocess
    subprocess.run(
        ["/usr/local/bin/node", "--input-type=module", "-"],
        input=${JSON.stringify(nativeProgram)}, text=True, check=True, timeout=315,
        env={"HOME": "/sandbox", "OPENCLAW_STATE_DIR": "/sandbox/.openclaw",
             "PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8"},
    )
elif runtime.get("version") in ("2026.9.2", "2026.9.5", "2026.9.7"):
    wait_for_openclaw_owner_lease("/sandbox/.openclaw")
else:
    raise RuntimeError("Unreviewed ownership runtime")
`;
}

const OPENCLAW_BACKUP_QUIESCE_MARKER_NAME = ".nemoclaw-post-upgrade-doctor";
const OPENCLAW_BACKUP_QUIESCE_MARKER_CONTENT = "nemoclaw-openclaw-backup-quiesce-v1\n";
const OPENCLAW_BACKUP_QUIESCE_DEFAULT_STATE_ROOT = "/sandbox/.openclaw";
const OPENCLAW_BACKUP_QUIESCE_DEFAULT_READY_PATH = "/tmp/nemoclaw-post-upgrade-doctor-ready";

/**
 * Stage the one-shot backup-quiesce request as the sandbox account before
 * managed startup releases its hold, so a replacement mounting a retained
 * legacy OpenClaw state volume never launches the target gateway against an
 * unmigrated SQLite schema before restore and post-upgrade Doctor run.
 */
export function buildOpenClawBackupQuiesceMarkerStager(
  options: {
    readonly stateRoot?: string;
    readonly readyPath?: string;
  } = {},
): string {
  const stateRoot = options.stateRoot ?? OPENCLAW_BACKUP_QUIESCE_DEFAULT_STATE_ROOT;
  const readyPath = options.readyPath ?? OPENCLAW_BACKUP_QUIESCE_DEFAULT_READY_PATH;
  return `import errno
import os
import pwd
import secrets
import stat

if os.geteuid() == 0:
    account = pwd.getpwnam("sandbox")
    os.setgroups([])
    os.setgid(account.pw_gid)
    os.setuid(account.pw_uid)

state_root = os.path.normpath(${JSON.stringify(stateRoot)})
ready_path = os.path.normpath(${JSON.stringify(readyPath)})
marker_name = ${JSON.stringify(OPENCLAW_BACKUP_QUIESCE_MARKER_NAME)}
payload = ${JSON.stringify(OPENCLAW_BACKUP_QUIESCE_MARKER_CONTENT)}.encode("ascii")
uid = os.geteuid()
dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW

fds = []
tmp_name = None
root_fd = None
try:
    parent_fd = os.open(os.path.dirname(state_root), dir_flags)
    fds.append(parent_fd)
    root_fd = os.open(os.path.basename(state_root), dir_flags, dir_fd=parent_fd)
    fds.append(root_fd)
    root_stat = os.fstat(root_fd)
    if root_stat.st_uid != uid:
        raise RuntimeError("OpenClaw state directory is not owned by the sandbox user")

    ready_parent_fd = os.open(os.path.dirname(ready_path), dir_flags)
    fds.append(ready_parent_fd)
    ready_name = os.path.basename(ready_path)
    try:
        ready_stat = os.stat(ready_name, dir_fd=ready_parent_fd, follow_symlinks=False)
    except FileNotFoundError:
        ready_stat = None
    if ready_stat is not None:
        if (
            not stat.S_ISREG(ready_stat.st_mode)
            or ready_stat.st_nlink != 1
            or ready_stat.st_uid != uid
        ):
            raise RuntimeError("Unsafe stale OpenClaw maintenance receipt")
        os.unlink(ready_name, dir_fd=ready_parent_fd)

    try:
        existing = os.stat(marker_name, dir_fd=root_fd, follow_symlinks=False)
    except FileNotFoundError:
        existing = None
    if existing is not None:
        if (
            not stat.S_ISREG(existing.st_mode)
            or existing.st_nlink != 1
            or existing.st_uid != uid
        ):
            raise RuntimeError("Unsafe existing OpenClaw maintenance marker")

    tmp_name = f"{marker_name}.{secrets.token_hex(8)}"
    tmp_fd = os.open(
        tmp_name,
        os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW,
        0o600,
        dir_fd=root_fd,
    )
    try:
        os.fchmod(tmp_fd, 0o600)
        written = 0
        while written < len(payload):
            count = os.write(tmp_fd, payload[written:])
            if count <= 0:
                raise RuntimeError("Short write staging OpenClaw maintenance marker")
            written += count
        os.fsync(tmp_fd)
    finally:
        os.close(tmp_fd)

    os.replace(tmp_name, marker_name, src_dir_fd=root_fd, dst_dir_fd=root_fd)
    tmp_name = None
    os.fsync(root_fd)

    final_stat = os.stat(marker_name, dir_fd=root_fd, follow_symlinks=False)
    if (
        not stat.S_ISREG(final_stat.st_mode)
        or stat.S_IMODE(final_stat.st_mode) != 0o600
        or final_stat.st_nlink != 1
        or final_stat.st_uid != uid
        or final_stat.st_size != len(payload)
    ):
        raise RuntimeError("Staged OpenClaw maintenance marker failed verification")
finally:
    if tmp_name is not None and root_fd is not None:
        try:
            os.unlink(tmp_name, dir_fd=root_fd)
        except OSError as exc:
            if exc.errno != errno.ENOENT:
                pass
    for fd in reversed(fds):
        os.close(fd)
`;
}

# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Install the reviewed backup hooks in the pinned OpenClaw distribution."""

import hashlib
import json
from pathlib import Path
import shutil
import sys
import subprocess

DIST = Path(sys.argv[1])
SOURCE = Path(__file__).resolve().parent


def patch(name, digest, patched_digest, replacements, *, upgrades=None):
    target = DIST / name
    data = target.read_bytes()
    current = hashlib.sha256(data).hexdigest()
    if current == patched_digest:
        return
    if upgrades and current in upgrades:
        replacements = upgrades[current]
    elif current != digest:
        raise ValueError(f"Unreviewed OpenClaw module: {name}")
    text = data.decode()
    for old, new in replacements:
        if text.count(old) != 1:
            raise ValueError(f"Missing or ambiguous backup hook in {name}")
        text = text.replace(old, new)
    patched = text.encode()
    if hashlib.sha256(patched).hexdigest() != patched_digest:
        raise ValueError(f"Unexpected patched module: {name}")
    target.write_bytes(patched)


if json.loads((DIST.parent / "package.json").read_text())["version"] != "2026.10.5":
    sys.exit("Unreviewed OpenClaw backup version")
# The upstream postinstall removes unlisted files from dist.
helpers = DIST.parent / "nemoclaw-backup"
helpers.mkdir(exist_ok=True)
shutil.copyfile(SOURCE / "canonicalize.py", helpers / "canonicalize.py")
# Node cannot strip types from dependencies inside node_modules at runtime.
shutil.copyfile(SOURCE.parent / "validate-managed-archive.py", helpers / "validate-managed-archive.py")
for source in (SOURCE / "admission.mts", SOURCE / "consume.mts", SOURCE.parent / "managed-archive.mts"):
    compiled = subprocess.check_output([
        sys.argv[2] if len(sys.argv) == 3 else "node", "--input-type=module", "-e",
        "import {readFileSync} from 'node:fs'; import {stripTypeScriptTypes} from 'node:module';"
        "process.stdout.write(stripTypeScriptTypes(readFileSync(process.argv[1], 'utf8')));",
        source,
    ])
    (helpers / source.with_suffix(".mjs").name).write_bytes(compiled)

def bounded_reads(calls, *, previous_limit=False):
    tar_import = 'import * as tar from "tar";'
    reader_import = 'import { readManagedTarFile } from "../nemoclaw-backup/managed-archive.mjs";'
    edits = [(tar_import, tar_import + "\n" + reader_import)]
    for operation, indent, expression in calls:
        options = "{\n" + indent + "file: " + expression + ","
        before = "await tar." + operation + "(" + options
        if previous_limit:
            before += "\n" + indent + "maxReadSize: 4096,"
        edits.append((before, "await readManagedTarFile(tar." + operation + ", " + options))
    return edits


verify_calls = [("t", "\t\t", "archivePath"), ("t", "\t\t", "params.archivePath"),
                ("x", "\t\t\t\t", "params.archivePath")]
restore_calls = [("x", "\t\t", "archivePath")]
admission = 'from "../nemoclaw-backup/admission.mjs";\n'
patch("backup-verify-cuxjlRVP.mjs", "a033bc2049adc2d3e78679a5095cfa05526817b9d9e0eb224181ea480912641c",
      "2bbd296e9001047f9767437abe98c39d4157802d4646aee61ca4e1d68b096a71", [
    ('import path from', 'import { verifyOrRestore, restoreLink, reachesOutside, validateHardlinks } ' + admission + 'import path from'),
    ('const preparedSymbolicLinks = [];', '''validateHardlinks(hardlinkTargets, rawEntries);
    const internalLinks = [];
    const preparedSymbolicLinks = [];'''),
    ('preparedSymbolicLinks.push(record);', '''const prepared = external ? record : restoreLink(record, state, manifest.platform);
        preparedSymbolicLinks.push(prepared);
        if (!external) internalLinks.push({ record, prepared });'''),
    ('const reportedLinks =', '''const linkTargets = new Map(preparedSymbolicLinks.map(link => [resolvePortableArchivePathKey(link.entryPath), link]));
    const rootAssets = manifest.externalSymbolicLinks !== undefined && state ? [state] : manifest.assets;
    const roots = rootAssets.map(asset => normalizeArchivePath(asset.archivePath, "Backup manifest asset path"));
    for (const { record, prepared } of internalLinks) {
        if (reachesOutside(prepared, linkTargets, roots)) externalSymbolicLinks.push(record);
    }
    const reportedLinks ='''),
    ('if (manifest.externalSymbolicLinks !== void 0 &&', '''if (manifest.externalSymbolicLinks === undefined && externalSymbolicLinks.length) throw new Error("Backup contains an undeclared external symbolic link.");
    if (manifest.externalSymbolicLinks !== void 0 &&'''),
    ('return (await prepareBackupArchive(archive, requiredSnapshots)).result;', '''return await verifyOrRestore(resolveUserPath(archive), { requiredSnapshots });'''),
] + bounded_reads(verify_calls),
      upgrades={
          "5ae6df42878eadeebabf9684b833aca560998c7c368a40a605d3e71e058be955": bounded_reads(verify_calls),
          "41f7b5394819226a137b0c4be70244ce46c44ff8208bcbf0101bebc35c95b162": bounded_reads(verify_calls, previous_limit=True),
      })
patch("backup-restore-BdAeSNgA.mjs", "0bae9bc3b9cbe6701829f8d4dc618cce687505fbe1c509de8e1fd6d01994ad95",
      "f2be345ec96ea040d497fa4715d636b4faa4b333a1cc2b9fb0114a44a41ba62d", [
    ('import path from', 'import { restoreToTarget } ' + admission + 'import { o as resolveUserPath } from "./home-dir-Dc6nN6HB.mjs";\nimport path from'),
    ('async function backupRestoreCommand(runtime, options)', 'async function restorePreparedBackup(runtime, options)'),
    ('export { backupRestoreCommand };', '''async function backupRestoreCommand(runtime, options) {
        const targetPath = resolveRequiredBackupPath(options.target, "--target");
        await assertTargetOutsideLiveState(targetPath);
        const source = resolveUserPath(options.archive);
        const target = await prepareRestoreTarget(targetPath);
        const result = await restoreToTarget(source, targetPath, target);
        if (options.json) writeRuntimeJson(runtime, result);
        else runtime.log(formatRestoreResult(result));
        return result;
    }
    export { backupRestoreCommand, restorePreparedBackup };'''),
] + bounded_reads(restore_calls),
      upgrades={
          "b1578048800e546a1effb2d76831e66e92e7fdbdb9b257510e471dfa43c0dd0c": bounded_reads(restore_calls),
          "bf28b1aec53f6d9da7540a60538230e1efff6a16f9665da5e5722fbdf2fffc87": bounded_reads(restore_calls, previous_limit=True),
      })
patch("backup-remote-BAfNoQWq.mjs", "674707b2c4788f0d1be85b7f4dba7c97b93cef5c0da7c6d2aadc307efdc08b2c",
      "4648a70aed9f6daffec41d420a912874c5342d78705f564106b319504841c05a", [
    ('import path from', 'import { downloadBackup } ' + admission + 'import path from'),
    ('await pipeline(body, createWriteStream(archive, {\n\t\t\tflags: "wx",\n\t\t\tmode: 384\n\t\t}));',
     'await downloadBackup(body, archive, createWriteStream);'),
])

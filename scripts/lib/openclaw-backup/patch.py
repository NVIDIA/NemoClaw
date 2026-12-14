# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Install the reviewed backup hooks in the pinned OpenClaw distribution."""

import hashlib
import json
from pathlib import Path
import shutil
import sys
import subprocess

DIST = Path(sys.argv[1]).resolve()
SOURCE = Path(__file__).resolve().parent
TAR8 = False
for tar_manifest in (DIST.parent / "node_modules/tar/package.json",
                     DIST.parent.parent / "tar/package.json"):
    if tar_manifest.is_file():
        tar_identity = json.loads(tar_manifest.read_text())
        TAR8 = tar_identity.get("name") == "tar" and tar_identity.get("version") == "8.1.0"
        break


def patch(name, digest, patched_digest, replacements, *, previous_digest=None, upgrades=(),
          tar8_digest=None, tar8_replacements=()):
    target = DIST / name
    data = target.read_bytes()
    current = hashlib.sha256(data).hexdigest()
    prior_patched_digest = patched_digest
    if TAR8 and tar8_digest is not None:
        patched_digest = tar8_digest
    if current == patched_digest:
        return
    if TAR8 and tar8_digest is not None and current == prior_patched_digest:
        replacements = ()
    elif current == previous_digest:
        replacements = upgrades
    elif current != digest:
        raise ValueError(f"Unreviewed OpenClaw module: {name}")
    if TAR8 and tar8_digest is not None:
        replacements = [*replacements, *tar8_replacements]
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
for module in ("admission", "consume"):
    compiled = subprocess.check_output([
        sys.argv[2] if len(sys.argv) == 3 else "node", "--input-type=module", "-e",
        "import {readFileSync} from 'node:fs'; import {stripTypeScriptTypes} from 'node:module';"
        "process.stdout.write(stripTypeScriptTypes(readFileSync(process.argv[1], 'utf8')));",
        SOURCE / (module + ".mts"),
    ])
    (helpers / (module + ".mjs")).write_bytes(compiled)

def bound_read(indent, expression):
    original = "\n" + indent + "file: " + expression + ","
    return original, original + "\n" + indent + "maxReadSize: 4096,"


# Bound synchronous inflation before node-tar can observe backpressure.
verify_read_bounds = [bound_read("\t\t", "archivePath"),
                      bound_read("\t\t", "params.archivePath"),
                      bound_read("\t\t\t\t", "params.archivePath")]
restore_read_bounds = [bound_read("\t\t", "archivePath")]
admission = 'from "../nemoclaw-backup/admission.mjs";\n'
patch("backup-verify-cuxjlRVP.mjs", "a033bc2049adc2d3e78679a5095cfa05526817b9d9e0eb224181ea480912641c",
      "41f7b5394819226a137b0c4be70244ce46c44ff8208bcbf0101bebc35c95b162", [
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
] + verify_read_bounds,
      previous_digest="5ae6df42878eadeebabf9684b833aca560998c7c368a40a605d3e71e058be955",
      upgrades=verify_read_bounds,
      tar8_digest="f02257be71b3be1d53648803fec9929ff7b6b1e6b75b08dd35b1f9e04c65029d",
      tar8_replacements=[
          ('async function extractManifest(params) {',
           '/* nemoclaw: tar 8 backup manifest 7 */\nasync function extractManifest(params) {'),
          ('manifestContentPromise = Promise.resolve(',
           'manifestContentPromise = await Promise.resolve('),
          ('entry.concat()', 'entry.bytes().then(nemoclawBytes => Buffer.from(nemoclawBytes))'),
          ('onReadEntry: (entry) => {\n\t\t\tmanifestContentPromise',
           'onReadEntry: async (entry) => {\n\t\t\tmanifestContentPromise'),
      ])
patch("backup-restore-BdAeSNgA.mjs", "0bae9bc3b9cbe6701829f8d4dc618cce687505fbe1c509de8e1fd6d01994ad95",
      "bf28b1aec53f6d9da7540a60538230e1efff6a16f9665da5e5722fbdf2fffc87", [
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
] + restore_read_bounds,
      previous_digest="b1578048800e546a1effb2d76831e66e92e7fdbdb9b257510e471dfa43c0dd0c",
      upgrades=restore_read_bounds)
patch("backup-remote-BAfNoQWq.mjs", "674707b2c4788f0d1be85b7f4dba7c97b93cef5c0da7c6d2aadc307efdc08b2c",
      "4648a70aed9f6daffec41d420a912874c5342d78705f564106b319504841c05a", [
    ('import path from', 'import { downloadBackup } ' + admission + 'import path from'),
    ('await pipeline(body, createWriteStream(archive, {\n\t\t\tflags: "wx",\n\t\t\tmode: 384\n\t\t}));',
     'await downloadBackup(body, archive, createWriteStream);'),
])

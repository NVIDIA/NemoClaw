// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { ARCHIVE_STAGING_PRELUDE } from "./managed-worker-archive.mts";

export function backupPrepareGuard(resolver: string): readonly [string, string] {
  return [
    "async function prepareBackupArchive(",
    `async function prepareBackupArchive(nemoclawArchive,nemoclawSnapshots){
${ARCHIVE_STAGING_PRELUDE}
const nemoclawOriginal=${resolver}(nemoclawArchive);
const nemoclawInput=await nemoclawStageArchive(nemoclawOriginal,"backup");
try{const nemoclawPrepared=await nemoclawNativePrepareBackup(nemoclawInput.archivePath,nemoclawSnapshots);return {...nemoclawPrepared,result:{...nemoclawPrepared.result,archivePath:nemoclawOriginal},validatedArchivePath:nemoclawInput.archivePath,dispose:nemoclawInput.dispose}}
catch(nemoclawError){await nemoclawInput.dispose();throw nemoclawError}
}
async function nemoclawNativePrepareBackup(`,
  ];
}

export function backupVerifyGuard(original: string): readonly [string, string] {
  return [
    original,
    `async function verifyBackupArchive(...nemoclawArgs){const nemoclawPrepared=await prepareBackupArchive(...nemoclawArgs);try{return nemoclawPrepared.result}finally{await nemoclawPrepared.dispose()}}`,
  ];
}

export const EMBEDDED_BACKUP_GUARDS = [
  backupPrepareGuard("resolveUserPath"),
  backupVerifyGuard(
    "async function verifyBackupArchive(Ot,Kt=[]){return(await prepareBackupArchive(Ot,Kt)).result}",
  ),
  [
    "let{result:_n,hardlinkTargets:Dn,symbolicLinks:kn,regularFileExtractionBytes:Pn}=await prepareBackupArchive(Kt.archive);",
    "const nemoclawPrepared=await prepareBackupArchive(Kt.archive);try{let{result:_n,hardlinkTargets:Dn,symbolicLinks:kn,regularFileExtractionBytes:Pn}=nemoclawPrepared;",
  ],
  [
    "await extractBackupArchive(_n.archivePath,Zt,Dn,",
    "await extractBackupArchive(nemoclawPrepared.validatedArchivePath,Zt,Dn,",
  ],
  [
    "return Kt.json?writeRuntimeJson(Ot,Ln):Ot.log(formatRestoreResult(Ln)),Ln}var",
    "return Kt.json?writeRuntimeJson(Ot,Ln):Ot.log(formatRestoreResult(Ln)),Ln}finally{await nemoclawPrepared.dispose()}}var",
  ],
] as const;

export const SPLIT_BACKUP_VERIFY_GUARDS = [
  backupPrepareGuard("i"),
  backupVerifyGuard(
    "async function verifyBackupArchive(e,t=[]){return(await prepareBackupArchive(e,t)).result}",
  ),
] as const;

export const SPLIT_BACKUP_RESTORE_GUARDS = [
  [
    "let{result:r,hardlinkTargets:i,symbolicLinks:a,regularFileExtractionBytes:o}=await T(t.archive);",
    "const nemoclawPrepared=await T(t.archive);try{let{result:r,hardlinkTargets:i,symbolicLinks:a,regularFileExtractionBytes:o}=nemoclawPrepared;",
  ],
  [
    "await extractBackupArchive(r.archivePath,n,i,",
    "await extractBackupArchive(nemoclawPrepared.validatedArchivePath,n,i,",
  ],
  [
    "return t.json?l(e,u):e.log(formatRestoreResult(u)),u}var",
    "return t.json?l(e,u):e.log(formatRestoreResult(u)),u}finally{await nemoclawPrepared.dispose()}}var",
  ],
] as const;

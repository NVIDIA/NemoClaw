// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { ARCHIVE_STAGING_PRELUDE } from "./managed-worker-archive.mts";

export const EMBEDDED_BACKUP_VERIFY_READ_GUARDS = [
  [
    "Ct({file:Ot,gzip:!0,maxDecompressionRatio:BACKUP_MAX_DECOMPRESSION_RATIO",
    "Ct({file:Ot,maxReadSize:4096,gzip:!0,maxDecompressionRatio:BACKUP_MAX_DECOMPRESSION_RATIO",
  ],
  [
    "Ct({file:Ot.archivePath,gzip:!0,maxDecompressionRatio:BACKUP_MAX_DECOMPRESSION_RATIO",
    "Ct({file:Ot.archivePath,maxReadSize:4096,gzip:!0,maxDecompressionRatio:BACKUP_MAX_DECOMPRESSION_RATIO",
  ],
  [
    "So({file:Ot.archivePath,gzip:!0,maxDecompressionRatio:BACKUP_MAX_DECOMPRESSION_RATIO",
    "So({file:Ot.archivePath,maxReadSize:4096,gzip:!0,maxDecompressionRatio:BACKUP_MAX_DECOMPRESSION_RATIO",
  ],
] as const;

export function backupPrepareGuard(resolver: string): readonly [string, string] {
  return [
    "async function prepareBackupArchive(",
    `async function prepareBackupArchive(nemoclawArchive,nemoclawSnapshots){
${ARCHIVE_STAGING_PRELUDE}
const nemoclawOriginal=${resolver}(nemoclawArchive);
let nemoclawInput;
try{nemoclawInput=await nemoclawStageArchive(nemoclawOriginal,"backup");const nemoclawPrepared=await nemoclawNativePrepareBackup(nemoclawInput.archivePath,nemoclawSnapshots);return {...nemoclawPrepared,result:{...nemoclawPrepared.result,archivePath:nemoclawOriginal},validatedArchivePath:nemoclawInput.archivePath,dispose:nemoclawInput.dispose}}
catch(nemoclawError){let nemoclawDetail=nemoclawError instanceof Error?nemoclawError.message:String(nemoclawError);if(nemoclawInput)nemoclawDetail=nemoclawDetail.split(nemoclawInput.archivePath).join(nemoclawOriginal);const nemoclawFailure=new Error("Backup archive verification failed: "+nemoclawOriginal+". "+nemoclawDetail,{cause:nemoclawError});if(nemoclawInput){try{await nemoclawInput.dispose()}catch(nemoclawCleanupError){throw new AggregateError([nemoclawFailure,nemoclawCleanupError],nemoclawFailure.message+"; staging cleanup failed",{cause:nemoclawFailure})}}throw nemoclawFailure}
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
    "const nemoclawPrepared=await prepareBackupArchive(Kt.archive);let nemoclawCleanupAttempted=false;try{let{result:_n,hardlinkTargets:Dn,symbolicLinks:kn,regularFileExtractionBytes:Pn}=nemoclawPrepared;",
  ],
  [
    "await extractBackupArchive(_n.archivePath,Zt,Dn,",
    "await extractBackupArchive(nemoclawPrepared.validatedArchivePath,Zt,Dn,",
  ],
  [
    "return Kt.json?writeRuntimeJson(Ot,Ln):Ot.log(formatRestoreResult(Ln)),Ln}var",
    'nemoclawCleanupAttempted=true;try{await nemoclawPrepared.dispose()}catch(nemoclawError){console.error("Backup restore completed, but staging cleanup failed; do not retry the restore");throw Object.assign(new Error("Backup restore completed, but staging cleanup failed; do not retry the restore",{cause:nemoclawError}),{code:"NEMOCLAW_RESTORE_APPLIED_CLEANUP_FAILED",restoreCompleted:true})}return Kt.json?writeRuntimeJson(Ot,Ln):Ot.log(formatRestoreResult(Ln)),Ln}catch(nemoclawError){if(!nemoclawCleanupAttempted){nemoclawCleanupAttempted=true;try{await nemoclawPrepared.dispose()}catch(nemoclawCleanupError){throw new AggregateError([nemoclawError,nemoclawCleanupError],"Backup restore and staging cleanup failed",{cause:nemoclawError})}}throw nemoclawError}finally{if(!nemoclawCleanupAttempted)await nemoclawPrepared.dispose()}}var',
  ],
  ...EMBEDDED_BACKUP_VERIFY_READ_GUARDS,
  [
    "So({file:Ot,gzip:!0,maxDecompressionRatio:BACKUP_MAX_DECOMPRESSION_RATIO",
    "So({file:Ot,maxReadSize:4096,gzip:!0,maxDecompressionRatio:BACKUP_MAX_DECOMPRESSION_RATIO",
  ],
] as const;

export const SPLIT_BACKUP_VERIFY_GUARDS = [
  backupPrepareGuard("i"),
  backupVerifyGuard(
    "async function verifyBackupArchive(e,t=[]){return(await prepareBackupArchive(e,t)).result}",
  ),
  [
    "T({file:e,gzip:!0,maxDecompressionRatio:N",
    "T({file:e,maxReadSize:4096,gzip:!0,maxDecompressionRatio:N",
  ],
  [
    "T({file:e.archivePath,gzip:!0,maxDecompressionRatio:N",
    "T({file:e.archivePath,maxReadSize:4096,gzip:!0,maxDecompressionRatio:N",
  ],
  [
    "C({file:e.archivePath,gzip:!0,maxDecompressionRatio:N",
    "C({file:e.archivePath,maxReadSize:4096,gzip:!0,maxDecompressionRatio:N",
  ],
] as const;

export const SPLIT_BACKUP_RESTORE_GUARDS = [
  [
    "let{result:r,hardlinkTargets:i,symbolicLinks:a,regularFileExtractionBytes:o}=await T(t.archive);",
    "const nemoclawPrepared=await T(t.archive);let nemoclawCleanupAttempted=false;try{let{result:r,hardlinkTargets:i,symbolicLinks:a,regularFileExtractionBytes:o}=nemoclawPrepared;",
  ],
  [
    "await extractBackupArchive(r.archivePath,n,i,",
    "await extractBackupArchive(nemoclawPrepared.validatedArchivePath,n,i,",
  ],
  [
    "return t.json?l(e,u):e.log(formatRestoreResult(u)),u}var",
    'nemoclawCleanupAttempted=true;try{await nemoclawPrepared.dispose()}catch(nemoclawError){console.error("Backup restore completed, but staging cleanup failed; do not retry the restore");throw Object.assign(new Error("Backup restore completed, but staging cleanup failed; do not retry the restore",{cause:nemoclawError}),{code:"NEMOCLAW_RESTORE_APPLIED_CLEANUP_FAILED",restoreCompleted:true})}return t.json?l(e,u):e.log(formatRestoreResult(u)),u}catch(nemoclawError){if(!nemoclawCleanupAttempted){nemoclawCleanupAttempted=true;try{await nemoclawPrepared.dispose()}catch(nemoclawCleanupError){throw new AggregateError([nemoclawError,nemoclawCleanupError],"Backup restore and staging cleanup failed",{cause:nemoclawError})}}throw nemoclawError}finally{if(!nemoclawCleanupAttempted)await nemoclawPrepared.dispose()}}var',
  ],
  [
    "h({file:e,gzip:!0,maxDecompressionRatio:x",
    "h({file:e,maxReadSize:4096,gzip:!0,maxDecompressionRatio:x",
  ],
] as const;

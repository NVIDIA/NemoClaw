// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";
import { stripTypeScriptTypes } from "node:module";

// Archived workers execute from a content-addressed cache, away from dist.
// Carry the same validator with them instead of resolving a writable sidecar.
let helper = fs.readFileSync(path.join(import.meta.dirname, "managed-archive.mts"), "utf8");
const python = fs.readFileSync(
  path.join(import.meta.dirname, "validate-managed-archive.py"),
  "utf8",
);
const validatorLoader =
  'const validatorPath = path.join(import.meta.dirname, "validate-managed-archive.py");\nconst validator = readFileSync(validatorPath, "utf8");';
if (helper.split(validatorLoader).length !== 2)
  throw new Error("Managed worker validator loader has drifted");
helper = helper.replace(validatorLoader, `const validator = ${JSON.stringify(python)};`);
const moduleUrl =
  "data:text/javascript;base64," +
  Buffer.from(stripTypeScriptTypes(helper, { mode: "strip" })).toString("base64");
const prelude = `const { stageBackupArchive: nemoclawStageArchive, readManagedTarFile: nemoclawReadFile, readManagedTar: nemoclawRead } = await import(${JSON.stringify(moduleUrl)});`;
export const ARCHIVE_STAGING_PRELUDE = prelude;

export const TAR_FILE_GUARD = `async function nemoclawTarFile(operation,options){
${prelude}
const nemoclawInput=await nemoclawStageArchive(options.file,"headers");
try{return await nemoclawReadFile(operation,{...options,file:nemoclawInput.archivePath})}finally{await nemoclawInput.dispose()}
}\n`;

export function workerManifestRead(original: string, file: string, parser: string) {
  return [
    original,
    `(await import(${JSON.stringify(moduleUrl)})).readManagedTar(${file},${parser})`,
  ] as const;
}

export function snapshotTarCall(original: string, operation: string) {
  return [
    original,
    original.replace(
      operation + "(",
      `(await import(${JSON.stringify(moduleUrl)})).readManagedTarFile(${operation},`,
    ),
  ] as const;
}

export const WORKER_MANIFEST_GUARD = [
  "async function readWorkerBundleArchiveManifest(",
  `${TAR_FILE_GUARD}async function readWorkerBundleArchiveManifest(nemoclawPath,nemoclawLimits){
${prelude}
const nemoclawInput=await nemoclawStageArchive(nemoclawPath,"worker");
try{return await nemoclawReadWorkerManifest(nemoclawInput.archivePath,nemoclawLimits)}finally{await nemoclawInput.dispose()}
}
async function nemoclawReadWorkerManifest(`,
] as const;

export const WORKER_EXTRACT_GUARD = [
  "async function extractWorkerBundleArchive(params) {",
  `async function extractWorkerBundleArchive(params) {
${prelude.replaceAll("nemoclawStageArchive", "nemoclawStageExtraction")}
const nemoclawInput=await nemoclawStageExtraction(params.tarballPath,"worker");
try{return await nemoclawExtractWorkerArchive({...params,tarballPath:nemoclawInput.archivePath})}finally{await nemoclawInput.dispose()}
}
async function nemoclawExtractWorkerArchive(params) {`,
] as const;

export const WORKER_NPM_EXTRACTION_GUARDS = {
  "sqlite-store.worker.mjs": [
    "await So({cwd:Pn,file:Dn,preservePaths:!1,strict:!0,strip:1})",
    "await nemoclawTarFile(So,{cwd:Pn,file:Dn,preservePaths:!1,strict:!0,strip:1})",
  ],
  "worker-chunk-CWah5oUB.mjs": [
    "await we({cwd:s,file:a,preservePaths:!1,strict:!0,strip:1})",
    "await nemoclawTarFile(we,{cwd:s,file:a,preservePaths:!1,strict:!0,strip:1})",
  ],
} as const;

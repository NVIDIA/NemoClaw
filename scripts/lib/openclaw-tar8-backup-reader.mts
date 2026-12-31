// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// Caller templates retain each runtime's manifest size and UTF-8 checks.
const originals = [
  'async function extractManifest(params) {\n\tlet manifestContentPromise;\n\tawait tar.t({\n\t\tfile: params.archivePath,\n\t\tgzip: true,\n\t\tmaxDecompressionRatio: BACKUP_MAX_DECOMPRESSION_RATIO,\n\t\tfilter: (entryPath) => entryPath === params.manifestEntryPath,\n\t\tonReadEntry: (entry) => {\n\t\t\tmanifestContentPromise = Promise.resolve(backupManifestSizeError(entry.size) ?? entry.concat().catch((error) => toStringifiedError(error)));\n\t\t}\n\t});\n\tif (!manifestContentPromise) throw new Error(`Archive is missing manifest entry: ${params.manifestEntryPath}`);\n\tconst content = await manifestContentPromise;\n\tif (content instanceof Error) throw content;\n\treturn content.toString("utf8");\n}',
  "async function extractManifest(Ot){let Zt;if(await Ct({file:Ot.archivePath,gzip:!0,maxDecompressionRatio:BACKUP_MAX_DECOMPRESSION_RATIO,filter:Zt=>Zt===Ot.manifestEntryPath,onReadEntry:Ot=>{Zt=Promise.resolve(backupManifestSizeError(Ot.size)??Ot.concat().catch(Ot=>toStringifiedError(Ot)))}}),!Zt)throw Error(`Archive is missing manifest entry: ${Ot.manifestEntryPath}`);let _n=await Zt;if(_n instanceof Error)throw _n;return _n.toString(`utf8`)}",
  "async function extractManifest(Ot){let Kt;if(await Ct({file:Ot.archivePath,gzip:!0,maxDecompressionRatio:BACKUP_MAX_DECOMPRESSION_RATIO,filter:Kt=>Kt===Ot.manifestEntryPath,onReadEntry:Ot=>{Kt=Promise.resolve(backupManifestSizeError(Ot.size)??Ot.concat().catch(Ot=>toStringifiedError(Ot)))}}),!Kt)throw Error(`Archive is missing manifest entry: ${Ot.manifestEntryPath}`);let Zt=await Kt;if(Zt instanceof Error)throw Zt;return Zt.toString(`utf8`)}",
  'async function extractManifest(params) {\n\tlet manifestContentPromise;\n\tawait tar.t({\n\t\tfile: params.archivePath,\n\t\tgzip: true,\n\t\tmaxDecompressionRatio: BACKUP_MAX_DECOMPRESSION_RATIO,\n\t\tfilter: (entryPath) => entryPath === params.manifestEntryPath,\n\t\tonReadEntry: (entry) => {\n\t\t\tmanifestContentPromise = Promise.resolve(backupManifestSizeError(entry.size) ?? entry.concat().catch((error) => toStringifiedError(error)));\n\t\t}\n\t});\n\tif (!manifestContentPromise) throw new Error(`Archive is missing manifest entry: ${params.manifestEntryPath}`);\n\tconst content = await manifestContentPromise;\n\tif (content instanceof Error) throw content;\n\tif (!isUtf8(content)) throw new Error("Backup manifest must be valid UTF-8.");\n\treturn content.toString("utf8");\n}',
  "async function extractManifest(Ot){let Kt;if(await Ct({file:Ot.archivePath,gzip:!0,maxDecompressionRatio:BACKUP_MAX_DECOMPRESSION_RATIO,filter:Kt=>Kt===Ot.manifestEntryPath,onReadEntry:Ot=>{Kt=Promise.resolve(backupManifestSizeError(Ot.size)??Ot.concat().catch(Ot=>toStringifiedError(Ot)))}}),!Kt)throw Error(`Archive is missing manifest entry: ${Ot.manifestEntryPath}`);let Zt=await Kt;if(Zt instanceof Error)throw Zt;if(!isUtf8(Zt))throw Error(`Backup manifest must be valid UTF-8.`);return Zt.toString(`utf8`)}",
  "async function extractManifest(e){let t;if(await T({file:e.archivePath,gzip:!0,maxDecompressionRatio:N,filter:t=>t===e.manifestEntryPath,onReadEntry:e=>{t=Promise.resolve(V(e.size)??e.concat().catch(e=>r(e)))}}),!t)throw Error(`Archive is missing manifest entry: ${e.manifestEntryPath}`);let n=await t;if(n instanceof Error)throw n;if(!G(n))throw Error(`Backup manifest must be valid UTF-8.`);return n.toString(`utf8`)}",
  'async function extractManifest(params) {\n\tlet manifestContentPromise;\n\tawait Ct({\n\t\tfile: params.archivePath,\n\t\tgzip: true,\n\t\tmaxDecompressionRatio: BACKUP_MAX_DECOMPRESSION_RATIO,\n\t\tfilter: (entryPath) => entryPath === params.manifestEntryPath,\n\t\tonReadEntry: (entry) => {\n\t\t\tmanifestContentPromise = Promise.resolve(backupManifestSizeError(entry.size) ?? entry.concat().catch((error) => toStringifiedError(error)));\n\t\t}\n\t});\n\tif (!manifestContentPromise) throw new Error(`Archive is missing manifest entry: ${params.manifestEntryPath}`);\n\tconst content = await manifestContentPromise;\n\tif (content instanceof Error) throw content;\n\treturn content.toString("utf8");\n}',
];

const variants = originals.flatMap((source) => [
  source,
  source.includes("file: params.archivePath,")
    ? source.replace(
        "file: params.archivePath,",
        "file: params.archivePath,\n\t\tmaxReadSize: 4096,",
      )
    : source.replace(/file:([\w$]+).archivePath,/, "file:$1.archivePath,maxReadSize:4096,"),
]);

function emitted(source: string, index: number): string {
  let updated = source.replace(
    /onReadEntry:\s*(\([^)]*\)|[\w$]+)\s*=>/,
    "onReadEntry: async $1 =>",
  );
  updated = updated.replace(/(\b[\w$]+\s*=\s*)Promise.resolve\(/, "$1await Promise.resolve(");
  updated = updated.replace(
    ".concat()",
    ".bytes().then(nemoclawBytes => Buffer.from(nemoclawBytes))",
  );
  if (updated === source || updated.includes(".concat()"))
    throw new Error("Unreviewed backup manifest body");
  return "/* nemoclaw: tar 8 backup manifest " + index + " */\n" + updated;
}

export function migrateTar8BackupReader(source: string): string {
  for (let index = 0; index < variants.length; index++) {
    const replacement = emitted(variants[index]!, index);
    if (source.includes(replacement)) {
      if (source.split(replacement).length !== 2) throw new Error("Ambiguous tar 8 backup reader");
      return source;
    }
  }
  for (let index = 0; index < variants.length; index++) {
    const before = variants[index]!;
    if (!source.includes(before)) continue;
    if (source.split(before).length !== 2) throw new Error("Ambiguous native backup reader");
    return source.replace(before, emitted(before, index));
  }
  throw new Error("Unreviewed OpenClaw backup manifest reader");
}

export function restoreTar8BackupReader(source: string): string {
  for (let index = 0; index < variants.length; index++) {
    const replacement = emitted(variants[index]!, index);
    if (!source.includes(replacement)) continue;
    if (source.split(replacement).length !== 2) throw new Error("Ambiguous tar 8 backup reader");
    return source.replace(replacement, variants[index]!);
  }
  throw new Error("Unreviewed migrated backup manifest reader");
}

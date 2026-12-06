// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { tar8WorkerManifestReader } from "./managed-tar8.mts";

// Reviewed caller bodies make archive-manifest verification reversible.
const originals = [
  'async function readWorkerBundleArchiveManifest(tarballPath, limits) {\n\tconst pending = [];\n\tconst paths = /* @__PURE__ */ new Set();\n\tlet expandedBytes = 0;\n\tconst parser = tar.list({\n\t\tstrict: true,\n\t\tmaxDepth: MAX_ARCHIVE_DEPTH,\n\t\tmaxDecompressionRatio: MAX_DECOMPRESSION_RATIO,\n\t\tonReadEntry(entry) {\n\t\t\ttry {\n\t\t\t\tconst entryPath = requireArchivePath(entry.path);\n\t\t\t\tif (paths.has(entryPath)) throw new Error(`Duplicate worker bundle archive path: ${entryPath}`);\n\t\t\t\tpaths.add(entryPath);\n\t\t\t\tif (paths.size > limits.maxEntries) throw new Error("Worker bundle archive exceeds its entry limit");\n\t\t\t\tif (!Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error(`Invalid worker bundle archive size: ${entryPath}`);\n\t\t\t\texpandedBytes += entry.size;\n\t\t\t\tif (!Number.isSafeInteger(expandedBytes) || expandedBytes > limits.maxExpandedBytes) throw new Error("Worker bundle archive exceeds its expanded byte limit");\n\t\t\t\tconst hash = createHash("sha256");\n\t\t\t\tconst item = {\n\t\t\t\t\tpath: entryPath,\n\t\t\t\t\tmode: entry.mode,\n\t\t\t\t\theaderSize: entry.size,\n\t\t\t\t\tactualSize: 0,\n\t\t\t\t\ttype: entry.type\n\t\t\t\t};\n\t\t\t\tpending.push(item);\n\t\t\t\tentry.on("data", (chunk) => {\n\t\t\t\t\titem.actualSize += chunk.byteLength;\n\t\t\t\t\thash.update(chunk);\n\t\t\t\t});\n\t\t\t\tentry.on("end", () => {\n\t\t\t\t\titem.sha256 = hash.digest("hex");\n\t\t\t\t});\n\t\t\t\tentry.on("error", (error) => {\n\t\t\t\t\titem.error = error instanceof Error ? error : new Error(String(error));\n\t\t\t\t});\n\t\t\t} catch (error) {\n\t\t\t\tparser.abort(error instanceof Error ? error : new Error(String(error)));\n\t\t\t}\n\t\t}\n\t});\n\ttry {\n\t\tawait pipeline(createReadStream(tarballPath, { highWaterMark: 16777216 }), parser);\n\t} catch (error) {\n\t\tparser.abort(error instanceof Error ? error : new Error(String(error)));\n\t\tthrow error;\n\t}\n\treturn pending.map((entry) => {\n\t\tif (entry.error) throw entry.error;\n\t\tif (entry.type !== "File" || entry.mode === void 0 || entry.actualSize !== entry.headerSize || entry.sha256 === void 0) throw new Error(`Invalid worker bundle tar entry: ${entry.path}`);\n\t\treturn {\n\t\t\tpath: entry.path,\n\t\t\tmode: process.platform === "win32" ? 448 : entry.mode,\n\t\t\tsize: entry.actualSize,\n\t\t\tsha256: entry.sha256\n\t\t};\n\t}).toSorted((left, right) => compareWorkerBundlePaths(left.path, right.path));\n}',
  "async function readWorkerBundleArchiveManifest(Ot,Zt){let _n=[],Dn=new Set,kn=0,Pn=Ct({strict:!0,maxDepth:MAX_ARCHIVE_DEPTH,maxDecompressionRatio:MAX_DECOMPRESSION_RATIO,onReadEntry(Ot){try{let Pn=requireArchivePath(Ot.path);if(Dn.has(Pn))throw Error(`Duplicate worker bundle archive path: ${Pn}`);if(Dn.add(Pn),Dn.size>Zt.maxEntries)throw Error(`Worker bundle archive exceeds its entry limit`);if(!Number.isSafeInteger(Ot.size)||Ot.size<0)throw Error(`Invalid worker bundle archive size: ${Pn}`);if(kn+=Ot.size,!Number.isSafeInteger(kn)||kn>Zt.maxExpandedBytes)throw Error(`Worker bundle archive exceeds its expanded byte limit`);let Fn=createHash(`sha256`),Ln={path:Pn,mode:Ot.mode,headerSize:Ot.size,actualSize:0,type:Ot.type};_n.push(Ln),Ot.on(`data`,Ot=>{Ln.actualSize+=Ot.byteLength,Fn.update(Ot)}),Ot.on(`end`,()=>{Ln.sha256=Fn.digest(`hex`)}),Ot.on(`error`,Ot=>{Ln.error=Ot instanceof Error?Ot:Error(String(Ot))})}catch(Ot){Pn.abort(Ot instanceof Error?Ot:Error(String(Ot)))}}});try{await pipeline$1(createReadStream(Ot,{highWaterMark:16777216}),Pn)}catch(Ot){throw Pn.abort(Ot instanceof Error?Ot:Error(String(Ot))),Ot}return _n.map(Ot=>{if(Ot.error)throw Ot.error;if(Ot.type!==`File`||Ot.mode===void 0||Ot.actualSize!==Ot.headerSize||Ot.sha256===void 0)throw Error(`Invalid worker bundle tar entry: ${Ot.path}`);return{path:Ot.path,mode:process.platform===`win32`?448:Ot.mode,size:Ot.actualSize,sha256:Ot.sha256}}).toSorted((Ot,Zt)=>compareWorkerBundlePaths(Ot.path,Zt.path))}",
  "async function readWorkerBundleArchiveManifest(Ot,Kt){let Zt=[],_n=/* @__PURE__ */ new Set,Dn=0,kn=Ct({strict:!0,maxDepth:MAX_ARCHIVE_DEPTH,maxDecompressionRatio:MAX_DECOMPRESSION_RATIO,onReadEntry(Ot){try{let kn=requireArchivePath(Ot.path);if(_n.has(kn))throw Error(`Duplicate worker bundle archive path: ${kn}`);if(_n.add(kn),_n.size>Kt.maxEntries)throw Error(`Worker bundle archive exceeds its entry limit`);if(!Number.isSafeInteger(Ot.size)||Ot.size<0)throw Error(`Invalid worker bundle archive size: ${kn}`);if(Dn+=Ot.size,!Number.isSafeInteger(Dn)||Dn>Kt.maxExpandedBytes)throw Error(`Worker bundle archive exceeds its expanded byte limit`);let Pn=createHash(`sha256`),Fn={path:kn,mode:Ot.mode,headerSize:Ot.size,actualSize:0,type:Ot.type};Zt.push(Fn),Ot.on(`data`,Ot=>{Fn.actualSize+=Ot.byteLength,Pn.update(Ot)}),Ot.on(`end`,()=>{Fn.sha256=Pn.digest(`hex`)}),Ot.on(`error`,Ot=>{Fn.error=Ot instanceof Error?Ot:Error(String(Ot))})}catch(Ot){kn.abort(Ot instanceof Error?Ot:Error(String(Ot)))}}});try{await pipeline$1(createReadStream(Ot,{highWaterMark:16777216}),kn)}catch(Ot){throw kn.abort(Ot instanceof Error?Ot:Error(String(Ot))),Ot}return Zt.map(Ot=>{if(Ot.error)throw Ot.error;if(Ot.type!==`File`||Ot.mode===void 0||Ot.actualSize!==Ot.headerSize||Ot.sha256===void 0)throw Error(`Invalid worker bundle tar entry: ${Ot.path}`);return{path:Ot.path,mode:process.platform===`win32`?448:Ot.mode,size:Ot.actualSize,sha256:Ot.sha256}}).toSorted((Ot,Kt)=>compareWorkerBundlePaths(Ot.path,Kt.path))}",
  "async function readWorkerBundleArchiveManifest(e,t){let r=[],i=/* @__PURE__ */ new Set,a=0,o=Te({strict:!0,maxDepth:Ue,maxDecompressionRatio:We,onReadEntry(e){try{let n=requireArchivePath(e.path);if(i.has(n))throw Error(`Duplicate worker bundle archive path: ${n}`);if(i.add(n),i.size>t.maxEntries)throw Error(`Worker bundle archive exceeds its entry limit`);if(!Number.isSafeInteger(e.size)||e.size<0)throw Error(`Invalid worker bundle archive size: ${n}`);if(a+=e.size,!Number.isSafeInteger(a)||a>t.maxExpandedBytes)throw Error(`Worker bundle archive exceeds its expanded byte limit`);let o=T(`sha256`),s={path:n,mode:e.mode,headerSize:e.size,actualSize:0,type:e.type};r.push(s),e.on(`data`,e=>{s.actualSize+=e.byteLength,o.update(e)}),e.on(`end`,()=>{s.sha256=o.digest(`hex`)}),e.on(`error`,e=>{s.error=e instanceof Error?e:Error(String(e))})}catch(e){o.abort(e instanceof Error?e:Error(String(e)))}}});try{await Le(C(e,{highWaterMark:16777216}),o)}catch(e){throw o.abort(e instanceof Error?e:Error(String(e))),e}return r.map(e=>{if(e.error)throw e.error;if(e.type!==`File`||e.mode===void 0||e.actualSize!==e.headerSize||e.sha256===void 0)throw Error(`Invalid worker bundle tar entry: ${e.path}`);return{path:e.path,mode:process.platform===`win32`?448:e.mode,size:e.actualSize,sha256:e.sha256}}).toSorted((e,t)=>n(e.path,t.path))}",
  'async function readWorkerBundleArchiveManifest(tarballPath, limits) {\n\tconst pending = [];\n\tconst paths = /* @__PURE__ */ new Set();\n\tlet expandedBytes = 0;\n\tconst parser = Ct({\n\t\tstrict: true,\n\t\tmaxDepth: MAX_ARCHIVE_DEPTH,\n\t\tmaxDecompressionRatio: MAX_DECOMPRESSION_RATIO,\n\t\tonReadEntry(entry) {\n\t\t\ttry {\n\t\t\t\tconst entryPath = requireArchivePath(entry.path);\n\t\t\t\tif (paths.has(entryPath)) throw new Error(`Duplicate worker bundle archive path: ${entryPath}`);\n\t\t\t\tpaths.add(entryPath);\n\t\t\t\tif (paths.size > limits.maxEntries) throw new Error("Worker bundle archive exceeds its entry limit");\n\t\t\t\tif (!Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error(`Invalid worker bundle archive size: ${entryPath}`);\n\t\t\t\texpandedBytes += entry.size;\n\t\t\t\tif (!Number.isSafeInteger(expandedBytes) || expandedBytes > limits.maxExpandedBytes) throw new Error("Worker bundle archive exceeds its expanded byte limit");\n\t\t\t\tconst hash = createHash("sha256");\n\t\t\t\tconst item = {\n\t\t\t\t\tpath: entryPath,\n\t\t\t\t\tmode: entry.mode,\n\t\t\t\t\theaderSize: entry.size,\n\t\t\t\t\tactualSize: 0,\n\t\t\t\t\ttype: entry.type\n\t\t\t\t};\n\t\t\t\tpending.push(item);\n\t\t\t\tentry.on("data", (chunk) => {\n\t\t\t\t\titem.actualSize += chunk.byteLength;\n\t\t\t\t\thash.update(chunk);\n\t\t\t\t});\n\t\t\t\tentry.on("end", () => {\n\t\t\t\t\titem.sha256 = hash.digest("hex");\n\t\t\t\t});\n\t\t\t\tentry.on("error", (error) => {\n\t\t\t\t\titem.error = error instanceof Error ? error : new Error(String(error));\n\t\t\t\t});\n\t\t\t} catch (error) {\n\t\t\t\tparser.abort(error instanceof Error ? error : new Error(String(error)));\n\t\t\t}\n\t\t}\n\t});\n\ttry {\n\t\tawait pipeline$1(createReadStream(tarballPath, { highWaterMark: 16777216 }), parser);\n\t} catch (error) {\n\t\tparser.abort(error instanceof Error ? error : new Error(String(error)));\n\t\tthrow error;\n\t}\n\treturn pending.map((entry) => {\n\t\tif (entry.error) throw entry.error;\n\t\tif (entry.type !== "File" || entry.mode === void 0 || entry.actualSize !== entry.headerSize || entry.sha256 === void 0) throw new Error(`Invalid worker bundle tar entry: ${entry.path}`);\n\t\treturn {\n\t\t\tpath: entry.path,\n\t\t\tmode: process.platform === "win32" ? 448 : entry.mode,\n\t\t\tsize: entry.actualSize,\n\t\t\tsha256: entry.sha256\n\t\t};\n\t}).toSorted((left, right) => compareWorkerBundlePaths(left.path, right.path));\n}',
];

const variants = originals.flatMap((source) =>
  [
    source,
    source.replace("readWorkerBundleArchiveManifest(", "nemoclawReadWorkerManifest("),
  ].flatMap((body) => [
    body,
    body.replace(/highWaterMark: ?16777216/g, (match) =>
      match.includes(" ") ? "highWaterMark: 4096" : "highWaterMark:4096",
    ),
  ]),
);

function emitted(index: number, moduleUrl: string): string {
  const name = variants[index]!.startsWith("async function nemoclawReadWorkerManifest(")
    ? "nemoclawReadWorkerManifest"
    : "readWorkerBundleArchiveManifest";
  return (
    "/* nemoclaw: tar 8 worker manifest " +
    index +
    " */\n" +
    tar8WorkerManifestReader(moduleUrl).replace("nemoclawTar8WorkerManifest(", name + "(")
  );
}

export function migrateTar8WorkerReader(source: string, moduleUrl: string): string {
  for (let index = 0; index < variants.length; index++) {
    const replacement = emitted(index, moduleUrl);
    if (source.includes(replacement)) {
      if (source.split(replacement).length !== 2) throw new Error("Ambiguous tar 8 worker reader");
      return source;
    }
  }
  for (let index = 0; index < variants.length; index++) {
    const before = variants[index]!;
    if (!source.includes(before)) continue;
    if (source.split(before).length !== 2) throw new Error("Ambiguous native worker reader");
    return source.replace(before, emitted(index, moduleUrl));
  }
  throw new Error("Unreviewed OpenClaw worker manifest reader");
}

export function restoreTar8WorkerReader(source: string, moduleUrl: string): string {
  for (let index = 0; index < variants.length; index++) {
    const replacement = emitted(index, moduleUrl);
    if (!source.includes(replacement)) continue;
    if (source.split(replacement).length !== 2) throw new Error("Ambiguous tar 8 worker reader");
    return source.replace(replacement, variants[index]!);
  }
  throw new Error("Unreviewed migrated worker manifest reader");
}

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { prepareRealOpenClawWorkerDirectory } from "./openclaw-real-worker-directory.ts";
import { archive, linkDepthEntries, record } from "./backup-archive-fixture.ts";

const runtime = path.resolve(process.argv[2]!);
const dist = path.join(runtime, "node_modules/openclaw/dist");
const version = JSON.parse(fs.readFileSync(path.join(dist, "../package.json"), "utf8")).version;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-embedded-proof-"));
try {
  fs.symlinkSync(path.join(runtime, "node_modules"), path.join(scratch, "node_modules"), "dir");
  const staged = prepareRealOpenClawWorkerDirectory({ dist, tmp: scratch, timeoutMs: 30_000 });
  const directory = staged.archived ? staged.directory : path.join(scratch, "worker");
  if (!staged.archived) fs.cpSync(staged.directory, directory, { recursive: true });
  const asset = "b/payload/posix/config";
  const valid = gzipSync(
    archive([{ name: asset + "/payload", body: Buffer.from("saved") }], {
      schemaVersion: 1,
      archiveRoot: "b",
      createdAt: "2026-12-02T00:00:00Z",
      platform: "linux",
      assets: [{ kind: "state", sourcePath: "/config", archivePath: asset }],
    }),
  );
  const invalid = gzipSync(
    archive([
      { name: "GlobalHeader", type: "g", body: record("linkpath", "outside") },
      { name: asset + "/payload" },
    ]),
  );
  const input = path.join(scratch, "input.tgz");
  fs.writeFileSync(path.join(scratch, "valid.tgz"), valid);
  fs.writeFileSync(path.join(scratch, "invalid.tgz"), invalid);
  fs.writeFileSync(path.join(scratch, "deep.tgz"), gzipSync(archive(linkDepthEntries(65, "gnu"))));
  const layouts =
    version === "2026.10.5"
      ? ["embedded", "split"]
      : version === "2026.9.7"
        ? ["embedded", "sqlite"]
        : ["embedded"];
  for (const layout of layouts) {
    const modulePath = path.join(
      directory,
      version === "2026.10.5" || layout === "sqlite" ? "sqlite-store.worker.mjs" : "worker.mjs",
    );
    const proofModule = path.join(directory, ".nemoclaw-backup-proof.mjs");
    if (layout !== "split") {
      const source = fs.readFileSync(modulePath, "utf8");
      fs.writeFileSync(
        proofModule,
        source +
          "\ninit_bundle(); export { verifyPublishedNpmRelease, hashWorkerBundleManifest, " +
          (version === "2026.9.5"
            ? "WORKER_DEPLOY_ARTIFACT_PATHS"
            : "WORKER_BUNDLE_ARTIFACT_PATHS") +
          " as workerPaths };\n" +
          "\ninit_backup_verify(); init_worker_bundle_archive(); export { verifyBackupArchive, readWorkerBundleArchiveManifest };\n" +
          (version === "2026.10.5"
            ? "init_backup_restore(); export { backupRestoreCommand };\n"
            : ""),
      );
    }
    const readerModule = path.join(directory, ".nemoclaw-worker-reader-proof.mjs");
    if (layout === "split")
      fs.writeFileSync(
        readerModule,
        fs.readFileSync(path.join(directory, "worker-chunk-CWah5oUB.mjs"), "utf8") +
          "\nGe(); Ze(); export { readWorkerBundleArchiveManifest, verifyPublishedNpmRelease, a as workerPaths, o as hashWorkerBundleManifest };\n",
      );
    const child = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
import { qualifyBootstrap } from ${JSON.stringify(new URL("./managed-bootstrap-archive-proof.mts", import.meta.url).href)};
process.setUncaughtExceptionCaptureCallback(error=>{fs.writeSync(2,String(error.stack));process.exit(1)});
process.argv=[process.argv[0],process.argv[1],'--internal-worker-prewarm'];
const scratch=${JSON.stringify(scratch)};
process.env.TMPDIR=scratch+'/input-scratch';fs.mkdirSync(process.env.TMPDIR);
process.env.HOME=scratch+'/home';fs.mkdirSync(process.env.HOME,{recursive:true});
process.env.OPENCLAW_STATE_DIR=process.env.HOME+'/state';
let verify,restore,reader;
${layout === "split" ? `await import(pathToFileURL(${JSON.stringify(path.join(directory, "worker.mjs"))}));const v=await import(pathToFileURL(${JSON.stringify(path.join(directory, "worker-chunk-CcNAmR8X.mjs"))}));v.n();verify=v.i;restore=(await import(pathToFileURL(${JSON.stringify(path.join(directory, "worker-chunk-kgC3KwOH.mjs"))}))).backupRestoreCommand;reader=(await import(pathToFileURL(${JSON.stringify(readerModule)}))).readWorkerBundleArchiveManifest;` : `const m=await import(pathToFileURL(${JSON.stringify(proofModule)}));verify=m.verifyBackupArchive;restore=m.backupRestoreCommand;reader=m.readWorkerBundleArchiveManifest;`}
${version === "2026.10.5" ? "assert.equal(typeof restore,'function','Missing required backup restore export');" : "assert.equal(restore,undefined,'Older layouts are verification-only');"}
const input=${JSON.stringify(input)};
fs.copyFileSync(scratch+'/invalid.tgz',input);
await assert.rejects(verify(input),/Global PAX headers cannot change entry identity/);
await assert.rejects(reader(input,{maxEntries:20,maxExpandedBytes:20000}),/Global PAX headers cannot change entry identity/);
if(restore) await assert.rejects(restore({log(){}},{archive:input,target:scratch+'/denied-'+${JSON.stringify(layout)},json:true}),/Global PAX headers cannot change entry identity/);
fs.copyFileSync(scratch+'/deep.tgz',input);
await assert.rejects(verify(input),/Archive path exceeds its depth limit/);
await assert.rejects(reader(input,{maxEntries:20,maxExpandedBytes:20000}),/Links are not allowed/);
if (restore) {
  const target=scratch+'/denied-depth-'+${JSON.stringify(layout)};
  await assert.rejects(restore({log(){}},{archive:input,target,json:true}),/Archive path exceeds its depth limit/);
  assert(!fs.existsSync(target) || fs.readdirSync(target).length===0);
}
assert.deepEqual(fs.readdirSync(process.env.TMPDIR),[]);
fs.copyFileSync(scratch+'/valid.tgz',input);
assert.equal((await verify(input)).archivePath,input);
assert.equal((await reader(input,{maxEntries:20,maxExpandedBytes:20000})).length,2);
if(restore){const target=scratch+'/restored-'+${JSON.stringify(layout)};await restore({log(){}},{archive:input,target,json:true});assert.equal(fs.readFileSync(target+'/b/payload/posix/config/payload','utf8'),'saved');}
if(restore){
 const originalRm=fsp.rm;let cleanupFailures=0;const log=[];
 const target=scratch+'/cleanup-failure-'+${JSON.stringify(layout)};
 fsp.rm=async(target,...args)=>{if(String(target).includes('/nemoclaw-backup-input-')){cleanupFailures++;throw new Error('forced cleanup failure')}return originalRm(target,...args)};
 syncBuiltinESMExports();
 try{
  await assert.rejects(restore({log(value){log.push(value)}},{archive:input,target,json:false}),error=>{
   assert.equal(error.code,'NEMOCLAW_RESTORE_APPLIED_CLEANUP_FAILED');
   assert.equal(error.restoreCompleted,true);
   assert.match(error.message,/do not retry the restore/);return true;
  });
 }finally{fsp.rm=originalRm;syncBuiltinESMExports();}
 assert.equal(cleanupFailures,1);assert.deepEqual(log,[]);
 assert.equal(fs.readFileSync(target+'/b/payload/posix/config/payload','utf8'),'saved');
 const payload=target+'/b/payload/posix/config/payload';
 const beforeRetry=fs.statSync(payload,{bigint:true});
 await assert.rejects(restore({log(value){log.push(value)}},{archive:input,target,json:false}),/Backup restore target directory must be empty/);
 const afterRetry=fs.statSync(payload,{bigint:true});
 assert.equal(afterRetry.ino,beforeRetry.ino);assert.equal(afterRetry.mtimeNs,beforeRetry.mtimeNs);
 assert.equal(fs.readFileSync(payload,'utf8'),'saved');assert.deepEqual(log,[]);
 const retained=fs.readdirSync(process.env.TMPDIR);assert.equal(retained.length,1);
 assert.match(retained[0],/^nemoclaw-backup-input-/);
 fs.rmSync(process.env.TMPDIR+'/'+retained[0],{recursive:true});
}
assert.deepEqual(fs.readdirSync(process.env.TMPDIR),[]);
fs.rmdirSync(process.env.TMPDIR);
process.env.TMPDIR=scratch+'/bootstrap-'+${JSON.stringify(layout)};
fs.mkdirSync(process.env.TMPDIR);
const bundle=await import(pathToFileURL(${JSON.stringify(layout === "split" ? readerModule : proofModule)}));
await qualifyBootstrap(${JSON.stringify(version)},scratch,bundle.workerPaths,bundle.hashWorkerBundleManifest,bundle.verifyPublishedNpmRelease);

console.log('GHSA-xm6h-2993-3ch9 embedded backup '+${JSON.stringify(layout)}+': backup, worker manifest and npm bootstrap denial, cleanup and valid retry passed');process.exit(0);
`;
    const workerHost = `import { Worker } from 'node:worker_threads';
const worker=new Worker(new URL('data:text/javascript,'+encodeURIComponent(${JSON.stringify(child)})));
worker.on('error',error=>{console.error(error.stack);process.exitCode=1});
worker.on('exit',code=>{process.exitCode=code});`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", workerHost], {
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
    });
    assert.ifError(result.error);
    assert.equal(
      result.status,
      0,
      result.stderr.replace(/data:text\/javascript[^\s]*/g, "<data-url>"),
    );
    process.stdout.write(result.stdout);
  }
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}

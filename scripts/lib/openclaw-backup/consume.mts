// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// The parent owns temporary files so a killed SQLite verifier or extractor
// cannot leave a partial restore or a downloaded credential-bearing archive.
import fs from "node:fs/promises";

// The installer verifies these package modules against the reviewed distribution.
const restoreModule = "../dist/backup-restore-BdAeSNgA.mjs";
const verifyModule = "../dist/backup-verify-cuxjlRVP.mjs";

const [archive, requestFile, resultFile] = process.argv.slice(2);
const options = JSON.parse(await fs.readFile(requestFile, "utf8"));
try {
  let result;
  if (options.target) {
    const { restorePreparedBackup } = await import(restoreModule);
    result = await restorePreparedBackup({ log() {} }, { archive, target: options.target });
  } else {
    const { n: prepare } = await import(verifyModule);
    result = (await prepare(archive, options.requiredSnapshots)).result;
  }
  await fs.writeFile(resultFile, JSON.stringify(result), { flag: "wx", mode: 0o600 });
} catch (error) {
  process.stderr.write(String(error instanceof Error ? error.message : error).slice(0, 1024));
  process.exitCode = 1;
}

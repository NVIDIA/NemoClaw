// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { windowsNpmCli } from "../../scripts/checks/validation-command.mts";

export interface FixtureLock {
  packages: Record<
    string,
    {
      name?: string;
      version?: string;
      resolved?: string;
      integrity?: string;
      dependencies?: Record<string, string>;
    }
  >;
}

/** Exercise npm's lock consistency check with metadata served only by this fixture. */
export async function createNpmCiFixture(
  manifest: unknown,
  lock: FixtureLock,
  reviewedLock: FixtureLock,
) {
  const directory = mkdtempSync(path.join(tmpdir(), "npm-lock-install-"));
  const metadata: Record<string, { name: string; versions: Record<string, unknown> }> = {};
  for (const [location, record] of Object.entries(reviewedLock.packages)) {
    if (!location || !record.version || !record.resolved || !record.integrity) continue;
    const name = record.name ?? location.split("node_modules/").at(-1)!;
    metadata[name] ??= { name, versions: {} };
    metadata[name].versions[record.version] = {
      name,
      version: record.version,
      dependencies: record.dependencies ?? {},
      dist: { tarball: record.resolved, integrity: record.integrity },
    };
  }
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const name = decodeURIComponent((request.url ?? "/").slice(1));
    requests.push(name);
    const entry = metadata[name];
    response.writeHead(entry ? 200 : 404, { "Content-Type": "application/json" });
    response.end(JSON.stringify(entry ?? { error: "Unknown fixture package" }));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture port");
    writeFileSync(path.join(directory, "package.json"), JSON.stringify(manifest));
    writeFileSync(path.join(directory, "package-lock.json"), JSON.stringify(lock));
    const userConfig = path.join(directory, "user.npmrc");
    const globalConfig = path.join(directory, "global.npmrc");
    writeFileSync(userConfig, "");
    writeFileSync(globalConfig, "");
    const env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: directory,
      NPM_CONFIG_USERCONFIG: userConfig,
      NPM_CONFIG_GLOBALCONFIG: globalConfig,
      NPM_CONFIG_CACHE: path.join(directory, "cache"),
      NPM_CONFIG_UPDATE_NOTIFIER: "false",
    };
    const npmCli = windowsNpmCli(directory, "npm", env);
    const args = [
      "ci",
      "--dry-run",
      "--ignore-scripts",
      "--omit=dev",
      "--audit=false",
      "--fund=false",
      `--registry=http://127.0.0.1:${address.port}`,
    ];
    return {
      executable: npmCli ? process.execPath : "npm",
      args: npmCli ? [npmCli, ...args] : args,
      options: { cwd: directory, env, timeout: 15_000, encoding: "utf8" as const },
      requests,
      close: async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(directory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { describe, expect, it, onTestFinished } from "vitest";

import { createInstallerCheckout } from "../helpers/installer-run-fixture";
import { TEST_SYSTEM_PATH } from "../helpers/installer-sourced-env";
import { testTimeoutOptions } from "../helpers/timeouts";

const BOOTSTRAP = path.join(import.meta.dirname, "../..", "install.sh");
const V1_INSTALL_URL = "https://docs.nvidia.com/nemoclaw/v1/install";
const V1_NOTICE = `[INFO] NemoClaw v1 is available: ${V1_INSTALL_URL}. This script installs NemoClaw Classic.`;
const FAKE_COMMIT = "0123456789abcdef0123456789abcdef01234567";
// The final line has no newline so any added stdout byte changes the comparison.
const PAYLOAD_STDOUT = "classic payload stdout\nfinal line without newline";
const FORWARDED_ARGS = ["--non-interactive", "--yes-i-accept-third-party-software", "two words"];

type Bootstrap = {
  run: (args: readonly string[], options?: { closeStderr?: boolean }) => SpawnSyncReturns<string>;
  forwardedArgs: () => string[];
  payloadEnvironment: () => string;
  gitCalls: () => string;
  networkCalls: () => string;
};

// Pipes the root bootstrap to bash on stdin, as `curl ... | bash` does. Running
// install.sh by path from this checkout would select the local scripts/install.sh.
function bootstrapFixture(): Bootstrap {
  const checkout = createInstallerCheckout("nemoclaw-bootstrap-v1-notice-");
  onTestFinished(() => checkout.remove());
  const gitLog = checkout.path("git.log");
  const networkLog = checkout.path("network.log");
  const argsLog = checkout.path("payload-args");
  const envLog = checkout.path("payload-env");
  const payloadSource = checkout.path("payload-install.sh");

  fs.writeFileSync(
    payloadSource,
    `#!/usr/bin/env bash
# NEMOCLAW_VERSIONED_INSTALLER_PAYLOAD=1
set -euo pipefail
printf '%s\\0' "$@" > "$PAYLOAD_ARGS_LOG"
{
  printf 'NEMOCLAW_INSTALL_TAG=%s\\n' "\${NEMOCLAW_INSTALL_TAG-}"
  printf 'NEMOCLAW_INSTALL_REF=%s\\n' "\${NEMOCLAW_INSTALL_REF-}"
  printf 'NEMOCLAW_BOOTSTRAP_FETCH_REF=%s\\n' "\${NEMOCLAW_BOOTSTRAP_FETCH_REF-}"
  printf 'NEMOCLAW_BOOTSTRAP_PAYLOAD=%s\\n' "\${NEMOCLAW_BOOTSTRAP_PAYLOAD-}"
} > "$PAYLOAD_ENV_LOG"
printf ${JSON.stringify(PAYLOAD_STDOUT)}
`,
  );
  checkout.writeExecutable(
    "git",
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_GIT_LOG"
if [ "\${1:-}" = "-C" ]; then shift 2; fi
if [ "\${1:-}" = "-c" ]; then shift 2; fi
case "\${1:-}" in
  init)
    target="\${@: -1}"
    mkdir -p "$target/scripts"
    cp "$FAKE_PAYLOAD_SOURCE" "$target/scripts/install.sh"
    ;;
  rev-parse) printf '%s\\n' "$FAKE_COMMIT" ;;
esac
exit 0
`,
  );
  for (const tool of ["curl", "wget"]) {
    checkout.writeExecutable(
      tool,
      `#!/usr/bin/env bash
printf '%s %s\\n' "${tool}" "$*" >> "$FAKE_NETWORK_LOG"
exit 1
`,
    );
  }

  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: checkout.root,
    PATH: `${checkout.binDir}:${TEST_SYSTEM_PATH}`,
    FAKE_COMMIT,
    FAKE_GIT_LOG: gitLog,
    FAKE_NETWORK_LOG: networkLog,
    FAKE_PAYLOAD_SOURCE: payloadSource,
    PAYLOAD_ARGS_LOG: argsLog,
    PAYLOAD_ENV_LOG: envLog,
  };
  for (const key of ["NEMOCLAW_AGENT", "NEMOCLAW_INSTALL_REF", "NEMOCLAW_INSTALL_TAG"]) {
    delete environment[key];
  }
  const script = fs.readFileSync(BOOTSTRAP, "utf-8");
  const readIfPresent = (file: string) =>
    fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "";

  return {
    run: (args, { closeStderr = false } = {}) =>
      spawnSync(
        "bash",
        closeStderr
          ? ["-c", 'exec 2>&-; exec bash -s -- "$@"', "bash", ...args]
          : ["-s", "--", ...args],
        { cwd: checkout.root, encoding: "utf-8", env: environment, input: script },
      ),
    forwardedArgs: () => readIfPresent(argsLog).split("\0").slice(0, -1),
    payloadEnvironment: () => readIfPresent(envLog),
    gitCalls: () => readIfPresent(gitLog),
    networkCalls: () => readIfPresent(networkLog),
  };
}

describe("curl-to-bash bootstrap v1 notice", testTimeoutOptions(30_000), () => {
  it("prints the v1 notice once on stderr and leaves the Classic install unchanged", () => {
    const bootstrap = bootstrapFixture();

    const result = bootstrap.run(FORWARDED_ARGS);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe(`${V1_NOTICE}\n`);
    expect(result.stdout).toBe(PAYLOAD_STDOUT);
    expect(bootstrap.forwardedArgs()).toEqual(FORWARDED_ARGS);
    expect(bootstrap.payloadEnvironment()).toBe(
      [
        "NEMOCLAW_INSTALL_TAG=lkg",
        "NEMOCLAW_INSTALL_REF=lkg",
        `NEMOCLAW_BOOTSTRAP_FETCH_REF=${FAKE_COMMIT}`,
        "NEMOCLAW_BOOTSTRAP_PAYLOAD=1",
        "",
      ].join("\n"),
    );
    expect(bootstrap.gitCalls()).toContain(
      "fetch --quiet --depth 1 origin +lkg:refs/nemoclaw-install/target",
    );
    expect(bootstrap.networkCalls()).toBe("");
  });

  it("completes the Classic install when stderr is closed", () => {
    const bootstrap = bootstrapFixture();

    const result = bootstrap.run(FORWARDED_ARGS, { closeStderr: true });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(PAYLOAD_STDOUT);
    expect(bootstrap.forwardedArgs()).toEqual(FORWARDED_ARGS);
  });

  it.each(["--help", "-h"])("lists the v1 install link in help output for %s", (flag) => {
    const bootstrap = bootstrapFixture();

    const result = bootstrap.run([flag]);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(V1_INSTALL_URL);
    expect(result.stderr).toBe("");
    expect(bootstrap.gitCalls()).toBe("");
  });

  it.each(["--version", "-v"])("prints only the installer version for %s", (flag) => {
    const bootstrap = bootstrapFixture();

    const result = bootstrap.run([flag]);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("nemoclaw-installer\n");
    expect(result.stderr).toBe("");
    expect(bootstrap.gitCalls()).toBe("");
  });
});

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createInstallerCheckout } from "../helpers/installer-run-fixture";
import {
  INSTALLER_PAYLOAD,
  TEST_SYSTEM_PATH,
  writeExecutable,
} from "../helpers/installer-sourced-env";

function nvmFixture() {
  const checkout = createInstallerCheckout("nemoclaw-nvm-permissions-");
  onTestFinished(() => checkout.remove());
  const home = fs.realpathSync(checkout.root);
  const nvmDir = path.join(home, ".nvm");
  const nodeStub = path.join(home, "new-node");
  writeExecutable(nodeStub, '#!/usr/bin/env bash\necho "v22.19.0"\n');
  writeExecutable(path.join(checkout.binDir, "node"), '#!/usr/bin/env bash\necho "v18.19.1"\n');
  writeExecutable(path.join(checkout.binDir, "npm"), '#!/usr/bin/env bash\necho "9.8.1"\n');
  writeExecutable(
    path.join(checkout.binDir, "sha256sum"),
    '#!/usr/bin/env bash\necho "4b7412c49960c7d31e8df72da90c1fb5b8cccb419ac99537b737028d497aba4f  $1"\n',
  );
  fs.writeFileSync(
    path.join(home, "nvm-fixture.sh"),
    `nvm() {
  case "$1" in
    install)
      mkdir -p "$NVM_DIR/versions/node/v22/bin"
      cp "$NVM_NODE_STUB" "$NVM_DIR/versions/node/v22/bin/node"
      ;;
    use) export PATH="$NVM_DIR/versions/node/v22/bin:$PATH" ;;
    alias) return 0 ;;
  esac
}
`,
  );
  fs.writeFileSync(
    path.join(home, "install-nvm-fixture.sh"),
    'mkdir -p "$NVM_DIR"\ncp "$HOME/nvm-fixture.sh" "$NVM_DIR/nvm.sh"\n',
  );
  writeExecutable(
    path.join(checkout.binDir, "curl"),
    `#!/usr/bin/env bash
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    cp "$HOME/install-nvm-fixture.sh" "$2"
    exit 0
  fi
  shift
done
exit 1
`,
  );
  const run = (mask: string) =>
    spawnSync(
      "bash",
      [
        "-c",
        `source "$1" >/dev/null 2>&1
umask "$2"
install_nodejs
mkdir "$HOME/caller-mask"
assert_npm_executable_prefix_safe "$NVM_DIR/versions/node/v22"
`,
        "bash",
        INSTALLER_PAYLOAD,
        mask,
      ],
      {
        encoding: "utf8",
        timeout: 30_000,
        env: {
          HOME: home,
          NVM_DIR: nvmDir,
          NVM_NODE_STUB: nodeStub,
          PATH: `${checkout.binDir}:${TEST_SYSTEM_PATH}`,
        },
      },
    );
  return { home, nvmDir, run };
}

it.each(["0002", "0022", "0077"])(
  "creates trusted nvm directories and preserves the caller's umask %s",
  (mask) => {
    const f = nvmFixture();
    const result = f.run(mask);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(fs.statSync(f.nvmDir).mode & 0o022).toBe(0);
    expect(fs.statSync(path.join(f.nvmDir, "versions")).mode & 0o022).toBe(0);
    expect(fs.statSync(path.join(f.nvmDir, "versions/node")).mode & 0o022).toBe(0);
    expect(fs.statSync(path.join(f.nvmDir, "versions/node/v22")).mode & 0o022).toBe(0);
    expect(fs.statSync(path.join(f.nvmDir, "versions/node/v22/bin")).mode & 0o022).toBe(0);
    expect(fs.statSync(path.join(f.home, "caller-mask")).mode & 0o777).toBe(
      0o777 & ~Number.parseInt(mask, 8),
    );
  },
);

it("preserves and rejects an existing group-writable nvm directory", () => {
  const f = nvmFixture();
  fs.mkdirSync(f.nvmDir);
  fs.chmodSync(f.nvmDir, 0o775);
  const result = f.run("0002");
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stderr).toContain(`Unsafe npm executable directory ${f.nvmDir}. Make it`);
  expect(fs.statSync(f.nvmDir).mode & 0o777).toBe(0o775);
  expect(fs.statSync(path.join(f.home, "caller-mask")).mode & 0o777).toBe(0o775);
});

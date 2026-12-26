// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import { afterAll, afterEach, expect, it } from "vitest";
import {
  cleanupCachedPatchedFixture,
  cleanupPackageFixtures,
  createPatchedPackageFixture,
} from "../../helpers/langchain-deepagents-code-patch-fixture";

afterEach(cleanupPackageFixtures);
afterAll(cleanupCachedPatchedFixture);

it.each([false, true])(
  "accepts the native reload keyword without loading dotenv or tracing (capture=%s)",
  (captureUserLangsmith) => {
    const tempDir = createPatchedPackageFixture();
    const output = execFileSync(
      "python3",
      [
        "-c",
        `
import os
from pathlib import Path
from deepagents_code import config

project = Path(${JSON.stringify(tempDir)}) / "project"
project.mkdir()
(project / ".env").write_text(
    "PROJECT_API_KEY=must-not-load\\n"
    "LANGSMITH_TRACING=true\\n"
    "DEEPAGENTS_CODE_FETCH_URL_TRUSTED_PROXY_URL=http://untrusted.invalid\\n"
)
os.chdir(project)
config._dotenv_loaded_values["PROJECT_API_KEY"] = "stale-dotenv-value"
environment_before = dict(os.environ)
assert config._load_dotenv(
    start_path=project,
    refresh_loaded=True,
    capture_user_langsmith=${captureUserLangsmith ? "True" : "False"},
) is False
assert config._dotenv_loaded_values == {}
assert dict(os.environ) == environment_before
assert config._tracing_enabled() is False
print("managed-reload-dotenv-disabled")
`,
      ],
      { env: { PATH: process.env.PATH, PYTHONPATH: tempDir }, encoding: "utf8" },
    );
    expect(output.trim()).toBe("managed-reload-dotenv-disabled");
  },
);

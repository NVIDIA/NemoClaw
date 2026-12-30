// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const patcher = path.join(import.meta.dirname, "../../../agents/hermes/patch-onboarding-state.py");
const fixture = `
from typing import Any, Mapping
BUSY_INPUT_FLAG = "busy_input_prompt"
TOOL_PROGRESS_FLAG = "tool_progress_prompt"
OPENCLAW_RESIDUE_FLAG = "openclaw_residue_cleanup"
PROFILE_BUILD_FLAG = "profile_build_offered"

def _onboarding_section(config):
    value = config.get("onboarding") if isinstance(config, Mapping) else None
    return value if isinstance(value, Mapping) else {}

def is_seen(config: Mapping[str, Any], flag: str) -> bool:
    """True if the user has already been shown this first-touch hint."""
    seen = _onboarding_section(config).get("seen")
    return bool(seen.get(flag)) if isinstance(seen, Mapping) else False
`;

function runPatchProbe(mode: string, source = fixture) {
  const probe = `
import copy
import hashlib
import importlib.util
import json
import sys

spec = importlib.util.spec_from_file_location("patch_onboarding", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
source = sys.stdin.read()
mode = sys.argv[2]
if mode != "identity":
    # Authorize only this synthetic fixture; production keeps its pinned digest.
    module.EXPECTED_SOURCE_SHA256 = hashlib.sha256(source.encode()).hexdigest()
try:
    patched = module.patch_source(source)
except ValueError as exc:
    print(str(exc), file=sys.stderr)
    raise SystemExit(1)
namespace = {}
exec(patched, namespace)
flags = [namespace[name] for name in (
    "BUSY_INPUT_FLAG", "TOOL_PROGRESS_FLAG", "OPENCLAW_RESIDUE_FLAG", "PROFILE_BUILD_FLAG"
)]
cases = [
    {},
    {"onboarding": {"seen": {flag: False for flag in flags}}},
    {"onboarding": {"seen": {flag: True for flag in flags}}},
    {"onboarding": {"seen": False}},
]
results = []
for config in cases:
    original = copy.deepcopy(config)
    results.append({
        "handled": [namespace["is_seen"](config, flag) for flag in flags],
        "unchanged": config == original,
    })
unknown = [namespace["is_seen"](config, "unrelated") for config in (
    {}, {"onboarding": {"seen": {"unrelated": False}}},
    {"onboarding": {"seen": {"unrelated": True}}},
)]
print(json.dumps({"cases": results, "unknown": unknown}))
`;
  return spawnSync("python3", ["-I", "-c", probe, patcher, mode], {
    encoding: "utf8",
    input: source,
    timeout: 5000,
  });
}

describe("Hermes managed onboarding hints", () => {
  it("handles only native first-touch flags without changing fresh or retained config", () => {
    const result = runPatchProbe("behavior");

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      cases: Array.from({ length: 4 }, () => ({
        handled: [true, true, true, true],
        unchanged: true,
      })),
      unknown: [false, false, true],
    });
  });

  it("rejects an unreviewed native source identity", () => {
    const result = runPatchProbe("identity");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Hermes onboarding source identity changed");
  });

  it.each([
    ["missing", fixture.replace("def is_seen(", "def renamed_is_seen(")],
    ["duplicate", fixture + fixture.slice(fixture.indexOf("def is_seen("))],
  ])("rejects a %s native hint boundary even with an accepted fixture digest", (_label, source) => {
    const result = runPatchProbe("shape", source);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Hermes onboarding is_seen source shape changed");
  });

  it("preserves the source file when its identity is rejected", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-onboarding-patch-"));
    const source = path.join(directory, "onboarding.py");
    try {
      fs.writeFileSync(source, fixture);
      const result = spawnSync("python3", ["-I", patcher, source], {
        encoding: "utf8",
        timeout: 5000,
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Hermes onboarding source identity changed");
      expect(fs.readFileSync(source, "utf8")).toBe(fixture);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

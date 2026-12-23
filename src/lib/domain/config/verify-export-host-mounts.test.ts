// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import { ExportSourceValuesSchema } from "./export-evidence";
import { entry, snapshot, verify } from "./export-source-test-fixture";

function verifiedSource(result: ReturnType<typeof verify>) {
  expect(result.kind).toBe("verified");
  return (result as Extract<typeof result, { kind: "verified" }>).source;
}

function findings(result: ReturnType<typeof verify>) {
  return result.kind === "verified" ? [] : result.findings;
}

const mount = (source: string, target: string) => ({ source, target, readOnly: true });

describe("read-only host mount export source (#15309)", () => {
  it("carries retained read-only host mounts into the verified source", () => {
    const source = verifiedSource(
      verify(
        snapshot({
          registry: entry({
            hostMounts: [
              {
                ...mount("/srv/project", "/sandbox/project"),
                readOnly: true,
                sourceIdentity: { device: "64768", inode: "1234" },
              },
              { ...mount("/srv/reference", "/sandbox/reference"), readOnly: true },
            ],
          }),
        }),
      ),
    );

    expect(source.hostMounts).toEqual([
      mount("/srv/project", "/sandbox/project"),
      mount("/srv/reference", "/sandbox/reference"),
    ]);
    expect(Check(ExportSourceValuesSchema, source)).toBe(true);
    expect(verifiedSource(verify(snapshot()))).not.toHaveProperty("hostMounts");
  });

  it.each([
    ["state that is not a list", mount("/srv/project", "/sandbox/project")],
    ["a writable mount", [{ ...mount("/srv/project", "/sandbox/project"), readOnly: false }]],
    ["a relative host directory", [mount("srv/project", "/sandbox/project")]],
    ["a target outside /sandbox", [mount("/srv/project", "/etc/project")]],
    ["the /sandbox directory itself", [mount("/srv/project", "/sandbox")]],
    ["the /sandbox/ directory itself", [mount("/srv/project", "/sandbox/")]],
    ["an unnormalized target", [mount("/srv/project", "/sandbox/other/../project")]],
    ["terminal control text", [mount("/srv/\u202eproject", "/sandbox/project")]],
    ["an unresolved host directory", [mount("/srv/project/..", "/sandbox/project")]],
    ["a doubled slash in the host directory", [mount("/srv//project", "/sandbox/project")]],
    ["a trailing slash on the host directory", [mount("/srv/project/", "/sandbox/project")]],
    [
      "a repeated target",
      [mount("/srv/project", "/sandbox/project"), mount("/srv/other", "/sandbox/project")],
    ],
    [
      "a repeated host directory",
      [mount("/srv/project", "/sandbox/project"), mount("/srv/project", "/sandbox/other")],
    ],
  ])("refuses retained host mounts with %s", (_case, hostMounts) => {
    expect(
      findings(verify(snapshot({ registry: entry({ hostMounts: hostMounts as never }) }))),
    ).toContainEqual({
      field: "spec.sandboxes[].mounts",
      category: "unsupported",
      diagnostic:
        "Retained host mounts are not valid read-only declarations. Repair the local state first.",
    });
  });
});

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { document } from "./config-export-consumer-evidence-fixture.ts";
import { hostMountVerifications } from "../live/config-export/config-export-validation.ts";

const mount = {
  source: "/tmp/e2e-host-mount-AbC123",
  target: "/sandbox/e2e-host-mount",
  sentinel: "e2e-host-mount-1b4e28ba-2fa1-41d2-883f-0016d3cca427",
};
const reportPrefix = `# omitted hostMounts value=${JSON.stringify([
  { source: mount.source, target: mount.target, readOnly: true },
])}: `;
const reportLine = `${reportPrefix}hostMounts is not included in the exported YAML: ask the operator.`;

function exportWith(header: string, body: object = document()): string {
  return `# nemoclaw-export-report: 1\n${header}\n${JSON.stringify(body)}\n`;
}

function verify(raw: string) {
  return hostMountVerifications(raw, YAML.parse(raw), mount);
}

describe("read-only host mount export evidence (#15309)", () => {
  it("adds no check for a sandbox without a host mount", () => {
    const raw = exportWith("# gateway port=8080: reused");
    expect(hostMountVerifications(raw, YAML.parse(raw), undefined)).toEqual([]);
  });

  it("passes when the report names the mount and the export repeats neither", () => {
    expect(verify(exportWith(reportLine))).toEqual([
      {
        id: "hostMountReported",
        passed: true,
        expected: { reportLine: reportPrefix, contentsAbsent: true, documentOmitsMount: true },
        actual: {
          reportLines: 1,
          reportNamesMount: true,
          contentsAbsent: true,
          documentOmitsMount: true,
        },
      },
    ]);
  });

  it.each([
    ["the report has no mount line", exportWith("# gateway port=8080: reused")],
    ["the report names another target", exportWith(reportLine.replace(mount.target, "/sandbox/x"))],
    ["the report marks the mount writable", exportWith(reportLine.replace("true", "false"))],
    ["the report repeats the mount line", exportWith(`${reportLine}\n${reportLine}`)],
    ["the report repeats the file contents", exportWith(`${reportLine} ${mount.sentinel}`)],
    [
      "the YAML carries the mount target",
      exportWith(reportLine, { ...document(), extra: { path: mount.target } }),
    ],
    [
      "the YAML carries the file contents",
      exportWith(reportLine, { ...document(), extra: { note: mount.sentinel } }),
    ],
  ])("fails when %s", (_case, raw) => {
    expect(verify(raw)).toEqual([
      expect.objectContaining({ id: "hostMountReported", passed: false }),
    ]);
  });
});

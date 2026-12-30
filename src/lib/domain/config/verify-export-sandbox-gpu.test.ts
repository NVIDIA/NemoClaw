// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import type { SandboxEntry } from "../../state/registry/types";
import { type ExportConfigBuildIdentity, buildExportConfig } from "./export-document";
import { exportMessaging } from "./export-messaging-document";
import { exportOmissions } from "./export-omissions";
import { braveSnapshot, entry, snapshot, verify } from "./export-source-test-fixture";
import { classifyExportRegistry } from "./verify-export-source";

const identity = {
  documentName: "alpha",
  documentUid: "123e4567-e89b-42d3-a456-426614174001",
} as ExportConfigBuildIdentity;

function exported(source: ReturnType<typeof snapshot>, gpu: Partial<SandboxEntry>) {
  const result = verify({ ...source, registry: { ...source.registry!, ...gpu } });
  expect(result).toMatchObject({ kind: "verified" });
  const verified = (result as Extract<typeof result, { kind: "verified" }>).source;
  const messaging = exportMessaging(verified);
  return {
    spec: buildExportConfig(verified, identity, messaging).spec,
    report: exportOmissions(verified, identity.documentUid, messaging).filter(({ field }) =>
      /^gpus$|cdi_devices/u.test(field),
    ),
  };
}

describe("sandbox GPU export (#15307)", () => {
  it("requests one GPU for a sandbox that Classic gave a GPU by default", () => {
    const { spec, report } = exported(snapshot(), {
      sandboxGpuEnabled: true,
      sandboxGpuDevice: null,
    });
    expect(spec.sandboxes.alpha).toMatchObject({ gpus: 1 });
    expect(spec.sandboxes.alpha).not.toHaveProperty("driverConfig");
    expect(report).toEqual([expect.objectContaining({ field: "gpus", kind: "review", value: 1 })]);
  });

  it.each(["1", "nvidia.com/gpu=1"])("keeps the GPU that the user selected as %s", (device) => {
    const { spec, report } = exported(snapshot(), {
      sandboxGpuEnabled: true,
      sandboxGpuDevice: device,
    });
    expect(spec.sandboxes.alpha).toMatchObject({
      gpus: 1,
      driverConfig: { docker: { cdi_devices: ["nvidia.com/gpu=1"] } },
    });
    // v1 plan refuses driverConfig unless the managed gateway allows it.
    expect(spec.gateway.config).toEqual({
      "openshell.drivers.docker": { allow_driver_config: true },
    });
    expect(report.map(({ field }) => field)).toEqual(["gpus", "driverConfig.docker.cdi_devices"]);
  });

  it("keeps the search plugin volume next to a selected GPU", () => {
    const { spec } = exported(braveSnapshot(), { sandboxGpuEnabled: true, sandboxGpuDevice: "0" });
    expect(spec.sandboxes.alpha!.driverConfig).toEqual({
      docker: {
        mounts: [expect.objectContaining({ target: "/sandbox/plugins" })],
        cdi_devices: ["nvidia.com/gpu=0"],
      },
    });
  });

  it("requests no GPU for a sandbox without one", () => {
    const { spec, report } = exported(snapshot(), { sandboxGpuEnabled: false });
    expect(spec.sandboxes.alpha).not.toHaveProperty("gpus");
    expect(report).toEqual([]);
  });
});

describe("sandbox image export (#15307)", () => {
  const local = {
    kind: "legacy-dockerfile",
    schemaVersion: 1,
    reference: "local:1",
    shared: false,
  };

  it.each([
    ["was built on this machine", { workload: local }, true],
    ["has no image record", { workload: undefined }, true],
    ["is a custom image", { workload: local, fromDockerfile: "/tmp/Dockerfile" }, false],
  ])("offers a rebuild only when it can help: the image %s", (_case, overrides, rebuild) => {
    const image = classifyExportRegistry(entry(overrides as Partial<SandboxEntry>)).filter(
      ({ field }) => field === "spec.sandboxes[].runtime.image",
    );
    expect(image).toHaveLength(1);
    expect(image[0]!.diagnostic.includes("Rebuild the sandbox")).toBe(rebuild);
  });
});

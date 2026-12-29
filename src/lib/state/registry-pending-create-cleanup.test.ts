// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizePendingSandboxCreateIdentity } from "./registry/pending-create-identity";
import type { PendingSandboxCreateIdentity, SandboxEntry } from "./registry/types";

const selection = {
  provider: "openrouter",
  model: "nvidia/nemotron-3-ultra-550b-a55b",
  endpointUrl: null,
  endpointSource: null,
  credentialEnv: null,
  preferredInferenceApi: null,
  compatibleEndpointReasoning: null,
  compatibleEndpointReasoningEffort: null,
  nimContainer: null,
};
const authority = { sandboxName: "alpha", gatewayName: "nemoclaw", sessionId: "owner", selection };
const cleanupAuthority = {
  openshellDriver: "podman",
  agent: "langchain-deepagents-code",
  hostMounts: [
    {
      source: "/host/unavailable-project",
      target: "/sandbox/project",
      readOnly: true as const,
      sourceIdentity: { device: "1", inode: "2" },
    },
  ],
};
const checkpoint: PendingSandboxCreateIdentity = {
  schemaVersion: 1,
  state: "verified-create",
  sandboxName: "alpha",
  gatewayName: "nemoclaw",
  gatewayPort: 8080,
  lifecycleGeneration: "generation",
  sandboxIdentityFingerprint: "a".repeat(64),
  route: "none",
  cleanupAuthority,
};
let home: string;
let registry: typeof import("./registry");

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "pending-create-cleanup-"));
  vi.stubEnv("HOME", home);
  vi.resetModules();
  registry = await import("./registry");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  fs.rmSync(home, { recursive: true, force: true });
});
function reserve(overrides: Partial<SandboxEntry> = {}) {
  registry.reserveSandboxInferenceRoute("alpha", {
    ...selection,
    gatewayName: "nemoclaw",
    reservationSessionId: "owner",
  });
  const data = registry.load();
  Object.assign(data.sandboxes.alpha, overrides);
  registry.save(data);
  const entry = registry.getSandbox("alpha");
  const route = registry.classifySandboxInferenceRouteReservation(authority, entry);
  expect(route).toMatchObject({ kind: "owned" });
  return {
    route: (route as Extract<typeof route, { kind: "owned" }>).reservation,
    create: registry.qualifyPendingSandboxCreateReservation(authority, entry),
  };
}
function completed(): SandboxEntry {
  return {
    name: "alpha",
    ...selection,
    ...cleanupAuthority,
    gatewayName: "nemoclaw",
    gatewayPort: 8080,
    lifecycleGeneration: "generation",
    lifecycleLiveIdentityFingerprint: "a".repeat(64),
  };
}
function bytes() {
  return fs.readFileSync(registry.REGISTRY_FILE, "utf8");
}

describe("verified create cleanup ownership", () => {
  it("retains remote Podman/DCode cleanup and protected mounts while withholding publication", () => {
    const { route, create } = reserve();
    const original = structuredClone(route);
    const pending = registry.recordPendingSandboxCreateIdentity(create, checkpoint);
    expect(registry.getSandbox("alpha")).toMatchObject({
      ...cleanupAuthority,
      pendingCreateIdentity: checkpoint,
      pendingRouteReservation: true,
    });
    expect(route).toEqual(original);
    expect(registry.getDefault()).toBeNull();
    expect(registry.finalizePendingSandboxRegistration("alpha")).toBe(false);
    expect(registry.isCurrentSandboxInferenceRouteReservation(route, pending)).toBe(true);
    const before = bytes();
    expect(registry.recordPendingSandboxCreateIdentity(create, checkpoint)).toEqual(pending);
    expect(bytes()).toBe(before);
    registry.registerSandbox(completed(), route, {
      verifiedCreate: { reservation: create, checkpoint },
    });
    expect(registry.getSandbox("alpha")).toMatchObject(cleanupAuthority);
    expect(registry.getSandbox("alpha")?.pendingCreateIdentity).toBeUndefined();
    expect(registry.getDefault()).toBe("alpha");
  });

  it.each([
    ["runtime", { openshellDriver: "docker" }],
    ["agent", { agent: "openclaw" }],
    ["mounts", { hostMounts: [] }],
  ] satisfies Array<[string, Partial<SandboxEntry>]>)(
    "rejects final %s drift without changing registry bytes",
    (_name, drift) => {
      const { route, create } = reserve();
      registry.recordPendingSandboxCreateIdentity(create, checkpoint);
      const before = bytes();
      expect(() =>
        registry.registerSandbox({ ...completed(), ...drift }, route, {
          verifiedCreate: { reservation: create, checkpoint },
        }),
      ).toThrow(/cleanup authority/u);
      expect(bytes()).toBe(before);
      expect(registry.getDefault()).toBeNull();
    },
  );

  it.each([
    ["runtime", { openshellDriver: "docker" }],
    ["agent", { agent: "openclaw" }],
    ["mounts", { hostMounts: [] }],
    ["missing mounts", { hostMounts: undefined }],
  ] satisfies Array<[string, Partial<SandboxEntry>]>)(
    "rejects projected %s drift instead of repairing it silently",
    (_name, drift) => {
      const { route, create } = reserve();
      const pending = registry.recordPendingSandboxCreateIdentity(create, checkpoint);
      const changed = { ...pending, ...drift };
      expect(registry.isCurrentSandboxInferenceRouteReservation(route, changed)).toBe(false);
      const before = bytes();
      expect(() => registry.save({ ...registry.load(), sandboxes: { alpha: changed } })).toThrow(
        /cleanup authority/u,
      );
      expect(bytes()).toBe(before);
    },
  );

  it.each([
    ["removal", undefined],
    ["runtime", { ...cleanupAuthority, openshellDriver: "docker" }],
    ["agent", { ...cleanupAuthority, agent: "hermes" }],
    ["mounts", { ...cleanupAuthority, hostMounts: [] }],
  ])("refuses checkpoint authority %s during rotation", (_name, changed) => {
    const { create } = reserve();
    registry.recordPendingSandboxCreateIdentity(create, checkpoint);
    const before = bytes();
    expect(() =>
      registry.recordPendingSandboxCreateIdentity(
        create,
        { ...checkpoint, cleanupAuthority: changed, route: "native" },
        { expected: checkpoint },
      ),
    ).toThrow(/cleanup authority/u);
    expect(bytes()).toBe(before);
  });

  it("never backfills legacy authority during a checkpoint update", () => {
    const { create } = reserve();
    const legacy = { ...checkpoint, cleanupAuthority: undefined };
    registry.recordPendingSandboxCreateIdentity(create, legacy);
    const before = bytes();
    expect(() =>
      registry.recordPendingSandboxCreateIdentity(create, checkpoint, { expected: legacy }),
    ).toThrow(/cleanup authority/u);
    expect(bytes()).toBe(before);
  });

  it("preserves authority through rotation but invalidates an admitted checkpoint snapshot", () => {
    const { route, create } = reserve();
    const first = registry.recordPendingSandboxCreateIdentity(create, checkpoint);
    const admitted = registry.classifySandboxInferenceRouteReservation(authority, first);
    expect(admitted).toMatchObject({ kind: "owned" });
    const next = {
      ...checkpoint,
      route: "native" as const,
      sandboxIdentityFingerprint: "b".repeat(64),
    };
    const rotated = registry.recordPendingSandboxCreateIdentity(create, next, {
      expected: checkpoint,
    });
    expect(registry.isCurrentSandboxInferenceRouteReservation(route, rotated)).toBe(true);
    expect(
      registry.isCurrentSandboxInferenceRouteReservation(
        (admitted as Extract<typeof admitted, { kind: "owned" }>).reservation,
        rotated,
      ),
    ).toBe(false);
    expect(rotated).toMatchObject(cleanupAuthority);
  });

  it.each([
    ["session", { reservationSessionId: "other" }],
    ["gateway", { gatewayName: "other" }],
    ["metadata", { dashboardPort: 18888 }],
  ] satisfies Array<[string, Partial<SandboxEntry>]>)(
    "rejects first-write %s races with full-row comparison",
    (_name, drift) => {
      const { create } = reserve();
      const data = registry.load();
      Object.assign(data.sandboxes.alpha, drift);
      registry.save(data);
      const before = bytes();
      expect(() => registry.recordPendingSandboxCreateIdentity(create, checkpoint)).toThrow(
        /reservation changed/u,
      );
      expect(bytes()).toBe(before);
      expect(registry.getSandbox("alpha")?.pendingCreateIdentity).toBeUndefined();
    },
  );

  it("refuses to override an explicitly reserved runtime", () => {
    const { create } = reserve({ openshellDriver: "docker" });
    const before = bytes();
    expect(() => registry.recordPendingSandboxCreateIdentity(create, checkpoint)).toThrow(
      /reserved runtime provider/u,
    );
    expect(bytes()).toBe(before);
  });

  it("retains Docker ownership when recreating a legacy vm reservation", () => {
    const { create } = reserve({ openshellDriver: "vm" });
    const source = { ...create.entry, createdAt: "2026-12-01T00:00:00.000Z", agent: null };
    registry.save({ ...registry.load(), sandboxes: { alpha: source } });
    const admitted = registry.qualifyPendingSandboxCreateReservation(authority, source);
    const docker = {
      ...checkpoint,
      cleanupAuthority: { ...cleanupAuthority, openshellDriver: "docker" },
    };
    registry.recordPendingSandboxCreateIdentity(admitted, docker);
    expect(registry.getSandbox("alpha")).toMatchObject({
      openshellDriver: "docker",
      pendingCreateIdentity: docker,
    });
  });

  it("preserves the OpenClaw null-agent registration convention", () => {
    const { route, create } = reserve();
    const openclaw = {
      ...checkpoint,
      cleanupAuthority: { openshellDriver: "docker", agent: "openclaw", hostMounts: [] },
    };
    registry.recordPendingSandboxCreateIdentity(create, openclaw);
    registry.registerSandbox(
      { ...completed(), agent: null, openshellDriver: "docker", hostMounts: undefined },
      route,
      { verifiedCreate: { reservation: create, checkpoint: openclaw } },
    );
    expect(registry.getSandbox("alpha")?.agent).toBeNull();
  });

  it.each([
    { ...cleanupAuthority, openshellDriver: "podman --remote" },
    { ...cleanupAuthority, agent: "../hermes" },
    { ...cleanupAuthority, hostMounts: undefined },
    {
      ...cleanupAuthority,
      hostMounts: [{ ...cleanupAuthority.hostMounts[0], source: "/host/../private" }],
    },
    {
      ...cleanupAuthority,
      hostMounts: [{ ...cleanupAuthority.hostMounts[0], target: "/sandbox/../private" }],
    },
    { ...cleanupAuthority, hostMounts: [{ ...cleanupAuthority.hostMounts[0], readOnly: false }] },
    {
      ...cleanupAuthority,
      hostMounts: [{ ...cleanupAuthority.hostMounts[0], sourceIdentity: undefined }],
    },
    {
      ...cleanupAuthority,
      hostMounts: [
        { ...cleanupAuthority.hostMounts[0], sourceIdentity: { device: "1", inode: "-1" } },
      ],
    },
    {
      ...cleanupAuthority,
      hostMounts: [cleanupAuthority.hostMounts[0], cleanupAuthority.hostMounts[0]],
    },
  ])("rejects malformed cleanup authority before recording it: %j", (invalid) => {
    const { create } = reserve();
    const before = bytes();
    expect(() =>
      registry.recordPendingSandboxCreateIdentity(create, {
        ...checkpoint,
        cleanupAuthority: invalid,
      } as PendingSandboxCreateIdentity),
    ).toThrow(/authority is invalid/u);
    expect(bytes()).toBe(before);
  });

  it("decodes a captured missing host path and accepts another valid runtime identifier", () => {
    expect(
      normalizePendingSandboxCreateIdentity({
        ...checkpoint,
        cleanupAuthority: { ...cleanupAuthority, openshellDriver: "kubernetes" },
      })?.cleanupAuthority,
    ).toEqual({ ...cleanupAuthority, openshellDriver: "kubernetes" });
  });
});

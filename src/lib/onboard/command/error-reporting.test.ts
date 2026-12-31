// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { expect, it, vi } from "vitest";
import { handleOnboardCommandError } from "./error-reporting";
import { requireNativeProviderPolicy } from "../../adapters/openshell/provider-policy";
import { unownedNativeProviderRefusal } from "../../inference/native-provider/lifecycle";
// Exercise the retained legacy refusal producer independently of the migrated runtime pin.
vi.mock("../openshell-version", async (original) => ({
  ...(await original<typeof import("../openshell-version")>()),
  SUPPORTED_OPENSHELL_FALLBACK_VERSION: "0.0.116",
}));

import { OnboardSnapshotRestoreIncompleteError } from "../sandbox-create/identity-boundary";
import { printOnboardResumeHint, resetOnboardResumeHintForTests } from "../resume-hint";

it("keeps snapshot recovery guidance separate from a long redacted restore cause", () => {
  resetOnboardResumeHintForTests();
  const secret = `nvapi-${"s".repeat(60)}`;
  const failure = new OnboardSnapshotRestoreIncompleteError(
    "saved",
    new Error(`Authorization: Bearer ${secret}\n${"copy failed ".repeat(100)}`),
  );
  const error = vi.fn();
  try {
    expect(handleOnboardCommandError(failure, { error }, null)).toBe(1);
    printOnboardResumeHint(false, error, "saved");
    const output = error.mock.calls.flat().join("\n");
    expect(output).toContain("The original snapshot and verified replacement were preserved.");
    expect(output).toContain("nemoclaw onboard --resume");
    expect(output).toContain("do not back up the partial replacement");
    expect(output).not.toContain(secret);
    expect(output).not.toContain("--fresh");
    expect(output.split("\n").every((line) => line.length <= 240)).toBe(true);
  } finally {
    resetOnboardResumeHintForTests();
  }
});

it("reports nested onboarding causes without replacing the failure", () => {
  const primary = new Error("Created sandbox identity changed");
  const nested = new AggregateError(
    [primary, new Error("Recovery record retained")],
    "Cleanup failed",
  );
  const failure = new AggregateError([nested], "Onboarding finalization failed");
  const error = vi.fn();
  expect(() => handleOnboardCommandError(failure, { error }, null)).toThrow(failure);
  expect(error.mock.calls.flat()).toEqual([
    "  Onboarding cause: Cleanup failed",
    "  Onboarding cause: Created sandbox identity changed",
    "  Onboarding cause: Recovery record retained",
  ]);
});

it("bounds repeated and cyclic causes and redacts secrets before truncation", () => {
  const secret = `nvapi-${"s".repeat(60)}`;
  const leaf = new Error(`Authorization: Bearer ${secret}\n${"x".repeat(1000)}`);
  const failure = new AggregateError(
    [leaf, leaf, ...Array.from({ length: 20 }, () => leaf)],
    "Failed",
  );
  leaf.cause = failure;
  const error = vi.fn();
  expect(() => handleOnboardCommandError(failure, { error }, null)).toThrow(failure);
  expect(error).toHaveBeenCalledTimes(1);
  const output = error.mock.calls[0]![0] as string;
  expect(output).not.toContain(secret);
  expect(output).not.toContain("\n");
  expect(output.length).toBeLessThanOrEqual(260);
  const many = new AggregateError(
    Array.from({ length: 20 }, (_, i) => new Error(`Cause ${i}`)),
    "Failed",
  );
  error.mockClear();
  expect(() => handleOnboardCommandError(many, { error }, null)).toThrow(many);
  expect(error).toHaveBeenCalledTimes(8);
});

it("does not invoke diagnostic accessors or let a broken sink replace the failure", () => {
  const access = vi.fn(() => "must not execute");
  const member = Object.defineProperty({}, "message", { get: access });
  const failure = new AggregateError([member, new Error("Primary error")], "Failed");
  const error = vi.fn(() => {
    throw new Error("Sink failed");
  });
  expect(() => handleOnboardCommandError(failure, { error }, null)).toThrow(failure);
  expect(access).not.toHaveBeenCalled();
  expect(error).toHaveBeenCalledTimes(1);
});

it("keeps cancellation and ordinary failure output unchanged", () => {
  const error = vi.fn();
  const failure = new Error("Ordinary failure");
  expect(() => handleOnboardCommandError(failure, { error }, null)).toThrow(failure);
  expect(handleOnboardCommandError(failure, { error }, "SIGINT")).toBeNull();
  expect(error).not.toHaveBeenCalled();
  expect(handleOnboardCommandError(failure, { error }, "EOF")).toBe(1);
  expect(error).toHaveBeenCalledExactlyOnceWith("  Installation cancelled");
});

it("prints the legacy providers_v2 refusal with the administrator command on its own line (#13811)", async () => {
  const command = vi.fn(async () => ({
    status: 0,
    stdout: JSON.stringify({ scope: "global", settings: { providers_v2_enabled: "false" } }),
  }));
  const refusal = await requireNativeProviderPolicy("selected", command).catch((e: unknown) => e);
  const error = vi.fn();
  expect(handleOnboardCommandError(refusal, { error }, null)).toBe(1);
  expect(command).toHaveBeenCalledExactlyOnceWith([
    "settings",
    "get",
    "-g",
    "selected",
    "--global",
    "--json",
  ]);
  const lines = (error.mock.calls.flat() as string[]).join("\n").split("\n");
  expect(lines).toContain(
    "    openshell settings set -g selected --global --key providers_v2_enabled --value true --yes",
  );
  expect(lines).toContain("  Then retry.");
  expect(lines[0]).toBe(
    "  Native local inference requires providers_v2_enabled=true on gateway 'selected'.",
  );
});

it.each(["selected", "token", "my-token", "secret", "api-key"])(
  "prints the full provider removal command for gateway %s (#14079)",
  (gatewayName) => {
    const refusal = unownedNativeProviderRefusal("nemoclaw-nvidia-prod-v1", {
      kind: "named",
      gatewayName,
    });
    const error = vi.fn();
    expect(handleOnboardCommandError(refusal, { error }, null)).toBe(1);
    const lines = (error.mock.calls.flat() as string[]).join("\n").split("\n");
    expect(lines).toContain(
      `    openshell provider delete 'nemoclaw-nvidia-prod-v1' -g '${gatewayName}'`,
    );
    expect(lines).toContain("  Then run onboarding again.");
  },
);

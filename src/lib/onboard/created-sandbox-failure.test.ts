// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";

import { SUPPORTED_CREDENTIAL_ENV_NAMES } from "../security/credential-env";
import {
  createSandboxRecoveryContext,
  formatCreateOutputTail,
  formatRetainedSandboxRecoveryMessage,
  unconfirmedCreateMessage,
  reportSandboxCreateFailure,
  reportSandboxReadinessFailure,
  type SandboxCreateFailureReportDeps,
  type SandboxCreateFailureReportOptions,
  type SandboxReadinessFailureReportDeps,
  type SandboxReadinessFailureReportOptions,
} from "./created-sandbox-failure";
import type { CreatedSandboxReadinessResult } from "./sandbox-readiness-tracing";

class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`exit:${code}`);
  }
}

function createFailureDeps(
  overrides: Partial<SandboxCreateFailureReportDeps> = {},
): SandboxCreateFailureReportDeps {
  return {
    classifyCreateFailure: vi.fn(() => ({ kind: "unknown" })),
    printCreateFailureDiagnostics: vi.fn(),
    printRecoveryHints: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    exitProcess: vi.fn((code: number): never => {
      throw new ExitSignal(code);
    }),
    ...overrides,
  };
}

function createFailureOptions(
  overrides: Partial<SandboxCreateFailureReportOptions> = {},
): SandboxCreateFailureReportOptions {
  return {
    sandboxName: "alpha",
    createStatus: 3,
    createOutput: "boom",
    restoreBackupPath: null,
    createArgs: ["sandbox", "create", "alpha"],
    ...overrides,
  };
}

describe("reportSandboxCreateFailure", () => {
  it("warns and returns (does not exit) when the create is merely incomplete", () => {
    const deps = createFailureDeps({
      classifyCreateFailure: vi.fn(() => ({ kind: "sandbox_create_incomplete" })),
    });
    expect(() => reportSandboxCreateFailure(createFailureOptions(), deps)).not.toThrow();
    expect(deps.warn).toHaveBeenCalledWith(
      "  Create stream exited with code 3 after sandbox was created.",
    );
    expect(deps.printCreateFailureDiagnostics).not.toHaveBeenCalled();
    expect(deps.printRecoveryHints).not.toHaveBeenCalled();
    expect(deps.exitProcess).not.toHaveBeenCalled();
  });

  it("prints diagnostics + recovery hints and exits with the create status on a hard failure", () => {
    const deps = createFailureDeps();
    expect(() =>
      reportSandboxCreateFailure(
        createFailureOptions({ createStatus: 42, restoreBackupPath: "/tmp/backup" }),
        deps,
      ),
    ).toThrow(ExitSignal);
    expect(deps.printCreateFailureDiagnostics).toHaveBeenCalledWith("alpha", {
      backupPath: "/tmp/backup",
    });
    expect(deps.printRecoveryHints).toHaveBeenCalledWith("boom", {
      createArgs: ["sandbox", "create", "alpha"],
    });
    expect(deps.exitProcess).toHaveBeenCalledWith(42);
    expect(deps.warn).not.toHaveBeenCalled();
  });

  it("passes safe semantic recovery context when ordinary create has no raw arguments", () => {
    const deps = createFailureDeps();
    const createContext = createSandboxRecoveryContext({
      sandboxName: "alpha",
      target: { kind: "named", gatewayName: "nemoclaw" },
      source: { reference: "managed@example.invalid" },
      policyPath: "/tmp/policy.yaml",
      providers: ["nvidia"],
      gpu: {},
      resources: { cpu: "2", memory: "4Gi" },
      startupCommand: ["env", "SECRET=startup-secret", "nemoclaw-start"],
      environment: { SECRET: "runtime-secret" },
    });
    expect(() =>
      reportSandboxCreateFailure(
        {
          sandboxName: "alpha",
          createStatus: 9,
          createOutput: "hard failure",
          restoreBackupPath: null,
          createContext,
        },
        deps,
      ),
    ).toThrow(ExitSignal);

    expect(deps.printRecoveryHints).toHaveBeenCalledWith("hard failure", { createContext });
    expect(JSON.stringify(createContext)).not.toContain("secret");
  });

  it("redacts create output before classification and echoing", () => {
    // With output: leading blank + headline + blank + output echo + "Try:" hint = 5 error() calls.
    const withOutput = createFailureDeps();
    expect(() =>
      reportSandboxCreateFailure(
        createFailureOptions({ createOutput: "failed with Authorization: Bearer secret-token" }),
        withOutput,
      ),
    ).toThrow(ExitSignal);
    expect(withOutput.classifyCreateFailure).toHaveBeenCalledWith(
      "failed with Authorization: Bearer secr********",
    );
    expect(withOutput.error).toHaveBeenCalledWith("failed with Authorization: Bearer secr********");
    expect(withOutput.error).not.toHaveBeenCalledWith(
      "failed with Authorization: Bearer secret-token",
    );
    expect(withOutput.printRecoveryHints).toHaveBeenCalledWith(
      "failed with Authorization: Bearer secr********",
      expect.any(Object),
    );
    expect(withOutput.error).toHaveBeenCalledTimes(5);

    // Without output: the echo block is skipped, so only 3 error() calls remain.
    const noOutput = createFailureDeps();
    expect(() =>
      reportSandboxCreateFailure(createFailureOptions({ createOutput: "" }), noOutput),
    ).toThrow(ExitSignal);
    expect(noOutput.error).toHaveBeenCalledTimes(3);
    // still exits (createStatus || 1)
    expect(noOutput.exitProcess).toHaveBeenCalledWith(3);
  });

  it("redacts multiple known token formats in create output", () => {
    const deps = createFailureDeps();
    const createOutput = [
      "Authorization: Bearer secret-token",
      "github ghp_abcdefghijklmnopqrstuvwxyz1234567890",
      "openai sk-abcdefghijklmnopqrstuvwxyz1234567890",
      "aws AKIAABCDEFGHIJKLMNOP", // gitleaks:allow
    ].join("\n");

    expect(() => reportSandboxCreateFailure(createFailureOptions({ createOutput }), deps)).toThrow(
      ExitSignal,
    );

    const echoed = (deps.error as ReturnType<typeof vi.fn>).mock.calls
      .map((call) => String(call[0]))
      .join("\n");
    expect(echoed).not.toContain("secret-token");
    expect(echoed).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz1234567890");
    expect(echoed).not.toContain("sk-abcdefghijklmnopqrstuvwxyz1234567890");
    expect(echoed).not.toContain("AKIAABCDEFGHIJKLMNOP"); // gitleaks:allow
    const hinted = (deps.printRecoveryHints as ReturnType<typeof vi.fn>).mock.calls
      .map((call) => String(call[0]))
      .join("\n");
    expect(hinted).not.toContain("secret-token");
    expect(hinted).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz1234567890");
    expect(hinted).not.toContain("sk-abcdefghijklmnopqrstuvwxyz1234567890");
    expect(hinted).not.toContain("AKIAABCDEFGHIJKLMNOP"); // gitleaks:allow
  });

  it("falls back to exit code 1 when the create status is zero", () => {
    const deps = createFailureDeps();
    expect(() =>
      reportSandboxCreateFailure(createFailureOptions({ createStatus: 0 }), deps),
    ).toThrow(ExitSignal);
    expect(deps.exitProcess).toHaveBeenCalledWith(1);
  });
});

const NOT_READY: CreatedSandboxReadinessResult = {
  ready: false,
  reason: "timeout",
  failurePhase: null,
};

function readinessDeps(
  overrides: Partial<SandboxReadinessFailureReportDeps> = {},
): SandboxReadinessFailureReportDeps {
  return {
    printReadinessFailure: vi.fn(),
    printCreateFailureDiagnostics: vi.fn(),
    printDockerGpuReadinessFailure: vi.fn(),
    cliName: vi.fn(() => "nemoclaw"),
    error: vi.fn(),
    exitProcess: vi.fn((code: number): never => {
      throw new ExitSignal(code);
    }),
    ...overrides,
  };
}

function readinessOptions(
  overrides: Partial<SandboxReadinessFailureReportOptions> = {},
): SandboxReadinessFailureReportOptions {
  return {
    sandboxName: "alpha",
    readiness: NOT_READY,
    createStatus: 0,
    timeoutSecs: 300,
    restoreBackupPath: null,
    useDockerGpuPatch: false,
    ...overrides,
  };
}

function errorLines(deps: SandboxReadinessFailureReportDeps): string[] {
  return (deps.error as ReturnType<typeof vi.fn>).mock.calls.map((call) => String(call[0]));
}

function expectReceiptBlock(
  deps: SandboxReadinessFailureReportDeps,
  expected: readonly string[],
): void {
  const lines = errorLines(deps);
  const start = lines.indexOf("  Sandbox lifecycle receipt:");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(lines.slice(start, start + expected.length)).toEqual(expected);
}

describe("reportSandboxReadinessFailure", () => {
  it("preserves the failed sandbox on the non-GPU path and exits 1", () => {
    const deps = readinessDeps();
    expect(() => reportSandboxReadinessFailure(readinessOptions(), deps)).toThrow(ExitSignal);
    expect(deps.printReadinessFailure).toHaveBeenCalledWith(NOT_READY, "alpha", 300);
    expect(deps.printCreateFailureDiagnostics).toHaveBeenCalledWith("alpha", { backupPath: null });
    expect(deps.printDockerGpuReadinessFailure).not.toHaveBeenCalled();
    expectReceiptBlock(deps, [
      "  Sandbox lifecycle receipt:",
      "    state: created_but_not_ready",
      "    sandbox: alpha",
      "    readiness_gate: sandbox_list:not_ready_timeout",
      "    readiness_reason: timeout",
      "    create_stream_status: 0",
      "    timeout_seconds: 300",
      "    terminal_resolution: timed_out_retained",
    ]);
    expect(deps.error).toHaveBeenCalledWith(
      "  Recovery remains blocked while sandbox 'alpha' exists. Do not delete it by mutable name; run 'nemoclaw alpha destroy' to check for authoritative absence.",
    );
    expect(errorLines(deps)).not.toContain("  Retry: nemoclaw onboard");
    expect(deps.exitProcess).toHaveBeenCalledWith(1);
  });

  it("defers cleanup to the Docker-GPU patch and never deletes the sandbox", () => {
    const deps = readinessDeps();
    expect(() =>
      reportSandboxReadinessFailure(readinessOptions({ useDockerGpuPatch: true }), deps),
    ).toThrow(ExitSignal);
    expect(deps.printDockerGpuReadinessFailure).toHaveBeenCalledTimes(1);
    expectReceiptBlock(deps, [
      "  Sandbox lifecycle receipt:",
      "    state: created_but_not_ready",
      "    sandbox: alpha",
      "    readiness_gate: sandbox_list:not_ready_timeout",
      "    readiness_reason: timeout",
      "    create_stream_status: 0",
      "    timeout_seconds: 300",
      "    terminal_resolution: deferred_to_docker_gpu_patch",
    ]);
    expect(deps.exitProcess).toHaveBeenCalledWith(1);
  });

  it("names the terminal readiness phase in the lifecycle receipt", () => {
    const deps = readinessDeps();
    expect(() =>
      reportSandboxReadinessFailure(
        readinessOptions({
          readiness: {
            ready: false,
            reason: "terminal_failure_phase",
            failurePhase: "CrashLoopBackOff",
          },
        }),
        deps,
      ),
    ).toThrow(ExitSignal);
    expectReceiptBlock(deps, [
      "  Sandbox lifecycle receipt:",
      "    state: created_but_not_ready",
      "    sandbox: alpha",
      "    readiness_gate: sandbox_list:CrashLoopBackOff",
      "    readiness_reason: terminal_failure_phase",
      "    create_stream_status: 0",
      "    timeout_seconds: 300",
      "    terminal_resolution: terminal_failure_retained",
    ]);
  });

  it("reports retained cleanup for terminal readiness failures", () => {
    const deps = readinessDeps();
    expect(() =>
      reportSandboxReadinessFailure(
        readinessOptions({
          readiness: {
            ready: false,
            reason: "terminal_failure_phase",
            failurePhase: "Error",
          },
        }),
        deps,
      ),
    ).toThrow(ExitSignal);
    expectReceiptBlock(deps, [
      "  Sandbox lifecycle receipt:",
      "    state: created_but_not_ready",
      "    sandbox: alpha",
      "    readiness_gate: sandbox_list:Error",
      "    readiness_reason: terminal_failure_phase",
      "    create_stream_status: 0",
      "    timeout_seconds: 300",
      "    terminal_resolution: terminal_failure_retained",
    ]);
  });

  it.each([null, ""])(
    "falls back to a stable terminal readiness gate for missing phase %s",
    (failurePhase) => {
      const deps = readinessDeps();
      expect(() =>
        reportSandboxReadinessFailure(
          readinessOptions({
            readiness: {
              ready: false,
              reason: "terminal_failure_phase",
              failurePhase,
            },
          }),
          deps,
        ),
      ).toThrow(ExitSignal);
      expectReceiptBlock(deps, [
        "  Sandbox lifecycle receipt:",
        "    state: created_but_not_ready",
        "    sandbox: alpha",
        "    readiness_gate: sandbox_list:terminal_failure",
        "    readiness_reason: terminal_failure_phase",
        "    create_stream_status: 0",
        "    timeout_seconds: 300",
        "    terminal_resolution: terminal_failure_retained",
      ]);
    },
  );

  it("preserves a non-zero create-stream status when readiness later fails", () => {
    const deps = readinessDeps();
    expect(() =>
      reportSandboxReadinessFailure(readinessOptions({ createStatus: 255 }), deps),
    ).toThrow(ExitSignal);
    expect(deps.exitProcess).toHaveBeenCalledWith(255);
  });
});

describe("unconfirmed create reporting (#14323)", () => {
  it.each([...SUPPORTED_CREDENTIAL_ENV_NAMES])(
    "redacts the supported %s credential before displaying create output",
    (key) => {
      expect(formatCreateOutputTail(`${key}=synthetic opaque value\nnext diagnostic`)).toBe(
        `${key}=<REDACTED>\nnext diagnostic`,
      );
      expect(formatCreateOutputTail(`${key} = "synthetic opaque value" safe diagnostic`)).toBe(
        `${key} = "<REDACTED>" safe diagnostic`,
      );
    },
  );

  it("does not claim the sandbox was created or reached Ready without an identity", () => {
    const message = formatRetainedSandboxRecoveryMessage({
      sandboxName: "alpha",
      gatewayName: "gw",
      createAttemptLabel: "label=abc",
      sandboxIdentityFingerprint: null,
    });
    expect(message).not.toMatch(/reached Ready|was created/u);
    expect(message).toContain("cannot confirm that this attempt created the sandbox");
    expect(message).toContain("destroy");
  });

  it("states the diagnostic without asserting creation", () => {
    const message = unconfirmedCreateMessage("alpha", "selector-execution-uncoded-error");
    expect(message).not.toMatch(/was created,/u);
    expect(message).toContain("cannot confirm the sandbox was created");
    expect(message).toContain("selector-execution-uncoded-error");
    expect(unconfirmedCreateMessage("alpha", null)).not.toContain("()");
  });

  it("reports a non-zero create exit status in retained recovery and unconfirmed errors (#14813)", () => {
    const recovery = formatRetainedSandboxRecoveryMessage({
      sandboxName: "alpha",
      gatewayName: "gw",
      createAttemptLabel: "label=abc",
      sandboxIdentityFingerprint: null,
      createStatus: 1,
    });
    expect(recovery).toContain("Create-attempt label: label=abc.");
    expect(recovery).toContain("OpenShell sandbox create exited with code 1.");
    expect(recovery).not.toMatch(/reached Ready|was created/u);

    const error = unconfirmedCreateMessage("alpha", "settlement-incomplete", 1);
    expect(error).toContain("OpenShell sandbox create failed (exit 1)");
    expect(error).toContain("cannot confirm the sandbox was created");
    expect(error).toContain("settlement-incomplete");
    expect(error).not.toContain("reached Ready");
  });

  it("shows a redacted tail of the create output", () => {
    const output = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
    const tail = formatCreateOutputTail(`${output}\nnvapi-abcdefghijklmnopqrstuvwxyz0123456789`);
    expect(tail?.split("\n")).toHaveLength(12);
    expect(tail).toContain("line 29");
    expect(tail).not.toContain("line 0\n");
    expect(tail).not.toContain("nvapi-abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("removes terminal controls before redacting split credential names", () => {
    const output =
      "\u001b[31mpass\u001b[0mphrase=opaquePhraseValue\r\n" +
      "\u001b]52;c;Y2xpcGJvYXJkLWNhbmFyeQ==\u0007safe diagnostic\u0008\u0000";
    expect(formatCreateOutputTail(output)).toBe("passphrase=<REDACTED>\nsafe diagnostic");
  });

  it("redacts bare-carriage-return headers before normalizing line endings", () => {
    expect(formatCreateOutputTail("Authorization:\ropaque-bare-cr\rnext diagnostic")).toBe(
      "Authorization: <REDACTED>\nnext diagnostic",
    );
  });

  it.each(["\u200b", "\u202e", "\u2028", "\u2029"])(
    "removes Unicode display control %j before redacting credential names",
    (control) => {
      expect(
        formatCreateOutputTail(`pass${control}phrase=opaquePhraseValue\nsafe diagnostic`),
      ).toBe("passphrase=<REDACTED>\nsafe diagnostic");
    },
  );

  it.each(
    ["passphrase", "credential", "secret", "token", "password"].flatMap((key) =>
      [": ", `${" ".repeat(33)}=`, `${"\t".repeat(33)}: `, `=${" ".repeat(33)}`].map(
        (separator) => [key, separator],
      ),
    ),
  )("retains no words of an unquoted %s with separator %j", (key, separator) => {
    expect(
      formatCreateOutputTail(`${key}${separator}correct horse battery staple\nnext diagnostic`),
    ).toBe(`${key}${separator}<REDACTED>\nnext diagnostic`);
  });

  it("returns null for empty create output", () => {
    expect(formatCreateOutputTail("")).toBeNull();
    expect(formatCreateOutputTail("  \n \n")).toBeNull();
    expect(formatCreateOutputTail(undefined)).toBeNull();
  });
});

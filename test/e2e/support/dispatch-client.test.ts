// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createGitHubOidcTokenProvider,
  createDispatchCancellation,
  dispatcherBaseUrl,
  dispatcherRequest,
  pollDispatch,
  submitDispatch,
} from "../../../tools/e2e/dispatch-client.mts";
import {
  DGX_STATION_DISPATCH_AUDIENCE,
  type DispatchArtifact,
  type DispatchRequest,
  type DispatchStatus,
  parseDispatchArtifact,
  parseDispatchRequest,
  parseDispatchStatus,
  parseDispatchStatusResponse,
} from "../../../tools/e2e/dispatch-contract.mts";

interface CompatibilityVectors {
  artifact: unknown;
  completedStatus: unknown;
  contractVersion: string;
  invalidRequests: Array<{ name: string; value: unknown }>;
  request: unknown;
  queuedResponse: unknown;
}

const vectors = JSON.parse(
  fs.readFileSync(
    path.join(process.cwd(), "tools/e2e/contracts/v3/dgx-station-dispatch.json"),
    "utf8",
  ),
) as CompatibilityVectors;
const request = parseDispatchRequest(vectors.request);
const queuedStatus = parseDispatchStatusResponse(vectors.queuedResponse);
const completedStatus = parseDispatchStatus(vectors.completedStatus);
const temporaryDirectories: string[] = [];

function temporaryReceiptFile(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-dispatch-dispatch-"));
  temporaryDirectories.push(directory);
  return path.join(directory, "dispatch.json");
}

function readReceipt(receiptFile: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(receiptFile, "utf8")) as Record<string, unknown>;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true });
  }
});

describe("dispatch static HTTP contract", () => {
  it("rejects a valid status for a different submitted request (#8142)", () => {
    expect(() =>
      parseDispatchStatusResponse(vectors.queuedResponse, {
        ...request,
        workflowRunAttempt: request.workflowRunAttempt + 1,
      }),
    ).toThrow("dispatcher response does not match the submitted request");
  });

  it.each([
    {
      name: "an extra status field",
      value: { ...(vectors.queuedResponse as { job: object }).job, command: "untrusted" },
      expectedError: "queued dispatch status fields do not match dispatch contract 3.0.0",
    },
    {
      name: "a mismatched job ID",
      value: { ...(vectors.queuedResponse as { job: object }).job, jobId: "f".repeat(64) },
      expectedError: "dispatch status does not match its request and job ID",
    },
    {
      name: "completed cleanup on a queued job",
      value: { ...(vectors.queuedResponse as { job: object }).job, cleanup: "succeeded" },
      expectedError: "queued dispatch cleanup must be pending",
    },
    {
      name: "a successful result without device identity",
      value: { ...(vectors.completedStatus as Record<string, unknown>), device: undefined },
      expectedError: "successful dispatch must include device identity",
    },
    {
      name: "a cleanup conclusion mismatch",
      value: {
        ...(vectors.completedStatus as Record<string, unknown>),
        cleanup: "failed",
        conclusion: "failure",
      },
      expectedError: "completed dispatch result is invalid",
    },
    {
      name: "a successful result with failed cleanup",
      value: {
        ...(vectors.completedStatus as Record<string, unknown>),
        cleanup: "failed",
      },
      expectedError: "completed dispatch result is invalid",
    },
    {
      name: "a non-string conclusion",
      value: {
        ...(vectors.completedStatus as Record<string, unknown>),
        conclusion: ["success"],
      },
      expectedError: "completed dispatch result is invalid",
    },
    {
      name: "a non-string cleanup state",
      value: {
        ...(vectors.completedStatus as Record<string, unknown>),
        cleanup: ["succeeded"],
      },
      expectedError: "completed dispatch result is invalid",
    },
    {
      name: "an out-of-order completion timestamp",
      value: {
        ...(vectors.completedStatus as Record<string, unknown>),
        completedAt: "2026-08-11T23:59:59.000Z",
      },
      expectedError: "completed dispatch timestamps are invalid",
    },
  ])("rejects $name (#8142)", ({ expectedError, value }) => {
    expect(() => parseDispatchStatus(value)).toThrow(expectedError);
  });

  it("accepts cleanup success when later device-lock release fails (#8142)", () => {
    const status = {
      ...(vectors.completedStatus as Record<string, unknown>),
      conclusion: "cleanup-failed",
      error: "Device lock removal failed: fixture failure",
    };
    const artifact = {
      ...(vectors.artifact as Record<string, unknown>),
      status,
    };

    expect(parseDispatchStatus(status)).toEqual(status);
    expect(parseDispatchArtifact(artifact, completedStatus.jobId)).toEqual(artifact);
  });

  it("accepts the backend device-identity bound and rejects larger values (#8142)", () => {
    const baseDevice = (vectors.completedStatus as { device: Record<string, unknown> }).device;
    const bounded = {
      ...(vectors.completedStatus as Record<string, unknown>),
      device: { ...baseDevice, model: "x".repeat(500) },
    };
    const oversized = {
      ...bounded,
      device: { ...baseDevice, model: "x".repeat(501) },
    };

    expect(parseDispatchStatus(bounded).device?.model).toHaveLength(500);
    expect(() => parseDispatchStatus(oversized)).toThrow("Station device model is invalid");
  });

  it.each([
    {
      name: "an extra artifact field",
      value: { ...(vectors.artifact as Record<string, unknown>), secret: "unexpected" },
      expectedError: "dispatch artifact fields do not match dispatch contract 3.0.0",
    },
    {
      name: "a mismatched artifact job ID",
      value: vectors.artifact,
      expectedJobId: "f".repeat(64),
      expectedError: "dispatch artifact does not match its completed job",
    },
    {
      name: "a noncanonical artifact archive",
      value: {
        ...(vectors.artifact as Record<string, unknown>),
        artifactArchiveBase64: "not base64",
      },
      expectedError: "dispatch artifact archive must be bounded canonical base64",
    },
    {
      name: "a successful result without its archive",
      value: {
        status: (vectors.artifact as { status: unknown }).status,
        log: "fixture log\n",
      },
      expectedError: "successful dispatch must include its artifact archive",
    },
    {
      name: "a non-string successful conclusion without an archive",
      value: {
        status: {
          ...(vectors.completedStatus as Record<string, unknown>),
          conclusion: ["success"],
        },
        log: "fixture log\n",
      },
      expectedError: "completed dispatch result is invalid",
    },
  ])("rejects $name (#8142)", ({ expectedError, expectedJobId, value }) => {
    expect(() => parseDispatchArtifact(value, expectedJobId ?? completedStatus.jobId)).toThrow(
      expectedError,
    );
  });
});

describe("dispatch GitHub controller", () => {
  it("requests a GitHub OIDC token for the fixed dispatcher audience (#8142)", async () => {
    const fetchImpl = vi.fn(async (_input: Parameters<typeof fetch>[0], _init?: RequestInit) =>
      Response.json({ value: "oidc-token" }),
    );
    const token = createGitHubOidcTokenProvider({ fetchImpl });

    await expect(
      token({
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.test/id-token?ignored=value",
      }),
    ).resolves.toBe("oidc-token");

    expect(fetchImpl).toHaveBeenCalledOnce();
    const [input, init] = fetchImpl.mock.calls[0]!;
    expect(new URL(String(input)).searchParams.get("audience")).toBe(DGX_STATION_DISPATCH_AUDIENCE);
    expect(init?.headers).toEqual({ Authorization: "Bearer request-token" });
  });

  it("rejects missing or non-HTTPS GitHub OIDC configuration (#8142)", async () => {
    const token = createGitHubOidcTokenProvider({ fetchImpl: vi.fn() });

    await expect(token({})).rejects.toThrow("GitHub OIDC environment is unavailable");
    await expect(
      token({
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
        ACTIONS_ID_TOKEN_REQUEST_URL: "http://token.actions.test/id-token",
      }),
    ).rejects.toThrow("GitHub OIDC request URL must use HTTPS");
  });

  it("reuses a GitHub OIDC token only during its bounded cache window (#8142)", async () => {
    let nowMs = 1_000;
    const fetchImpl = vi.fn(async () => Response.json({ value: `token-${nowMs}` }));
    const token = createGitHubOidcTokenProvider({ fetchImpl, now: () => nowMs });
    const env = {
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.test/id-token",
    };

    await expect(token(env)).resolves.toBe("token-1000");
    nowMs += 60_000;
    await expect(token(env)).resolves.toBe("token-1000");
    nowMs += 4 * 60_000;
    await expect(token(env)).resolves.toBe("token-301000");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("sends the exact request with a bearer token and validates the response (#8142)", async () => {
    const tokenProvider = vi.fn(async () => "oidc-token");
    const fetchImpl = vi.fn(async () => Response.json(vectors.queuedResponse, { status: 202 }));

    const response = await dispatcherRequest({
      baseUrl: new URL("https://dispatch.test/"),
      method: "POST",
      path: "v1/jobs",
      body: request,
      maxBytes: 64 * 1024,
      fetchImpl,
      tokenProvider,
    });

    expect(parseDispatchStatusResponse(response)).toEqual(queuedStatus);
    expect(tokenProvider).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledWith(
      new URL("https://dispatch.test/v1/jobs"),
      expect.objectContaining({
        method: "POST",
        headers: {
          Accept: "application/json",
          Authorization: "Bearer oidc-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(request),
      }),
    );
  });

  it.each([
    undefined,
    "http://dispatch.test",
    "https://user@dispatch.test",
    "https://dispatch.test/v1/jobs",
    "https://dispatch.test/?query=value",
  ])("rejects an unsafe dispatcher URL value %# (#8142)", (value) => {
    expect(() => dispatcherBaseUrl(value)).toThrow();
  });

  it("rejects a dispatcher response that exceeds its byte bound (#8142)", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify(vectors.queuedResponse), {
          headers: { "Content-Length": "65537" },
          status: 202,
        }),
    );

    await expect(
      dispatcherRequest({
        baseUrl: new URL("https://dispatch.test/"),
        method: "POST",
        path: "v1/jobs",
        body: request,
        maxBytes: 64 * 1024,
        fetchImpl,
        tokenProvider: async () => "oidc-token",
      }),
    ).rejects.toThrow("dispatcher response is too large");
  });

  it("rejects an oversized streamed response without Content-Length (#8142)", async () => {
    const chunk = new TextEncoder().encode("x".repeat(4096));
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(chunk);
              controller.enqueue(chunk);
              controller.enqueue(chunk);
              controller.close();
            },
          }),
          { status: 202 },
        ),
    );

    await expect(
      dispatcherRequest({
        baseUrl: new URL("https://dispatch.test/"),
        method: "GET",
        path: "v1/jobs/test",
        maxBytes: 8 * 1024,
        fetchImpl,
        tokenProvider: async () => "oidc-token",
      }),
    ).rejects.toThrow("dispatcher response is too large");
  });

  it("retries status transport failures and validates the completed status (#8142)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const receiptFile = temporaryReceiptFile();
    const requestImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error("transport reset"))
      .mockResolvedValueOnce({ job: completedStatus });

    await expect(
      pollDispatch({
        baseUrl: new URL("https://dispatch.test/"),
        deadlineMs: 10_000,
        initialStatus: queuedStatus,
        now: () => 0,
        receiptFile,
        request: requestImpl,
        wait: async () => {},
      }),
    ).resolves.toEqual(completedStatus);
    expect(readReceipt(receiptFile)).toEqual({
      schemaVersion: 1,
      jobId: queuedStatus.jobId,
      request: queuedStatus.request,
    });
  });

  it("cancels an accepted job when stopping was requested during submission (#8142)", async () => {
    const receiptFile = temporaryReceiptFile();
    const requestImpl = vi.fn(async () => ({ job: queuedStatus }));

    await expect(
      pollDispatch({
        baseUrl: new URL("https://dispatch.test/"),
        deadlineMs: 10_000,
        initialStatus: queuedStatus,
        now: () => 0,
        receiptFile,
        request: requestImpl,
        stopping: () => true,
        wait: async () => {},
      }),
    ).rejects.toThrow(
      `dispatch ${queuedStatus.jobId} cancellation requested; cancellation request succeeded`,
    );
    expect(requestImpl).toHaveBeenCalledOnce();
    expect(requestImpl).toHaveBeenCalledWith(
      expect.objectContaining({ method: "DELETE", path: `v1/jobs/${queuedStatus.jobId}` }),
    );
    expect(readReceipt(receiptFile)).toMatchObject({
      cancellation: { outcome: "succeeded", reason: "signal" },
    });
  });

  it("cancels an accepted job when the initial receipt cannot be written (#8142)", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-dispatch-dispatch-"));
    temporaryDirectories.push(directory);
    const requestImpl = vi.fn(async () => ({ job: queuedStatus }));

    await expect(
      pollDispatch({
        baseUrl: new URL("https://dispatch.test/"),
        deadlineMs: 10_000,
        initialStatus: queuedStatus,
        now: () => 0,
        receiptFile: directory,
        request: requestImpl,
        wait: async () => {},
      }),
    ).rejects.toThrow(
      `dispatch ${queuedStatus.jobId} was accepted but its recovery receipt could not be written; cancellation request succeeded; recovery receipt update failed`,
    );
    expect(requestImpl).toHaveBeenCalledOnce();
    expect(requestImpl).toHaveBeenCalledWith(
      expect.objectContaining({ method: "DELETE", path: `v1/jobs/${queuedStatus.jobId}` }),
    );
  });

  it("requests cancellation when the controller deadline expires (#8142)", async () => {
    const requestImpl = vi.fn(async () => ({ job: queuedStatus }));

    await expect(
      pollDispatch({
        baseUrl: new URL("https://dispatch.test/"),
        deadlineMs: 10_000,
        initialStatus: queuedStatus,
        now: () => 10_000,
        receiptFile: temporaryReceiptFile(),
        request: requestImpl,
        wait: async () => {},
      }),
    ).rejects.toThrow(
      `dispatch ${queuedStatus.jobId} did not complete before the controller deadline; cancellation request succeeded`,
    );
    expect(requestImpl).toHaveBeenCalledWith(
      expect.objectContaining({ method: "DELETE", path: `v1/jobs/${queuedStatus.jobId}` }),
    );
  });

  it("records a rejected deadline cancellation for operator recovery (#8142)", async () => {
    const receiptFile = temporaryReceiptFile();
    const requestImpl = vi.fn(async () => {
      throw new Error("untrusted cancellation response text");
    });

    await expect(
      pollDispatch({
        baseUrl: new URL("https://dispatch.test/"),
        deadlineMs: 10_000,
        initialStatus: queuedStatus,
        now: () => 10_000,
        receiptFile,
        request: requestImpl,
        wait: async () => {},
      }),
    ).rejects.toThrow(
      `dispatch ${queuedStatus.jobId} did not complete before the controller deadline; cancellation request failed (transport-error)`,
    );
    expect(readReceipt(receiptFile)).toEqual({
      schemaVersion: 1,
      jobId: queuedStatus.jobId,
      request: queuedStatus.request,
      cancellation: {
        outcome: "failed",
        reason: "controller-deadline",
        failure: "transport-error",
      },
    });
    expect(fs.statSync(receiptFile).mode & 0o777).toBe(0o600);
  });

  it("classifies a non-object cancellation error as an invalid response (#8142)", async () => {
    const receiptFile = temporaryReceiptFile();
    const requestImpl = vi.fn(async () => {
      throw new Error("dispatcher error must be an object");
    });

    await expect(
      pollDispatch({
        baseUrl: new URL("https://dispatch.test/"),
        deadlineMs: 10_000,
        initialStatus: queuedStatus,
        now: () => 10_000,
        receiptFile,
        request: requestImpl,
        wait: async () => {},
      }),
    ).rejects.toThrow("cancellation request failed (invalid-response)");
    expect(readReceipt(receiptFile)).toMatchObject({
      cancellation: { failure: "invalid-response" },
    });
  });

  it("accepts one empty successful response for concurrent cancellation callers (#8142)", async () => {
    const receiptFile = temporaryReceiptFile();
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    const requestImpl: typeof dispatcherRequest = async (options) =>
      dispatcherRequest({
        ...options,
        fetchImpl,
        tokenProvider: async () => "oidc-token",
      });
    const cancel = createDispatchCancellation({
      baseUrl: new URL("https://dispatch.test/"),
      dispatch: queuedStatus,
      receiptFile,
      request: requestImpl,
    });

    const deadlineCancellation = cancel("controller-deadline");
    const signalCancellation = cancel("signal");

    await expect(Promise.all([deadlineCancellation, signalCancellation])).resolves.toEqual([
      { outcome: "succeeded", receiptWritten: true },
      { outcome: "succeeded", receiptWritten: true },
    ]);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledWith(
      new URL(`https://dispatch.test/v1/jobs/${queuedStatus.jobId}`),
      expect.objectContaining({ method: "DELETE" }),
    );
    expect(readReceipt(receiptFile)).toMatchObject({
      cancellation: { outcome: "succeeded", reason: "controller-deadline" },
    });
  });

  it("records and cancels a job when submission times out after acceptance (#8142)", async () => {
    const receiptFile = temporaryReceiptFile();
    const requestImpl = vi
      .fn<typeof dispatcherRequest>()
      .mockImplementationOnce(async () => {
        expect(readReceipt(receiptFile)).toEqual({
          schemaVersion: 1,
          jobId: queuedStatus.jobId,
          request: request,
        });
        throw Object.assign(new Error("submission response timed out"), { name: "TimeoutError" });
      })
      .mockResolvedValueOnce(undefined);

    await expect(
      submitDispatch({
        baseUrl: new URL("https://dispatch.test/"),
        dispatchRequest: request,
        receiptFile,
        request: requestImpl,
      }),
    ).rejects.toThrow(
      `dispatch ${queuedStatus.jobId} submission outcome was not confirmed; cancellation request succeeded`,
    );
    expect(requestImpl).toHaveBeenCalledTimes(2);
    expect(requestImpl).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ method: "POST", path: "v1/jobs", body: request }),
    );
    expect(requestImpl).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ method: "DELETE", path: `v1/jobs/${queuedStatus.jobId}` }),
    );
    expect(readReceipt(receiptFile)).toEqual({
      schemaVersion: 1,
      jobId: queuedStatus.jobId,
      request: request,
      cancellation: { outcome: "succeeded", reason: "submission-outcome-unknown" },
    });
  });

  it("retries a missing job cancellation after an unconfirmed submission (#8142)", async () => {
    const receiptFile = temporaryReceiptFile();
    const requestImpl = vi
      .fn<typeof dispatcherRequest>()
      .mockRejectedValueOnce(
        Object.assign(new Error("submission response timed out"), { name: "TimeoutError" }),
      )
      .mockRejectedValueOnce(new Error("dispatcher returned HTTP 404: request failed"))
      .mockResolvedValueOnce(undefined);

    await expect(
      submitDispatch({
        baseUrl: new URL("https://dispatch.test/"),
        dispatchRequest: request,
        receiptFile,
        request: requestImpl,
      }),
    ).rejects.toThrow(
      `dispatch ${queuedStatus.jobId} submission outcome was not confirmed; cancellation request succeeded`,
    );
    expect(requestImpl).toHaveBeenCalledTimes(3);
    expect(requestImpl).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ method: "POST", path: "v1/jobs", body: request }),
    );
    expect(requestImpl).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ method: "DELETE", path: `v1/jobs/${queuedStatus.jobId}` }),
    );
    expect(requestImpl).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ method: "DELETE", path: `v1/jobs/${queuedStatus.jobId}` }),
    );
    expect(readReceipt(receiptFile)).toEqual({
      schemaVersion: 1,
      jobId: queuedStatus.jobId,
      request: request,
      cancellation: { outcome: "succeeded", reason: "submission-outcome-unknown" },
    });
  });

  it("cancels an accepted job when a signal arrives before the submission response (#8142)", async () => {
    const receiptFile = temporaryReceiptFile();
    let stopping = false;
    let markPostStarted!: () => void;
    const postStarted = new Promise<void>((resolve) => {
      markPostStarted = resolve;
    });
    let releasePost!: () => void;
    const postRelease = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    const requestImpl = vi
      .fn<typeof dispatcherRequest>()
      .mockImplementationOnce(async () => {
        markPostStarted();
        await postRelease;
        return { job: queuedStatus };
      })
      .mockResolvedValueOnce(undefined);
    const cancel = createDispatchCancellation({
      baseUrl: new URL("https://dispatch.test/"),
      dispatch: queuedStatus,
      receiptFile,
      request: requestImpl,
    });

    const submission = submitDispatch({
      baseUrl: new URL("https://dispatch.test/"),
      cancel,
      dispatchRequest: request,
      receiptFile,
      request: requestImpl,
      stopping: () => stopping,
    });
    await postStarted;
    stopping = true;
    await expect(cancel("signal")).resolves.toEqual({
      outcome: "succeeded",
      receiptWritten: true,
    });
    expect(requestImpl).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ method: "DELETE", path: `v1/jobs/${queuedStatus.jobId}` }),
    );
    releasePost();

    await expect(submission).rejects.toThrow(
      `dispatch ${queuedStatus.jobId} cancellation requested; cancellation request succeeded`,
    );
    expect(requestImpl).toHaveBeenCalledTimes(2);
    expect(requestImpl).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ method: "DELETE", path: `v1/jobs/${queuedStatus.jobId}` }),
    );
    expect(readReceipt(receiptFile)).toMatchObject({
      cancellation: { outcome: "succeeded", reason: "signal" },
    });
  });

  it("retries an early job-not-found cancellation after submission settles (#8142)", async () => {
    const receiptFile = temporaryReceiptFile();
    let stopping = false;
    let markPostStarted!: () => void;
    const postStarted = new Promise<void>((resolve) => {
      markPostStarted = resolve;
    });
    let releasePost!: () => void;
    const postRelease = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    const requestImpl = vi
      .fn<typeof dispatcherRequest>()
      .mockImplementationOnce(async () => {
        markPostStarted();
        await postRelease;
        return { job: queuedStatus };
      })
      .mockRejectedValueOnce(new Error("dispatcher returned HTTP 404: request failed"))
      .mockResolvedValueOnce(undefined);
    const cancel = createDispatchCancellation({
      baseUrl: new URL("https://dispatch.test/"),
      dispatch: queuedStatus,
      receiptFile,
      request: requestImpl,
    });

    const submission = submitDispatch({
      baseUrl: new URL("https://dispatch.test/"),
      cancel,
      dispatchRequest: request,
      receiptFile,
      request: requestImpl,
      stopping: () => stopping,
    });
    await postStarted;
    stopping = true;
    await expect(cancel("signal")).resolves.toEqual({
      failure: "job-not-found",
      outcome: "failed",
      receiptWritten: true,
    });
    releasePost();

    await expect(submission).rejects.toThrow(
      `dispatch ${queuedStatus.jobId} cancellation requested; cancellation request succeeded`,
    );
    expect(requestImpl).toHaveBeenCalledTimes(3);
    expect(requestImpl).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ method: "DELETE", path: `v1/jobs/${queuedStatus.jobId}` }),
    );
    expect(readReceipt(receiptFile)).toMatchObject({
      cancellation: { outcome: "succeeded", reason: "signal" },
    });
  });

  it("records a rejected cancellation after repeated status failures (#8142)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const receiptFile = temporaryReceiptFile();
    const requestImpl = vi.fn(async () => {
      throw new Error("status transport reset");
    });

    const failure = pollDispatch({
      baseUrl: new URL("https://dispatch.test/"),
      deadlineMs: 10_000,
      initialStatus: queuedStatus,
      now: () => 0,
      receiptFile,
      request: requestImpl,
      wait: async () => {},
    });
    await expect(failure).rejects.toThrow(
      `dispatch ${queuedStatus.jobId} status failed 3 consecutive times; cancellation request failed (transport-error)`,
    );
    await expect(failure).rejects.not.toHaveProperty("cause");
    expect(requestImpl).toHaveBeenCalledTimes(4);
    expect(readReceipt(receiptFile)).toEqual({
      schemaVersion: 1,
      jobId: queuedStatus.jobId,
      request: queuedStatus.request,
      cancellation: {
        outcome: "failed",
        reason: "status-request-failures",
        failure: "transport-error",
      },
    });
  });

  it("keeps the published response types compatible with the controller (#8142)", () => {
    const typedRequest: DispatchRequest = request;
    const typedStatus: DispatchStatus = completedStatus;
    const typedArtifact: DispatchArtifact = parseDispatchArtifact(
      vectors.artifact,
      completedStatus.jobId,
    );

    expect([
      typedRequest.schemaVersion,
      typedStatus.schemaVersion,
      typedArtifact.status.schemaVersion,
    ]).toEqual([3, 3, 3]);
  });
});

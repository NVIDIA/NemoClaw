// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";

const SHA_PATTERN = /^[a-f0-9]{40}$/u;
const JOB_ID_PATTERN = /^[a-f0-9]{64}$/u;
const POSITIVE_INTEGER_PATTERN = /^[1-9][0-9]*$/u;
const DISPATCH_CONCLUSIONS: readonly string[] = [
  "cancelled",
  "cleanup-failed",
  "failure",
  "success",
  "timed-out",
];
const COMPLETED_CLEANUP_STATES: readonly string[] = ["failed", "succeeded"];
const MAX_ERROR_CHARACTERS = 500;
const MAX_DEVICE_IDENTITY_CHARACTERS = 500;
export const MAX_DISPATCH_LOG_BYTES = 4 * 1024 * 1024;
export const MAX_DISPATCH_ARTIFACT_ARCHIVE_BYTES = 1024 * 1024;
const MAX_DISPATCH_ARTIFACT_ARCHIVE_BASE64_CHARACTERS =
  Math.ceil(MAX_DISPATCH_ARTIFACT_ARCHIVE_BYTES / 3) * 4;
const MAX_DISPATCH_ARTIFACT_JSON_OVERHEAD_BYTES = 256 * 1024;
export const MAX_DISPATCH_ARTIFACT_RESPONSE_BYTES =
  MAX_DISPATCH_LOG_BYTES * 6 +
  MAX_DISPATCH_ARTIFACT_ARCHIVE_BASE64_CHARACTERS +
  MAX_DISPATCH_ARTIFACT_JSON_OVERHEAD_BYTES;

export const DGX_STATION_DISPATCH_TARGET = "dgx-station-express";
export const DGX_STATION_DISPATCH_AUDIENCE = "nemoclaw-dgx-station-dispatch";
export const DGX_STATION_DISPATCH_CONTRACT_VERSION = "3.0.0";

export interface DgxStationDispatchRequest {
  candidateSha: string;
  managedImageRevision: string;
  workflowRunId: string;
  workflowRunAttempt: number;
  schemaVersion: 3;
  target: typeof DGX_STATION_DISPATCH_TARGET;
}

export type DispatchRequest = DgxStationDispatchRequest;

export interface DgxStationDeviceIdentity {
  model: string;
  gpuUuid: string;
  driverVersion: string;
  osRelease: string;
  kernel: string;
}

export function parseDgxStationDispatchRequest(value: unknown): DgxStationDispatchRequest {
  const request = record(value, "Station dispatch request");
  if (request.schemaVersion !== 3 || request.target !== DGX_STATION_DISPATCH_TARGET) {
    throw new Error("Station dispatch requires schemaVersion 3 and target dgx-station-express");
  }
  requireFields(request, "Station dispatch request", [
    "candidateSha",
    "managedImageRevision",
    "schemaVersion",
    "target",
    "workflowRunAttempt",
    "workflowRunId",
  ]);
  for (const field of ["candidateSha", "managedImageRevision"]) {
    if (typeof request[field] !== "string" || !SHA_PATTERN.test(request[field])) {
      throw new Error(`${field} must be a lowercase 40-character commit SHA`);
    }
  }
  return {
    schemaVersion: 3,
    target: DGX_STATION_DISPATCH_TARGET,
    candidateSha: request.candidateSha as string,
    managedImageRevision: request.managedImageRevision as string,
    workflowRunId: positiveIntegerString(request.workflowRunId, "workflowRunId"),
    workflowRunAttempt: positiveInteger(request.workflowRunAttempt, "workflowRunAttempt"),
  };
}

export function parseDispatchRequest(value: unknown): DispatchRequest {
  return parseDgxStationDispatchRequest(value);
}

export type DispatchConclusion =
  | "cancelled"
  | "cleanup-failed"
  | "failure"
  | "success"
  | "timed-out";

export interface DispatchStatus {
  schemaVersion: DispatchRequest["schemaVersion"];
  jobId: string;
  request: DispatchRequest;
  state: "queued" | "running" | "completed";
  conclusion?: DispatchConclusion;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  device?: DgxStationDeviceIdentity;
  cleanup: "pending" | "succeeded" | "failed";
  error?: string;
}

export interface DispatchArtifact {
  status: DispatchStatus;
  log: string;
  artifactArchiveBase64?: string;
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requireFields(
  value: Record<string, unknown>,
  name: string,
  required: string[],
  optional: string[] = [],
  contractVersion = DGX_STATION_DISPATCH_CONTRACT_VERSION,
): void {
  const allowed = new Set([...required, ...optional]);
  if (
    required.some((field) => !Object.hasOwn(value, field)) ||
    Object.keys(value).some((field) => !allowed.has(field))
  ) {
    throw new Error(`${name} fields do not match dispatch contract ${contractVersion}`);
  }
}

function positiveInteger(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error(`${name} must be a positive safe integer`);
  }
  return value as number;
}

function positiveIntegerString(value: unknown, name: string): string {
  if (typeof value !== "string" || !POSITIVE_INTEGER_PATTERN.test(value)) {
    throw new Error(`${name} must be a positive decimal integer`);
  }
  return value;
}

export function dispatchJobId(request: DispatchRequest): string {
  const managedImageRevision = `:${request.managedImageRevision}`;
  return createHash("sha256")
    .update(
      `${request.schemaVersion}:${request.target}:${request.candidateSha}${managedImageRevision}:${request.workflowRunId}:${request.workflowRunAttempt}`,
      "utf8",
    )
    .digest("hex");
}

function parseTimestamp(value: unknown, name: string): string {
  if (
    typeof value !== "string" ||
    value.length !== 24 ||
    Number.isNaN(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  ) {
    throw new Error(`${name} must be an ISO timestamp`);
  }
  return value;
}

function parseStationDeviceIdentity(value: unknown): DgxStationDeviceIdentity {
  const device = record(value, "Station device identity");
  const fields = ["model", "gpuUuid", "driverVersion", "osRelease", "kernel"];
  requireFields(
    device,
    "Station device identity",
    fields,
    [],
    DGX_STATION_DISPATCH_CONTRACT_VERSION,
  );
  for (const field of fields) {
    const entry = device[field];
    if (
      typeof entry !== "string" ||
      entry.length === 0 ||
      entry.length > MAX_DEVICE_IDENTITY_CHARACTERS ||
      /[\u0000-\u001f\u007f-\u009f]/u.test(entry)
    ) {
      throw new Error(`Station device ${field} is invalid`);
    }
  }
  return device as unknown as DgxStationDeviceIdentity;
}

export function parseDispatchStatus(value: unknown): DispatchStatus {
  const status = record(value, "dispatch status");
  const baseFields = ["cleanup", "createdAt", "jobId", "request", "schemaVersion", "state"];
  const request = parseDispatchRequest(status.request);
  if (
    status.schemaVersion !== request.schemaVersion ||
    typeof status.jobId !== "string" ||
    !JOB_ID_PATTERN.test(status.jobId) ||
    status.jobId !== dispatchJobId(request)
  ) {
    throw new Error("dispatch status does not match its request and job ID");
  }
  const createdAt = parseTimestamp(status.createdAt, "createdAt");
  if (status.state === "queued") {
    requireFields(
      status,
      "queued dispatch status",
      baseFields,
      [],
      DGX_STATION_DISPATCH_CONTRACT_VERSION,
    );
    if (status.cleanup !== "pending") {
      throw new Error("queued dispatch cleanup must be pending");
    }
    return {
      schemaVersion: request.schemaVersion,
      jobId: status.jobId,
      request,
      state: "queued",
      createdAt,
      cleanup: "pending",
    };
  }
  if (status.state === "running") {
    requireFields(
      status,
      "running dispatch status",
      [...baseFields, "startedAt"],
      [],
      DGX_STATION_DISPATCH_CONTRACT_VERSION,
    );
    const startedAt = parseTimestamp(status.startedAt, "startedAt");
    if (status.cleanup !== "pending" || startedAt < createdAt) {
      throw new Error("running dispatch status is invalid");
    }
    return {
      schemaVersion: request.schemaVersion,
      jobId: status.jobId,
      request,
      state: "running",
      createdAt,
      startedAt,
      cleanup: "pending",
    };
  }
  if (status.state !== "completed") {
    throw new Error("dispatch status state is invalid");
  }
  requireFields(
    status,
    "completed dispatch status",
    [...baseFields, "completedAt", "conclusion", "startedAt"],
    ["device", "error"],
    DGX_STATION_DISPATCH_CONTRACT_VERSION,
  );
  if (
    typeof status.conclusion !== "string" ||
    !DISPATCH_CONCLUSIONS.includes(status.conclusion) ||
    typeof status.cleanup !== "string" ||
    !COMPLETED_CLEANUP_STATES.includes(status.cleanup) ||
    (status.cleanup === "failed" && status.conclusion !== "cleanup-failed")
  ) {
    throw new Error("completed dispatch result is invalid");
  }
  const startedAt = parseTimestamp(status.startedAt, "startedAt");
  const completedAt = parseTimestamp(status.completedAt, "completedAt");
  if (startedAt < createdAt || completedAt < startedAt) {
    throw new Error("completed dispatch timestamps are invalid");
  }
  if (
    status.error !== undefined &&
    (typeof status.error !== "string" ||
      status.error.length === 0 ||
      status.error.length > MAX_ERROR_CHARACTERS ||
      /[\u0000-\u001f\u007f]/u.test(status.error))
  ) {
    throw new Error("completed dispatch error is invalid");
  }
  const device =
    status.device === undefined ? undefined : parseStationDeviceIdentity(status.device);
  if (status.conclusion === "success" && device === undefined) {
    throw new Error("successful dispatch must include device identity");
  }
  return {
    schemaVersion: request.schemaVersion,
    jobId: status.jobId,
    request,
    state: "completed",
    conclusion: status.conclusion as DispatchConclusion,
    createdAt,
    startedAt,
    completedAt,
    ...(device === undefined ? {} : { device }),
    cleanup: status.cleanup as "failed" | "succeeded",
    ...(status.error === undefined ? {} : { error: status.error }),
  };
}

export function parseDispatchStatusResponse(
  value: unknown,
  expectedRequest?: DispatchRequest,
): DispatchStatus {
  const response = record(value, "dispatcher response");
  requireFields(response, "dispatcher response", ["job"]);
  const status = parseDispatchStatus(response.job);
  if (expectedRequest !== undefined && status.jobId !== dispatchJobId(expectedRequest)) {
    throw new Error("dispatcher response does not match the submitted request");
  }
  return status;
}

export function decodeDispatchArtifactArchive(value: unknown): Buffer {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_DISPATCH_ARTIFACT_ARCHIVE_BASE64_CHARACTERS ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)
  ) {
    throw new Error("dispatch artifact archive must be bounded canonical base64");
  }
  const decoded = Buffer.from(value, "base64");
  if (
    decoded.length > MAX_DISPATCH_ARTIFACT_ARCHIVE_BYTES ||
    decoded.toString("base64") !== value
  ) {
    throw new Error("dispatch artifact archive must be bounded canonical base64");
  }
  return decoded;
}

export function parseDispatchArtifact(
  value: unknown,
  expectedArtifactJobId: string,
): DispatchArtifact {
  const artifact = record(value, "dispatch artifact");
  const status = parseDispatchStatus(artifact.status);
  requireFields(
    artifact,
    "dispatch artifact",
    ["log", "status"],
    ["artifactArchiveBase64"],
    DGX_STATION_DISPATCH_CONTRACT_VERSION,
  );
  if (status.jobId !== expectedArtifactJobId || status.state !== "completed") {
    throw new Error("dispatch artifact does not match its completed job");
  }
  if (
    typeof artifact.log !== "string" ||
    Buffer.byteLength(artifact.log) > MAX_DISPATCH_LOG_BYTES
  ) {
    throw new Error("dispatch artifact log is invalid");
  }
  if (artifact.artifactArchiveBase64 !== undefined) {
    decodeDispatchArtifactArchive(artifact.artifactArchiveBase64);
  }
  if (status.conclusion === "success" && artifact.artifactArchiveBase64 === undefined) {
    throw new Error("successful dispatch must include its artifact archive");
  }
  return {
    status,
    log: artifact.log,
    ...(artifact.artifactArchiveBase64 === undefined
      ? {}
      : { artifactArchiveBase64: artifact.artifactArchiveBase64 as string }),
  };
}

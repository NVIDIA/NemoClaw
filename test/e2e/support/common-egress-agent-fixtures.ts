// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { OpenClawPublicFetchExpectation } from "../live/common-egress-agent-helpers.ts";

export const PUBLIC_FETCH_URL =
  "https://www.wikidata.org/w/api.php?action=wbgetentities&ids=Q30&props=labels&languages=en&format=json&test=must-not-remain";
export const PUBLIC_FETCH_EXPECTATION = {
  content: "United States",
  url: PUBLIC_FETCH_URL,
} satisfies OpenClawPublicFetchExpectation;
export const REDUCER_SECRET_SENTINEL = "nvidia-api-key-must-not-remain";

export function publicFetchPayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    url: PUBLIC_FETCH_URL,
    finalUrl: PUBLIC_FETCH_URL,
    status: 200,
    contentType: "application/json",
    extractor: "json",
    externalContent: { untrusted: true, source: "web_fetch", wrapped: true },
    fetchedAt: "2026-08-17T16:00:00Z",
    text: '{"entities":{"Q30":{"labels":{"en":{"value":"United States"}}}}}',
    ...overrides,
  };
}

export function publicFetchSessionJsonLines(
  options: {
    callId?: string;
    details?: Record<string, unknown>;
    extraToolArguments?: Record<string, unknown>;
    extraToolName?: string;
    isError?: boolean;
    maxChars?: number | null;
    payload?: Record<string, unknown>;
    resultCallId?: string;
    resultToolName?: string;
  } = {},
): string {
  const callId = options.callId ?? "call-web-fetch-1";
  const payload = options.payload ?? publicFetchPayload();
  const maxChars = options.maxChars === undefined ? 8_000 : options.maxChars;
  const content = [
    {
      type: "toolCall",
      id: callId,
      name: "web_fetch",
      arguments: { url: PUBLIC_FETCH_URL, ...(maxChars === null ? {} : { maxChars }) },
    },
    ...(options.extraToolName
      ? [
          {
            type: "toolCall",
            id: "call-extra-1",
            name: options.extraToolName,
            arguments: options.extraToolArguments ?? {},
          },
        ]
      : []),
  ];
  return [
    JSON.stringify({ type: "message", message: { role: "assistant", content } }),
    JSON.stringify({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: options.resultCallId ?? callId,
        toolName: options.resultToolName ?? "web_fetch",
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        details: options.details ?? payload,
        isError: options.isError ?? false,
      },
    }),
  ].join("\n");
}

export function publicFetchTrajectory(extraToolName?: string): string {
  return JSON.stringify({
    type: "trace.artifacts",
    data: {
      finalStatus: "success",
      toolMetas: [
        { toolName: "web_fetch", meta: PUBLIC_FETCH_URL },
        ...(extraToolName ? [{ toolName: extraToolName, meta: {} }] : []),
      ],
    },
  });
}

export function directPublicFetchTrajectoryWithProjection(): string {
  const messagesSnapshot = publicFetchSessionJsonLines()
    .split("\n")
    .map((line) => (JSON.parse(line) as { message: unknown }).message);
  return [
    JSON.stringify({ type: "model.completed", data: { messagesSnapshot } }),
    publicFetchTrajectory(),
  ].join("\n");
}

export function progressivePublicFetchSessionJsonLines(
  options: { maxChars?: number | null; wrapperTargetId?: string } = {},
): string {
  const maxChars = options.maxChars === undefined ? 8_000 : options.maxChars;
  const calls = [
    { id: "call-search-1", name: "tool_search", arguments: { query: "web fetch" } },
    {
      id: "call-describe-1",
      name: "tool_describe",
      arguments: { id: "openclaw:core:web_fetch" },
    },
    {
      id: "call-wrapper-1",
      name: "tool_call",
      arguments: {
        id: options.wrapperTargetId ?? "openclaw:core:web_fetch",
        args: { url: PUBLIC_FETCH_URL, ...(maxChars === null ? {} : { maxChars }) },
      },
    },
  ];
  return calls
    .flatMap((call) => [
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", ...call }] },
      }),
      JSON.stringify({
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: "text", text: "{}" }],
          isError: false,
        },
      }),
    ])
    .join("\n");
}

export function progressivePublicFetchTrajectory(
  options: {
    maxChars?: number | null;
    payload?: Record<string, unknown>;
    projectedParentCallId?: string;
    projectedTargetName?: string;
    wrapperTargetId?: string;
  } = {},
): string {
  const payload = options.payload ?? publicFetchPayload();
  const projectedTargetName = options.projectedTargetName ?? "web_fetch";
  const maxChars = options.maxChars === undefined ? 8_000 : options.maxChars;
  const targetArguments = {
    url: PUBLIC_FETCH_URL,
    ...(maxChars === null ? {} : { maxChars }),
  };
  const sessionMessages = progressivePublicFetchSessionJsonLines(options)
    .split("\n")
    .map((line) => (JSON.parse(line) as { message: unknown }).message);
  const targetCallId = `tool_search_code:${
    options.projectedParentCallId ?? "call-wrapper-1"
  }:${projectedTargetName}:1`;
  const messagesSnapshot = [
    ...sessionMessages,
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: targetCallId,
          name: projectedTargetName,
          arguments: targetArguments,
          input: targetArguments,
        },
      ],
    },
    {
      role: "toolResult",
      toolCallId: targetCallId,
      toolName: projectedTargetName,
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      isError: false,
    },
  ];
  return [
    JSON.stringify({ type: "model.completed", data: { messagesSnapshot } }),
    JSON.stringify({
      type: "trace.artifacts",
      data: {
        finalStatus: "success",
        toolMetas: [
          { toolName: "tool_search", meta: {} },
          { toolName: "tool_describe", meta: {} },
          { toolName: projectedTargetName, meta: PUBLIC_FETCH_URL },
          { toolName: "tool_call", meta: {} },
        ],
      },
    }),
  ].join("\n");
}

export function nativePublicFetchFixture(callId = "call-wrapper-1") {
  const call = {
    type: "toolCall",
    id: callId,
    name: "tool_call",
    arguments: { id: "openclaw:core:web_fetch", args: { url: PUBLIC_FETCH_URL, maxChars: 8000 } },
  };
  const result = {
    role: "toolResult",
    toolCallId: call.id,
    toolName: "tool_call",
    isError: false,
    content: [{ type: "text", text: REDUCER_SECRET_SENTINEL }],
    details: {
      tool: {
        id: "openclaw:core:web_fetch",
        source: "openclaw",
        sourceName: "core",
        name: "web_fetch",
      },
      result: { isError: false, details: publicFetchPayload(), content: [] },
    },
  };
  const receipt = {
    toolName: "web_fetch",
    toolCallId: `tool_call:${call.id}:web_fetch:1`,
    meta: PUBLIC_FETCH_URL,
    isError: false,
  };
  const fixture = {
    call,
    result,
    receipt,
    session: (): string => JSON.stringify({ message: { role: "assistant", content: [call] } }),
    messagesSnapshot: () => [
      {
        role: "assistant",
        content: [
          {
            ...call,
            arguments: { truncated: true, reason: "trajectory-depth-limit", limitDepth: 6 },
          },
        ],
      },
      result,
    ],
    toolMetas: () => [receipt, { toolName: "tool_call", toolCallId: call.id, isError: false }],
    trajectory: (): string =>
      [
        JSON.stringify({
          type: "model.completed",
          data: { messagesSnapshot: fixture.messagesSnapshot() },
        }),
        JSON.stringify({
          type: "trace.artifacts",
          data: { finalStatus: "success", toolMetas: fixture.toolMetas() },
        }),
      ].join("\n"),
  };
  return fixture;
}

export function nativePublicFetchTrace(
  fixtures: ReturnType<typeof nativePublicFetchFixture>[],
  receiptFixtures = fixtures,
): { session: string; trajectory: string } {
  return {
    session: fixtures.map((fixture) => fixture.session()).join("\n"),
    trajectory: [
      JSON.stringify({
        type: "model.completed",
        data: { messagesSnapshot: fixtures.flatMap((fixture) => fixture.messagesSnapshot()) },
      }),
      JSON.stringify({
        type: "trace.artifacts",
        data: {
          finalStatus: "success",
          toolMetas: receiptFixtures.flatMap((fixture) => fixture.toolMetas()),
        },
      }),
    ].join("\n"),
  };
}

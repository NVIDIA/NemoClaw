// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { classifySearchTurn } from "../../../nemoclaw/src/runtime-context.ts";
import {
  nativePluginResultMatches,
  nativePluginInvocationPrompt,
  parseNativePluginTranscriptRow,
  type NativePluginExpectation,
} from "../fixtures/openclaw-agent-output.ts";

const weather: NativePluginExpectation = {
  plugin: "weather",
  tool: "get_weather",
  args: { location: "Santa Clara" },
  details: { fixtureVersion: "v2", location: "Santa Clara" },
};
const call = (id: string, name = weather.tool, args: unknown = weather.args) => ({
  role: "assistant",
  content: [{ type: "toolCall", id, name, arguments: args }],
});
const result = (id: string, details: unknown = weather.details) => ({
  role: "toolResult",
  toolName: weather.tool,
  toolCallId: id,
  details,
});
const wrapperCall = (target = "get_weather") =>
  call("wrapper", "tool_call", { id: target, args: weather.args });
const wrapperResult = () => ({
  role: "toolResult",
  toolCallId: "wrapper",
  details: {
    tool: { id: "openclaw:weather:get_weather", name: "get_weather" },
    result: { details: weather.details },
  },
  toolName: "tool_call",
});

describe("native plugin execution evidence", () => {
  it.each([
    weather,
    {
      plugin: "e2e-survival-plugin",
      tool: "survival_probe",
      args: {},
      details: { survived: true },
    },
  ])(
    "supplies a local fixture request that remains admissible with search disabled",
    (expected) => {
      const scope = classifySearchTurn(nativePluginInvocationPrompt(expected));
      expect(scope.scope).not.toBe("external");
      expect(scope.scope).not.toBe("missing");
    },
  );

  it("accepts a paired direct native result", () => {
    expect(nativePluginResultMatches([call("native"), result("native")], weather)).toBe(true);
  });

  it.each(["get_weather", "openclaw:weather:get_weather"])(
    "accepts a native wrapper result for %s",
    (target) => {
      expect(nativePluginResultMatches([wrapperCall(target), wrapperResult()], weather)).toBe(true);
    },
  );

  it("rejects an assistant claim without a native tool result", () => {
    expect(
      nativePluginResultMatches(
        [
          {
            role: "assistant",
            content: [{ type: "text", text: JSON.stringify(weather.details) }],
          },
        ],
        weather,
      ),
    ).toBe(false);
  });

  it.each([
    [
      "stale version",
      [call("native"), result("native", { ...weather.details, fixtureVersion: "v1" })],
    ],
    [
      "wrong location",
      [call("native"), result("native", { ...weather.details, location: "other" })],
    ],
    ["wrong arguments", [call("native", weather.tool, { location: "other" }), result("native")]],
    ["unpaired result", [call("native"), result("other")]],
    ["tool error", [call("native"), { ...result("native"), isError: true }]],
    ["result before call", [result("native"), call("native")]],
    [
      "truncated details",
      [call("native"), result("native", { ...weather.details, persistedDetailsTruncated: true })],
    ],
    ["wrong wrapper target", [wrapperCall("other"), wrapperResult()]],
    ["wrapper error", [wrapperCall(), { ...wrapperResult(), isError: true }]],
  ])("rejects %s", (_label, messages) => {
    expect(nativePluginResultMatches(messages, weather)).toBe(false);
  });

  it("rejects a wrapper result from a different plugin", () => {
    const response = wrapperResult();
    response.details.tool.id = "openclaw:other:get_weather";
    expect(nativePluginResultMatches([wrapperCall(), response], weather)).toBe(false);
  });

  it("reads a paired JSON content result when native details are absent", () => {
    expect(
      nativePluginResultMatches(
        [
          call("native"),
          {
            ...result("native"),
            details: undefined,
            content: [{ type: "text", text: JSON.stringify(weather.details) }],
          },
        ],
        weather,
      ),
    ).toBe(true);
  });

  it("verifies the real survival result after restart", () => {
    const survival = {
      plugin: "e2e-survival-plugin",
      tool: "survival_probe",
      args: {},
      details: { survived: true },
    };
    expect(
      nativePluginResultMatches(
        [
          call("native", "survival_probe", {}),
          { ...result("native", { survived: true }), toolName: "survival_probe" },
        ],
        survival,
      ),
    ).toBe(true);
  });

  it.each(["survival_probe", "openclaw:e2e-survival-plugin:survival_probe"])(
    "accepts omitted arguments for the empty-input wrapper tool %s",
    (target) => {
      const survival = {
        plugin: "e2e-survival-plugin",
        tool: "survival_probe",
        args: {},
        details: { survived: true },
      };
      const response = {
        ...wrapperResult(),
        details: {
          tool: { id: "openclaw:e2e-survival-plugin:survival_probe", name: "survival_probe" },
          result: { details: survival.details },
        },
      };
      expect(
        nativePluginResultMatches(
          [call("wrapper", "tool_call", { id: target }), response],
          survival,
        ),
      ).toBe(true);
      expect(
        nativePluginResultMatches(
          [call("wrapper", "tool_call", { id: target, input: { unexpected: true } }), response],
          survival,
        ),
      ).toBe(false);
      expect(
        nativePluginResultMatches(
          [call("wrapper", "tool_call", { id: target, unexpected: true }), response],
          survival,
        ),
      ).toBe(false);
    },
  );

  it("rejects missing wrapper arguments when the tool requires an input", () => {
    expect(
      nativePluginResultMatches(
        [call("wrapper", "tool_call", { id: weather.tool }), wrapperResult()],
        weather,
      ),
    ).toBe(false);
  });

  it.each(["plain", "compressed", "mixed"])(
    "verifies paired tool evidence from %s transcript storage",
    (storage) => {
      const messages = [call("native"), result("native")];
      const rows = messages.map((message, index) => {
        const event = JSON.stringify(message);
        return storage === "plain" || (storage === "mixed" && index === 0)
          ? { event_json: event }
          : {
              event_json: null,
              event_zstd: zstdCompressSync(event),
              event_utf8_bytes: Buffer.byteLength(event),
            };
      });
      const decoded = rows.map((row) => parseNativePluginTranscriptRow(row, zstdDecompressSync));
      expect(decoded).toEqual(messages);
      expect(nativePluginResultMatches(decoded, weather)).toBe(true);
      expect(nativePluginResultMatches(decoded.slice(1), weather)).toBe(false);
    },
  );

  it.each([
    { label: "missing payload", row: { event_json: null } },
    { label: "missing JSON field", row: { event_json: undefined } },
    { label: "non-text JSON", row: { event_json: 1 } },
    { label: "invalid JSON", row: { event_json: "{" } },
    ...[0, -1, 1.5, 4 * 1024 * 1024 + 1, "2"].map((size) => ({
      label: `invalid recorded size ${size}`,
      row: { event_json: null, event_zstd: zstdCompressSync("{}"), event_utf8_bytes: size },
    })),
    ...[1, 3].map((size) => ({
      label: `mismatched recorded size ${size}`,
      row: { event_json: null, event_zstd: zstdCompressSync("{}"), event_utf8_bytes: size },
    })),
    ...[new Uint8Array(), new Uint8Array(4 * 1024 * 1024 + 1), Buffer.from("corrupt")].map(
      (payload) => ({
        label: `invalid compressed payload of ${payload.byteLength} bytes`,
        row: { event_json: null, event_zstd: payload, event_utf8_bytes: 2 },
      }),
    ),
    {
      label: "invalid UTF-8",
      row: {
        event_json: null,
        event_zstd: zstdCompressSync(Buffer.from([0xff])),
        event_utf8_bytes: 1,
      },
    },
  ])("rejects a transcript row with $label", ({ row }) => {
    expect(() => parseNativePluginTranscriptRow(row, zstdDecompressSync)).toThrow();
  });
});

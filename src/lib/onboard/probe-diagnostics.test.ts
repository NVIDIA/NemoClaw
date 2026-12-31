// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { summarizeProbeForDisplay } from "./probe-diagnostics";

describe("summarizeProbeForDisplay", () => {
  it.each(["body", "message"])(
    "explains an NVIDIA account-access 404 from %s without disclosing provider details",
    (field) => {
      const summary = summarizeProbeForDisplay({
        message: "Model not found for this account",
        failures: [
          {
            name: "Chat Completions API",
            httpStatus: 404,
            curlStatus: 0,
            [field]:
              "Function 'private-function': Not found for account 'private-account'; secret-key",
          },
        ],
      });

      expect(summary).toBe(
        "Chat Completions API: HTTP 404 (NVIDIA model is not deployed for this account; " +
          "choose another model or check access at https://build.nvidia.com)",
      );
      expect(summary).not.toMatch(/private-function|private-account|secret-key/);
    },
  );

  it.each([
    { httpStatus: 404, curlStatus: 0, body: "model not found; secret-key" },
    { httpStatus: 401, curlStatus: 0, body: "Function 'id': Not found for account 'account'" },
    { httpStatus: 404, curlStatus: 28, body: "Function 'id': Not found for account 'account'" },
    { httpStatus: 404, body: "Function 'id': Not found for account 'account'" },
    { httpStatus: 404, curlStatus: 0, body: { detail: "Function 'id': Not found for account" } },
  ])("retains a coarse status for an unclassified or incomplete response: %j", (failure) => {
    expect(
      summarizeProbeForDisplay({
        failures: [{ name: "Chat Completions API", ...failure }],
      }),
    ).toBe(`Chat Completions API: HTTP ${failure.httpStatus}`);
  });

  it("summarizes HTTP statuses without raw response bodies", () => {
    const summary = summarizeProbeForDisplay({
      message: "Chat Completions API: HTTP 429: raw provider body with secret-key",
      failures: [
        {
          name: "Chat Completions API",
          httpStatus: 429,
          curlStatus: 0,
          message: "HTTP 429: raw provider body with secret-key",
          body: "raw provider body with secret-key",
        },
      ],
    });

    expect(summary).toBe("Chat Completions API: HTTP 429");
    expect(summary).not.toContain("secret-key");
    expect(summary).not.toContain("raw provider body");
  });

  it("summarizes curl/timeout failures without raw stderr", () => {
    const summary = summarizeProbeForDisplay({
      message: "curl failed (exit 28): operation timed out with token secret-key",
      failures: [
        {
          name: "Chat Completions API",
          httpStatus: 0,
          curlStatus: 28,
          message: "curl failed (exit 28): operation timed out with token secret-key",
          diagnosticCodes: ["anthropic-streaming-missing-message-stop"],
        },
      ],
    });

    expect(summary).toBe("Chat Completions API: curl exit 28");
    expect(summary).not.toContain("secret-key");
    expect(summary).not.toContain("operation timed out with token");
  });

  it("surfaces allowlisted streaming diagnostics without raw provider text (#6289)", () => {
    const summary = summarizeProbeForDisplay({
      message: "raw provider response with secret-key",
      failures: [
        {
          name: "Anthropic Messages API (streaming)",
          httpStatus: 200,
          curlStatus: 0,
          message: "raw provider response with secret-key",
          diagnosticCodes: [
            "anthropic-streaming-duplicate-message-start",
            "provider-controlled-diagnostic",
          ],
        },
      ],
    });

    expect(summary).toBe("Anthropic Messages API (streaming): duplicate message_start");
    expect(summary).not.toContain("secret-key");
    expect(summary).not.toContain("provider-controlled-diagnostic");
  });

  it("preserves streaming timeout recovery when a partial HTTP 200 stream times out", () => {
    const summary = summarizeProbeForDisplay({
      message: "partial stream with secret-key",
      failures: [
        {
          name: "Anthropic Messages API (streaming)",
          httpStatus: 200,
          curlStatus: 28,
          message: "partial stream with secret-key",
          diagnosticCodes: ["anthropic-streaming-missing-message-stop"],
        },
      ],
    });

    expect(summary).toBe("Anthropic Messages API (streaming): curl exit 28");
    expect(summary).not.toContain("secret-key");
    expect(summary).not.toContain("partial stream");
  });

  it("falls back to coarse message classification", () => {
    expect(summarizeProbeForDisplay({ message: "HTTP 404: not found for secret-key" })).toBe(
      "HTTP 404",
    );
    expect(summarizeProbeForDisplay({ message: "request timed out with secret-key" })).toBe(
      "timeout",
    );
  });
  it("surfaces a missing structured tool call without raw provider text (#8714)", () => {
    const summary = summarizeProbeForDisplay({
      message: "raw provider response with secret-key",
      failures: [
        {
          name: "Chat Completions API",
          httpStatus: 200,
          curlStatus: 0,
          message: "raw provider response with secret-key",
          body: "raw provider response with secret-key",
          diagnosticCodes: ["openai-chat-missing-structured-tool-call"],
        },
      ],
    });

    expect(summary).toBe("Chat Completions API: missing structured tool call");
    expect(summary).not.toContain("secret-key");
    expect(summary).not.toContain("raw provider response");
  });

  it("surfaces an exhausted reasoning budget without raw provider text (#8714)", () => {
    const summary = summarizeProbeForDisplay({
      failures: [
        {
          name: "Chat Completions API",
          httpStatus: 200,
          curlStatus: 0,
          message: "raw provider response with secret-key",
          body: "raw provider response with secret-key",
          diagnosticCodes: [
            "openai-chat-missing-structured-tool-call",
            "openai-chat-reasoning-budget-exhausted",
          ],
        },
      ],
    });

    expect(summary).toBe(
      "Chat Completions API: missing structured tool call; " +
        "reasoning used the full output-token budget before a tool call",
    );
    expect(summary).not.toContain("secret-key");
  });

  it("surfaces a leaked plain-text tool call without raw provider text (#8714)", () => {
    const summary = summarizeProbeForDisplay({
      failures: [
        {
          name: "Chat Completions API",
          httpStatus: 200,
          curlStatus: 0,
          message: "raw provider response with secret-key",
          body: "raw provider response with secret-key",
          diagnosticCodes: ["openai-chat-tool-call-leak"],
        },
      ],
    });

    expect(summary).toBe("Chat Completions API: tool call leaked into plain text content");
    expect(summary).not.toContain("secret-key");
  });
});

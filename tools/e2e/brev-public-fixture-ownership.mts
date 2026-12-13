// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHmac } from "node:crypto";

const lanes = ["mcp-openclaw", "mcp-hermes", "mcp-deepagents", "credential", "anthropic"];

/** Give a consumer only its run's wrapping capability, never the ownership key. */
export function publicFixtureSessionKey(
  run: string,
  attempt: string,
  lane: string,
  key: string,
): string {
  publicFixtureName(run, attempt, lane, key);
  return createHmac("sha256", Buffer.from(key, "hex"))
    .update(JSON.stringify(["nemoclaw-public-fixture-handoff-v1", run, attempt, lane]))
    .digest("hex");
}

/** Bind recovery names to trusted setup without publishing another credential. */
export function publicFixtureName(run: string, attempt: string, lane: string, key: string): string {
  if (
    !/^[1-9][0-9]*$/u.test(run) ||
    !/^[1-9][0-9]*$/u.test(attempt) ||
    !lanes.includes(lane) ||
    !/^[a-f0-9]{64}$/u.test(key)
  )
    throw new Error("invalid public fixture ownership inputs");
  const tag = createHmac("sha256", Buffer.from(key, "hex"))
    .update(JSON.stringify(["nemoclaw-public-fixture-ownership-v1", run, attempt, lane]))
    .digest("hex")
    .slice(0, 16);
  const name = `nc-e2e-public-${run}-${attempt}-${lane}-${tag}`;
  if (name.length > 62) throw new Error("public fixture ownership name is too long");
  return name;
}

export function parsePublicFixtureName(
  name: string,
): { run: string; attempt: string; lane: string } | undefined {
  const match = name.match(
    /^nc-e2e-public-([1-9][0-9]*)-([1-9][0-9]*)-(mcp-openclaw|mcp-hermes|mcp-deepagents|credential|anthropic)-[a-f0-9]{16}$/u,
  );
  return match && name.length <= 62
    ? { run: match[1], attempt: match[2], lane: match[3] }
    : undefined;
}

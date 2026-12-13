// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// A separate repository secret wraps each lane's forwarding key. Only trusted
// setup receives that secret; candidate execution starts after unsealing ends.
const [operation, directory, lane, run, attempt] = process.argv.slice(2);
if (
  !["seal", "unseal"].includes(operation ?? "") ||
  !directory ||
  !path.isAbsolute(directory) ||
  !["mcp-openclaw", "mcp-hermes", "mcp-deepagents", "credential", "anthropic"].includes(
    lane ?? "",
  ) ||
  !/^[1-9][0-9]*$/u.test(run ?? "") ||
  !/^[1-9][0-9]*$/u.test(attempt ?? "") ||
  !/^[a-f0-9]{64}$/u.test(process.env.FIXTURE_HANDOFF_KEY ?? "")
)
  throw new Error("invalid public fixture handoff inputs");

const key = Buffer.from(process.env.FIXTURE_HANDOFF_KEY!, "hex");
delete process.env.FIXTURE_HANDOFF_KEY;
const identity = path.join(directory, "identity");
const sealed = path.join(directory, "forwarding-key.sealed.json");
const owner = JSON.parse(fs.readFileSync(path.join(directory, "ownership.json"), "utf8"));
const prefix = `nc-e2e-public-${run}-${attempt}-${lane}`;
if (
  typeof owner.name !== "string" ||
  (owner.name !== prefix &&
    (owner.name.length !== prefix.length + 17 ||
      !owner.name.startsWith(prefix + "-") ||
      !/^[a-f0-9]{16}$/u.test(owner.name.slice(prefix.length + 1))))
)
  throw new Error("public fixture handoff ownership mismatch");
const aad = Buffer.from(JSON.stringify([1, run, attempt, lane, owner.name, owner.id ?? null]));

if (operation === "seal") {
  // Failed preparation may have retained only its non-secret ownership intent.
  if (fs.existsSync(identity)) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(fs.readFileSync(identity)), cipher.final()]);
    fs.writeFileSync(
      sealed,
      JSON.stringify({
        version: 1,
        iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        ciphertext: ciphertext.toString("base64"),
      }),
      { mode: 0o600, flag: "wx" },
    );
    fs.rmSync(identity);
  }
} else {
  const value = JSON.parse(fs.readFileSync(sealed, "utf8"));
  const iv = Buffer.from(value.iv, "base64");
  const tag = Buffer.from(value.tag, "base64");
  const ciphertext = Buffer.from(value.ciphertext, "base64");
  if (value.version !== 1 || iv.length !== 12 || tag.length !== 16 || ciphertext.length > 4096)
    throw new Error("invalid sealed public fixture identity");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  fs.writeFileSync(identity, plaintext, { mode: 0o600, flag: "wx" });
  plaintext.fill(0);
  fs.rmSync(sealed);
}
key.fill(0);

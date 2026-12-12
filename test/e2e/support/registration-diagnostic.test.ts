// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect, it, vi } from "vitest";

import {
  createRegistrationDiagnostic,
  removeRegistrationDiagnosticBuild,
} from "../fixtures/cloudflared-registration-diagnostic.ts";

const response = {
  status: 429,
  jsonValid: true,
  success: false,
  idPresent: false,
  errorCodes: [10013],
  message: "PRIVATE_SERVICE_MESSAGE",
  secret: "PRIVATE_TUNNEL_SECRET",
};

const line = `${JSON.stringify(response)}\n`;
it.each(Array.from({ length: line.length }, (_, split) => split))(
  "retains only typed registration metadata across chunk boundary %i",
  (split) => {
    const receive = vi.fn();
    const diagnostic = createRegistrationDiagnostic(receive);
    diagnostic.inspect(line.slice(0, split));
    diagnostic.inspect(line.slice(split));
    diagnostic.inspect(line);
    expect(receive.mock.calls).toEqual([
      ["registration HTTP=429, json=true, success=false, id=false, codes=10013"],
    ]);
  },
);

it.each([
  { ...response, status: "429 PRIVATE" },
  { ...response, status: 999 },
  { ...response, jsonValid: "true PRIVATE" },
  { ...response, success: "false PRIVATE" },
  { ...response, idPresent: "false PRIVATE" },
  { ...response, errorCodes: ["10013 PRIVATE"] },
  { ...response, errorCodes: [1000000] },
  { ...response, errorCodes: Array(9).fill(10013) },
  null,
])("omits invalid registration metadata %#", (data) => {
  const receive = vi.fn();
  createRegistrationDiagnostic(receive).inspect(`${JSON.stringify(data)}\n`);
  expect(receive).not.toHaveBeenCalled();
});

it.each(["x".repeat(2049), "PRIVATE invalid JSON\n"])(
  "drops oversized or malformed input without interpreting a later suffix %#",
  (input) => {
    const receive = vi.fn();
    const diagnostic = createRegistrationDiagnostic(receive);
    diagnostic.inspect(input);
    diagnostic.inspect(`${JSON.stringify(response)}\n`);
    expect(receive).not.toHaveBeenCalled();
  },
);

it("removes read-only diagnostic caches without following directory symlinks", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "registration-cleanup-"));
  const build = path.join(root, "build");
  const cache = path.join(build, "go/pkg/mod/toolchain");
  const outside = path.join(root, "outside");
  fs.mkdirSync(cache, { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(cache, "go.mod"), "module fixture\n");
  fs.writeFileSync(path.join(outside, "retained"), "outside build tree");
  fs.symlinkSync(outside, path.join(build, "outside-link"), "dir");
  fs.chmodSync(cache, 0o555);
  fs.chmodSync(outside, 0o555);
  try {
    removeRegistrationDiagnosticBuild(build);
    expect(fs.existsSync(build)).toBe(false);
    expect(() => removeRegistrationDiagnosticBuild(build)).not.toThrow();
    expect(fs.readFileSync(path.join(outside, "retained"), "utf8")).toBe("outside build tree");
    expect(fs.statSync(outside).mode & 0o777).toBe(0o555);
  } finally {
    removeRegistrationDiagnosticBuild(root);
  }
});

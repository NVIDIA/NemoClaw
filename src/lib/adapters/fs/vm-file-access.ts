// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";

// Python exposes openat via dir_fd on both macOS and Linux. Every ancestor is
// opened without following links; reads and writes use the resulting descriptor.
export function accessVmFile(
  filePath: string,
  update?: { before: string | null; after: string },
): string | null {
  const result = spawnSync(
    "python3",
    [
      "-I",
      "-c",
      `
import json, os, stat, sys
request = json.load(sys.stdin)
parts = request["path"].split("/")
if parts[0] != "" or any(p in (".", "..", "") for p in parts[1:]):
    raise ValueError("expected a canonical absolute VM path")
parent = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
try:
    for part in parts[1:-1]:
        child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        os.close(parent)
        parent = child
    update = request.get("update")
    if update:
        replacement = update["after"].encode("utf-8")
        if len(replacement) > 1024 * 1024:
            raise ValueError("VM replacement exceeds size limit")
    flags = os.O_NOFOLLOW | os.O_NONBLOCK | (os.O_RDWR if update else os.O_RDONLY)
    try:
        fd = os.open(parts[-1], flags, dir_fd=parent)
    except FileNotFoundError:
        if not update:
            print("null")
            sys.exit(0)
        if update["before"] is not None:
            raise ValueError("VM file disappeared before write")
        fd = os.open(parts[-1], flags | os.O_CREAT | os.O_EXCL, 0o644, dir_fd=parent)
    with os.fdopen(fd, "r+b" if update else "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("VM target must be a regular single-link file")
        content = stream.read(1024 * 1024 + 1)
        if len(content) > 1024 * 1024:
            raise ValueError("VM file exceeds size limit")
        current = content.decode("utf-8")
        if update:
            if current != (update["before"] or ""):
                raise ValueError("VM file changed before write")
            stream.seek(0)
            stream.write(replacement)
            stream.truncate()
            stream.flush()
            os.fsync(stream.fileno())
        print(json.dumps(current))
finally:
    os.close(parent)
`,
    ],
    {
      input: JSON.stringify({ path: filePath, update }),
      encoding: "utf8",
      timeout: 10_000,
      // JSON can expand one input byte into a six-character Unicode escape.
      maxBuffer: 6 * 1024 * 1024 + 1024,
    },
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `Cannot safely access VM file: ${result.error?.message ?? result.stderr.trim()}`,
    );
  }
  return JSON.parse(result.stdout) as string | null;
}

#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";

// The fixture is invoked through a symlink in the private supplier directory.
const supplier = path.dirname(process.argv[1]!);
if (process.argv[2] === "pack") {
  fs.copyFileSync(path.join(supplier, "archive"), "openclaw.tgz");
  fs.writeFileSync(path.join(supplier, "pack-dir"), process.cwd());
} else if (process.argv[2] !== "view") {
  process.exit(2);
}
process.stdout.write(fs.readFileSync(path.join(supplier, "identity")));

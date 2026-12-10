// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";
import { shellCommandSegmentBetween } from "./dockerfile-run-shell";

export function stagePipSecurityFixture(
  imageName: string,
  command: string,
  nativeSecurityDebs: string,
): string {
  if (imageName !== "Hermes") {
    return command;
  }
  fs.writeFileSync(path.join(nativeSecurityDebs, "python3-pip.deb"), "fixed pip");
  fs.writeFileSync(path.join(nativeSecurityDebs, "python3-pip-whl.deb"), "fixed pip seed");
  // Real image builds verify pip imports and venv seeding. This fixture checks APT wiring.
  const pipProbes = shellCommandSegmentBetween(
    command,
    "&& /usr/bin/python3 -I -c ",
    '&& test "$(jq --version)"',
  );
  return command.replace(pipProbes, "");
}

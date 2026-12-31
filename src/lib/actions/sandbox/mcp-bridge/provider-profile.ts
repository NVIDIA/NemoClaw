// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";

import { endpointlessProviderProfilePath } from "../../../adapters/openshell/provider-profile";
import { REPOSITORY_ROOT } from "../../../core/repository-root";
import {
  MCP_BRIDGE_PROVIDER_TYPE,
  mcpBridgeProviderType,
} from "../../../domain/mcp-credential-target";
import { validateMcpCredentialEnvName } from "../mcp-bridge-validation";

export { MCP_BRIDGE_PROVIDER_TYPE, mcpBridgeProviderType };

export async function withMcpBridgeProviderProfile<T>(
  credential: string,
  use: (profilePath: string) => T | Promise<T>,
): Promise<T> {
  validateMcpCredentialEnvName(credential);
  const profile = YAML.parse(
    fs.readFileSync(
      endpointlessProviderProfilePath(REPOSITORY_ROOT, MCP_BRIDGE_PROVIDER_TYPE),
      "utf8",
    ),
  ) as Record<string, unknown>;
  profile.id = mcpBridgeProviderType(credential);
  profile.credentials = [
    {
      name: credential,
      env_vars: [credential],
      required: true,
      auth_style: "bearer",
      header_name: "Authorization",
      query_param: "",
    },
  ];
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-mcp-profile-"));
  try {
    const profilePath = path.join(directory, "profile.json");
    fs.writeFileSync(profilePath, JSON.stringify(profile), { mode: 0o600, flag: "wx" });
    return await use(profilePath);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

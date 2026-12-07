// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { requireFixture } from "./require-fixture.ts";

export const OPENSHELL_COMPONENTS = [
  "openshell",
  "openshell-gateway",
  "openshell-sandbox",
  "openshell-driver-docker",
  "openshell-driver-podman",
  "openshell-driver-vm",
];

export function privilegedOpenShellInstallLog(sourceRoot: string): string {
  return `${OPENSHELL_COMPONENTS.map(
    (component) =>
      `install -o root -g root -m 0755 ${sourceRoot}/${component} /usr/bin/${component}`,
  ).join("\n")}\n`;
}

export function requirePrivilegedOpenShellInstallLog(log: string, sourceRoot: string): void {
  requireFixture(
    log === privilegedOpenShellInstallLog(sourceRoot),
    "Portable Hermes must install every OpenShell component as root:root with mode 0755",
  );
}

export function requirePrivilegedOpenShellReuseLog(log: string, destinationRoot: string): void {
  const expected = `${OPENSHELL_COMPONENTS.flatMap((component) => [
    `chown root:root ${destinationRoot}/${component}`,
    `chmod 0755 ${destinationRoot}/${component}`,
  ]).join("\n")}\n`;
  requireFixture(
    log === expected,
    "Portable Hermes must enforce root:root ownership and mode 0755 on reused components",
  );
}

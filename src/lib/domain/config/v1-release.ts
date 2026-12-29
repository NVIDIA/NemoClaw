// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/** The oldest Agent Configs release that reads every field the export writes. */
export const MINIMUM_V1_RELEASE = "v0.1.2";

const RELEASE_TAG =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

/** Whether a value is an Agent Configs release tag, such as `v0.1.2` or `v0.1.3-rc.1`. */
export function isV1ReleaseTag(value: string): boolean {
  return RELEASE_TAG.test(value);
}

/** Compare a release tag with the minimum stable release by SemVer precedence. */
export function meetsMinimumV1Release(release: string): boolean {
  const tag = RELEASE_TAG.exec(release);
  if (!tag) return false;
  const minimum = MINIMUM_V1_RELEASE.slice(1).split(".");
  for (const [index, part] of tag.slice(1, 4).entries()) {
    const difference = BigInt(part) - BigInt(minimum[index]!);
    if (difference !== 0n) return difference > 0n;
  }
  return tag[4] === undefined;
}

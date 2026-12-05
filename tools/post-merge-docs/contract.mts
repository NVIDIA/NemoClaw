// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";

// Rejects traversal, Git metadata, dependency directories, and unsafe file names for every
// documentation target. Each target adds its own allowlist.
export function safeDocumentationPath(file: string): boolean {
  return (
    /^[A-Za-z0-9._/-]+$/u.test(file) &&
    Buffer.byteLength(file) <= 512 &&
    !file.includes("//") &&
    !/(?:^|\/)(?:\.{1,2}|\.git|\.gitattributes|\.gitmodules|node_modules)(?:\/|$)/u.test(file) &&
    !file.endsWith("/")
  );
}

export function allowedDocumentationPath(file: string): boolean {
  return (
    safeDocumentationPath(file) &&
    file !== "docs/_build" &&
    !file.startsWith("docs/_build/") &&
    /^(?:docs\/|fern\/(?:docs[.]yml$|assets\/))/u.test(file)
  );
}

export function nextPatchReleaseTag(
  rangeStartTag: string,
  invalidMessage = "release range start tag cannot produce a release target",
): string {
  const match = /^v(0|[1-9]\d*)[.](0|[1-9]\d*)[.](0|[1-9]\d*)$/u.exec(rangeStartTag);
  if (!match) throw new Error(invalidMessage);
  return `v${BigInt(match[1]!)}.${BigInt(match[2]!)}.${BigInt(match[3]!) + 1n}`;
}

export function readBoundedFile(file: string, maximum: number, allowEmpty = false): Buffer {
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > maximum || (!allowEmpty && !stat.size))
      throw new Error(`${file} must be a bounded regular file`);
    const content = fs.readFileSync(descriptor);
    if (content.length !== stat.size) throw new Error(`${file} changed while read`);
    return content;
  } finally {
    fs.closeSync(descriptor);
  }
}

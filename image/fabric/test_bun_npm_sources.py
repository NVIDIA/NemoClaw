# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Verify Bun lockfile npm archive selection across os/cpu constraints."""

import base64
import hashlib
import unittest

from bun_npm_sources import locked_archives


def _integrity(seed: bytes) -> tuple[str, bytes]:
    digest = hashlib.sha512(seed).digest()
    return "sha512-" + base64.b64encode(digest).decode("ascii"), digest


def _lock(entries: dict[str, tuple[str, dict]]) -> list[dict]:
    packages = {}
    for key, (spec, metadata) in entries.items():
        integrity, _ = _integrity(spec.encode("utf-8"))
        packages[key] = [spec, "", metadata, integrity]
    return [{"packages": packages}]


class LockedArchivesPlatformFilterTest(unittest.TestCase):
    def test_os_string_negation_excludes_linux(self):
        # String "!linux" must not match via substring check ("linux" in "!linux").
        locks = _lock({"non-linux": ("non-linux@1.0.0", {"os": "!linux"})})
        self.assertEqual(locked_archives(locks), {})

    def test_os_negated_non_linux_keeps_linux_package(self):
        locks = _lock(
            {
                "posix-list": ("posix-list@1.0.0", {"os": ["!win32"]}),
                "posix-str": ("posix-str@1.0.0", {"os": "!win32"}),
                "darwin-only": ("darwin-only@1.0.0", {"os": ["darwin"]}),
                "linux-and-not-linux": ("conflict@1.0.0", {"os": ["linux", "!linux"]}),
            }
        )
        urls = set(locked_archives(locks))
        self.assertEqual(
            urls,
            {
                "https://registry.npmjs.org/posix-list/-/posix-list-1.0.0.tgz",
                "https://registry.npmjs.org/posix-str/-/posix-str-1.0.0.tgz",
            },
        )

    def test_cpu_negation_matches_x64_and_arm64_targets(self):
        locks = _lock(
            {
                "not-ia32": ("not-ia32@1.0.0", {"cpu": ["!ia32"]}),
                "not-x64": ("not-x64@1.0.0", {"cpu": "!x64"}),
                "neither-target": ("neither@1.0.0", {"cpu": ["!x64", "!arm64"]}),
                "s390x-only": ("s390x-only@1.0.0", {"cpu": ["s390x"]}),
                "arm64-only": ("arm64-only@1.0.0", {"cpu": "arm64"}),
            }
        )
        urls = set(locked_archives(locks))
        self.assertEqual(
            urls,
            {
                "https://registry.npmjs.org/not-ia32/-/not-ia32-1.0.0.tgz",
                "https://registry.npmjs.org/not-x64/-/not-x64-1.0.0.tgz",
                "https://registry.npmjs.org/arm64-only/-/arm64-only-1.0.0.tgz",
            },
        )

    def test_positive_os_and_cpu_filters_and_integrity_checks_preserved(self):
        integrity, digest = _integrity(b"@scope/pkg@2.1.0")
        locks = [
            {
                "packages": {
                    "workspace": ["local@workspace:packages/local", "", {}, ""],
                    "scoped": [
                        "@scope/pkg@2.1.0",
                        "",
                        {"os": ["linux", "darwin"], "cpu": ["x64"]},
                        integrity,
                    ],
                }
            }
        ]
        self.assertEqual(
            locked_archives(locks),
            {"https://registry.npmjs.org/@scope/pkg/-/pkg-2.1.0.tgz": digest},
        )


if __name__ == "__main__":
    unittest.main()

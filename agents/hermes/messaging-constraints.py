# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""Preserve the base image HTTP stack during messaging package resolution."""

from importlib.metadata import version

# Resolve every distribution before emitting constraints so missing metadata fails closed.
constraints = [f"{name}=={version(name)}" for name in ("httpx2", "httpcore2")]
print("\n".join(constraints))

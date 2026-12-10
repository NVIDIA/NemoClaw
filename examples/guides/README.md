<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Finding Examples

These indexes link to the canonical configurations. They do not copy YAML files or establish compatibility beyond each example's documented requirements and validation.

For programmatic selection across dimensions, use the [JSON catalog and queries](../catalog.md).
When changing examples, follow the [catalog and guide maintenance procedure](../catalog.md#maintain-the-catalog-and-guides).

| Start with | Guide |
|---|---|
| Hardware | [By hardware](by-hardware.md) |
| Agent harness | [By harness](by-harness.md) |
| Inference runtime | [By runtime](by-runtime.md) |
| Model | [By model](by-model.md) |
| Capability | [By capability](by-capability.md) |

For deployment-specific preparation, follow the linked family README and the [shared YAML procedure](../README.md#prepare-and-run-a-yaml-example).
The [GTC DC index](../gtc-dc/README.md) retains event shortcuts and links to the recorded qualification evidence.

## Maintaining the indexes

When adding a configuration under `agents/`, `features/`, or `platforms/`, link
to its canonical YAML from the applicable hardware, harness, runtime, model,
and capability sections above. Use what the configuration declares; a link in
an index does not certify that a model or hardware combination has been tested.
For a move or removal, update every guide that links to the old path in the
same change. Do not copy the configuration into the guides directory.

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

export const OPENSHELL_V0116_QUALIFICATION = Object.freeze({
  supportsRuntimeIdentityRefreshProjection: true,
  sourceRevision: "d1155aa70042d3e2ee49dbfa15346b108b7c1d92",
  supervisorImage:
    "ghcr.io/nvidia/openshell/supervisor@sha256:c8c42aef16c200063e32cbf72e553e4ead027085427b555efafd95063ecead42",
  version: "0.0.116",
});

export const OPENSHELL_V012_QUALIFICATION = Object.freeze({
  sourceRevision: "6648bd0c290efbc41ba131ee9831ee45cd431f94",
  supervisorImage:
    "ghcr.io/nvidia/openshell/supervisor@sha256:d7b5264bb6bc56f4796e6fa3617b8e4a8d785be0b7293542efd8cc250b0fb67a",
  version: "0.1.2",
});

export const OPENSHELL_V013_QUALIFICATION = Object.freeze({
  sourceRevision: "e1f3c82caa3ed3b65de22889ae7ef32a774878ef",
  supervisorImage:
    "ghcr.io/nvidia/openshell/supervisor@sha256:4ab2b970cdb02c7518ba4ccbbadb4861ae9a8d0b8770e5b160697f0453b0a8e4",
  version: "0.1.3",
});

export const OPENSHELL_V015_QUALIFICATION = Object.freeze({
  sourceRevision: "bdb956f2cd65a635f1294fccf1d138d263bf650f",
  supervisorImage:
    "ghcr.io/nvidia/openshell/supervisor@sha256:fabcd01f656e9d23df4386f82e80b4f48b90f3452d7d5c58889007643a069161",
  version: "0.1.5",
});

export const OPENSHELL_V017_QUALIFICATION = Object.freeze({
  sourceRevision: "5d25211b25a8fc887e8d5c606d57d6ab22f1d76c",
  supervisorImage:
    "ghcr.io/nvidia/openshell/supervisor@sha256:a07864bd0c546716039c2000a919f50ce8f7f1f67ba37dda350cf64d3a7cfb06",
  version: "0.1.7",
});

export const OPENSHELL_V019_QUALIFICATION = Object.freeze({
  sourceRevision: "ce58cf8e9b953281352d98a637e41616295b1318",
  supervisorImage:
    "ghcr.io/nvidia/openshell/supervisor@sha256:f1ec231b5dbe5b6a40c33acb2ac847995aabb959a56134ef6d7d7aa4f43199d3",
  version: "0.1.9",
});

export const OPENSHELL_V0110_QUALIFICATION = Object.freeze({
  sourceRevision: "152c59d3178039e3fbb4a5595f9fff7216a6be92",
  supervisorImage:
    "quay.io/ai-openshell/supervisor@sha256:3bfb2f5a145a9e93495870682bf5fda242df76e0f3017a9279355e7606fbf3f2",
  version: "0.1.10",
});

export function exactGatewayRelease(versionOutput: string): string | null {
  const tokens = versionOutput.match(/(?:^|\s)v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?=\s|$)/gu);
  if (tokens?.length !== 1) return null;
  return tokens[0]!.trim().replace(/^v/u, "");
}

export const OPENSHELL_V0112_QUALIFICATION = Object.freeze({
  sourceRevision: "2b9b535669d7348d109ca3193a8114eb30d53435",
  supervisorImage:
    "quay.io/ai-openshell/supervisor@sha256:3750e2cb0dfda4b7985cec1e3975520174483b42561517a6971d838c1f47916f",
  version: "0.1.12",
});

export const OPENSHELL_V0113_QUALIFICATION = Object.freeze({
  sourceRevision: "18fae6bd0f145b6dcff94069478f2f5163e4f3de",
  driverSourceRevision: OPENSHELL_V0112_QUALIFICATION.sourceRevision,
  driverVersion: "0.1.12",
  supervisorImage:
    "quay.io/ai-openshell/supervisor@sha256:ada21677d2a9c8eb5b7ae10bc626f354cd83e1c96cef7d314c407b4975353433",
  version: "0.1.13",
});

export const OPENSHELL_V0114_QUALIFICATION = Object.freeze({
  sourceRevision: "7cccb5afd881b06427c0aa0f053f8e429befd348",
  driverSourceRevision: OPENSHELL_V0112_QUALIFICATION.sourceRevision,
  driverVersion: "0.1.12",
  supervisorImage:
    "quay.io/ai-openshell/supervisor@sha256:bb353738f0204e8ca591e5835f572d639ac842e12b3ef89fe192e882c824490c",
  version: "0.1.14",
});

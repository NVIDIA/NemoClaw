// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";

const regions = [
  {
    length: 88590,
    sha256: "7678e6864eeb698b65449a52785bbf84f6085b3916f51b6f245ac94c2ad67272",
  },
  {
    length: 89126,
    sha256: "1f55b4f11fcb4e28fc01ef71f03e699cc9f1ccdb50307a4fb5832fa0a7c9727e",
  },
  {
    length: 89126,
    sha256: "f89a32adb2f1cb996f44b9a706e11641e4a080da511c082db8848fb0f84e9b88",
  },
  {
    length: 110420,
    sha256: "0c0f64e891d6010f942ce96396f500f73290da8344ca993c32f390f597bbfb6a",
  },
];

export const TAR_LIBRARY_PARTITION =
  "index_min_exports=undefined,Ct=undefined,So=undefined,Qn=undefined,init_index_min=undefined";
const digest = (source: string): string => createHash("sha256").update(source).digest("hex");

function replacement(moduleUrl: string): string {
  return (
    "index_min_exports=await import(" +
    JSON.stringify(moduleUrl) +
    "),Ct=index_min_exports.list,So=index_min_exports.extract,Qn=index_min_exports.create,init_index_min=()=>{}"
  );
}

export function maskEmbeddedTarLibrary(source: string, moduleUrl: string): string {
  const declarations = [...source.matchAll(/\bindex_min_exports\s*=/gu)];
  const start = declarations[0]?.index ?? -1;
  if (start < 0 || declarations.length !== 1)
    throw new Error("Expected one reviewed embedded tar library");
  const migrated = replacement(moduleUrl);
  if (source.startsWith(migrated, start))
    return source.slice(0, start) + TAR_LIBRARY_PARTITION + source.slice(start + migrated.length);
  for (const region of regions) {
    const original = source.slice(start, start + region.length);
    if (digest(original) === region.sha256)
      return source.slice(0, start) + TAR_LIBRARY_PARTITION + source.slice(start + region.length);
  }
  throw new Error("Embedded tar library has drifted");
}

export function migrateEmbeddedTarLibrary(source: string, moduleUrl: string): string {
  const masked = maskEmbeddedTarLibrary(source, moduleUrl);
  return installEmbeddedTar8Library(masked, moduleUrl);
}

export function installEmbeddedTar8Library(masked: string, moduleUrl: string): string {
  if (masked.split(TAR_LIBRARY_PARTITION).length !== 2)
    throw new Error("Ambiguous embedded tar partition");
  return masked.replace(TAR_LIBRARY_PARTITION, replacement(moduleUrl));
}

// The archive transaction still authenticates the complete original worker manifest.
// Match the source outside the replaced library before reporting its native identity.
export const CURRENT_EMBEDDED_WORKER_IDENTITY = {
  maskedSha256: "483521c840e0691df420eaa144336e386b40069bec6b0db093f8e86fc2416564",
  originalSha256: "ffecb541d11a92dcbe36aca53b3cc6afe599baccc1b84a5c11624898cdcaa478",
  originalSize: 50170956,
} as const;

const splitModules = {
  "worker-chunk-CJ6HCfkS.mjs": {
    size: 84589,
    sha256: "b092f3c7b4f5ca53f62afc7a96984ef67efe4c2c44ce113b278126eaf3ff9979",
  },
  "worker-chunk-sspXwXQV.mjs": {
    size: 464,
    sha256: "0d41698409fc02a775c00679033eb25e94bdc9badbc349323201a96e8a07ac48",
  },
} as const;

export function migrateSplitTar8Library(
  source: string,
  moduleName: string,
  moduleUrl?: string,
):
  | {
      text: string;
      originalSize: number;
      originalSha256: string;
    }
  | undefined {
  if (!Object.hasOwn(splitModules, moduleName)) return undefined;
  const identity = splitModules[moduleName as keyof typeof splitModules];
  const updated =
    moduleName === "worker-chunk-sspXwXQV.mjs"
      ? `export * from ${JSON.stringify(moduleUrl)};\n`
      : `const tar = await import(${JSON.stringify(moduleUrl)});\nconst {extract, list, create} = tar;\nfunction init() {}\nexport {extract as c, list as n, create as s, init as f};\n`;
  if (digest(source) !== identity.sha256 && (!moduleUrl || source !== updated))
    throw new Error(`Unreviewed split tar library: ${moduleName}`);
  return {
    text: moduleUrl ? updated : source,
    originalSize: identity.size,
    originalSha256: identity.sha256,
  };
}

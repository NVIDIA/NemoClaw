// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { openShellReleaseOrigins } from "../../scripts/checks/openshell-trust-data.mts";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  validateInstallerSources,
  readOpenShellTrustRegistry,
} from "../../scripts/checks/extract-installer-pins.mts";
import { readCandidateUpgradeSource } from "./candidate-upgrade-admission.mts";
import { githubRequest } from "./base-image-publication.mts";
import {
  CANDIDATE_OPENSHELL_SOURCES as SOURCE_PATHS,
  readCandidateOpenShellRegistry,
  reviewedCandidateOpenShellTrust,
  registryCoveredByTrusted,
} from "./candidate-openshell-trust.mts";

// Runs from the trusted workflow checkout, before any candidate code executes.
// Candidate files are inert inputs to the existing release/template verifier.
export async function candidateOpenShellVersion(
  repository: string,
  candidateSha: string,
  request: (path: string) => Promise<unknown>,
  review?: { prNumber: number; baseSha: string; baseRef?: string },
): Promise<string> {
  if (repository !== "NVIDIA/NemoClaw" || !/^[0-9a-f]{40}$/u.test(candidateSha)) {
    throw new Error("OpenShell selection requires an exact NVIDIA/NemoClaw candidate SHA");
  }
  const sources = {} as Record<keyof typeof SOURCE_PATHS, string>;
  for (const [key, sourcePath] of Object.entries(SOURCE_PATHS)) {
    sources[key as keyof typeof SOURCE_PATHS] = await readCandidateUpgradeSource(
      request,
      candidateSha,
      sourcePath,
    );
  }
  if (review) {
    const registry = await readCandidateOpenShellRegistry(candidateSha, request);
    if (!registryCoveredByTrusted(registry, readOpenShellTrustRegistry())) {
      const approved = await reviewedCandidateOpenShellTrust({ ...review, candidateSha }, request);
      return approved.selected.releaseVersion;
    }
  }
  return validateInstallerSources(sources).releaseVersion;
}

/** Fixed upstream binary identities for the reviewed releases used by the MCP qualification jobs. */
export function reviewedOpenShellMcpRuntime(version: string) {
  let sourceSha: string;
  let supervisorDigest: string;
  let cli: string;
  let gateway: string;
  let standaloneSandbox: string;
  switch (version) {
    case "0.0.116":
      sourceSha = "d1155aa70042d3e2ee49dbfa15346b108b7c1d92";
      supervisorDigest = "c8c42aef16c200063e32cbf72e553e4ead027085427b555efafd95063ecead42";
      cli = "24e85062073d512d1951c76cd3890b7bce1ab01cc36a08f88b3b43c067a402da";
      gateway = "780fc7ad871e2163f3fb866a2d0254ee682fc0d83e6261a84b350c8dcdd9f47b";
      standaloneSandbox = "326ee26df8f8575ba761470757a12fe5c1cdc904ba064b81946692dd0328dd40";
      break;
    case "0.1.2":
      sourceSha = "6648bd0c290efbc41ba131ee9831ee45cd431f94";
      supervisorDigest = "d7b5264bb6bc56f4796e6fa3617b8e4a8d785be0b7293542efd8cc250b0fb67a";
      cli = "f334da80f867776dde9034e0ca3c2406d48ba77b0d0abe64b5aa610490a34fca";
      gateway = "37c3d29f6305b42df349407ddc946b8c4755e464aaf875bdf2eb5af833b5de45";
      standaloneSandbox = "5b2178f3b64a6c96eff9ed61bd7feeada4b4a4b3c68f3664e3b8f4f2b264a9b1";
      break;
    case "0.1.3":
      sourceSha = "e1f3c82caa3ed3b65de22889ae7ef32a774878ef";
      supervisorDigest = "4ab2b970cdb02c7518ba4ccbbadb4861ae9a8d0b8770e5b160697f0453b0a8e4";
      cli = "557f8e2af1d91221211bb29cc7152d975084d2a8c9ab8c549d46c4370ccf492e";
      gateway = "a6d230ccf79f777602e5a7d101775edcb8f59a29dc569d8cd41544ebb8e44fda";
      standaloneSandbox = "23147b42d31bd0b13e1a9ed7b3834b8e6075836cba0872fffa9e7d481f6dd281";
      break;
    case "0.1.5":
      sourceSha = "bdb956f2cd65a635f1294fccf1d138d263bf650f";
      supervisorDigest = "fabcd01f656e9d23df4386f82e80b4f48b90f3452d7d5c58889007643a069161";
      cli = "446f766842d2bf03abc37b56a3f5a3e46b96140b5b6c305d3f168d67921fd271";
      gateway = "c8fa78fd49f245978f64d038207ce0205d98fcdd48bf115bae8a0b9f4f4d5003";
      standaloneSandbox = "65aa2a2afb96e7d1351c1d197ded7a966e20bcad68e18a58a94621a8f23769bc";
      break;
    case "0.1.7":
      sourceSha = "5d25211b25a8fc887e8d5c606d57d6ab22f1d76c";
      supervisorDigest = "a07864bd0c546716039c2000a919f50ce8f7f1f67ba37dda350cf64d3a7cfb06";
      cli = "718f40674738206a84bc3a967966225ff47dfed9ba5738099d56777faa4af793";
      gateway = "0b7cb54fd8558bfad4c57f556f7fc1a20ef8cd94ebb11f4f40a9a90b74b4ad17";
      standaloneSandbox = "d13966b032b07d75c917d3fbb7471e608edfdf1f25e9d922e5aa7c779cf6ad21";
      break;
    case "0.1.9":
      sourceSha = "ce58cf8e9b953281352d98a637e41616295b1318";
      supervisorDigest = "f1ec231b5dbe5b6a40c33acb2ac847995aabb959a56134ef6d7d7aa4f43199d3";
      cli = "2db8e54f63feebe9f994efaf6004bbd45c55bc70ea455eda42fe82a0ea7c7e69";
      gateway = "865e8c5ae15a599ca001d023efc137527ff8e102b0cccb90a85184a1c6e33978";
      standaloneSandbox = "6c3afd40f40922c9c84be19460779c951b61c6c542aaa95e4c2c8a4b0e7f48c4";
      break;
    case "0.1.13":
      sourceSha = "18fae6bd0f145b6dcff94069478f2f5163e4f3de";
      supervisorDigest = "ada21677d2a9c8eb5b7ae10bc626f354cd83e1c96cef7d314c407b4975353433";
      cli = "8df83f1bd01a8a18b2fe02503d2edd29fc573a6a2c843178b435a2e62361c401";
      gateway = "b17c9b19447af99aa0b0158160d6ca1eb02842c87d32995e6f9e78233452f1a3";
      standaloneSandbox = "cfed25ebeb6162ac770a467fbb996d567a41ba520b635e9eae6c6b43a338a1c5";
      break;
    case "0.1.14":
      sourceSha = "7cccb5afd881b06427c0aa0f053f8e429befd348";
      supervisorDigest = "bb353738f0204e8ca591e5835f572d639ac842e12b3ef89fe192e882c824490c";
      cli = "e8f0b6ad0b4fce6d484ef7b9e9e731d41c2618168ea4a24f9599eea6a32f9d73";
      gateway = "4e20582d4fb0aa707f82ff383129adbe1bff52a04a58ad5803cf0930e5f2496e";
      standaloneSandbox = "a44a2b63388450e544ac3e9bb261fb4d4aec3250e6570d789a4fb5724dd10516";
      break;
    case "0.1.12":
      sourceSha = "2b9b535669d7348d109ca3193a8114eb30d53435";
      supervisorDigest = "3750e2cb0dfda4b7985cec1e3975520174483b42561517a6971d838c1f47916f";
      cli = "1aa2587337def92d9616a82ca385432aa477e79e410efca74abbb615686f5d98";
      gateway = "e561f3a283db7567312581c1daf5a34736b5f6176c1be98b476a001b5a31fae7";
      standaloneSandbox = "4f32694142b07b8e99fbe7825acb1690da14a1d388d5e945ea89259bfcfff47f";
      break;
    case "0.1.11":
      sourceSha = "2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2";
      supervisorDigest = "32be028b0d174e7e2144d3c373ff7b377110f2ed6456c51a2fbd0d66f5365820";
      cli = "0e4921ad8954c39519417547c5d2b47608039e2c803c01ee4d82cec6d4fa131c";
      gateway = "4323dbb1553b00978b7487c99608b2e75bad0f77262e9236ce0a4d619a1ef76c";
      standaloneSandbox = "33debccbdeb0a969f6dd8692ab9a43e65b2cc899c05db64d253abd2e0476ddfe";
      break;
    case "0.1.10":
      sourceSha = "152c59d3178039e3fbb4a5595f9fff7216a6be92";
      supervisorDigest = "3bfb2f5a145a9e93495870682bf5fda242df76e0f3017a9279355e7606fbf3f2";
      cli = "d5a9917ac5b774f15f98b3a5f5a5ccc5297bbe5a0bcc81dac7e12244c44e6c70";
      gateway = "ae8aeaf1e498ae605bc81953a941daffe0fd150c6b69ac46df90341c34f7619c";
      standaloneSandbox = "31c58b2d4acadd1fd9b13033522e77b55bd80e00fe51e786579b00d9597a4900";
      break;
    default:
      throw new Error("The selected OpenShell release has no reviewed MCP runtime provenance");
  }
  return {
    supervisorImage: `${openShellReleaseOrigins(version).supervisor}@sha256:${supervisorDigest}`,
    provenance: {
      schemaVersion: 1,
      sourceRepository: openShellReleaseOrigins(version).repository,
      releaseTag: `v${version}`,
      sourceSha,
      artifacts: {
        cli: { binarySha256: cli },
        gateway: { binarySha256: gateway },
        standaloneSandbox: { binarySha256: standaloneSandbox },
      },
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const output = process.env.GITHUB_OUTPUT;
  if (!output) throw new Error("GitHub output path is required");
  const version = await candidateOpenShellVersion(
    process.env.CANDIDATE_REPOSITORY ?? "",
    process.env.CANDIDATE_SHA ?? "",
    (url) => githubRequest(url, process.env.GITHUB_TOKEN ?? ""),
    process.env.UPGRADE_PR_NUMBER
      ? {
          prNumber: Number(process.env.UPGRADE_PR_NUMBER),
          baseSha: process.env.UPGRADE_BASE_SHA ?? "",
          baseRef: process.env.UPGRADE_BASE_REF,
        }
      : undefined,
  );
  const runtime =
    process.env.MCP_RUNTIME_REQUIRED === "true" ? reviewedOpenShellMcpRuntime(version) : null;
  appendFileSync(
    output,
    `version=${version}\n` +
      (runtime
        ? `supervisor_image=${runtime.supervisorImage}\nruntime_provenance=${JSON.stringify(runtime.provenance)}\n`
        : ""),
  );
  console.log(`Reviewed candidate OpenShell release: ${version}`);
}

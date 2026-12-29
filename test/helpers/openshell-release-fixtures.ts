// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";

export const CANDIDATE_RUNTIME = {
  cli: process.env.OPENSHELL_BIN,
  gateway: process.env.OPENSHELL_GATEWAY_BIN,
  resolutionId: process.env.NEMOCLAW_CANDIDATE_RESOLUTION_ID,
  sandbox: process.env.NEMOCLAW_OPENSHELL_SANDBOX_BIN,
  version: process.env.NEMOCLAW_CANDIDATE_VERSION,
};
export const CANDIDATE_RUNTIME_ENABLED = Object.values(CANDIDATE_RUNTIME).every(Boolean);

export const PINNED_OPEN_SHELL_SHA256 = {
  cliDarwinArm64: "355bf612159eaa0c5375facd8f27536d9cb54e5af030328ea839a927a7901da5",
  cliLinuxArm64: "cb923d08703b966f7e0e6b1483ed4ba6ed77bc10812c5502bcc1fb6ee0f6ad59",
  cliLinuxX64: "3856ac7b6b2e33d6c8ab72a1036444156516e7303da85a9b13f661a2aa63bd2d",
  formula: "4864f608963a64b1ec94771f3bd93eec64a2371891ff443ad633a0cb6448015f",
  gatewayDarwinArm64: "b348a57b97dc755d6a668631d328dd03fa88dc1b3565f16a094c9c59a420c51a",
  gatewayLinuxArm64: "a41701c2dc7ac1aba13b0d48678dcb95090055aa42a2103b2ae712fb79338b1a",
  gatewayLinuxX64: "c32085d64ccef037121c0e87bee1a57d6e886d77f77bb8b260cb08f0a6cce6a3",
  sandboxLinuxArm64: "903c5bf487295ddcd6a48af389496fc274d4abfe4f54e44d82b121c8f766737e",
  sandboxLinuxX64: "01d4a311929a9a2a4a0c149340d0ac570ee49aeee9fcf56699735db8d9c52128",
  sandboxBinaryLinuxX64: "6c3afd40f40922c9c84be19460779c951b61c6c542aaa95e4c2c8a4b0e7f48c4",
} as const;

export const PINNED_OPEN_SHELL_V0113_SHA256 = {
  driverDockerLinuxArm64: "4e9e7d5cf543296038d632f5d9b785417246a631b7d93c766fc61215632632de",
  driverPodmanLinuxArm64: "51856d4912095fcad4e53daf86d9c9a2a0025040bb09e447266a5bead6d4266b",
  driverVmLinuxArm64: "be0f8bf2e8372c045631424a1254cd7f22259cb6dc2a7f4c768cd0dd2ddf9e13",
  cliDarwinArm64: "59fcd2d6c13460fef7a58323ff83a5df26d0aa3a94c7b8a170594630f7c139c0",
  cliLinuxArm64: "9efb180e0dc7df990c52410b0ca0264b941aa258efbac960289778173d77bb29",
  cliLinuxX64: "7ecfbee3b9f2014673ba5efe8ac3be9d702d1b030bdff99573bbf29148d9c26d",
  formula: "c26df7577f378d9c279a139e315d3fe9c00597278c3155a23a2c57e5d027fac9",
  gatewayDarwinArm64: "7352803489ee67e0aa20b076cf309bad1a4257d66105c3896643cc19e2b98681",
  gatewayLinuxArm64: "05caa64bc1880c2974aecc2b1f6202f46f5c21fa56b45bc32e1aaff12e0ac080",
  gatewayLinuxX64: "db42ffe84f9e8fd83232e6b83aea72d160522a4e10cffbe75425034e921af2e9",
  sandboxLinuxArm64: "f8c484ec04a31e670bac1162ae9000891a7e23c0b9fff3ba293c2eb3c3dbd1d4",
  sandboxLinuxX64: "188a7a124536f1424db254461b5e8da4a02502653468822a170e184b1de8d974",
  driverDockerLinuxX64: "ac78851c1913aebde0fa952266f8cdd77515b67941ed3abaa165e81fd4733efc",
  driverPodmanLinuxX64: "e962ca10ab26b733dbbee164295d65f454513e2b256a0695e31b01300a873766",
  driverVmLinuxX64: "df6795e74153642dfcb41b4ea385029c9eff74f82f0acfc24cdd0f340a72fa46",
  sandboxBinaryLinuxX64: "cfed25ebeb6162ac770a467fbb996d567a41ba520b635e9eae6c6b43a338a1c5",
  driverDockerDarwinArm64: "30d916b71fd0aac722815693044cd97f6a4ed624d4dd8e75bc9c26d401ea5ca7",
  driverPodmanDarwinArm64: "b8611d0a0f9d00010eeadbe6a39670dfa96cea39d28227534ddc179ca20165dc",
  driverVmDarwinArm64: "f1c11371e44e00e1597b40b822dfb88ef1939ec04836a08e0e515d2700f22788",
} as const;

export const PINNED_OPEN_SHELL_V0114_SHA256 = {
  ...PINNED_OPEN_SHELL_V0113_SHA256,
  cliDarwinArm64: "e5dc6ef5f0548b00c24bd9d631ca327b4011140b64db2b1b277d1f3974583882",
  cliLinuxArm64: "e6f350c18270e96a6eea9a1c921b2a76f4280f1ee399f7248118e21bd3b4a1f0",
  cliLinuxX64: "227cdf8cc2f02441002e8a4d5a85292acc2ee2dc83446233e6f14f57f64dbfbb",
  formula: "670886777dc6c43cfde7277b6af51c6bf5ddc99738cfd0e42e54fc7ed4ff902e",
  gatewayDarwinArm64: "1be952f448ad100d4a1366adef98f8b2bdefc766615dce7201dfa0b2df61486b",
  gatewayLinuxArm64: "b83cc5b7fdc0ffb9ac0e8482e3c809ad9ae7574437b61bec1a394e77206f7219",
  gatewayLinuxX64: "dea9e6ea4c58f6e9fc67146a3da3ed5429ce4c7ffb644521da808f0fe2fcecd5",
  sandboxLinuxArm64: "01b777375b1ac189438a3c5c85c3af51b38d6a2b0db279005619587da429bde6",
  sandboxLinuxX64: "6678b6d0df037469099d1a189f537dc07fb6868f8ce79ab0907e20e2382de079",
  sandboxBinaryLinuxX64: "a44a2b63388450e544ac3e9bb261fb4d4aec3250e6570d789a4fb5724dd10516",
} as const;

/** Checksum lines for archives consumed by the current installer download fixtures. */
export const V0114_INSTALLER_CHECKSUM_MANIFESTS = new Map([
  [
    "openshell-checksums-sha256.txt",
    [
      `${PINNED_OPEN_SHELL_V0114_SHA256.cliLinuxX64}  openshell-x86_64-unknown-linux-musl.tar.gz`,
      `${PINNED_OPEN_SHELL_V0114_SHA256.cliLinuxArm64}  openshell-aarch64-unknown-linux-musl.tar.gz`,
      `${PINNED_OPEN_SHELL_V0114_SHA256.cliDarwinArm64}  openshell-aarch64-apple-darwin.tar.gz`,
      "",
    ].join("\n"),
  ],
  [
    "openshell-driver-checksums-sha256.txt",
    [
      `${PINNED_OPEN_SHELL_V0114_SHA256.driverDockerLinuxX64}  openshell-driver-docker-x86_64-unknown-linux-gnu.tar.gz`,
      `${PINNED_OPEN_SHELL_V0114_SHA256.driverDockerLinuxArm64}  openshell-driver-docker-aarch64-unknown-linux-gnu.tar.gz`,
      `${PINNED_OPEN_SHELL_V0114_SHA256.driverDockerDarwinArm64}  openshell-driver-docker-aarch64-apple-darwin.tar.gz`,
      `${PINNED_OPEN_SHELL_V0114_SHA256.driverPodmanLinuxX64}  openshell-driver-podman-x86_64-unknown-linux-gnu.tar.gz`,
      `${PINNED_OPEN_SHELL_V0114_SHA256.driverPodmanLinuxArm64}  openshell-driver-podman-aarch64-unknown-linux-gnu.tar.gz`,
      `${PINNED_OPEN_SHELL_V0114_SHA256.driverPodmanDarwinArm64}  openshell-driver-podman-aarch64-apple-darwin.tar.gz`,
      `${PINNED_OPEN_SHELL_V0114_SHA256.driverVmLinuxX64}  openshell-driver-vm-x86_64-unknown-linux-gnu.tar.gz`,
      `${PINNED_OPEN_SHELL_V0114_SHA256.driverVmLinuxArm64}  openshell-driver-vm-aarch64-unknown-linux-gnu.tar.gz`,
      `${PINNED_OPEN_SHELL_V0114_SHA256.driverVmDarwinArm64}  openshell-driver-vm-aarch64-apple-darwin.tar.gz`,
      "",
    ].join("\n"),
  ],
  [
    "openshell-gateway-checksums-sha256.txt",
    [
      `${PINNED_OPEN_SHELL_V0114_SHA256.gatewayLinuxX64}  openshell-gateway-x86_64-unknown-linux-gnu.tar.gz`,
      `${PINNED_OPEN_SHELL_V0114_SHA256.gatewayLinuxArm64}  openshell-gateway-aarch64-unknown-linux-gnu.tar.gz`,
      `${PINNED_OPEN_SHELL_V0114_SHA256.gatewayDarwinArm64}  openshell-gateway-aarch64-apple-darwin.tar.gz`,
      "",
    ].join("\n"),
  ],
  [
    "openshell-sandbox-checksums-sha256.txt",
    [
      `${PINNED_OPEN_SHELL_V0114_SHA256.sandboxLinuxX64}  openshell-sandbox-x86_64-unknown-linux-musl.tar.gz`,
      `${PINNED_OPEN_SHELL_V0114_SHA256.sandboxLinuxArm64}  openshell-sandbox-aarch64-unknown-linux-musl.tar.gz`,
      "",
    ].join("\n"),
  ],
]);

export const PINNED_OPEN_SHELL_V0110_SHA256 = {
  cliDarwinArm64: "52ec0b11a183e69086d048c1dfd921a424e2c23617647d9df3e5938df3bf3caa",
  cliLinuxArm64: "a6ad4833ca22a077d844e8405eae4092b32c9ae1e53b1b2151d77374117ff4c0",
  cliLinuxX64: "2467a09d839bb9af43bf1d649d72e77e596578cbd8e567b6e55a0c504c222f5f",
  formula: "149316257bdddcc381c1cdc7373472324a478929fb22dad02c113622052aeb7a",
  gatewayDarwinArm64: "57b40e9b9cdbf609aa209a0fdc2a5bf8a9c8116437bc1e6a288835b6d435e66b",
  gatewayLinuxArm64: "d8ec5fd2646e482856d64fdac36940c7345314ada1ffd752b67aed3e440b2c5d",
  gatewayLinuxX64: "2d609a3fa586aacdd29834f66379bb6ec565549a6dc572285115d2c129d078ac",
  sandboxBinaryLinuxX64: "31c58b2d4acadd1fd9b13033522e77b55bd80e00fe51e786579b00d9597a4900",
  sandboxLinuxArm64: "dcdded7d582ac004e552196958c39dbb8360b802ae3b062e6325c1b90ac83ebe",
  sandboxLinuxX64: "4ee38fbf38a9d3f383f958f868f1eefabb31f1e095d4e08f44a1394ab0a0b95c",
} as const;

export const V017_ASSET_DIGESTS = new Map([
  [
    "openshell-x86_64-unknown-linux-musl.tar.gz",
    "5c1adfcae797eac9b2e8b9280c66c1f75e4e84d9e31ce6938c5b994314ef6098",
  ],
  [
    "openshell-aarch64-unknown-linux-musl.tar.gz",
    "696b523c263895b69eaa7c7e6afbb19b8af6c65cd79c7ffac7b685b6e3aa23da",
  ],
  [
    "openshell-aarch64-apple-darwin.tar.gz",
    "c5899a2fe6b40c371e7d660bd8983cefb766d04658bd9193b12a80525b12c742",
  ],
  [
    "openshell-gateway-x86_64-unknown-linux-gnu.tar.gz",
    "e1714dcfd85c949e2f53260bcfbf04b203f6f5cbd3a61e61c11c38cbc91cb102",
  ],
  [
    "openshell-gateway-aarch64-unknown-linux-gnu.tar.gz",
    "eb0ba91efebbcc61e4cfae5fb18934c5fe308ece1a09ba16c999d00c452109dc",
  ],
  [
    "openshell-gateway-aarch64-apple-darwin.tar.gz",
    "fe47a385c16c10cde8905bf1bf627e4a9fbf4a81bcf44b388dec4d22618fbb48",
  ],
  [
    "openshell-sandbox-x86_64-unknown-linux-musl.tar.gz",
    "c1b3166d1c232948293ff84b0fac2d0419a24e4b694d354ba6aeb100efa2f039",
  ],
  [
    "openshell-sandbox-aarch64-unknown-linux-musl.tar.gz",
    "ed60eab7612f372a0f669186ac2637fe3223fe90a1c20ad51d747e1a87ca5c6d",
  ],
  [
    "openshell-checksums-sha256.txt",
    "a53cd40267d57969f2a1c917ad93a1b7c280dc13826211e95b276f9bd2c62f7e",
  ],
  [
    "openshell-gateway-checksums-sha256.txt",
    "20fb91f0d63581d911ea98b41d0e07175eb859950bd5f032159c168fcdf7dc1a",
  ],
  [
    "openshell-sandbox-checksums-sha256.txt",
    "f5070d63a49da60e801813ccadadc08e88cfecb5e781a7eef149d933ce144a9b",
  ],
  ["openshell.rb", "daa268c73d627cc72fb5c36b041e0e8625b1125cc83706f76772d52b5da081d7"],
]);

export const ZERO_SHA256 = "0000000000000000000000000000000000000000000000000000000000000000";
export const OPENSHELL_REWRITE_FEATURE_MARKERS =
  "request-body-credential-rewrite websocket-credential-rewrite";
export const OPENSHELL_MCP_FEATURE_MARKER = "allow_all_known_mcp_methods";
export const OPENSHELL_FEATURE_MARKERS = `${OPENSHELL_REWRITE_FEATURE_MARKERS} ${OPENSHELL_MCP_FEATURE_MARKER}`;
export const BREW_OUTCOMES = [
  ["0", "0", "reinstall", 0],
  ["1", "1", "install", 1],
  ["0", "1", "reinstall", 1],
] as const;

export function trustedFormulaBoundaryEvents(operation: string): string[] {
  return [
    "--repository nvidia/openshell",
    "help trust",
    "help untrust",
    "untrust --formula nvidia/openshell/openshell",
    "trust --formula nvidia/openshell/openshell",
    operation,
    "untrust --formula nvidia/openshell/openshell",
  ];
}

export function unverifiedFormulaBoundaryEvents(operation: string): string[] {
  return trustedFormulaBoundaryEvents(operation).filter((event) => !event.startsWith("trust "));
}

export const V00101_SANDBOX_BUILD_DIGESTS = [
  "a2704babbb468fd0a359bfdd9844de71095b730758541b4ca8cbab77d4018920",
  "88300e35f153123e4dc3021c537834dd6c0a09665a4a6d3974cd285d512345c4",
] as const;
export const V00103_SANDBOX_BUILD_DIGESTS = [
  "412dc28fa288938373aca0a95c6be3f890066c377992bb75b3ca078d92dbef00",
  "fc1454705fad9cc0890297a84d2b7869670a364d01d5398685e3c987d2b6c123",
] as const;
export const V00103_SUPERVISOR_MANIFEST_DIGEST =
  "sha256:96228f110362ffd415bb12d3b7f584063c3c52c0c93f3ccf59faada1dc2dd5d3";
export const V00106_SANDBOX_BUILD_DIGESTS = [
  "0031c6b257a23ecc1a2333153918324f3af0005e68abde388858d682ec646c55",
  "019301ec8618abbed8135e8d39dde7bea47e5e92813bbc17768550de34db59f8",
] as const;
export const V00116_SANDBOX_BUILD_DIGESTS = [
  "7052a87d2b46ef52ecc0f7c64b9bac008dd3010c467881b0648045334eb0ed1d",
  "326ee26df8f8575ba761470757a12fe5c1cdc904ba064b81946692dd0328dd40",
] as const;
export const V00106_SUPERVISOR_MANIFEST_DIGEST =
  "sha256:722f44669722961b7f432b0b81de25b91a58f34a61d6403bef967acaf2b3af01";
export const V00116_SUPERVISOR_MANIFEST_DIGEST =
  "sha256:c8c42aef16c200063e32cbf72e553e4ead027085427b555efafd95063ecead42";
export const V012_SANDBOX_BUILD_DIGESTS = [
  "5b2178f3b64a6c96eff9ed61bd7feeada4b4a4b3c68f3664e3b8f4f2b264a9b1",
  "9b527c257e7917d11cee34075369cdfb69a57764198da6e72cc0847cb9b427aa",
] as const;
export const V012_SUPERVISOR_MANIFEST_DIGEST =
  "sha256:d7b5264bb6bc56f4796e6fa3617b8e4a8d785be0b7293542efd8cc250b0fb67a";
export const INSTALLER_HASH_SUPERVISOR_MANIFEST_DIGESTS = new Map([
  ["0.0.72", "sha256:80ed9cda5bf672fefdb9dcd4604b40a8b09c0891b6eb9d03e10227c7e3dfb49d"],
  ["0.0.99", "sha256:ea3632b6e9528e2309103af5b6949606fcdc83ca1f69e8db81482a25bea84bb6"],
  ["0.0.101", "sha256:b58be5e40c788977ffa0e8305a8cad9c656efdf1a3fe182582a00ca870bb0edb"],
  ["0.0.103", V00103_SUPERVISOR_MANIFEST_DIGEST],
  ["0.0.106", V00106_SUPERVISOR_MANIFEST_DIGEST],
  ["0.0.116", V00116_SUPERVISOR_MANIFEST_DIGEST],
  ["0.1.2", V012_SUPERVISOR_MANIFEST_DIGEST],
  ["0.1.3", "sha256:4ab2b970cdb02c7518ba4ccbbadb4861ae9a8d0b8770e5b160697f0453b0a8e4"],
  ["0.1.5", "sha256:fabcd01f656e9d23df4386f82e80b4f48b90f3452d7d5c58889007643a069161"],
  ["0.1.7", "sha256:a07864bd0c546716039c2000a919f50ce8f7f1f67ba37dda350cf64d3a7cfb06"],
  ["0.1.9", "sha256:f1ec231b5dbe5b6a40c33acb2ac847995aabb959a56134ef6d7d7aa4f43199d3"],
  ["0.1.10", "sha256:3bfb2f5a145a9e93495870682bf5fda242df76e0f3017a9279355e7606fbf3f2"],
  ["0.1.12", "sha256:3750e2cb0dfda4b7985cec1e3975520174483b42561517a6971d838c1f47916f"],
  ["0.1.13", "sha256:ada21677d2a9c8eb5b7ae10bc626f354cd83e1c96cef7d314c407b4975353433"],
  ["0.1.14", "sha256:bb353738f0204e8ca591e5835f572d639ac842e12b3ef89fe192e882c824490c"],
  ["9.9.9", `sha256:${"c".repeat(64)}`],
]);

export const V0072_CONSUMED_ASSET_DIGESTS = new Map([
  [
    "openshell-x86_64-unknown-linux-musl.tar.gz",
    "37836c3b50383e03249c5e16512c1806e591fba8451408a84fb2f628ddb318c4",
  ],
  [
    "openshell-aarch64-unknown-linux-musl.tar.gz",
    "a5ff01a3240d73c72ec1700eda6cc6c752a86cf50c5dd1b5bdc459f544d03045",
  ],
  [
    "openshell-aarch64-apple-darwin.tar.gz",
    "117b5354cc42d80bc4d5e070ea5ac4e341208ff6d3c29b516d8a9c80e2310f8d",
  ],
  [
    "openshell-gateway-x86_64-unknown-linux-gnu.tar.gz",
    "03225fb9388b682af1a5f1614b26b75f828da6031e3ffc1fd920b6fbe5f70877",
  ],
  [
    "openshell-gateway-aarch64-unknown-linux-gnu.tar.gz",
    "a97dcb3acb04fb2d1170c1a2170228990c2337e25bb8c18817e5a6e952204108",
  ],
  [
    "openshell-gateway-aarch64-apple-darwin.tar.gz",
    "8c07362107393eb5f4ae4b9ee9f4257fd53862c51ad8dd96f2fe31bb6d8d7ffb",
  ],
  [
    "openshell-sandbox-x86_64-unknown-linux-gnu.tar.gz",
    "811f914b6a6a3a3f4533449ddebebb6422333861a27a5fa848db6cbfdffdd230",
  ],
  [
    "openshell-sandbox-aarch64-unknown-linux-gnu.tar.gz",
    "2cf62cbd651e55d0f8750804e2b4025e0d6c8eea4564c87cda47a2c922941db0",
  ],
  ["openshell.rb", "4b75a7e3a7630eb8954d73ca828b394d5e0646adbaa4b087b2435329d53b61b3"],
]);
export const V0072_CHECKSUM_MANIFESTS = new Map([
  [
    "openshell-checksums-sha256.txt",
    `37836c3b50383e03249c5e16512c1806e591fba8451408a84fb2f628ddb318c4  openshell-x86_64-unknown-linux-musl.tar.gz
a5ff01a3240d73c72ec1700eda6cc6c752a86cf50c5dd1b5bdc459f544d03045  openshell-aarch64-unknown-linux-musl.tar.gz
117b5354cc42d80bc4d5e070ea5ac4e341208ff6d3c29b516d8a9c80e2310f8d  openshell-aarch64-apple-darwin.tar.gz
911dd804074c620b3ba353f17e39a8195222c0764072621a154164432d7906d0  openshell-driver-vm-x86_64-unknown-linux-gnu.tar.gz
5e6ba04030938e7be21b8b83af9a34b888deffb4c65e7e70dd6845c3bc7e264f  openshell-driver-vm-aarch64-unknown-linux-gnu.tar.gz
cdcdf0d0b5a231c0c7631787de014462093ffdeb5c85de853594fd215b0fa98a  openshell-driver-vm-aarch64-apple-darwin.tar.gz
f4807cdaf3598c1fbcd0f35c888bf7f42210e1f4ab27700a1200d5bf80e56e9a  openshell_0.0.72-1_amd64.deb
e38eca3badbba827c7342e2d738b277c8714081a54700ce4dc6c5395e1608d6b  openshell_0.0.72-1_arm64.deb
626aa3c781027231a2085ebbdb5a4e2ae88c1c0977bfb1fd7ddaab501efe37c5  openshell-0.0.72-1.fc44.aarch64.rpm
abca83026aa8192a82c54316e6f15f38583fdd59d936535d07fe7bb5e6824a32  openshell-0.0.72-1.fc44.x86_64.rpm
cf349d3cd5fb5f05419ee088a4784206ce117af07f427e0667290955659c7530  openshell-gateway-0.0.72-1.fc44.aarch64.rpm
523087b888d6641a1798c3400492028d5c236870f321ab87d28918e3ae523c20  openshell-gateway-0.0.72-1.fc44.x86_64.rpm
fc590490e1a89c00b8f95b5449de9107cb9f070bd4a8cefb0f2389baf0d95f67  openshell-0.0.72-py3-none-macosx_13_0_arm64.whl
e104152e6840dc2bed10856251ed6b3a020ed5f5550e735a325028a0990b475b  openshell-0.0.72-py3-none-manylinux_2_39_aarch64.whl
c7feaca0c8c97ace952bd047408a91732fbcb298517481152d8e53d49c5fc88f  openshell-0.0.72-py3-none-manylinux_2_39_x86_64.whl
`,
  ],
  [
    "openshell-gateway-checksums-sha256.txt",
    `03225fb9388b682af1a5f1614b26b75f828da6031e3ffc1fd920b6fbe5f70877  openshell-gateway-x86_64-unknown-linux-gnu.tar.gz
a97dcb3acb04fb2d1170c1a2170228990c2337e25bb8c18817e5a6e952204108  openshell-gateway-aarch64-unknown-linux-gnu.tar.gz
8c07362107393eb5f4ae4b9ee9f4257fd53862c51ad8dd96f2fe31bb6d8d7ffb  openshell-gateway-aarch64-apple-darwin.tar.gz
`,
  ],
  [
    "openshell-sandbox-checksums-sha256.txt",
    `811f914b6a6a3a3f4533449ddebebb6422333861a27a5fa848db6cbfdffdd230  openshell-sandbox-x86_64-unknown-linux-gnu.tar.gz
2cf62cbd651e55d0f8750804e2b4025e0d6c8eea4564c87cda47a2c922941db0  openshell-sandbox-aarch64-unknown-linux-gnu.tar.gz
`,
  ],
]);

export const V0099_CHECKSUM_MANIFESTS = new Map([
  [
    "openshell-checksums-sha256.txt",
    `35725a358e42ef7f0f0393035536da317706b0febcc459a2011e0555f6c2b71c  openshell-x86_64-unknown-linux-musl.tar.gz
d00cbf0d8779c01ddea6453ead2ad4db3d89a1f14eb6f0785f7919f42813a279  openshell-aarch64-unknown-linux-musl.tar.gz
e31cac5360e2adf3c971d5742a516626c58acf2fd3db4dcb0e45804def3dc844  openshell-aarch64-apple-darwin.tar.gz
6f1f0a7a524850edddba52aa233eb53233ad77b9b85a8eee1bdd004e2ace8b6e  openshell-driver-vm-x86_64-unknown-linux-gnu.tar.gz
4cb1dba9f29fec3111a7858f1bb4f9344d321ce7aa080c6e4ab0e69e8f2761fa  openshell-driver-vm-aarch64-unknown-linux-gnu.tar.gz
195f865d304518cbf2270bf7d54326390fd0755692a2856ae7c5e7a9f6e38a99  openshell-driver-vm-aarch64-apple-darwin.tar.gz
0d22a9cac0ca7d080c95ea032df81af382d8889149d959f5c547cf00c05a5918  openshell_0.0.99-1_amd64.deb
33a9031a57f006e1ed4c0b409aa07a0b4246ee655eec51e74dc872b5f2ec7cc6  openshell_0.0.99-1_arm64.deb
91e2fc11e09eb4bc4c52e2d512b10224f5e025bda7366c313739bc8301108125  openshell-0.0.99-1.fc44.aarch64.rpm
5625914d36939bb02a0e1b6564067c1fc4efd429145ffc4691edbe1ca13dc490  openshell-0.0.99-1.fc44.x86_64.rpm
68aa1f07b36ff10cdce89b3d6b75f0ebaeac1d063e382d7d234488ec4533ab06  openshell-gateway-0.0.99-1.fc44.aarch64.rpm
f91ed9de71e51c6365e5c934225833b9d8a4cd3b62da8060919fc7993fe7d6b9  openshell-gateway-0.0.99-1.fc44.x86_64.rpm
f7db8eb284fa0815c0ab375016def8524873ee033049940f071ffef4d0c1a61e  openshell-0.0.99-py3-none-macosx_13_0_arm64.whl
b06e062563201d4f98a87e8de23e10e40733b548e12891623982ca5b120bccf2  openshell-0.0.99-py3-none-manylinux_2_39_aarch64.whl
72f8f14c304f5da233755ae285ee8c4c19aaf7fb7b40b14f6c6b17ef9752141f  openshell-0.0.99-py3-none-manylinux_2_39_x86_64.whl
`,
  ],
  [
    "openshell-gateway-checksums-sha256.txt",
    `640d204dc3c6bc28bffa1f3d870897fc23bbc5ec0151a6c642083e958455cb49  openshell-gateway-x86_64-unknown-linux-gnu.tar.gz
3a5d3092ae34356beb0ff2a920f9a87af4233c7a1086a53cd9429d48358f5c09  openshell-gateway-aarch64-unknown-linux-gnu.tar.gz
4340619292ecb565f90eb2250db504baa37dd410361b366b42e174d34512cb6c  openshell-gateway-aarch64-apple-darwin.tar.gz
`,
  ],
  [
    "openshell-sandbox-checksums-sha256.txt",
    `84caed3dec4390e0938e89b38b1256d31e8970b4bfd85437bf92ed79f5b1ff05  openshell-sandbox-x86_64-unknown-linux-gnu.tar.gz
c758e7dc2b8c904baa01e2ccce0f08daf96ede0c648478b23346d8c4dd16f432  openshell-sandbox-aarch64-unknown-linux-gnu.tar.gz
`,
  ],
]);
export const V0099_ASSET_DIGESTS = new Map([
  ...[...V0099_CHECKSUM_MANIFESTS.values()].flatMap((contents) =>
    contents
      .trim()
      .split("\n")
      .map((line) => {
        const [digest, asset] = line.split(/\s+/);
        return [asset, digest] as const;
      }),
  ),
  ["openshell.rb", "8dd34fc17ee9a30327664a18c9509c8a765cb010de38cda8e22841bddbe92713"],
]);

export const V00101_CHECKSUM_MANIFESTS = new Map([
  [
    "openshell-checksums-sha256.txt",
    `7d49ab2a5ff0b826bd2bdca5e0244010f832dfc6901c808ea8c8467004c26913  openshell-x86_64-unknown-linux-musl.tar.gz
b553d3bfc08e9354b990a10fb8abd976e039afeec2d3947f8a112018be40d296  openshell-aarch64-unknown-linux-musl.tar.gz
9daaccdb9e30e220d56dd6d6bf4bd00ccca8ae4ad2845f5f0d9b9da3eb8ee881  openshell-aarch64-apple-darwin.tar.gz
087c261d1594aace6f179710f07406bc03163aa37f1c87b8290eeb21ee81352f  openshell-driver-vm-x86_64-unknown-linux-gnu.tar.gz
670039e6f973e35f7eac98b1e34ffdcdfcda7f094019bdec02007b4c0eaa0a43  openshell-driver-vm-aarch64-unknown-linux-gnu.tar.gz
a7bf38218aa6c85ed73217b501f9fa44c32861fd48aa4a9141aa1fe478b7dc5b  openshell-driver-vm-aarch64-apple-darwin.tar.gz
4b8e3deb2d3a4ec7b6fd05fbeaee58dfafc670a629077c3d80e85882211abddd  openshell_0.0.101-1_amd64.deb
0087dab1206c8dbdec455ae65434b881033757b2a094ecf3a6f416c81057aeee  openshell_0.0.101-1_arm64.deb
49be637bf2792910ae6f551f770de44ed869d10f28363236de0a96e4d093213b  openshell-0.0.101-1.fc44.aarch64.rpm
e77a96379dce740b11bbec969cc4c9ba6959129af21673346978d5ed20fa3127  openshell-0.0.101-1.fc44.x86_64.rpm
5fa81231f790de65b61421c96b3bd8ebdc8dff5cb1915bfbfdd20b9f26f8d3f4  openshell-gateway-0.0.101-1.fc44.aarch64.rpm
45b7e3d1909e25db7324a9569e9fc3f372e43045a2fd2bc8df6d780e00b21161  openshell-gateway-0.0.101-1.fc44.x86_64.rpm
a05a7379d6d7f329c3e3fd109af85a9b61184173dd41589e48e2dfff9c02a3d0  openshell-0.0.101-py3-none-macosx_13_0_arm64.whl
8c86d18a23ade9650d1c616ada7c3f2df28ed839e9fdc29368d2573064a63a7d  openshell-0.0.101-py3-none-manylinux_2_39_aarch64.whl
ae36a8001bceb7366f184b7b69d0d9d7f7b3a6b95d952d616ece4ff229fc0dcd  openshell-0.0.101-py3-none-manylinux_2_39_x86_64.whl
`,
  ],
  [
    "openshell-gateway-checksums-sha256.txt",
    `eaeb094ccf7dcb1fe00c7e926e6aa9aaaefb89ecbef8343720628b0fd2d84654  openshell-gateway-x86_64-unknown-linux-gnu.tar.gz
ac842ccc2ab8b5682f7479d71532cc650839250a8a41dbfae2b871cbbdfd3279  openshell-gateway-aarch64-unknown-linux-gnu.tar.gz
0f9e195b7cde57f4c2080df95159c5e7e72b0248306abc242ae00a3bb6f07f14  openshell-gateway-aarch64-apple-darwin.tar.gz
`,
  ],
  [
    "openshell-sandbox-checksums-sha256.txt",
    `953b90eaa7d2fc1bb7bdf38eb0ada6fad7902b13f9f895ca20b89caeac483a9e  openshell-sandbox-x86_64-unknown-linux-gnu.tar.gz
c39b7ba3cf212b88712a00d2a0e3d28e2c1e0e9f47a9a6ca818a8f06ed2140aa  openshell-sandbox-aarch64-unknown-linux-gnu.tar.gz
`,
  ],
]);
export const V00101_ASSET_DIGESTS = new Map([
  ...[...V00101_CHECKSUM_MANIFESTS.values()].flatMap((contents) =>
    contents
      .trim()
      .split("\n")
      .map((line) => {
        const [digest, asset] = line.split(/\s+/);
        return [asset, digest] as const;
      }),
  ),
  ["openshell.rb", "87fadc7b0c854aa44f71d5b3a206865070117cd27825d59c61da252a99f402a2"],
]);

export const V00103_CHECKSUM_MANIFESTS = new Map([
  [
    "openshell-checksums-sha256.txt",
    `e905c93c1b6fc84d69478df3859ebc3b765cef70c7567c19f4f9226c1eb94024  openshell-x86_64-unknown-linux-musl.tar.gz
d88309999601fd7e9fcd3cfc2bb6e18c109f0f373798e4b87bc65ab9818002d1  openshell-aarch64-unknown-linux-musl.tar.gz
1fe7b45f07fded02c6fa28906486fecb54241668203b05b2e79c061c67a73180  openshell-aarch64-apple-darwin.tar.gz
eb9cfd7c9df4ab1e29d25ca7d0dfee64cc478bd413437eaab129bfd080879ecb  openshell-driver-vm-x86_64-unknown-linux-gnu.tar.gz
b427067326f00fb717f40291e82cfc196c74100913e9cf5fc5c894ed589acc3a  openshell-driver-vm-aarch64-unknown-linux-gnu.tar.gz
8328d30e7dcdf83ca7a2996c5690a4ad08a7f0e712e1c8c262e904b0bf6f9cbf  openshell-driver-vm-aarch64-apple-darwin.tar.gz
4a585734a14c5e79faa95c8b59f2cc0170706249fac88f2d9c8c15ea1276e235  openshell_0.0.103-1_amd64.deb
5252f34fc743830fb5d9f7d8b2fec010a89be3f0f202b97e4299300c95e03ac7  openshell_0.0.103-1_arm64.deb
1d37f5e73de72cb133e68139f7e8db95a88dbe3ef7d0a04f55b55fecb4262987  openshell-0.0.103-1.fc44.aarch64.rpm
69347db1e25eacd897ea96370b539fbf4104417cc23e72d5bff87e524031db2b  openshell-0.0.103-1.fc44.x86_64.rpm
fcbede4202f98438b395c282144f696486a98545ba7256a74dcc31cff79a60bd  openshell-gateway-0.0.103-1.fc44.aarch64.rpm
ee61aabb17c9139adb019ab5b9d7dcd74e1efe72769c7db40c1feaae15307bbf  openshell-gateway-0.0.103-1.fc44.x86_64.rpm
d1c467a0c6925385c415fb8856a3c9ec627b7e51b711c6b33cfea51d718d965d  openshell-0.0.103-py3-none-macosx_13_0_arm64.whl
b623addf09fea656f66306201877c5259fd7a20aaa9a15a704ee97a669535cd6  openshell-0.0.103-py3-none-manylinux_2_39_aarch64.whl
b0e961425bcdfed930967efd89f806e24142436c34a30234d4dc888f92fec8d0  openshell-0.0.103-py3-none-manylinux_2_39_x86_64.whl
`,
  ],
  [
    "openshell-gateway-checksums-sha256.txt",
    `49c1f39c34874f2a4e30809019b0d59ab521071dcd2996159b25157ebd4ec7f8  openshell-gateway-x86_64-unknown-linux-gnu.tar.gz
86e2b399b61eeadebe008116a04dd57302a4f866c26aef394a1ac7de0b0aba67  openshell-gateway-aarch64-unknown-linux-gnu.tar.gz
4da140b1ba5f953c1df277f462d945c4bf3693cbd21b8a5e3c59d40e967118a2  openshell-gateway-aarch64-apple-darwin.tar.gz
`,
  ],
  [
    "openshell-sandbox-checksums-sha256.txt",
    `54743edb4396de208c93d27fda0c13b3bdc3566b9f48e80b8e0a55a318000491  openshell-sandbox-x86_64-unknown-linux-gnu.tar.gz
cada3390f88507184b875c574f7e9b2b1f99735e00bef82ddaaa76fcfd843e73  openshell-sandbox-aarch64-unknown-linux-gnu.tar.gz
`,
  ],
]);
export const V00103_ASSET_DIGESTS = new Map([
  ...[...V00103_CHECKSUM_MANIFESTS.values()].flatMap((contents) =>
    contents
      .trim()
      .split("\n")
      .map((line) => {
        const [digest, asset] = line.split(/\s+/);
        return [asset, digest] as const;
      }),
  ),
  ["openshell.rb", "95a290f0e0e2f57d7d46ba9171fca6e99e5226875cd12e12391b7338f6c219f9"],
]);

export const V00106_CHECKSUM_MANIFESTS = new Map([
  [
    "openshell-checksums-sha256.txt",
    `d1a885a91b3e5aaa006c36aca95dc78bed0638c1ba1a79b55f1da93211b8a0a0  openshell-x86_64-unknown-linux-musl.tar.gz
ce981904ae8febd9cd6b3fbceb04e1dcfb48da6042bac08eadf0c2211f83fe55  openshell-aarch64-unknown-linux-musl.tar.gz
969493205e3d3462226ff613eaba0b9cde0f582e3026294169d533d41e87c905  openshell-aarch64-apple-darwin.tar.gz
1c86ad15a65b5997857443ffd737d549fe155432a5053b6102fd76829efc57aa  openshell-driver-vm-x86_64-unknown-linux-gnu.tar.gz
b7b0fd93ce95a435b955d34b023128499ca8fc4b98228a0282c677fdb0168a01  openshell-driver-vm-aarch64-unknown-linux-gnu.tar.gz
a0ef279f4ab0998472feff0e5dea4cab0ae0906693472e5d0bfff6d331079b08  openshell-driver-vm-aarch64-apple-darwin.tar.gz
95ecf3919edc5f58939fee4acccc9728d6b5dee5cfd4ad652d132e6fa46937fd  openshell_0.0.106-1_amd64.deb
4cafda6d703e5cd6a37dd6adc7da1877b5f99fb21c76786bc1067896260abfd1  openshell_0.0.106-1_arm64.deb
8512f4c1ec51fff1dfdf06363eb5355e7f7c5a57814c8244217bc9b4116c07f0  openshell-0.0.106-1.fc44.aarch64.rpm
59655e9233ebf90573ddfe066d313b0f0d1f5c4227800bc121886c168ae9628e  openshell-0.0.106-1.fc44.x86_64.rpm
ba398a4b378e3071ad371cbf4c1f8730395288f6206657bf4f65220bfb8d31d2  openshell-gateway-0.0.106-1.fc44.aarch64.rpm
704112743a2f9e91bf2a749219da00da101753e80a10c98941ebd66b898a3904  openshell-gateway-0.0.106-1.fc44.x86_64.rpm
cd59c6ca6a3745a2afba1198ec390efbaf94d53b36a578467425643ff6195da0  openshell-0.0.106-py3-none-macosx_13_0_arm64.whl
7ece4d0a9305f0ab3cc902d9acdea4e0f2acc4952c2af9415ebf158123d2e8a0  openshell-0.0.106-py3-none-manylinux_2_39_aarch64.whl
c9938ebd64afdfcff8818ab696ce13e8398a89a71216a2bd688198d4497c3b95  openshell-0.0.106-py3-none-manylinux_2_39_x86_64.whl
`,
  ],
  [
    "openshell-gateway-checksums-sha256.txt",
    `b7760cb752a4363c2f21d32298dd0c683dc438f6edfd16c2e4242bc0baefbb7c  openshell-gateway-x86_64-unknown-linux-gnu.tar.gz
22b7781249e3487085694d0f0f3797a0e549018b81144cd24b2f1118c730d1c7  openshell-gateway-aarch64-unknown-linux-gnu.tar.gz
de8f90db9dd0d3b47855b2b6d2542660730917bd1249e53140300990a8690b94  openshell-gateway-aarch64-apple-darwin.tar.gz
`,
  ],
  [
    "openshell-sandbox-checksums-sha256.txt",
    `559b8aaad3a8eeab45c511e7de531d9baa98a311282dcb0c2c5f38cc2d4ca355  openshell-sandbox-x86_64-unknown-linux-gnu.tar.gz
5e5d758d53c6abc6d7a936be907dafa9dfce10423289536f39b50abe294dfafd  openshell-sandbox-aarch64-unknown-linux-gnu.tar.gz
`,
  ],
]);
export const V00106_ASSET_DIGESTS = new Map([
  ...[...V00106_CHECKSUM_MANIFESTS.values()].flatMap((contents) =>
    contents
      .trim()
      .split("\n")
      .map((line) => {
        const [digest, asset] = line.split(/\s+/);
        return [asset, digest] as const;
      }),
  ),
  ["openshell.rb", "f0f86519e227b3b326431410058ba690b1a7b83e5af7384014e4b96283d3a642"],
]);

export const V00116_CHECKSUM_MANIFESTS = new Map([
  [
    "openshell-checksums-sha256.txt",
    `4fb4476d80a1875a0b83547ec3aba999cf0a2e2d75f95f2f709b622e2103520e  openshell-x86_64-unknown-linux-musl.tar.gz
7a949c48d1e000cd280869eea1e203e24816b9cfefc575b68a8b72b939cb3f43  openshell-aarch64-unknown-linux-musl.tar.gz
e582f2374053bebac8e6aaeb4a369931b7d4bb97bd55055e2c02e85502627e22  openshell-aarch64-apple-darwin.tar.gz
926eb67e5f35028f84610d24a35f0333dfa2f0d6e5b264b82732d6aaf4f97339  openshell-driver-vm-x86_64-unknown-linux-gnu.tar.gz
eab45f2e8c29f4891a85111a9433797004058f442382a3c4e55b7ae02a681564  openshell-driver-vm-aarch64-unknown-linux-gnu.tar.gz
8024b8443cfee668b74dce3d348e308d3f576e624ef36af3bc20f79451e96cff  openshell-driver-vm-aarch64-apple-darwin.tar.gz
883b5223399dd30a2b33b7f76817fd81295d610ce6f2d04a0266fc7cfbf87575  openshell_0.0.116-1_amd64.deb
d39e93477e8a160012fc199ae1d08ddea15a2e76ba700dcf7c485593a9bd6e1b  openshell_0.0.116-1_arm64.deb
e0adc0fd3d87f4b298fd31badc7ebd5b3f088a03582f283aeeeed03a1f16b210  openshell-0.0.116-1.fc44.aarch64.rpm
22f09b73cbf757983ca74b26dcf928375a190fdb379bddaaa168e532962423c4  openshell-0.0.116-1.fc44.x86_64.rpm
ce3f675a98dba130e26581361b334bbbdc9b19968dcefea372fa234fd78a11dc  openshell-gateway-0.0.116-1.fc44.aarch64.rpm
e24674c8f43d6e425d48562580e793bac1683024212a3df5dcfff13a42fc1df1  openshell-gateway-0.0.116-1.fc44.x86_64.rpm
5a31eb4e38d7b5d746956404145b7335557f9060ac7a987c65ea5af4d708b3fc  openshell-0.0.116-py3-none-any.whl
`,
  ],
  [
    "openshell-gateway-checksums-sha256.txt",
    `59c6da724eae7a00c28826f9191efbdf4fbaa5c768afdc8dea6a80a949ebcc89  openshell-gateway-x86_64-unknown-linux-gnu.tar.gz
292c379193a339220234ffea585350901468bb8f4076e2076bc074e8ed18974b  openshell-gateway-aarch64-unknown-linux-gnu.tar.gz
f192d3d737c125264e13ef73458541df2ca6a9eb2fa599736a7f2587d5d2ce8d  openshell-gateway-aarch64-apple-darwin.tar.gz
`,
  ],
  [
    "openshell-sandbox-checksums-sha256.txt",
    `0bb160f73e5007338b94e3c868f66f50c71cd65c27c932ed9a4fa67c49e6d423  openshell-sandbox-x86_64-unknown-linux-musl.tar.gz
959d9a88270e0336f04342560df750591da603424d0a9bfb481ee29670342557  openshell-sandbox-aarch64-unknown-linux-musl.tar.gz
`,
  ],
]);
export const V00116_ASSET_DIGESTS = new Map([
  ...[...V00116_CHECKSUM_MANIFESTS.values()].flatMap((contents) =>
    contents
      .trim()
      .split("\n")
      .map((line) => {
        const [digest, asset] = line.split(/\s+/);
        return [asset, digest] as const;
      }),
  ),
  ["openshell.rb", "cf00a9441589702ffe006720fd6a9dffc0f0745b337036aad26dc53eb94c1558"],
]);

export const V00116_INSTALLER_ASSETS = [
  "openshell-x86_64-unknown-linux-musl.tar.gz",
  "openshell-aarch64-unknown-linux-musl.tar.gz",
  "openshell-aarch64-apple-darwin.tar.gz",
  "openshell-gateway-x86_64-unknown-linux-gnu.tar.gz",
  "openshell-gateway-aarch64-unknown-linux-gnu.tar.gz",
  "openshell-gateway-aarch64-apple-darwin.tar.gz",
  "openshell-sandbox-x86_64-unknown-linux-musl.tar.gz",
  "openshell-sandbox-aarch64-unknown-linux-musl.tar.gz",
  "openshell.rb",
] as const;
export const V00116_BREV_ASSETS = V00116_INSTALLER_ASSETS.slice(0, 2);

export type OpenShellReleaseFixturePin = {
  asset: string;
  releaseVersion: string;
  sha256: string;
  source: string;
};

export function v00116Pins(
  consumer: "installer" | "Brev launchable",
): OpenShellReleaseFixturePin[] {
  const assets = consumer === "installer" ? V00116_INSTALLER_ASSETS : V00116_BREV_ASSETS;
  const manifests =
    consumer === "installer"
      ? [...V00116_CHECKSUM_MANIFESTS]
      : [...V00116_CHECKSUM_MANIFESTS].filter(
          ([asset]) => asset === "openshell-checksums-sha256.txt",
        );
  return [
    ...assets.map((asset) => ({
      asset,
      releaseVersion: "0.0.116",
      sha256: V00116_ASSET_DIGESTS.get(asset)!,
      source: consumer,
    })),
    ...manifests.map(([asset, contents]) => ({
      asset,
      releaseVersion: "0.0.116",
      sha256: createHash("sha256").update(contents).digest("hex"),
      source: consumer,
    })),
  ];
}

export function withSandboxAbi<T extends { asset: string }>(
  pins: readonly T[],
  abi: "gnu" | "musl",
) {
  return pins.map((pin) => ({
    ...pin,
    asset: pin.asset.replace(
      /(openshell-sandbox-(?:x86_64|aarch64)-unknown-linux-)(?:gnu|musl)/,
      `$1${abi}`,
    ),
  }));
}

export const V012_CHECKSUM_MANIFESTS = new Map([
  [
    "openshell-checksums-sha256.txt",
    `7eb6917285331a09e3300266a0558616481a5e9927cae2612ea07c4045b6dd6f  openshell-x86_64-unknown-linux-musl.tar.gz
9880c5776688231d5242deb046cdee361734f94901b9123949a0baf29fdadd9e  openshell-aarch64-unknown-linux-musl.tar.gz
cdde7e92bd7eac664031cf171cfe80d29e7f122a6674917b25a4ce0bcbc33466  openshell-aarch64-apple-darwin.tar.gz
042e2d5a7b5a1f3d112ef346c45a113f331c2e39c90644d3d5001820a2a9aa12  openshell-driver-vm-x86_64-unknown-linux-gnu.tar.gz
44412163b2775fb07dce9c00a498e3e6957dc7c73216172d6c357a474621c803  openshell-driver-vm-aarch64-unknown-linux-gnu.tar.gz
01de38811a2c74e8a61c7b275067fc616f5dcc63b73e3b75d92f3c99d852016a  openshell-driver-vm-aarch64-apple-darwin.tar.gz
1f5416ea08f32fdc621f20a2cc0324298e60aba8bbe996459d9e3b44195f23df  openshell_0.1.2-1_amd64.deb
14838b811b54148060da99fd2aabe78f05c777002c0a8fc39b106e0de0ddd796  openshell_0.1.2-1_arm64.deb
505deb578136c27a83f5bc51feb452d2cf1b37aa45f29335a247d530de6eacd3  openshell-0.1.2-1.fc44.aarch64.rpm
fd30a8340c0208559e874e86382c488b85d4f19b50932b97d1dede98a690141f  openshell-0.1.2-1.fc44.x86_64.rpm
e812d9e0133cab382e064e6866011e9edd0851cfd471336a7f605ec5725805a2  openshell-gateway-0.1.2-1.fc44.aarch64.rpm
bc79d2addf34abbd1a17d5e7eb326025120c07d1e4d95ff7330c29e968872810  openshell-gateway-0.1.2-1.fc44.x86_64.rpm
86bbb5e9acecc0ef98a804c7232b836a29e651a69cb3dd5d6178b652f1288481  openshell-prover-0.1.2-1.fc44.aarch64.rpm
158d40ddaaee002949274eb683143ef35d4da48b75595e1ab6cba7d09841d093  openshell-prover-0.1.2-1.fc44.x86_64.rpm
8c409da4f176d42418d92366fe201f47cceef2c0fa432bfbce2bf938649d59cf  openshell-0.1.2-py3-none-any.whl
`,
  ],
  [
    "openshell-gateway-checksums-sha256.txt",
    `218d887845b3a020ab7535c9985eb9c666d6938f144044957f8b82b42892aadb  openshell-gateway-x86_64-unknown-linux-gnu.tar.gz
8ec1b6ca5b71ef5085fa51f3244d719a541e8f0d58cc569c7a0d6705b6204397  openshell-gateway-aarch64-unknown-linux-gnu.tar.gz
640068efa16e446d5f4f9ffaec0af769dbab04d686473d2a7bd6bafeb4ef7f45  openshell-gateway-aarch64-apple-darwin.tar.gz
`,
  ],
  [
    "openshell-sandbox-checksums-sha256.txt",
    `f07ad7177f4c3ff7743f89531eda36bb784c56b45b166f49c5a51fbcfa5274a6  openshell-sandbox-x86_64-unknown-linux-musl.tar.gz
4c68f2bc8e00a0a7d5d66d7bc2d836be6b255602a8f1b1650b4262c7935894b3  openshell-sandbox-aarch64-unknown-linux-musl.tar.gz
`,
  ],
]);
export const V012_ASSET_DIGESTS = new Map([
  ...[...V012_CHECKSUM_MANIFESTS.values()].flatMap((contents) =>
    contents
      .trim()
      .split("\n")
      .map((line) => {
        const [digest, asset] = line.split(/\s+/);
        return [asset, digest] as const;
      }),
  ),
  ["openshell.rb", "a8ceb321f3d397a7ff9d07b0ffd6c06ad5d78021b9e477f5aca898ba98aa9bb8"],
]);

export function v012Pins(consumer: "installer" | "Brev launchable"): OpenShellReleaseFixturePin[] {
  return v00116Pins(consumer).map((pin) => {
    const manifest = V012_CHECKSUM_MANIFESTS.get(pin.asset);
    const sha256 = manifest
      ? createHash("sha256").update(manifest).digest("hex")
      : V012_ASSET_DIGESTS.get(pin.asset);
    if (!sha256) throw new Error("Missing OpenShell 0.1.2 fixture asset: " + pin.asset);
    return { ...pin, releaseVersion: "0.1.2", sha256 };
  });
}

export const V012_TEMPLATE_DIGESTS = new Map<string, readonly string[]>([
  [
    "installer",
    [
      "6808b7c667aef5c9ebdfe269ae1f9b4c181b5de6a6e62bdb526fac4338f5ee4f",
      "610fa58bc4242f23e6ce5e22444dd595995c5a9466bf406a34e5a548869377bc",
      "4d5970db104adeddcb90e38ff13f482c5e41e47897007c14b181c5ab2c3f9ff2",
    ],
  ],
  [
    "Brev launchable",
    [
      "98c46cfee5bc38cd378a991a7c60573836a6c774008caf5c5dd7bc6a1910e1ce",
      "7e9c35c5610f151345bb996a5e475af95e25c83ab9d95497f502002f74a1497b",
      "bef651219365f79cfd3543fb7506bc941265e7580be164d916ff1efff9026fc5",
    ],
  ],
]);

export const V012_TRUST_MUTATIONS = [
  ["sandbox binary", "scripts/install-openshell.sh", V012_SANDBOX_BUILD_DIGESTS[0], "base-trusted"],
  [
    "supervisor",
    "src/lib/onboard/docker-driver-gateway-runtime.ts",
    V012_SUPERVISOR_MANIFEST_DIGEST,
    "base-trusted",
  ],
  [
    "checksum manifest",
    "scripts/install-openshell.sh",
    "13ed9929ef1a9bc0dbbbbddfd13f14870cea2f64bee3786d848c7b1836785dc7",
    "manifest",
  ],
  [
    "installer template",
    "scripts/install-openshell.sh",
    "https://github.com/NVIDIA/OpenShell/releases/download/",
    "operational template",
  ],
  [
    "Brev template",
    "scripts/brev-launchable-ci-cpu.sh",
    "https://github.com/NVIDIA/OpenShell/releases/download/",
    "operational template",
  ],
] as const;

// Immutable official 0.1.11 archive pins retained for historical controller fixtures.
export const OPENSHELL_V0111_ASSET_DIGESTS = new Map<string, string>([
  [
    "openshell-x86_64-unknown-linux-musl.tar.gz",
    "2e967c253b3dcd1a2e8a46d1fba87204e47959c3afa4bea5bd53d48e57481c00",
  ],
  [
    "openshell-aarch64-unknown-linux-musl.tar.gz",
    "d1aa7dc4c729ca40eece0491405120c545bc3e23150623a76c53ac3711e007b8",
  ],
  [
    "openshell-aarch64-apple-darwin.tar.gz",
    "084df6eccc025af3ff73e9cb8adad6f8e0af87d2e5fb27756fe8595b70a0fcb8",
  ],
  [
    "openshell-gateway-x86_64-unknown-linux-gnu.tar.gz",
    "c8b298875cbcdaaf35227e081194db21ad65944e5da2814f31c1583d563a9b2a",
  ],
  [
    "openshell-gateway-aarch64-unknown-linux-gnu.tar.gz",
    "924892e157eda4a886b1eacb5587872218f1118d9fb8ff1aee38b88edaa7fca1",
  ],
  [
    "openshell-gateway-aarch64-apple-darwin.tar.gz",
    "2c3652b46acc7a6b57938dcc72344677225cf91b8c1ce17bcee1870f3fe2b05a",
  ],
  [
    "openshell-sandbox-x86_64-unknown-linux-musl.tar.gz",
    "74205a8435b64313ccb9aae22822d2536763f6d4ff894a712c40a3c79e915279",
  ],
  [
    "openshell-sandbox-aarch64-unknown-linux-musl.tar.gz",
    "add9c6de47a099e9b963a8bfd4a467e03dd0528d393d27d34beca62f81770d56",
  ],
  [
    "openshell-checksums-sha256.txt",
    "3bcc9c77aaf6f600d48a774bb8ae1eb93fa54a1079ed995b2b8cfdc1222c6efb",
  ],
  [
    "openshell-gateway-checksums-sha256.txt",
    "a33a3dd9ff76ef82787226097a5f96e085a8eeb3d8eb1f8c92d44b8f570877bb",
  ],
  [
    "openshell-sandbox-checksums-sha256.txt",
    "a997ec0fb162041a88039413ce2a0e7826fbf859c459448c7e0ed6ce205a7861",
  ],
  ["openshell.rb", "d6b40a5d99ad09ef5204d2094ef1f2caa82939ba77ad7c972246864fbfab875e"],
  [
    "openshell-driver-docker-x86_64-unknown-linux-gnu.tar.gz",
    "41b1c9097b5010d5936858514244eb094109e8bf2f14bb32531b4cbbe2168ba0",
  ],
  [
    "openshell-driver-docker-aarch64-unknown-linux-gnu.tar.gz",
    "434370a807c61f4eb61135d14fc6ea5200ce80c1fa783ccc8f95ab0e325964e0",
  ],
  [
    "openshell-driver-docker-aarch64-apple-darwin.tar.gz",
    "e4bc0e36cae9766ca24ba08430ccbda00136938ac2dc230004a148ecb2869344",
  ],
  [
    "openshell-driver-podman-x86_64-unknown-linux-gnu.tar.gz",
    "a03a30fff93c214bd032d9f198c9b2da508ceb3930867121bbf9b8a22e25ea87",
  ],
  [
    "openshell-driver-podman-aarch64-unknown-linux-gnu.tar.gz",
    "cb0fe4b009c055104d847877a5e2ad0d0e1bf3b13e69c4ab1d2c53950d0ed6a9",
  ],
  [
    "openshell-driver-podman-aarch64-apple-darwin.tar.gz",
    "48754fe4398db8760fa29de30acc3f3e41e7c31f199462b65a4fcf5f3d029961",
  ],
  [
    "openshell-driver-vm-x86_64-unknown-linux-gnu.tar.gz",
    "397a9b6dacec67be66b4397017e4d7eed71f3e6e5887be3cc7635d49b3b6e28d",
  ],
  [
    "openshell-driver-vm-aarch64-unknown-linux-gnu.tar.gz",
    "e1a04b78645c1fbd7b8c18cf2767ad339f770f423b242309761ee1ee44322c40",
  ],
  [
    "openshell-driver-vm-aarch64-apple-darwin.tar.gz",
    "9b0f39817a8367201cc088741bed606e8b25783b596fc095739f2243b083bc04",
  ],
]);

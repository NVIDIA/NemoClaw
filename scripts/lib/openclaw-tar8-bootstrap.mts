// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { TAR8_ENTRY_PACK } from "./managed-tar8.mts";

const plans = [
  {
    sha256: "900065ee2125c5808d432a0c32089a1cace2dec8d0df9aed54f3626437fd57af",
    length: 11973,
    updatedSha256: "85f771e009b127cb4c95209f253e189a2d845bf601455fcdd751f2d6c7811390",
    updatedLength: 11771,
    edits: [
      [
        "new tar.Pack({\n\t\tgzip: true,\n\t\tnoMtime: true,\n\t\tportable: true,\n\t\tstrict: true,\n\t\tonWriteEntry(entry) {\n\t\t\tentryConsumed = finished(entry, {\n\t\t\t\treadable: true,\n\t\t\t\twritable: false,\n\t\t\t\tcleanup: true\n\t\t\t});\n\t\t\tentryConsumed.catch(() => void 0);\n\t\t}\n\t})",
        "nemoclawTar8EntryPack(tar, { gzip: true, noMtime: true, portable: true, strict: true })",
      ],
      ["\tlet entryConsumed = Promise.resolve();\n\tconst pack =", "\tconst pack ="],
      ["pipeline(pack, createWriteStream", "pipeline(pack.stream, createWriteStream"],
      [
        'const input = new tar.ReadEntry(new tar.Header({\n\t\t\t\t\tpath: identity.path,\n\t\t\t\t\tsize: identity.size,\n\t\t\t\t\tmode,\n\t\t\t\t\ttype: "File"\n\t\t\t\t}));',
        'const input = {\n\t\t\t\t\tpath: identity.path,\n\t\t\t\t\tsize: identity.size,\n\t\t\t\t\tmode,\n\t\t\t\t\ttype: "File"\n\t\t\t\t};',
      ],
      [
        "pack.add(input);\n\t\t\t\tinput.end(contents);\n\t\t\t\tawait Promise.race([entryConsumed, archiveDone]);",
        "await Promise.race([pack.add(input, contents), archiveDone]);",
      ],
      ["pack?.end()", "await (pack ? Promise.race([pack.end(), archiveDone]) : Promise.resolve())"],
      [
        'pack?.destroy(error instanceof Error ? error : new Error("Node bootstrap archive failed", { cause: error }))',
        'await pack?.destroy(error instanceof Error ? error : new Error("Node bootstrap archive failed", { cause: error })).catch(() => void 0)',
      ],
      ["\t\tpack?.zip?.destroy();\n\t\tawait archiveDone.catch", "\t\tawait archiveDone.catch"],
    ],
  },
  {
    sha256: "e4955a585d8df560e767d4344090cf56442d27bfbdca040bf71ec3847f294b36",
    length: 8051,
    updatedSha256: "67a5f3cb87aea9995f61b6c8aff5c8f2f2a6ccbdfcdb3116a03083282c101ed5",
    updatedLength: 8004,
    edits: [
      [
        "new wt({gzip:!0,noMtime:!0,portable:!0,strict:!0,onWriteEntry(Ot){aa=finished(Ot,{readable:!0,writable:!1,cleanup:!0}),aa.catch(()=>void 0)}})",
        "nemoclawTar8EntryPack(index_min_exports,{gzip:!0,noMtime:!0,portable:!0,strict:!0})",
      ],
      ["aa=Promise.resolve(),oa=", "oa="],
      ["pipeline$1(oa,createWriteStream", "pipeline$1(oa.stream,createWriteStream"],
      [
        "let pr=new $e(new F({path:Jn.path,size:Jn.size,mode:Fn,type:`File`}));",
        "let pr={path:Jn.path,size:Jn.size,mode:Fn,type:`File`};",
      ],
      [
        "oa.add(pr),pr.end(Pn),await Promise.race([aa,sa])",
        "await Promise.race([oa.add(pr,Pn),sa])",
      ],
      ["oa?.end()", "await (oa?Promise.race([oa.end(),sa]):Promise.resolve())"],
      [
        "oa?.destroy(Ot instanceof Error?Ot:Error(`Node bootstrap archive failed`,{cause:Ot}))",
        "await oa?.destroy(Ot instanceof Error?Ot:Error(`Node bootstrap archive failed`,{cause:Ot})).catch(()=>void 0)",
      ],
      ["oa?.zip?.destroy(),await sa.catch", "await sa.catch"],
    ],
  },
  {
    sha256: "dcd2fc2fe6ca985c56bb84791721d6832e8e910b9979cc8977bdedaabe5c1b61",
    length: 13447,
    updatedSha256: "f9411072ee3cbce6b30d79dcf2c09681433168a5c8348029e33a1c9ee9426ba0",
    updatedLength: 13228,
    edits: [
      [
        "new tar.Pack({\n\t\t\tgzip: true,\n\t\t\tnoMtime: true,\n\t\t\tportable: true,\n\t\t\tstrict: true,\n\t\t\tonWriteEntry(entry) {\n\t\t\t\tentryConsumed = finished(entry, {\n\t\t\t\t\treadable: true,\n\t\t\t\t\twritable: false,\n\t\t\t\t\tcleanup: true\n\t\t\t\t});\n\t\t\t\tentryConsumed.catch(() => void 0);\n\t\t\t}\n\t\t})",
        "nemoclawTar8EntryPack(tar, { gzip: true, noMtime: true, portable: true, strict: true })",
      ],
      ["\t\tlet entryConsumed = Promise.resolve();\n\t\tconst pack =", "\t\tconst pack ="],
      ["pipeline(pack, createWriteStream", "pipeline(pack.stream, createWriteStream"],
      [
        'const input = new tar.ReadEntry(new tar.Header({\n\t\t\t\t\t\tpath: identity.path,\n\t\t\t\t\t\tsize: identity.size,\n\t\t\t\t\t\tmode,\n\t\t\t\t\t\ttype: "File"\n\t\t\t\t\t}));',
        'const input = {\n\t\t\t\t\t\tpath: identity.path,\n\t\t\t\t\t\tsize: identity.size,\n\t\t\t\t\t\tmode,\n\t\t\t\t\t\ttype: "File"\n\t\t\t\t\t};',
      ],
      [
        "pack.add(input);\n\t\t\t\t\tinput.end(contents);\n\t\t\t\t\tawait Promise.race([entryConsumed, archiveDone]);",
        "await Promise.race([pack.add(input, contents), archiveDone]);",
      ],
      ["pack?.end()", "await (pack ? Promise.race([pack.end(), archiveDone]) : Promise.resolve())"],
      [
        'pack?.destroy(error instanceof Error ? error : new Error("Node bootstrap archive failed", { cause: error }))',
        'await pack?.destroy(error instanceof Error ? error : new Error("Node bootstrap archive failed", { cause: error })).catch(() => void 0)',
      ],
      [
        "\t\t\tpack?.zip?.destroy();\n\t\t\tawait archiveDone.catch",
        "\t\t\tawait archiveDone.catch",
      ],
    ],
  },
  {
    sha256: "fb45e86fee37a04976ce726c6c972a2edded5adea3f96fbbb61ae9dbad69a4cd",
    length: 13425,
    updatedSha256: "f1a36306ad817dea293e2ba1e090091ca368851bde0a306ade63a81df3308b21",
    updatedLength: 13246,
    edits: [
      [
        "new wt({\n\t\t\tgzip: true,\n\t\t\tnoMtime: true,\n\t\t\tportable: true,\n\t\t\tstrict: true,\n\t\t\tonWriteEntry(entry) {\n\t\t\t\tentryConsumed = finished(entry, {\n\t\t\t\t\treadable: true,\n\t\t\t\t\twritable: false,\n\t\t\t\t\tcleanup: true\n\t\t\t\t});\n\t\t\t\tentryConsumed.catch(() => void 0);\n\t\t\t}\n\t\t})",
        "nemoclawTar8EntryPack(index_min_exports, { gzip: true, noMtime: true, portable: true, strict: true })",
      ],
      ["\t\tlet entryConsumed = Promise.resolve();\n\t\tconst pack =", "\t\tconst pack ="],
      ["pipeline$1(pack, createWriteStream", "pipeline$1(pack.stream, createWriteStream"],
      [
        'const input = new $e(new F({\n\t\t\t\t\t\tpath: identity.path,\n\t\t\t\t\t\tsize: identity.size,\n\t\t\t\t\t\tmode,\n\t\t\t\t\t\ttype: "File"\n\t\t\t\t\t}));',
        'const input = {\n\t\t\t\t\t\tpath: identity.path,\n\t\t\t\t\t\tsize: identity.size,\n\t\t\t\t\t\tmode,\n\t\t\t\t\t\ttype: "File"\n\t\t\t\t\t};',
      ],
      [
        "pack.add(input);\n\t\t\t\t\tinput.end(contents);\n\t\t\t\t\tawait Promise.race([entryConsumed, archiveDone]);",
        "await Promise.race([pack.add(input, contents), archiveDone]);",
      ],
      ["pack?.end()", "await (pack ? Promise.race([pack.end(), archiveDone]) : Promise.resolve())"],
      [
        'pack?.destroy(error instanceof Error ? error : new Error("Node bootstrap archive failed", { cause: error }))',
        'await pack?.destroy(error instanceof Error ? error : new Error("Node bootstrap archive failed", { cause: error })).catch(() => void 0)',
      ],
      [
        "\t\t\tpack?.zip?.destroy();\n\t\t\tawait archiveDone.catch",
        "\t\t\tawait archiveDone.catch",
      ],
    ],
  },
  {
    sha256: "51f39aae5518a831ac6e4c6e4d48ea2b5d8fb3c717ab170531f3334c04a4256f",
    length: 8926,
    updatedSha256: "76b7c68a90e1d1cda54e6f0179709263ec75b68c8c93147706e5e250465f111e",
    updatedLength: 8879,
    edits: [
      [
        "new wt({gzip:!0,noMtime:!0,portable:!0,strict:!0,onWriteEntry(Ot){ia=finished(Ot,{readable:!0,writable:!1,cleanup:!0}),ia.catch(()=>void 0)}})",
        "nemoclawTar8EntryPack(index_min_exports,{gzip:!0,noMtime:!0,portable:!0,strict:!0})",
      ],
      ["ia=Promise.resolve(),aa=", "aa="],
      ["pipeline$1(aa,createWriteStream", "pipeline$1(aa.stream,createWriteStream"],
      [
        "let cr=new $e(new F({path:Ln.path,size:Ln.size,mode:Pn,type:`File`}));",
        "let cr={path:Ln.path,size:Ln.size,mode:Pn,type:`File`};",
      ],
      [
        "aa.add(cr),cr.end(kn),await Promise.race([ia,oa])",
        "await Promise.race([aa.add(cr,kn),oa])",
      ],
      ["aa?.end()", "await (aa?Promise.race([aa.end(),oa]):Promise.resolve())"],
      [
        "aa?.destroy(Ot instanceof Error?Ot:Error(`Node bootstrap archive failed`,{cause:Ot}))",
        "await aa?.destroy(Ot instanceof Error?Ot:Error(`Node bootstrap archive failed`,{cause:Ot})).catch(()=>void 0)",
      ],
      ["aa?.zip?.destroy(),await oa.catch", "await oa.catch"],
    ],
  },
  {
    sha256: "9379e2e4ecff55222c2f286e0bca1ce3e64ad239eb66ca1efef9bcccf2b720d7",
    length: 8926,
    updatedSha256: "733c101ab0adaf91bfa7c6cd57df49b8168b906ab0fda342eac60c9a274ec980",
    updatedLength: 8879,
    edits: [
      [
        "new wt({gzip:!0,noMtime:!0,portable:!0,strict:!0,onWriteEntry(Ot){ia=finished(Ot,{readable:!0,writable:!1,cleanup:!0}),ia.catch(()=>void 0)}})",
        "nemoclawTar8EntryPack(index_min_exports,{gzip:!0,noMtime:!0,portable:!0,strict:!0})",
      ],
      ["ia=Promise.resolve(),aa=", "aa="],
      ["pipeline$1(aa,createWriteStream", "pipeline$1(aa.stream,createWriteStream"],
      [
        "let cr=new $e(new F({path:Ln.path,size:Ln.size,mode:Pn,type:`File`}));",
        "let cr={path:Ln.path,size:Ln.size,mode:Pn,type:`File`};",
      ],
      [
        "aa.add(cr),cr.end(kn),await Promise.race([ia,oa])",
        "await Promise.race([aa.add(cr,kn),oa])",
      ],
      ["aa?.end()", "await (aa?Promise.race([aa.end(),oa]):Promise.resolve())"],
      [
        "aa?.destroy(Ot instanceof Error?Ot:Error(`Node bootstrap archive failed`,{cause:Ot}))",
        "await aa?.destroy(Ot instanceof Error?Ot:Error(`Node bootstrap archive failed`,{cause:Ot})).catch(()=>void 0)",
      ],
      ["aa?.zip?.destroy(),await oa.catch", "await oa.catch"],
    ],
  },
];

const prefix = "async function prepareNodeBootstrapArtifact(";
const helper = "\n" + TAR8_ENTRY_PACK + "\n";
const digest = (source: string): string => createHash("sha256").update(source).digest("hex");

function replaceOnce(source: string, before: string, after: string): string {
  if (!before || source.split(before).length !== 2)
    throw new Error("Bootstrap archive caller has drifted");
  return source.replace(before, after);
}

export function migrateTar8Bootstrap(source: string): string {
  const start = source.indexOf(prefix);
  if (start < 0 || source.indexOf(prefix, start + prefix.length) !== -1)
    throw new Error("Expected one reviewed node bootstrap packer");
  for (const plan of plans) {
    const migrated = source.slice(start, start + plan.updatedLength);
    if (digest(migrated) === plan.updatedSha256) {
      if (source.split(helper).length !== 2) throw new Error("Bootstrap tar 8 helper has drifted");
      return source;
    }
  }
  for (const plan of plans) {
    const original = source.slice(start, start + plan.length);
    if (digest(original) !== plan.sha256) continue;
    if (source.includes("function nemoclawTar8EntryPack("))
      throw new Error("Unexpected bootstrap tar helper");
    let updated = original;
    for (const [before, after] of plan.edits) updated = replaceOnce(updated, before, after);
    if (digest(updated) !== plan.updatedSha256)
      throw new Error("Unexpected migrated bootstrap caller");
    return source.slice(0, start) + updated + source.slice(start + plan.length) + helper;
  }
  throw new Error("Unreviewed node bootstrap packer");
}

export function restoreTar8Bootstrap(source: string): string {
  const start = source.indexOf(prefix);
  if (start < 0 || source.indexOf(prefix, start + prefix.length) !== -1)
    throw new Error("Expected one reviewed node bootstrap packer");
  for (const plan of plans) {
    const migrated = source.slice(start, start + plan.updatedLength);
    if (digest(migrated) !== plan.updatedSha256) continue;
    let original = migrated;
    for (const [before, after] of [...plan.edits].reverse())
      original = replaceOnce(original, after, before);
    if (digest(original) !== plan.sha256) throw new Error("Unexpected restored bootstrap caller");
    return replaceOnce(
      source.slice(0, start) + original + source.slice(start + plan.updatedLength),
      helper,
      "",
    );
  }
  throw new Error("Unreviewed migrated node bootstrap packer");
}

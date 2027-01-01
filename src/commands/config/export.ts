// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { Flags } from "@oclif/core";
import { isV1ReleaseTag } from "../../lib/domain/config/v1-release";
import { formatConfigExportFailure } from "../../lib/cli/config-export-diagnostics";
import type { ConfigExportTarget } from "../../lib/actions/config/export";
import { NemoClawCommand } from "../../lib/cli/nemoclaw-oclif-command";
import { sandboxNameArg } from "../../lib/sandbox/command-support";

export default class ConfigExportCommand extends NemoClawCommand {
  static id = "config:export";
  static strict = true;
  static enableJsonFlag = true;
  static summary = "Export a sandbox to a NemoClaw configuration file";
  static description =
    "Export a secret-free v1alpha1 configuration from the registered sandbox and its current state. The command does not change the sandbox.";
  static usage = [
    "config export <sandbox> --output <path|-> [--skills-dir <dir>] [--name <name>] [--version <tag>] [--force] [--json]",
  ];
  static examples = [
    "<%= config.bin %> config export alpha --output nemoclaw.yaml",
    "<%= config.bin %> config export alpha --output -",
  ];
  static args = { sandboxName: sandboxNameArg };
  static flags = {
    output: Flags.string({
      char: "o",
      description: "Write YAML to this path on Linux. Use - on any supported host.",
      required: true,
    }),
    "skills-dir": Flags.string({
      description:
        "Copy exported sandbox skills into <dir>/<name>/. Defaults to <output-stem>-skills next to --output.",
    }),
    name: Flags.string({
      description:
        "Set metadata.name (lowercase, starts with a letter, up to 40 letters, digits, or hyphens)",
    }),
    version: Flags.string({
      description:
        "Use the published agent image from this Agent Configs release. Defaults to the latest published release.",
    }),
    force: Flags.boolean({
      description: "Replace an existing regular file; refuse symlinks and other file types",
      default: false,
    }),
  };
  static publicDisplay = [
    {
      usage: "nemoclaw config export <sandbox>",
      description: "Export a sandbox to a NemoClaw configuration file",
      flags:
        "--output <path|-> [--skills-dir <dir>] [--name <name>] [--version <tag>] [--force] [--json]",
      group: "Sandbox Management",
      scope: "global",
      order: 11.5,
    },
  ] as const;

  private exportTarget(output: string, force: boolean, json: boolean): ConfigExportTarget {
    if (json && output === "-") {
      this.error("--json cannot be used when --output is stdout (-).");
    }
    if (force && output === "-") {
      this.error("--force cannot be used when --output is stdout (-).");
    }
    if (output !== "-" && process.platform !== "linux") {
      this.error("Config export file output currently requires Linux. Use --output - instead.");
    }
    return output === "-" ? { kind: "stdout" } : { kind: "file", outputPath: output, force };
  }

  private checkReleaseTag(version: string | undefined) {
    if (version !== undefined && !isV1ReleaseTag(version)) {
      this.error("--version must be an Agent Configs release tag, such as v0.1.2 or v0.1.3-rc.1.");
    }
  }

  private async loadRuntimeModules() {
    const [
      { runConfigExport },
      { exportSandboxSkills },
      { observeLiveExportMcp },
      { observeStableExportSource },
      { createLiveExportSnapshotReader },
      { lookupV1ImagePin, latestV1Release },
      { readV1ImagePolicy },
      { publishExportFile },
    ] = await Promise.all([
      import("../../lib/actions/config/export"),
      import("../../lib/actions/config/export-skills"),
      import("../../lib/actions/config/observe-export-mcp"),
      import("../../lib/actions/config/observe-export-source"),
      import("../../lib/adapters/config/live-export-source"),
      import("../../lib/adapters/config/v1-release-pins"),
      import("../../lib/adapters/config/v1-image-policy"),
      import("../../lib/adapters/fs/config-export-file"),
    ]);
    return {
      runConfigExport,
      exportSandboxSkills,
      observeLiveExportMcp,
      observeStableExportSource,
      createLiveExportSnapshotReader,
      lookupV1ImagePin,
      latestV1Release,
      readV1ImagePolicy,
      publishExportFile,
    };
  }

  public async run(): Promise<unknown> {
    const { args, flags } = await this.parse(ConfigExportCommand);
    const json = this.jsonEnabled();
    const documentName = flags.name ?? args.sandboxName;
    const [
      { isValidNemoClawConfigDocumentName, parseNemoClawConfigDocumentUid },
      { isV1Alpha1ExportName },
    ] = await Promise.all([
      import("../../lib/config/model"),
      import("../../lib/config/v1alpha1-export"),
    ]);
    if (!isValidNemoClawConfigDocumentName(documentName) || !isV1Alpha1ExportName(documentName))
      this.error(
        "The config name must be a lowercase v1 name of at most 40 letters, digits, or hyphens, starting with a letter.",
      );
    const target = this.exportTarget(flags.output, flags.force, json);
    const runtime = await this.loadRuntimeModules();
    this.checkReleaseTag(flags.version);
    const snapshotReader = runtime.createLiveExportSnapshotReader({
      observeMcp: runtime.observeLiveExportMcp,
    });
    const outcome = await runtime.runConfigExport(
      {
        sandboxName: args.sandboxName,
        documentName,
        target,
        v1Release: flags.version,
        skillsDir: flags["skills-dir"],
      },
      {
        observe: (sandboxName) => runtime.observeStableExportSource(sandboxName, snapshotReader),
        lookupV1ImagePin: runtime.lookupV1ImagePin,
        latestV1Release: runtime.latestV1Release,
        readV1ImagePolicy: runtime.readV1ImagePolicy,
        createDocumentUid: () => parseNemoClawConfigDocumentUid(randomUUID()),
        publish: runtime.publishExportFile,
        exportSkills: runtime.exportSandboxSkills,
        writeStdout: (yaml) =>
          new Promise<void>((resolve, reject) => {
            process.stdout.write(yaml, (error) => (error ? reject(error) : resolve()));
          }),
      },
    );
    if (!outcome.ok) this.error(formatConfigExportFailure(outcome.failure));
    if (outcome.corporateCaOmitted)
      console.error(
        "The source's corporate CA configuration is not included in the exported YAML. Review destination trust requirements before deployment.",
      );
    for (const omission of outcome.omissions) console.error(`Warning: ${omission.message}`);
    const { completion } = outcome;
    return completion.kind === "file" ? completion.result : undefined;
  }
}

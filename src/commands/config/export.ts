// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { Flags } from "@oclif/core";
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
    "config export <sandbox> --output <path|-> [--name <name>] [--version <tag>] [--terminal|--no-terminal] [--terminal-port <port>] [--force] [--json]",
  ];
  static examples = [
    "<%= config.bin %> config export alpha --output nemoclaw.yaml",
    "<%= config.bin %> config export alpha --output -",
    "<%= config.bin %> config export alpha --terminal --output nemoclaw.yaml",
  ];
  static args = { sandboxName: sandboxNameArg };
  static flags = {
    output: Flags.string({
      char: "o",
      description: "Write YAML to this path on Linux. Use - on any supported host.",
      required: true,
    }),
    name: Flags.string({
      description:
        "Set metadata.name (lowercase, starts with a letter, up to 40 letters, digits, or hyphens)",
    }),
    version: Flags.string({
      description:
        "Use the published agent image from this Agent Configs release. Defaults to the latest supported stable release.",
    }),
    terminal: Flags.boolean({
      allowNo: true,
      description:
        "Enable or disable the exported agent's v1 terminal UI interface when supported.",
    }),
    "terminal-port": Flags.integer({
      description:
        "Set the sandbox loopback port for the exported v1 terminal UI (implies --terminal).",
      min: 1,
      max: 65_535,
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
        "--output <path|-> [--name <name>] [--version <tag>] [--terminal|--no-terminal] [--terminal-port <port>] [--force] [--json]",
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

  private terminalChoice(
    terminalFlag: boolean | undefined,
    terminalPort: number | undefined,
  ): { readonly enabled: boolean; readonly port?: number } | undefined {
    if (terminalFlag === false && terminalPort !== undefined) {
      this.error("--terminal-port cannot be used with --no-terminal.");
    }
    if (terminalFlag === undefined && terminalPort === undefined) return undefined;
    return {
      enabled: terminalFlag ?? true,
      ...(terminalPort === undefined ? {} : { port: terminalPort }),
    };
  }

  private reportOutcome(
    outcome: import("../../lib/actions/config/export").ConfigExportOutcome,
  ): unknown {
    if (!outcome.ok) this.error(formatConfigExportFailure(outcome.failure));
    if (outcome.corporateCaOmitted) {
      console.error(
        "The source's corporate CA configuration is not included in the exported YAML. Review destination trust requirements before deployment.",
      );
    }
    for (const omission of outcome.omissions) console.error(`Warning: ${omission.message}`);
    return outcome.completion.kind === "file" ? outcome.completion.result : undefined;
  }

  public async run(): Promise<unknown> {
    const { args, flags } = await this.parse(ConfigExportCommand);
    const json = this.jsonEnabled();
    const terminal = this.terminalChoice(flags.terminal, flags["terminal-port"]);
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
    const [
      { runConfigExport },
      { observeStableExportSource },
      { createLiveExportSnapshotReader },
      { lookupV1ImagePin },
      { publishExportFile },
    ] = await Promise.all([
      import("../../lib/actions/config/export"),
      import("../../lib/actions/config/observe-export-source"),
      import("../../lib/adapters/config/live-export-source"),
      import("../../lib/adapters/config/v1-release-pins"),
      import("../../lib/adapters/fs/config-export-file"),
    ]);
    const snapshotReader = createLiveExportSnapshotReader();
    const outcome = await runConfigExport(
      {
        sandboxName: args.sandboxName,
        documentName,
        target,
        v1Release: flags.version,
        ...(terminal === undefined ? {} : { terminal }),
      },
      {
        observe: (sandboxName) => observeStableExportSource(sandboxName, snapshotReader),
        lookupV1ImagePin,
        createDocumentUid: () => parseNemoClawConfigDocumentUid(randomUUID()),
        publish: publishExportFile,
        writeStdout: (yaml) =>
          new Promise<void>((resolve, reject) => {
            process.stdout.write(yaml, (error) => (error ? reject(error) : resolve()));
          }),
      },
    );
    return this.reportOutcome(outcome);
  }
}

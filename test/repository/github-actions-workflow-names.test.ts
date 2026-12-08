// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readYaml } from "../helpers/e2e-workflow-contract.ts";

const WORKFLOW_DIRECTORY = ".github/workflows";
const CATEGORIES = [
  "Automation",
  "CI",
  "Docs",
  "E2E",
  "Governance",
  "Images",
  "Release",
  "Security",
] as const;
const NAME_PATTERN = new RegExp(`^(?:${CATEGORIES.join("|")}) / [^/].+$`);
// Workflows that exist only on another branch, which a main workflow may subscribe to when it
// limits the subscription to that branch. v1 has unrelated history and its own workflows.
const OTHER_BRANCH_WORKFLOWS: Readonly<Record<string, string>> = {
  "CD / Documentation": "v1",
};

type WorkflowIdentity = {
  name?: unknown;
  on?: {
    workflow_run?: {
      branches?: unknown;
      workflows?: unknown;
    };
  };
};

function workflowFiles(): string[] {
  return readdirSync(WORKFLOW_DIRECTORY)
    .filter((file) => /\.ya?ml$/.test(file))
    .sort()
    .map((file) => path.posix.join(WORKFLOW_DIRECTORY, file));
}

function workflow(pathname: string): WorkflowIdentity {
  return readYaml<WorkflowIdentity>(pathname);
}

describe("GitHub Actions workflow names", () => {
  it("categorizes every workflow with one purpose-based prefix", () => {
    const invalid = workflowFiles().flatMap((pathname) => {
      const name = workflow(pathname).name;
      return typeof name === "string" && NAME_PATTERN.test(name) ? [] : [{ pathname, name }];
    });

    expect(invalid).toEqual([]);
  });

  it("keeps top-level names unique", () => {
    const entries = workflowFiles().map((pathname) => ({
      pathname,
      name: workflow(pathname).name,
    }));
    const duplicates = entries.filter(
      (entry, index) => entries.findIndex((candidate) => candidate.name === entry.name) !== index,
    );

    expect(duplicates).toEqual([]);
  });

  it("resolves every workflow-run subscription to one local workflow", () => {
    const entries = workflowFiles().map((pathname) => ({ pathname, value: workflow(pathname) }));
    const names = entries.map((entry) => entry.value.name);
    const unresolved = entries.flatMap(({ pathname, value }) =>
      (Array.isArray(value.on?.workflow_run?.workflows)
        ? value.on.workflow_run.workflows
        : []
      ).flatMap((name) => {
        const local = names.filter((candidate) => candidate === name).length;
        const branches = value.on?.workflow_run?.branches;
        const otherBranch = typeof name === "string" ? OTHER_BRANCH_WORKFLOWS[name] : undefined;
        const onlyOtherBranch =
          local === 0 &&
          otherBranch !== undefined &&
          Array.isArray(branches) &&
          branches.length === 1 &&
          branches[0] === otherBranch;
        return typeof name === "string" && (local === 1 || onlyOtherBranch)
          ? []
          : [{ pathname, name }];
      }),
    );

    expect(unresolved).toEqual([]);
  });
});

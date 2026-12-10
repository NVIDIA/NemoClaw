// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { readYaml, type WorkflowJob } from "../../helpers/e2e-workflow-contract";

const workflow = readYaml<{
  on: { workflow_run: { workflows: string[]; types: string[] } };
  jobs: Record<string, WorkflowJob>;
}>(".github/workflows/candidate-upgrade-admission.yaml");
const reviewSignal = readYaml<{
  name: string;
  on: { pull_request_review: { types: string[] } };
}>(".github/workflows/candidate-review-signal.yaml");
const steps = workflow.jobs["candidate-upgrade-admission"]!.steps!;
const start = steps.find((step) => step.id === "identity")!.with!.script as string;
const finish = steps.find((step) => step.name === "Report current candidate upgrade admission")!
  .with!.script as string;
const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor;
const head = "a".repeat(40);
const base = "b".repeat(40);

function packagingFixture(baseRef = "main") {
  const step = workflow.jobs["candidate-sdk-package"]!.steps!.find(
    (item) => item.id === "package",
  )!;
  const stepOutputs: Record<string, string> = { "${{ steps.identity.outputs.base_ref }}": baseRef };
  const jobOutputs: Record<string, string | undefined> = {
    "${{ needs.candidate-upgrade-admission.outputs.base_ref }}":
      stepOutputs[workflow.jobs["candidate-upgrade-admission"]!.outputs!.base_ref!],
  };
  const script = step
    .run!.split("\n")
    .filter((line) => !line.startsWith("import ") && line !== "NODE" && !line.startsWith("node "))
    .join("\n");
  const append = vi.fn();
  const request = vi.fn(async () => ({ authenticated: true }));
  const packageSdk = vi.fn(
    async (_output: string, _identity: unknown, fetch: (path: string) => Promise<unknown>) => {
      await fetch("/repos/NVIDIA/NemoClaw/pulls/123");
      return { required: true, bundleName: "approved-bundle", artifactName: "sdk.tgz" };
    },
  );
  const run = () =>
    new AsyncFunction(
      "appendFileSync",
      "join",
      "packageCandidateOpenShellSdkIfRequired",
      "githubRequest",
      "process",
      script,
    )(append, join, packageSdk, request, {
      env: {
        UPGRADE_PR_NUMBER: "123",
        CANDIDATE_SHA: head,
        UPGRADE_BASE_SHA: base,
        UPGRADE_BASE_REF: jobOutputs[step.env!.UPGRADE_BASE_REF!],
        RUNNER_TEMP: "/fixture-temp",
        GITHUB_OUTPUT: "/fixture-output",
        GITHUB_TOKEN: "synthetic-read-token",
      },
    });
  return { append, request, packageSdk, run };
}

function fixture(number = 123) {
  const pr = {
    number,
    state: "open",
    head: { sha: head, ref: "codex/candidate", repo: { full_name: "NVIDIA/NemoClaw" } },
    base: { sha: base, ref: "main", repo: { full_name: "NVIDIA/NemoClaw" } },
  };
  const context = {
    eventName: "pull_request_target",
    repo: { owner: "NVIDIA", repo: "NemoClaw" },
    serverUrl: "https://github.com",
    runId: 456,
    payload: {
      pull_request: { number, head: { sha: head, ref: "codex/candidate" } },
      workflow_run: {
        event: "pull_request_review",
        name: "Security / Candidate Review Signal",
        head_repository: { full_name: "NVIDIA/NemoClaw" },
        head_branch: "codex/candidate",
        head_sha: head,
        pull_requests: [] as { number: number }[],
      },
    },
  };
  const outputs: Record<string, string> = {};
  const status = vi.fn(async (_value: unknown) => ({}));
  const get = vi.fn(async (query: Record<string, unknown>) => ({
    data: { ...structuredClone(pr), number: Number(query.pull_number) },
  }));
  const list = vi.fn(async (_query: Record<string, unknown>): Promise<{ data: unknown[] }> => ({
    data: [{ ...pr }],
  }));
  const getBranch = vi.fn(async () => ({ data: { commit: { sha: head } } }));
  const github = {
    rest: { pulls: { get, list }, repos: { createCommitStatus: status, getBranch } },
  };
  return {
    pr,
    context,
    status,
    outputs,
    get,
    list,
    getBranch,
    start: () =>
      new AsyncFunction("github", "context", "core", start)(github, context, {
        setOutput: (name: string, value: string) => {
          outputs[name] = value;
        },
      }),
    finish: (
      outcome: string,
      baseRef = outputs[
        steps
          .find((step) => step.name === "Report current candidate upgrade admission")!
          .env!.UPGRADE_BASE_REF!.match(/^\$\{\{ steps\.identity\.outputs\.(\w+) \}\}$/u)?.[1] ?? ""
      ] ?? "main",
    ) =>
      new AsyncFunction("github", "context", "process", finish)(github, context, {
        env: {
          UPGRADE_PR_NUMBER: String(number),
          UPGRADE_CANDIDATE_SHA: head,
          UPGRADE_BASE_SHA: base,
          UPGRADE_BASE_REF: baseRef,
          UPGRADE_OUTCOME: outcome,
        },
      }),
  };
}

function admissionGroup(f: ReturnType<typeof fixture>): string {
  const selectedEvent =
    f.context.eventName === "workflow_run"
      ? { workflow_run: f.context.payload.workflow_run }
      : { pull_request: f.context.payload.pull_request };
  const event = {
    pull_request: { head: { sha: "", ref: "" } },
    workflow_run: { head_sha: "", head_branch: "" },
    ...selectedEvent,
  };
  return workflow.jobs["candidate-upgrade-admission"]!.concurrency!.group.replace(
    /\$\{\{(.*?)\}\}/gu,
    (_expression, expression: string) =>
      String(new Function("github", `return (${expression});`)({ event })),
  );
}

function admissionScheduler() {
  const queues = new Map<string, Promise<unknown>>();
  return (f: ReturnType<typeof fixture>, run: () => Promise<unknown>) => {
    const group = admissionGroup(f);
    const result = (queues.get(group) ?? Promise.resolve()).then(run);
    queues.set(
      group,
      result.catch(() => {}),
    );
    return result;
  };
}

function admissionSignal() {
  let resolve = () => {};
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe("candidate upgrade admission status", () => {
  it.each([
    ["pull_request_target", "start"],
    ["workflow_run", "start"],
    ["pull_request_target", "finish"],
    ["workflow_run", "finish"],
  ] as const)("settles a later %s writer after its PR closes during %s", async (event, phase) => {
    const survivor = fixture();
    const departing = fixture(124);
    departing.context.eventName = event;
    departing.pr.head.ref = "codex/departing";
    departing.context.payload.pull_request.head.ref = departing.pr.head.ref;
    departing.context.payload.workflow_run.head_branch = departing.pr.head.ref;
    const writes: unknown[] = [];
    const record = async (value: unknown) => {
      writes.push(value);
      return {};
    };
    survivor.status.mockImplementation(record);
    departing.status.mockImplementation(record).mockImplementationOnce(async (value) => {
      await record(value);
      departing.pr.state = { start: "closed", finish: "open" }[phase];
      return {};
    });
    const schedule = admissionScheduler();
    const refresh = () =>
      schedule(survivor, async () => {
        await survivor.start();
        await survivor.finish("success");
      });
    await refresh();
    await expect(
      schedule(
        departing,
        {
          start: () => departing.start(),
          finish: async () => {
            await departing.start();
            departing.pr.state = "closed";
            await departing.finish("success");
          },
        }[phase],
      ),
    ).rejects.toThrow(
      {
        start: "Candidate upgrade PR changed during discovery",
        finish: "Upgrade admission did not pass",
      }[phase],
    );
    expect(writes.at(-1)).toEqual(
      expect.objectContaining({ sha: head, context: "check-hash", state: "failure" }),
    );
    expect(departing.outputs).toEqual(
      {
        start: {},
        finish: { pr_number: "124", head_sha: head, base_sha: base, base_ref: "main" },
      }[phase],
    );
    await refresh();
    expect(writes.at(-1)).toEqual(expect.objectContaining({ state: "success" }));
  });

  it("settles an initial pending write whose acknowledgement fails", async () => {
    const f = fixture();
    f.status.mockRejectedValueOnce(new Error("Pending acknowledgement unavailable"));
    await expect(f.start()).rejects.toThrow("Pending acknowledgement unavailable");
    expect(f.status).toHaveBeenLastCalledWith(
      expect.objectContaining({ sha: head, context: "check-hash", state: "failure" }),
    );
    expect(f.outputs).toEqual({});
  });

  it.each([undefined, null, false, 0, ""])(
    "fails the report when discovery rejects with %s",
    async (reason) => {
      const f = fixture();
      await f.start();
      f.list.mockRejectedValueOnce(reason);
      await expect(f.finish("success")).rejects.toBeDefined();
      expect(f.status).toHaveBeenLastCalledWith(
        expect.objectContaining({ sha: head, context: "check-hash", state: "failure" }),
      );
    },
  );

  it.each(["main", "v0"])("settles final admission when the %s PR read fails", async (baseRef) => {
    const f = fixture();
    f.pr.base.ref = baseRef;
    await f.start();
    f.get.mockRejectedValueOnce(new Error("Current PR unavailable"));
    await expect(f.finish("success")).rejects.toThrow("Current PR unavailable");
    expect(f.status.mock.calls.map(([value]) => (value as { state: string }).state)).toEqual([
      "pending",
      "failure",
    ]);
  });

  it.each(["pull_request_target", "workflow_run"])(
    "starts different candidate commits from %s events without waiting for one another",
    async (event) => {
      const first = fixture();
      const next = fixture(124);
      first.context.eventName = event;
      next.context.eventName = event;
      next.context.payload.pull_request.head.sha = "c".repeat(40);
      next.context.payload.workflow_run.head_sha = "c".repeat(40);
      next.pr.head.sha = "c".repeat(40);
      const entered = admissionSignal();
      const release = admissionSignal();
      first.status.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return {};
      });
      const schedule = admissionScheduler();
      const original = schedule(first, () => first.start());
      await entered.promise;
      let nextStarted = false;
      const successor = schedule(next, async () => {
        nextStarted = true;
        await next.start();
      });
      await Promise.resolve();
      try {
        expect(nextStarted).toBe(true);
      } finally {
        release.resolve();
      }
      await Promise.all([original, successor]);
      expect(next.outputs.head_sha).toBe("c".repeat(40));
    },
  );

  it.each(["pull_request_target", "workflow_run"])(
    "rejects a %s event without an immutable concurrency identity",
    async (event) => {
      const f = fixture();
      f.context.eventName = event;
      f.context.payload.pull_request.head.sha = "";
      f.context.payload.workflow_run.head_sha = "";
      await expect(f.start()).rejects.toThrow("Invalid upgrade event commit");
      expect(f.status).not.toHaveBeenCalled();
      expect(f.outputs).toEqual({});
    },
  );

  it.each([
    ["pull_request_target", "pull_request_target"],
    ["pull_request_target", "workflow_run"],
    ["workflow_run", "pull_request_target"],
    ["workflow_run", "workflow_run"],
  ])(
    "keeps a surviving PR successful after a delayed %s writer and a %s refresh",
    async (firstEvent, nextEvent) => {
      const first = fixture();
      const next = fixture(124);
      first.context.eventName = firstEvent;
      next.context.eventName = nextEvent;
      next.pr.head.ref = "codex/survivor";
      next.context.payload.pull_request.head.ref = next.pr.head.ref;
      next.context.payload.workflow_run.head_branch = next.pr.head.ref;
      const writes: string[] = [];
      const entered = admissionSignal();
      const release = admissionSignal();
      first.status.mockImplementationOnce(async (value) => {
        entered.resolve();
        await release.promise;
        writes.push((value as { state: string }).state);
        return {};
      });
      next.status.mockImplementation(async (value) => {
        writes.push((value as { state: string }).state);
        return {};
      });
      const schedule = admissionScheduler();
      const original = schedule(first, () => first.start());
      const originalOutcome = original.catch((error: unknown) => error);
      await entered.promise;
      first.pr.state = "closed";
      let nextStarted = false;
      const survivor = schedule(next, async () => {
        nextStarted = true;
        await next.start();
        await next.finish("success");
      });
      await Promise.resolve();
      try {
        expect(nextStarted).toBe(false);
      } finally {
        release.resolve();
      }
      await originalOutcome;
      await survivor;
      expect(first.outputs).toEqual({});
      expect(next.outputs.head_sha).toBe(head);
      expect(writes.at(-1)).toBe("success");
    },
  );

  it.each(["pull_request_target", "workflow_run"])(
    "rejects a stale %s event before it writes to a successor commit",
    async (event) => {
      const f = fixture();
      f.context.eventName = event;
      f.pr.head.sha = "c".repeat(40);
      await expect(f.start()).rejects.toThrow("Candidate upgrade event commit changed");
      expect(f.status).not.toHaveBeenCalled();
      expect(f.outputs).toEqual({});
    },
  );

  it("rejects an older review signal before invalidating successor ambiguity", async () => {
    const f = fixture();
    f.context.eventName = "workflow_run";
    f.pr.head.sha = "c".repeat(40);
    f.list.mockResolvedValueOnce({ data: [f.pr, { ...f.pr, number: 124 }] });
    f.getBranch.mockResolvedValueOnce({ data: { commit: { sha: f.pr.head.sha } } });
    await expect(f.start()).rejects.toThrow("Candidate upgrade event commit changed");
    expect(f.status).not.toHaveBeenCalled();
    expect(f.outputs).toEqual({});
  });

  it.each(["main", "v0"])("reports success using the captured %s branch", async (baseRef) => {
    const f = fixture();
    f.pr.base.ref = baseRef;
    await f.start();
    await f.finish("success");
    expect(f.outputs.base_ref).toBe(baseRef);
    expect(f.status).toHaveBeenLastCalledWith(expect.objectContaining({ state: "success" }));
  });

  it.each(["main", "v0"])(
    "denies outputs after a unique %s PR changes during discovery",
    async (baseRef) => {
      const f = fixture();
      f.pr.base.ref = baseRef;
      f.list.mockImplementationOnce(async () => {
        const snapshot = structuredClone(f.pr);
        f.pr.base.ref = baseRef === "main" ? "v0" : "main";
        return { data: [snapshot] };
      });
      await expect(f.start()).rejects.toThrow("Candidate upgrade PR changed during discovery");
      expect(f.outputs).toEqual({});
      expect(f.status.mock.calls.map(([value]) => (value as { state: string }).state)).toEqual([
        "pending",
        "failure",
      ]);
    },
  );

  it.each([
    "non-array",
    "null item",
    "invalid number",
    "oversized page",
    "duplicate number",
    "invalid state",
    "missing head",
  ])("does not admit malformed PR discovery: %s", async (kind) => {
    const f = fixture();
    const invalid = new Map<string, unknown>([
      ["non-array", null],
      ["null item", [null]],
      ["invalid number", [{ ...f.pr, number: 0 }]],
      ["oversized page", Array.from({ length: 101 }, () => f.pr)],
      ["duplicate number", [f.pr, f.pr]],
      ["invalid state", [{ ...f.pr, state: "unknown" }]],
      ["missing head", [{ ...f.pr, head: null }]],
    ]);
    f.list.mockResolvedValueOnce({ data: invalid.get(kind) as unknown[] });
    await expect(f.start()).rejects.toThrow(/Ambiguous/);
    expect(f.status).toHaveBeenCalledTimes(2);
    expect(f.status).toHaveBeenLastCalledWith(expect.objectContaining({ state: "failure" }));
    expect(f.outputs).toEqual({});
  });

  it.each(["start", "finish"] as const)(
    "scans later PR pages before %s can accept a unique commit",
    async (phase) => {
      const f = fixture();
      const unrelated = Array.from({ length: 99 }, (_, index) => ({
        ...f.pr,
        number: 200 + index,
        head: { ...f.pr.head, sha: "c".repeat(40) },
      }));
      f.list
        .mockResolvedValueOnce({ data: [f.pr, ...unrelated] })
        .mockResolvedValueOnce({ data: [] });
      await { start: () => f.start(), finish: () => f.finish("success") }[phase]();
      expect(f.list).toHaveBeenCalledTimes(2);
      expect(f.list).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2, per_page: 100 }));
      expect(f.status).toHaveBeenLastCalledWith(
        expect.objectContaining({ state: { start: "pending", finish: "success" }[phase] }),
      );
    },
  );

  it.each(["start", "finish"] as const)(
    "rejects a same-commit PR on a later page during %s",
    async (phase) => {
      const f = fixture();
      const unrelated = Array.from({ length: 99 }, (_, index) => ({
        ...f.pr,
        number: 200 + index,
        head: { ...f.pr.head, sha: "c".repeat(40) },
      }));
      f.list.mockResolvedValueOnce({ data: [f.pr, ...unrelated] }).mockResolvedValueOnce({
        data: [{ ...f.pr, number: 124, head: { ...f.pr.head, ref: "other-branch" } }],
      });
      await expect(
        { start: () => f.start(), finish: () => f.finish("success") }[phase](),
      ).rejects.toThrow(/Ambiguous/);
      expect(f.list).toHaveBeenCalledTimes(2);
      expect(f.status).not.toHaveBeenCalledWith(expect.objectContaining({ state: "success" }));
      expect(f.outputs).toEqual({});
    },
  );

  it.each(["start", "finish"] as const)(
    "fails closed on the PR scan limit during %s",
    async (phase) => {
      const f = fixture();
      f.list.mockImplementation(async (query) => ({
        data: Array.from({ length: 100 }, (_, index) => ({
          ...f.pr,
          number: Number(query.page) * 100 + index,
          head: { ...f.pr.head, sha: "c".repeat(40) },
        })),
      }));
      await expect(
        { start: () => f.start(), finish: () => f.finish("success") }[phase](),
      ).rejects.toThrow(/safety limit/);
      expect(f.list).toHaveBeenCalledTimes(20);
      expect(f.status).toHaveBeenLastCalledWith(expect.objectContaining({ state: "failure" }));
      expect(f.status).not.toHaveBeenCalledWith(expect.objectContaining({ state: "success" }));
      expect(f.outputs).toEqual({});
    },
  );

  it.each(["start", "finish"] as const)(
    "rejects malformed commit identity during %s",
    async (phase) => {
      const f = fixture();
      f.list.mockResolvedValueOnce({
        data: [f.pr, { ...f.pr, number: 124, head: { sha: "bad" } }],
      });
      await expect(
        { start: () => f.start(), finish: () => f.finish("success") }[phase](),
      ).rejects.toThrow(/Ambiguous/);
      expect(f.status).not.toHaveBeenCalledWith(expect.objectContaining({ state: "success" }));
      expect(f.outputs).toEqual({});
    },
  );

  it("rejects duplicate PR identities across pages", async () => {
    const f = fixture();
    const unrelated = Array.from({ length: 99 }, (_, index) => ({
      ...f.pr,
      number: 200 + index,
      head: { ...f.pr.head, sha: "c".repeat(40) },
    }));
    f.list
      .mockResolvedValueOnce({ data: [f.pr, ...unrelated] })
      .mockResolvedValueOnce({ data: [f.pr] });
    await expect(f.start()).rejects.toThrow(/Ambiguous/);
    expect(f.outputs).toEqual({});
  });

  it("does not ignore a fork PR sharing the commit status", async () => {
    const f = fixture();
    f.list.mockResolvedValueOnce({
      data: [
        f.pr,
        { ...f.pr, number: 124, head: { ...f.pr.head, repo: { full_name: "other/NemoClaw" } } },
      ],
    });
    await expect(f.start()).rejects.toThrow(/Ambiguous/);
    expect(f.status).toHaveBeenLastCalledWith(expect.objectContaining({ state: "failure" }));
    expect(f.outputs).toEqual({});
  });

  it.each(["pull_request_target", "workflow_run"])(
    "denies %s admission when different upstream branches share the commit",
    async (event) => {
      const f = fixture();
      f.context.eventName = event;
      const other = { ...f.pr, number: 124, head: { ...f.pr.head, ref: "other-branch" } };
      const listings = new Map([
        ["NVIDIA:codex/candidate", [f.pr]],
        ["all", [f.pr, other]],
      ]);
      f.list.mockImplementation(async (query) => ({
        data: listings.get(String(query.head ?? "all"))!,
      }));
      await expect(f.start()).rejects.toThrow(/Ambiguous candidate upgrade PR/);
      expect(f.status).toHaveBeenLastCalledWith(expect.objectContaining({ state: "failure" }));
      expect(f.outputs).toEqual({});
    },
  );

  it("denies final success when another branch starts using the commit", async () => {
    const f = fixture();
    await f.start();
    const other = { ...f.pr, number: 124, head: { ...f.pr.head, ref: "other-branch" } };
    const listings = new Map([
      ["NVIDIA:codex/candidate", [f.pr]],
      ["all", [f.pr, other]],
    ]);
    f.list.mockImplementation(async (query) => ({
      data: listings.get(String(query.head ?? "all"))!,
    }));
    await expect(f.finish("success")).rejects.toThrow(/Ambiguous candidate upgrade PR/);
    expect(f.status).toHaveBeenLastCalledWith(expect.objectContaining({ state: "failure" }));
    expect(f.status).not.toHaveBeenCalledWith(expect.objectContaining({ state: "success" }));
  });

  it.each(["main", "v0"])(
    "denies direct %s admission when the branch has multiple open PRs",
    async (baseRef) => {
      const f = fixture();
      f.pr.base.ref = baseRef;
      f.list.mockResolvedValueOnce({ data: [f.pr, { ...f.pr, number: 124 }] });
      await expect(f.start()).rejects.toThrow(/Ambiguous candidate upgrade PR/);
      expect(f.status).toHaveBeenLastCalledWith(
        expect.objectContaining({ sha: head, context: "check-hash", state: "failure" }),
      );
      expect(f.outputs).toEqual({});
    },
  );

  it.each([
    ["pull_request_target", "main"],
    ["pull_request_target", "v0"],
    ["workflow_run", "main"],
    ["workflow_run", "v0"],
  ])(
    "denies %s admission for %s when another PR appears during verification",
    async (event, baseRef) => {
      const f = fixture();
      f.context.eventName = event;
      f.pr.base.ref = baseRef;
      await f.start();
      f.list.mockResolvedValueOnce({ data: [f.pr, { ...f.pr, number: 124 }] });
      await expect(f.finish("success", baseRef)).rejects.toThrow(/Ambiguous candidate upgrade PR/);
      expect(f.status).toHaveBeenLastCalledWith(
        expect.objectContaining({ sha: head, context: "check-hash", state: "failure" }),
      );
      expect(f.status).not.toHaveBeenCalledWith(expect.objectContaining({ state: "success" }));
    },
  );

  it.each([
    { label: "no PR", prs: [] },
    { label: "another PR", prs: [{ number: 124 }] },
  ])("denies direct admission when the branch listing identifies $label", async ({ prs }) => {
    const f = fixture();
    f.list.mockResolvedValueOnce({ data: prs.map((item) => ({ ...f.pr, ...item })) });
    await expect(f.start()).rejects.toThrow(/Ambiguous candidate upgrade PR/);
    expect(f.status).toHaveBeenLastCalledWith(expect.objectContaining({ state: "failure" }));
    expect(f.outputs).toEqual({});
  });

  it.each(["main", "v0"])(
    "invalidates %s admission when initial PR discovery fails",
    async (baseRef) => {
      const f = fixture();
      f.pr.base.ref = baseRef;
      f.list.mockRejectedValueOnce(new Error("PR discovery failed"));
      await expect(f.start()).rejects.toThrow("PR discovery failed");
      expect(f.status).toHaveBeenCalledTimes(2);
      expect(f.status).toHaveBeenLastCalledWith(
        expect.objectContaining({ sha: head, state: "failure" }),
      );
      expect(f.outputs).toEqual({});
    },
  );

  it("invalidates admission when final PR discovery fails", async () => {
    const f = fixture();
    await f.start();
    f.list.mockRejectedValueOnce(new Error("PR discovery failed"));
    await expect(f.finish("success")).rejects.toThrow("PR discovery failed");
    expect(f.status).toHaveBeenLastCalledWith(expect.objectContaining({ state: "failure" }));
    expect(f.status).not.toHaveBeenCalledWith(expect.objectContaining({ state: "success" }));
  });

  it.each(["main", "v0"])(
    "restores the survivor after queued %s discovery fails",
    async (baseRef) => {
      const f = fixture();
      f.pr.base.ref = baseRef;
      const survivor = fixture(124);
      survivor.pr.head.ref = "codex/survivor";
      survivor.pr.base.ref = baseRef === "main" ? "v0" : "main";
      const writes = vi.fn(async (_value: unknown) => ({}));
      f.status.mockImplementation(writes);
      survivor.status.mockImplementation(writes);
      const schedule = admissionScheduler();
      let refresh: Promise<unknown> = Promise.resolve();
      f.list.mockImplementationOnce(async () => {
        f.pr.state = "closed";
        refresh = schedule(survivor, async () => {
          await survivor.start();
          await survivor.finish("success", survivor.pr.base.ref);
        });
        throw new Error("PR discovery failed");
      });
      await expect(schedule(f, () => f.start())).rejects.toThrow(
        "Candidate upgrade PR changed during discovery",
      );
      expect(f.status.mock.calls.map(([value]) => (value as { state: string }).state)).toEqual([
        "pending",
        "failure",
      ]);
      await refresh;
      expect(writes).toHaveBeenLastCalledWith(
        expect.objectContaining({ sha: head, context: "check-hash", state: "success" }),
      );
      expect(f.outputs).toEqual({});
    },
  );

  it("settles failed discovery when current PR identity cannot be read", async () => {
    const f = fixture();
    f.get
      .mockResolvedValueOnce({ data: structuredClone(f.pr) })
      .mockRejectedValueOnce(new Error("current PR unavailable"));
    f.list.mockRejectedValueOnce(new Error("PR discovery failed"));
    await expect(f.start()).rejects.toThrow("current PR unavailable");
    expect(f.status.mock.calls.map(([value]) => (value as { state: string }).state)).toEqual([
      "pending",
      "failure",
    ]);
    expect(f.outputs).toEqual({});
  });

  it("does not release outputs when failed discovery cannot invalidate admission", async () => {
    const f = fixture();
    f.list.mockRejectedValueOnce(new Error("PR discovery failed"));
    f.status.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("status write failed"));
    await expect(f.start()).rejects.toThrow("status write failed");
    expect(f.status).toHaveBeenCalledTimes(2);
    expect(f.status).not.toHaveBeenCalledWith(expect.objectContaining({ state: "success" }));
    expect(f.outputs).toEqual({});
  });

  it.each([
    { label: "no PR", prs: [] },
    { label: "another PR", prs: [{ number: 124 }] },
  ])("denies final admission when the branch listing identifies $label", async ({ prs }) => {
    const f = fixture();
    await f.start();
    f.list.mockResolvedValueOnce({ data: prs.map((item) => ({ ...f.pr, ...item })) });
    await expect(f.finish("success")).rejects.toThrow(/Ambiguous candidate upgrade PR/);
    expect(f.status).toHaveBeenLastCalledWith(expect.objectContaining({ state: "failure" }));
    expect(f.status).not.toHaveBeenCalledWith(expect.objectContaining({ state: "success" }));
  });

  it("does not release direct admission outputs when ambiguous status invalidation fails", async () => {
    const f = fixture();
    f.list.mockResolvedValueOnce({ data: [f.pr, { ...f.pr, number: 124 }] });
    f.status.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("status write failed"));
    await expect(f.start()).rejects.toThrow("status write failed");
    expect(f.outputs).toEqual({});
  });

  it.each(["pull_request_target", "workflow_run"])(
    "refreshes v0 admission for %s",
    async (event) => {
      const f = fixture();
      f.context.eventName = event;
      f.pr.base.ref = "v0";
      await f.start();
      expect(f.outputs).toMatchObject({ base_ref: "v0", head_sha: head });
      expect(f.status).toHaveBeenCalledOnce();
    },
  );

  it("settles retargeted admission without approving the new branch", async () => {
    const f = fixture();
    await f.start();
    f.pr.base.ref = "v0";
    await expect(f.finish("success")).rejects.toThrow("Upgrade admission did not pass");
    expect(f.status.mock.calls.map(([value]) => (value as { state: string }).state)).toEqual([
      "pending",
      "failure",
    ]);
  });

  it.each(["main", "v0"])(
    "rejects a retarget from %s while the final PR listing is pending",
    async (baseRef) => {
      const f = fixture();
      f.pr.base.ref = baseRef;
      await f.start();
      let releaseListing!: (value: { data: unknown[] }) => void;
      f.list.mockReturnValueOnce(
        new Promise((resolve) => {
          releaseListing = resolve;
        }),
      );
      const report = f.finish("success", baseRef);
      f.pr.base.ref = baseRef === "main" ? "v0" : "main";
      releaseListing({ data: [structuredClone(f.pr)] });
      await expect(report).rejects.toThrow("Upgrade admission did not pass");
      expect(f.status.mock.calls.map(([value]) => (value as { state: string }).state)).toEqual([
        "pending",
        "failure",
      ]);
      expect(f.status).not.toHaveBeenCalledWith(expect.objectContaining({ state: "success" }));
    },
  );

  it.each(["main", "v0"])("passes the admitted %s branch to the SDK producer", async (baseRef) => {
    const f = packagingFixture(baseRef);
    await f.run();
    expect(f.packageSdk).toHaveBeenCalledExactlyOnceWith(
      "/fixture-temp/candidate-sdk",
      { prNumber: 123, candidateSha: head, baseSha: base, baseRef },
      expect.any(Function),
    );
    expect(f.request).toHaveBeenCalledExactlyOnceWith(
      "/repos/NVIDIA/NemoClaw/pulls/123",
      "synthetic-read-token",
    );
    expect(f.append.mock.calls).toEqual([
      ["/fixture-output", "required=true\n"],
      ["/fixture-output", "bundle_name=approved-bundle\nartifact_name=sdk.tgz\n"],
    ]);
  });

  it("does not release upload outputs when the package producer rejects admission", async () => {
    const f = packagingFixture();
    f.packageSdk.mockRejectedValueOnce(new Error("revoked admission"));
    await expect(f.run()).rejects.toThrow("revoked admission");
    expect(f.append).not.toHaveBeenCalled();
  });

  it("does not request a candidate upload for a trusted SDK", async () => {
    const f = packagingFixture();
    f.packageSdk.mockResolvedValueOnce({ required: false, bundleName: "", artifactName: "" });
    await f.run();
    expect(f.append).toHaveBeenCalledExactlyOnceWith("/fixture-output", "required=false\n");
  });

  it("does not admit a PR closed during verification", async () => {
    const f = fixture();
    await f.start();
    f.pr.state = "closed";
    await expect(f.finish("success")).rejects.toThrow("Upgrade admission did not pass");
    expect(f.status.mock.calls.map(([value]) => (value as { state: string }).state)).toEqual([
      "pending",
      "failure",
    ]);
  });

  it.each([
    ["main", "identity"],
    ["v0", "identity"],
    ["main", "report"],
    ["v0", "report"],
  ] as const)("restores the survivor after a queued %s %s writer fails", async (baseRef, phase) => {
    const obsolete = fixture();
    obsolete.pr.base.ref = baseRef;
    const survivor = fixture(124);
    survivor.pr.head.ref = "codex/survivor";
    survivor.pr.base.ref = baseRef === "main" ? "v0" : "main";
    const writes = vi.fn(async (_value: unknown) => ({}));
    obsolete.status.mockImplementation(writes);
    survivor.status.mockImplementation(writes);
    const entered = admissionSignal();
    const terminalEntered = admissionSignal();
    const releaseTerminal = admissionSignal();
    obsolete.status.mockImplementationOnce(writes).mockImplementationOnce(async (value) => {
      terminalEntered.resolve();
      await releaseTerminal.promise;
      return writes(value);
    });
    let releaseListing!: (value: { data: unknown[] }) => void;
    const schedule = admissionScheduler();
    const report = schedule(obsolete, async () => {
      await { identity: () => Promise.resolve(), report: () => obsolete.start() }[phase]();
      obsolete.list.mockImplementationOnce(() => {
        entered.resolve();
        return new Promise((resolve) => {
          releaseListing = resolve;
        });
      });
      await {
        identity: () => obsolete.start(),
        report: () => obsolete.finish("success", baseRef),
      }[phase]();
    });
    const rejected = expect(report).rejects.toThrow(/Upgrade admission|Candidate upgrade PR/);
    await entered.promise;
    obsolete.pr.state = "closed";
    const refresh = schedule(survivor, async () => {
      await survivor.start();
      await survivor.finish("success", survivor.pr.base.ref);
    });
    releaseListing({ data: [structuredClone(survivor.pr)] });
    await terminalEntered.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      expect(survivor.outputs).toEqual({});
      expect(survivor.status).not.toHaveBeenCalled();
    } finally {
      releaseTerminal.resolve();
      await rejected;
      await refresh;
    }
    expect(obsolete.status.mock.calls.map(([value]) => (value as { state: string }).state)).toEqual(
      ["pending", "failure"],
    );
    expect(writes).toHaveBeenLastCalledWith(
      expect.objectContaining({ sha: head, context: "check-hash", state: "success" }),
    );
  });

  // source-shape-contract: security -- GitHub must relay every review change to the trusted admission controller so dismissed approvals cannot leave candidate authorization stale.
  it.each([
    ["submitted", "success"],
    ["edited", "success"],
    ["dismissed", "success"],
    ["dismissed", "failure"],
    ["dismissed", "cancelled"],
    ["dismissed", "skipped"],
  ])(
    "refreshes admission through the configured %s review handoff after %s",
    async (action, conclusion) => {
      expect(reviewSignal.on.pull_request_review.types).toContain(action);
      expect(workflow.on.workflow_run).toEqual({
        workflows: [reviewSignal.name],
        types: ["completed"],
      });
      expect(workflow.jobs["candidate-upgrade-admission"]!.concurrency).toMatchObject({
        queue: "max",
        "cancel-in-progress": false,
      });
      const f = fixture();
      f.context.eventName = "workflow_run";
      f.context.payload.workflow_run.name = reviewSignal.name;
      f.context.payload.workflow_run.event = Object.keys(reviewSignal.on)[0]!;
      const condition = String(workflow.jobs["candidate-upgrade-admission"]!.if).slice(3, -2);
      const selected = (repository: string, conclusion: string) =>
        new Function("github", `return (${condition});`)({
          repository: "NVIDIA/NemoClaw",
          event_name: "workflow_run",
          event: {
            workflow_run: {
              ...f.context.payload.workflow_run,
              conclusion,
              head_repository: { full_name: repository },
            },
          },
        });
      expect(selected("NVIDIA/NemoClaw", conclusion)).toBe(true);
      expect(selected("other/NemoClaw", conclusion)).toBe(false);
      await f.start();
      expect(f.status).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sha: head, context: "check-hash", state: "pending" }),
      );
      expect(f.outputs).toEqual({
        pr_number: "123",
        head_sha: head,
        base_sha: base,
        base_ref: "main",
      });
      expect(f.list).toHaveBeenNthCalledWith(1, {
        owner: "NVIDIA",
        repo: "NemoClaw",
        head: "NVIDIA:codex/candidate",
        state: "open",
        per_page: 2,
      });
      expect(f.list).toHaveBeenNthCalledWith(2, {
        owner: "NVIDIA",
        repo: "NemoClaw",
        state: "open",
        sort: "created",
        direction: "asc",
        per_page: 100,
        page: 1,
      });
    },
  );

  it.each(["wrong-event", "wrong-workflow", "fork", "missing-branch"])(
    "rejects a %s review signal",
    async (kind) => {
      const f = fixture();
      f.context.eventName = "workflow_run";
      const signal = f.context.payload.workflow_run;
      const mutate: Record<string, () => unknown> = {
        "wrong-event": () => {
          signal.event = "push";
        },
        "wrong-workflow": () => {
          signal.name = "Other workflow";
        },
        fork: () => {
          signal.head_repository.full_name = "other/NemoClaw";
        },
        "missing-branch": () => {
          signal.head_branch = "";
        },
      };
      mutate[kind]!();
      await expect(f.start()).rejects.toThrow(/Invalid candidate review signal/);
      expect(f.status).not.toHaveBeenCalled();
    },
  );

  it("ignores a review signal after its branch has no open PR", async () => {
    const f = fixture();
    f.context.eventName = "workflow_run";
    f.list.mockResolvedValueOnce({ data: [] });
    await f.start();
    expect(f.status).not.toHaveBeenCalled();
    expect(f.outputs).toEqual({});
  });

  it.each([head, "c".repeat(40)])(
    "invalidates ambiguous review admission at the current branch commit %s",
    async (branchSha) => {
      const f = fixture();
      f.pr.head.sha = branchSha;
      f.context.eventName = "workflow_run";
      f.context.payload.workflow_run.head_sha = branchSha;
      f.list.mockResolvedValueOnce({
        data: [
          { ...f.pr, head: { ...f.pr.head, sha: branchSha } },
          { ...f.pr, number: 124, head: { ...f.pr.head, sha: branchSha } },
        ],
      });
      f.getBranch.mockResolvedValueOnce({ data: { commit: { sha: branchSha } } });
      await expect(f.start()).rejects.toThrow(/Ambiguous/);
      expect(f.getBranch).toHaveBeenCalledExactlyOnceWith({
        owner: "NVIDIA",
        repo: "NemoClaw",
        branch: "codex/candidate",
      });
      expect(f.status).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sha: branchSha, context: "check-hash", state: "failure" }),
      );
      expect(f.outputs).toEqual({});
      expect(f.get).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["closed", "changed commit"] as const)(
    "does not invalidate an ambiguous review snapshot after a PR is %s",
    async (change) => {
      const f = fixture();
      f.context.eventName = "workflow_run";
      f.list.mockResolvedValueOnce({
        data: [structuredClone(f.pr), { ...structuredClone(f.pr), number: 124 }],
      });
      const changes = {
        closed: () => {
          f.pr.state = "closed";
        },
        "changed commit": () => {
          f.pr.head.sha = "c".repeat(40);
        },
      };
      f.getBranch.mockImplementationOnce(async () => {
        changes[change]();
        return { data: { commit: { sha: head } } };
      });
      await expect(f.start()).rejects.toThrow("Ambiguous candidate review signal snapshot changed");
      expect(f.status).not.toHaveBeenCalled();
      expect(f.outputs).toEqual({});
    },
  );

  it("does not invalidate ambiguity when a current PR cannot be read", async () => {
    const f = fixture();
    f.context.eventName = "workflow_run";
    f.list.mockResolvedValueOnce({
      data: [structuredClone(f.pr), { ...structuredClone(f.pr), number: 124 }],
    });
    f.get.mockRejectedValueOnce(new Error("current PR unavailable"));
    await expect(f.start()).rejects.toThrow("current PR unavailable");
    expect(f.status).not.toHaveBeenCalled();
    expect(f.outputs).toEqual({});
  });

  it.each(["", "v0", "z".repeat(40)])(
    "rejects an invalid ambiguous branch commit %s without status or admission outputs",
    async (branchSha) => {
      const f = fixture();
      f.context.eventName = "workflow_run";
      f.list.mockResolvedValueOnce({ data: [f.pr, { ...f.pr, number: 124 }] });
      f.getBranch.mockResolvedValueOnce({ data: { commit: { sha: branchSha } } });
      await expect(f.start()).rejects.toThrow(/Invalid review branch commit/);
      expect(f.status).not.toHaveBeenCalled();
      expect(f.outputs).toEqual({});
    },
  );

  it("does not admit an ambiguous review when the current branch cannot be read", async () => {
    const f = fixture();
    f.context.eventName = "workflow_run";
    f.list.mockResolvedValueOnce({ data: [f.pr, { ...f.pr, number: 124 }] });
    f.getBranch.mockRejectedValueOnce(new Error("branch read failed"));
    await expect(f.start()).rejects.toThrow("branch read failed");
    expect(f.status).not.toHaveBeenCalled();
    expect(f.outputs).toEqual({});
  });

  it("does not release admission outputs when ambiguous status invalidation fails", async () => {
    const f = fixture();
    f.context.eventName = "workflow_run";
    f.list.mockResolvedValueOnce({ data: [f.pr, { ...f.pr, number: 124 }] });
    f.status.mockRejectedValueOnce(new Error("status write failed"));
    await expect(f.start()).rejects.toThrow("status write failed");
    expect(f.outputs).toEqual({});
    expect(f.get).toHaveBeenCalledTimes(2);
  });

  it("does not fail a successor commit using an older ambiguous PR listing", async () => {
    const f = fixture();
    f.context.eventName = "workflow_run";
    f.list.mockResolvedValueOnce({
      data: [structuredClone(f.pr), { ...structuredClone(f.pr), number: 124 }],
    });
    f.getBranch.mockImplementationOnce(async () => {
      f.pr.head.sha = "c".repeat(40);
      return { data: { commit: { sha: f.pr.head.sha } } };
    });
    await expect(f.start()).rejects.toThrow(/Ambiguous/);
    expect(f.status).not.toHaveBeenCalled();
    expect(f.outputs).toEqual({});
  });

  it("does not write a status when ambiguous PRs disagree on their commit", async () => {
    const f = fixture();
    f.context.eventName = "workflow_run";
    f.list.mockResolvedValueOnce({
      data: [f.pr, { ...f.pr, number: 124, head: { ...f.pr.head, sha: "c".repeat(40) } }],
    });
    await expect(f.start()).rejects.toThrow(/Ambiguous/);
    expect(f.status).not.toHaveBeenCalled();
    expect(f.outputs).toEqual({});
  });

  it.each([
    "duplicate number",
    "invalid number",
    "closed",
    "wrong branch",
    "fork",
    "missing commit",
  ])("rejects an ambiguous review snapshot with %s before writing a status", async (kind) => {
    const f = fixture();
    f.context.eventName = "workflow_run";
    const variants: Record<string, Partial<typeof f.pr>> = {
      "duplicate number": { number: f.pr.number },
      "invalid number": { number: 0 },
      closed: { state: "closed" },
      "wrong branch": { head: { ...f.pr.head, ref: "other-branch" } },
      fork: { head: { ...f.pr.head, repo: { full_name: "other/NemoClaw" } } },
      "missing commit": { head: { ...f.pr.head, sha: "" } },
    };
    const other = { ...structuredClone(f.pr), number: 124, ...variants[kind] };
    f.list.mockResolvedValueOnce({ data: [structuredClone(f.pr), other] });
    await expect(f.start()).rejects.toThrow(/Ambiguous/);
    expect(f.getBranch).not.toHaveBeenCalled();
    expect(f.status).not.toHaveBeenCalled();
    expect(f.outputs).toEqual({});
  });

  it("rejects a branch mismatch after resolving the review signal", async () => {
    const f = fixture();
    f.context.eventName = "workflow_run";
    f.pr.head.ref = "other-branch";
    await expect(f.start()).rejects.toThrow(/branch changed/);
    expect(f.status).not.toHaveBeenCalled();
  });

  it.each(["pull_request", "push", "workflow_dispatch", "issue_comment", "pull_request_review"])(
    "rejects untrusted or unrelated event %s",
    async (event) => {
      const f = fixture();
      f.context.eventName = event;
      await expect(f.start()).rejects.toThrow(/Unexpected upgrade event/);
      expect(f.status).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "fork",
      (f: ReturnType<typeof fixture>) => {
        f.pr.head.repo.full_name = "other/NemoClaw";
      },
    ],
    [
      "base",
      (f: ReturnType<typeof fixture>) => {
        f.pr.base.ref = "release";
      },
    ],
    [
      "commit",
      (f: ReturnType<typeof fixture>) => {
        f.pr.head.sha = "main";
      },
    ],
    [
      "number",
      (f: ReturnType<typeof fixture>) => {
        f.context.payload.pull_request.number = 0;
      },
    ],
  ] as const)("rejects invalid %s before writing status", async (_label, mutate) => {
    const f = fixture();
    mutate(f);
    await expect(f.start()).rejects.toThrow();
    expect(f.status).not.toHaveBeenCalled();
  });

  it.each(["failure", "cancelled", "skipped", ""])(
    "does not turn %s into admission",
    async (outcome) => {
      const f = fixture();
      await expect(f.finish(outcome)).rejects.toThrow("Upgrade admission did not pass");
      expect(f.status).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          sha: head,
          context: "check-hash",
          state: "failure",
        }),
      );
    },
  );

  it.each(["head", "base"] as const)("denies stale success when the %s changes", async (key) => {
    const f = fixture();
    await f.start();
    f.pr[key].sha = "c".repeat(40);
    await expect(f.finish("success")).rejects.toThrow("Upgrade admission did not pass");
    expect(f.status.mock.calls.map(([value]) => (value as { state: string }).state)).toEqual([
      "pending",
      "failure",
    ]);
    expect(f.status).not.toHaveBeenCalledWith(expect.objectContaining({ sha: "c".repeat(40) }));
  });

  it.each(["main", "v0"])("reports success only for the unique current %s PR", async (baseRef) => {
    const f = fixture();
    f.pr.base.ref = baseRef;
    await f.start();
    await f.finish("success", baseRef);
    expect(f.status.mock.calls.map(([value]) => value)).toEqual([
      expect.objectContaining({ sha: head, context: "check-hash", state: "pending" }),
      expect.objectContaining({ sha: head, context: "check-hash", state: "success" }),
    ]);
  });
});

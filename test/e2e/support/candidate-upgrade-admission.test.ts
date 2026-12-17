// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";
import { readCandidateUpgrade } from "../../../tools/e2e/candidate-upgrade-admission.mts";

const identity = { prNumber: 123, candidateSha: "a".repeat(40), baseSha: "b".repeat(40) };
const sourcePath = "ci/candidate.json";
function fixture() {
  const repository = { full_name: "NVIDIA/NemoClaw" };
  const pr = {
    number: identity.prNumber,
    state: "open",
    user: { login: "author" },
    head: { sha: identity.candidateSha, repo: { ...repository } },
    base: { sha: identity.baseSha, ref: "main", repo: { ...repository } },
  };
  const source = '{"version":"9.8.7"}';
  const blob = {
    type: "file",
    path: sourcePath,
    encoding: "base64",
    size: Buffer.byteLength(source),
    content: Buffer.from(source).toString("base64"),
  };
  const routes = new Map<string, unknown>([
    ["/repos/NVIDIA/NemoClaw/pulls/123", pr],
    [`/repos/NVIDIA/NemoClaw/contents/${sourcePath}?ref=${identity.candidateSha}`, blob],
  ]);
  const request = vi.fn(async (path: string): Promise<unknown> => routes.get(path));
  return { pr, source, blob, request, routes };
}

function mergeFixture() {
  const f = fixture();
  const mergeSha = "c".repeat(40);
  const pr = Object.assign(f.pr, { merge_commit_sha: mergeSha });
  const commit = {
    sha: mergeSha,
    parents: [{ sha: identity.baseSha }, { sha: identity.candidateSha }],
  };
  f.routes.set(`/repos/NVIDIA/NemoClaw/git/commits/${mergeSha}`, commit);
  const mergeSource = '{"version":"9.8.7","merged":true}';
  f.routes.set(`/repos/NVIDIA/NemoClaw/contents/${sourcePath}?ref=${mergeSha}`, {
    ...f.blob,
    size: Buffer.byteLength(mergeSource),
    content: Buffer.from(mergeSource).toString("base64"),
  });
  return { ...f, pr, commit, mergeSha, mergeSource };
}

describe("candidate upgrade admission", () => {
  it.each(["main", "v0"])("admits a PR on its captured %s branch", async (baseRef) => {
    const f = fixture();
    f.pr.base.ref = baseRef;
    await expect(
      readCandidateUpgrade({ ...identity, baseRef }, [sourcePath], f.request),
    ).resolves.toMatchObject({ sources: { [sourcePath]: f.source } });
  });

  it.each(["main", "v0"])(
    "rejects a PR retargeted from the captured %s branch",
    async (baseRef) => {
      const f = fixture();
      f.pr.base.ref = baseRef === "main" ? "v0" : "main";
      await expect(
        readCandidateUpgrade({ ...identity, baseRef }, [sourcePath], f.request),
      ).rejects.toThrow("no longer matches");
    },
  );

  it("admits the captured v0 candidate without a review", async () => {
    const f = fixture();
    f.pr.base.ref = "v0";
    await expect(readCandidateUpgrade(identity, [sourcePath], f.request)).resolves.toMatchObject({
      sources: { [sourcePath]: f.source },
    });
  });

  it("rejects retargeting between trusted branches during source acquisition", async () => {
    const f = fixture();
    f.request.mockResolvedValueOnce(structuredClone(f.pr));
    f.pr.base.ref = "v0";
    await expect(readCandidateUpgrade(identity, [sourcePath], f.request)).rejects.toThrow(
      "base branch changed",
    );
  });

  it("reads candidate data without review or collaborator permission requests", async () => {
    const f = fixture();
    await expect(readCandidateUpgrade(identity, [sourcePath], f.request)).resolves.toEqual({
      sources: { [sourcePath]: f.source },
    });
    expect(f.request.mock.calls.map(([path]) => path)).toEqual([
      "/repos/NVIDIA/NemoClaw/pulls/123",
      `/repos/NVIDIA/NemoClaw/contents/${sourcePath}?ref=${identity.candidateSha}`,
      "/repos/NVIDIA/NemoClaw/pulls/123",
    ]);
  });

  it("accepts a bot-authored upstream PR without an approving review", async () => {
    const f = fixture();
    f.pr.user.login = "nvidia-nemopatch-writer[bot]";
    await expect(readCandidateUpgrade(identity, [sourcePath], f.request)).resolves.toEqual({
      sources: { [sourcePath]: f.source },
    });
  });

  it("rejects a malformed PR author login before reading source data", async () => {
    const f = fixture();
    f.pr.user.login = "nvidia-nemopatch-writer[bot]suffix";
    await expect(readCandidateUpgrade(identity, [sourcePath], f.request)).rejects.toThrow(
      /open upstream PR/,
    );
    expect(f.request.mock.calls.some(([path]) => path.includes("/contents/"))).toBe(false);
  });

  it.each([{ prNumber: 0 }, { candidateSha: "main" }, { baseSha: "main" }])(
    "rejects invalid identity %j before any request",
    async (change) => {
      const f = fixture();
      await expect(
        readCandidateUpgrade({ ...identity, ...change }, [sourcePath], f.request),
      ).rejects.toThrow(/immutable/);
      expect(f.request).not.toHaveBeenCalled();
    },
  );

  it.each(["closed", "fork", "base", "head"])(
    "rejects a PR with changed %s identity",
    async (kind) => {
      const f = fixture();
      const mutations: Record<string, () => void> = {
        closed: () => {
          f.pr.state = "closed";
        },
        fork: () => {
          f.pr.head.repo.full_name = "other/NemoClaw";
        },
        base: () => {
          f.pr.base.ref = "release";
        },
        head: () => {
          f.pr.head.sha = "c".repeat(40);
        },
      };
      mutations[kind]!();
      await expect(readCandidateUpgrade(identity, [sourcePath], f.request)).rejects.toThrow(
        /open upstream PR/,
      );
    },
  );

  it.each(["head", "base", "author", "closed"])(
    "rejects %s changes during source acquisition",
    async (kind) => {
      const f = fixture();
      const mutations: Record<string, () => void> = {
        head: () => {
          f.pr.head.sha = "c".repeat(40);
        },
        base: () => {
          f.pr.base.sha = "c".repeat(40);
        },
        author: () => {
          f.pr.user.login = "other";
        },
        closed: () => {
          f.pr.state = "closed";
        },
      };
      f.request.mockImplementationOnce(async () => {
        const snapshot = structuredClone(f.pr);
        mutations[kind]!();
        return snapshot;
      });
      await expect(readCandidateUpgrade(identity, [sourcePath], f.request)).rejects.toThrow();
    },
  );

  it.each([
    { type: "symlink" },
    { size: 2_000_000 },
    { size: 0 },
    { path: "other" },
    { target: "other" },
    { content: "AA==", size: 1 },
    { content: "/w==", size: 1 },
  ])("rejects unsafe candidate file %j", async (change) => {
    const f = fixture();
    Object.assign(f.blob, change);
    await expect(readCandidateUpgrade(identity, [sourcePath], f.request)).rejects.toThrow(
      /Invalid candidate/,
    );
  });

  it("propagates a PR API failure before reading sources", async () => {
    const f = fixture();
    f.request.mockRejectedValueOnce(new Error("API denied"));
    await expect(readCandidateUpgrade(identity, [sourcePath], f.request)).rejects.toThrow(
      "API denied",
    );
  });

  it("reads the GitHub merge sources when both parents match the captured commits", async () => {
    const f = mergeFixture();
    await expect(
      readCandidateUpgrade(identity, [sourcePath], f.request, f.mergeSha),
    ).resolves.toMatchObject({ sources: { [sourcePath]: f.mergeSource } });
  });

  it.each(["unrelated", "wrong-base", "wrong-head", "extra-parent", "wrong-sha", "mutable-ref"])(
    "rejects the %s merge before reading its sources",
    async (kind) => {
      const f = mergeFixture();
      const mutations = {
        unrelated: () => {
          f.pr.merge_commit_sha = "d".repeat(40);
        },
        "wrong-base": () => {
          f.commit.parents[0]!.sha = "d".repeat(40);
        },
        "wrong-head": () => {
          f.commit.parents[1]!.sha = "d".repeat(40);
        },
        "extra-parent": () => {
          f.commit.parents.push({ sha: "d".repeat(40) });
        },
        "wrong-sha": () => {
          f.commit.sha = "d".repeat(40);
        },
        "mutable-ref": () => {
          f.mergeSha = "main";
        },
      };
      mutations[kind as keyof typeof mutations]();
      await expect(
        readCandidateUpgrade(identity, [sourcePath], f.request, f.mergeSha),
      ).rejects.toThrow(/merge/);
      expect(f.request.mock.calls.some(([path]) => path.includes("/contents/"))).toBe(false);
    },
  );

  it("rejects a replaced merge during source acquisition", async () => {
    const f = mergeFixture();
    f.request.mockImplementationOnce(async () => {
      const snapshot = structuredClone(f.pr);
      f.pr.merge_commit_sha = "d".repeat(40);
      return snapshot;
    });
    await expect(
      readCandidateUpgrade(identity, [sourcePath], f.request, f.mergeSha),
    ).rejects.toThrow(/merge/);
  });
});

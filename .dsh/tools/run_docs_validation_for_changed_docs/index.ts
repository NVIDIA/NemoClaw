/**
 * Detect changed docs and run guarded documentation validation.
 */
export default async function run_docs_validation_for_changed_docs(input: {
  workdir: string;
  baseRef?: string;
  runDocs?: boolean;
  dryRun?: boolean;
}): Promise<{
  ok: boolean;
  dryRun: boolean;
  baseRef: string;
  changed: string[];
  docsChanged: string[];
  planned: string[];
  steps: {
    name: string;
    code: Integer;
    stdoutTail: string;
    stderrTail: string;
    truncated: boolean;
  }[];
  clean: boolean | null;
}> {
  const baseRef = input.baseRef ?? "origin/main",
    dryRun = input.dryRun ?? true;
  if (baseRef.startsWith("-") || !/^[A-Za-z0-9_./-]{1,200}$/.test(baseRef))
    throw new Error("baseRef is invalid");
  const inferred = await tools.infer_validation_for_changed_files({
    workdir: input.workdir,
    baseRef,
  });
  const changed = inferred.files,
    docsChanged = changed.filter(
      (f) => /^(docs|fern)\//.test(f) || ["docs/index.yml", "fern/fern.config.json"].includes(f),
    );
  const planned = [];
  if (docsChanged.some((f) => f.endsWith(".mdx") || f === "docs/index.yml"))
    planned.push("npm run docs:sync-agent-variants");
  if (input.runDocs !== false && docsChanged.length) planned.push("npm run docs");
  const validation = planned.length
    ? await tools.run_nemoclaw_focused_repair_validation({
        workdir: input.workdir,
        baseRef,
        files: [],
        testFiles: [],
        projects: [],
        typecheckCli: false,
        typecheckPlugin: false,
        repoChecks: false,
        diffCheck: false,
        nulCheck: false,
        docs: planned.includes("npm run docs"),
        syncDocs: planned.includes("npm run docs:sync-agent-variants"),
        timeoutMs: 300000,
        dryRun,
      })
    : null;
  const steps = (validation?.steps ?? []).map((step) => ({
    name: step.command,
    code: step.code,
    stdoutTail: step.stdoutTail,
    stderrTail: step.stderrTail,
    truncated: step.truncated,
  }));
  const identity = await tools.read_git_checkout({
    workdir: input.workdir,
    includeRoot: false,
    includeBranch: false,
    includeStatus: true,
  });
  return {
    ok: validation?.ok !== false && steps.every((x) => x.code === 0),
    dryRun,
    baseRef,
    changed,
    docsChanged,
    planned,
    steps,
    clean: identity.clean,
  };
}

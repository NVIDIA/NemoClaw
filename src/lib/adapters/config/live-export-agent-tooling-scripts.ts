// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type {
  ObservedExportAgentTooling,
  ObservedSkillEntry,
} from "../../domain/config/export-tooling-evidence";

/** Bound untrusted stdout collected from inside a sandbox. */
export const AGENT_TOOLING_OUTPUT_MAX_BYTES = 262_144;

export function emptyObservedAgentTooling(): ObservedExportAgentTooling {
  return {
    skills: {
      enabledSkills: [],
      configuredFolders: [],
      unresolvedDirectories: [],
      disabledSkills: [],
    },
  };
}

const NODE_IO_HELPERS = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const MAX_READ = 65536;",
  "function readNoFollow(filePath) {",
  "  let fd;",
  "  try { fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); }",
  "  catch { return null; }",
  "  try {",
  "    const st = fs.fstatSync(fd);",
  "    if (!st.isFile() || st.size > MAX_READ) return null;",
  "    const buf = Buffer.alloc(st.size);",
  "    const n = fs.readSync(fd, buf, 0, st.size, 0);",
  "    return buf.subarray(0, n).toString('utf8');",
  "  } catch { return null; } finally { try { fs.closeSync(fd); } catch {} }",
  "}",
  "function stripJsonComments(raw) {",
  "  let out = ''; let inStr = false; let esc = false;",
  "  for (let i = 0; i < raw.length; i++) {",
  "    const ch = raw[i]; const next = raw[i + 1];",
  "    if (inStr) { out += ch; if (esc) esc = false; else if (ch === '\\\\') esc = true; else if (ch === '\"') inStr = false; continue; }",
  "    if (ch === '\"') { inStr = true; out += ch; continue; }",
  "    if (ch === '/' && next === '/') { while (i < raw.length && raw[i] !== '\\n') i++; out += '\\n'; continue; }",
  "    if (ch === '/' && next === '*') { i += 2; while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++; i++; continue; }",
  "    out += ch;",
  "  }",
  "  return out.replace(/,\\s*([}\\]])/g, '$1');",
  "}",
  "function parseJsonFile(filePath, json5 = false) {",
  "  const raw = readNoFollow(filePath); if (raw === null) return null;",
  "  try { return JSON.parse(json5 ? stripJsonComments(raw) : raw); } catch { return null; }",
  "}",
  "function listSkillFiles(dirPath) {",
  "  const files = [];",
  "  function walk(cur, rel) {",
  "    let entries; try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }",
  "    for (const ent of entries) {",
  "      if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue;",
  "      const full = path.posix.join(cur, ent.name);",
  "      const relPath = rel ? `${rel}/${ent.name}` : ent.name;",
  "      if (ent.isDirectory()) walk(full, relPath);",
  "      else if (ent.isFile()) files.push(relPath);",
  "    }",
  "  }",
  "  walk(dirPath, '');",
  "  return files.sort();",
  "}",
  "function frontmatterName(md, fallback) {",
  "  const m = md.match(/^---\\r?\\n([\\s\\S]*?)\\r?\\n---/);",
  "  if (!m) return fallback;",
  "  const nm = m[1].match(/^name\\s*:\\s*['\"]?([^'\"\\r\\n]+?)['\"]?\\s*$/m);",
  "  return nm && nm[1] ? nm[1].trim() : fallback;",
  "}",
];

const NODE_OPENCLAW_COLLECTOR = [
  "const cfgDir = path.posix.join(ROOT, '.openclaw');",
  "const cfgPath = path.posix.join(cfgDir, 'openclaw.json');",
  "let cfg = {};",
  "let cfgExists = false;",
  "try { fs.lstatSync(cfgPath); cfgExists = true; } catch (err) { if (!err || err.code !== 'ENOENT') process.exit(2); }",
  "if (cfgExists) {",
  "  const parsedCfg = parseJsonFile(cfgPath, true);",
  "  if (!parsedCfg || typeof parsedCfg !== 'object' || Array.isArray(parsedCfg)) process.exit(2);",
  "  cfg = parsedCfg;",
  "}",
  "const disabledSkillNames = new Set(); const disabledSkills = [];",
  "if (cfg.skills && cfg.skills.entries && typeof cfg.skills.entries === 'object') {",
  "  for (const [k, v] of Object.entries(cfg.skills.entries)) { if (v && typeof v === 'object' && v.enabled === false) { disabledSkillNames.add(k); disabledSkills.push({ field: `skills.entries.${k}`, name: k }); } }",
  "}",
  "let bundled; let unsupportedBundledReason;",
  "if (cfg.skills && Object.hasOwn(cfg.skills, 'allowBundled')) {",
  "  const ab = cfg.skills.allowBundled;",
  "  if (ab === false) bundled = { enabled: false };",
  "  else if (Array.isArray(ab) && ab.every((s) => typeof s === 'string')) bundled = { include: ab };",
  "  else if (ab !== true && ab !== undefined) unsupportedBundledReason = 'OpenClaw skills.allowBundled shape is not representable in v1';",
  "}",
  "const configuredFolders = []; const unresolvedDirectories = [];",
  "const extraDirs = Array.isArray(cfg.skills?.load?.extraDirs) ? cfg.skills.load.extraDirs.filter((d) => typeof d === 'string') : [];",
  "for (const d of extraDirs) {",
  "  if (!d.startsWith('/') || d.includes('${') || d.startsWith('~')) { unresolvedDirectories.push({ field: 'skills.load.extraDirs', path: d, reason: 'Fabric requires an absolute sandbox path without ~ or variable expansion' }); continue; }",
  "  configuredFolders.push(d);",
  "}",
  "const roots = [path.posix.join(cfgDir, 'workspace', 'skills'), path.posix.join(cfgDir, 'skills'), ...configuredFolders];",
  "const enabledSkills = []; const seenPaths = new Set();",
  "for (const rootDir of roots) {",
  "  let ents; try { ents = fs.readdirSync(rootDir); } catch { continue; }",
  "  for (const entryName of ents.sort()) {",
  "    if (entryName.startsWith('.')) continue;",
  "    const skillDir = path.posix.join(rootDir, entryName);",
  "    if (seenPaths.has(skillDir)) continue;",
  "    let st; try { st = fs.lstatSync(skillDir); } catch { continue; }",
  "    if (!st.isDirectory() || st.isSymbolicLink()) continue;",
  "    const md = readNoFollow(path.posix.join(skillDir, 'SKILL.md')); if (md === null) continue;",
  "    const skillName = frontmatterName(md, entryName);",
  "    if (disabledSkillNames.has(skillName)) continue;",
  "    seenPaths.add(skillDir);",
  "    enabledSkills.push({ name: skillName, path: skillDir, files: listSkillFiles(skillDir) });",
  "  }",
  "}",
  "process.stdout.write(JSON.stringify({ skills: { enabledSkills, configuredFolders, unresolvedDirectories, disabledSkills, ...(bundled ? { bundled } : {}), ...(unsupportedBundledReason ? { unsupportedBundledReason } : {}) } }));",
];

function buildOpenClawInspectNodeScript(sandboxRoot = "/sandbox"): string {
  return [
    `const ROOT = ${JSON.stringify(sandboxRoot)};`,
    ...NODE_IO_HELPERS,
    ...NODE_OPENCLAW_COLLECTOR,
  ].join("\n");
}

const PYTHON_IO_HELPERS = [
  "import json, os, re, stat, sys",
  "from pathlib import Path",
  "MAX_READ = 65536",
  "O_NOFOLLOW = getattr(os, 'O_NOFOLLOW', 0)",
  "def read_no_follow(p):",
  "    try: fd = os.open(str(p), os.O_RDONLY | O_NOFOLLOW)",
  "    except OSError: return None",
  "    try:",
  "        st = os.fstat(fd)",
  "        if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_READ: return None",
  "        return os.read(fd, st.st_size).decode('utf-8', 'replace')",
  "    except OSError: return None",
  "    finally:",
  "        try: os.close(fd)",
  "        except OSError: pass",
  "def frontmatter_name(md, fallback):",
  "    lines = md.splitlines()",
  "    if not lines or lines[0].strip() != '---': return fallback",
  "    end = next((i for i in range(1, len(lines)) if lines[i].strip() == '---'), -1)",
  "    if end < 0: return fallback",
  "    for line in lines[1:end]:",
  "        m = re.match(r'^name\\s*:\\s*[\\x27\"]?([A-Za-z0-9._-]+)[\\x27\"]?\\s*$', line.strip())",
  "        if m: return m.group(1)",
  "    return fallback",
  "def list_skill_files(d):",
  "    out = []",
  "    def walk(cur, rel):",
  "        try: names = sorted(os.listdir(cur))",
  "        except OSError: return",
  "        for n in names:",
  "            if n.startswith('.'): continue",
  "            full = os.path.join(cur, n)",
  "            try: st = os.lstat(full)",
  "            except OSError: continue",
  "            if stat.S_ISLNK(st.st_mode): continue",
  "            rp = f'{rel}/{n}' if rel else n",
  "            if stat.S_ISDIR(st.st_mode): walk(full, rp)",
  "            elif stat.S_ISREG(st.st_mode): out.append(rp)",
  "    walk(str(d), '')",
  "    return sorted(out)",
];

function buildPythonHelpers(sandboxRoot: string): string[] {
  return [...PYTHON_IO_HELPERS, `ROOT = Path(${JSON.stringify(sandboxRoot)})`];
}

const PYTHON_HERMES_SKILLS_SECTION = [
  "try: import yaml",
  "except Exception: yaml = None",
  "hdir = ROOT / '.hermes'",
  "cfg = {}",
  "cfg_path = hdir / 'config.yaml'",
  "cfg_exists = False",
  "try:",
  "    os.lstat(cfg_path)",
  "    cfg_exists = True",
  "except FileNotFoundError:",
  "    cfg_exists = False",
  "except OSError:",
  "    sys.exit(2)",
  "if cfg_exists:",
  "    if yaml is None: sys.exit(2)",
  "    raw_cfg = read_no_follow(cfg_path)",
  "    if raw_cfg is None: sys.exit(2)",
  "    try: loaded = yaml.safe_load(raw_cfg)",
  "    except Exception: sys.exit(2)",
  "    if loaded is None: cfg = {}",
  "    elif isinstance(loaded, dict): cfg = loaded",
  "    else: sys.exit(2)",
  "bundled_paths = set()",
  "BMAN_LINE_RE = re.compile(r'^[A-Za-z0-9._/-]+(?::[A-Za-z0-9._-]*)?$', re.A)",
  "bman_path = hdir / 'skills' / '.bundled_manifest'",
  "bman_exists = False",
  "try:",
  "    os.lstat(bman_path)",
  "    bman_exists = True",
  "except FileNotFoundError:",
  "    bman_exists = False",
  "except OSError:",
  "    sys.exit(2)",
  "if bman_exists:",
  "    bman_raw = read_no_follow(bman_path)",
  "    if bman_raw is None: sys.exit(2)",
  "    bman_stripped = bman_raw.strip()",
  "    if bman_stripped.startswith('{') or bman_stripped.startswith('['):",
  "        try: bm = json.loads(bman_stripped)",
  "        except Exception: sys.exit(2)",
  "        if not isinstance(bm, dict): sys.exit(2)",
  "        bundled_paths = {k.split('/')[0] for k in bm.keys() if isinstance(k, str)}",
  "    elif bman_stripped:",
  "        for raw_line in bman_raw.splitlines():",
  "            line = raw_line.strip()",
  "            if not line: continue",
  "            if not BMAN_LINE_RE.fullmatch(line): sys.exit(2)",
  "            bname = line.split(':', 1)[0].strip()",
  "            if not bname: sys.exit(2)",
  "            bundled_paths.add(bname.split('/')[0])",
  "skills_cfg = cfg.get('skills') if isinstance(cfg.get('skills'), dict) else {}",
  "disabled_list = [s for s in (skills_cfg.get('disabled') or []) if isinstance(s, str)] if isinstance(skills_cfg.get('disabled'), list) else []",
  "disabled_set = set(disabled_list)",
  "disabled_skills = [{'field': 'skills.disabled', 'name': s} for s in sorted(disabled_set) if s not in bundled_paths]",
  "bundled = None; unsupported_bundled = None",
  "bundled_excluded = sorted([s for s in disabled_set if s in bundled_paths])",
  "if 'hermes-agent' in disabled_set: unsupported_bundled = 'Hermes requires bundled skill hermes-agent and rejects excluding it'",
  "elif bundled_excluded: bundled = {'exclude': bundled_excluded}",
  "ext_dirs = [d for d in (skills_cfg.get('external_dirs') or []) if isinstance(d, str)] if isinstance(skills_cfg.get('external_dirs'), list) else []",
  "configured_folders = []; unresolved = []",
  "for d in ext_dirs:",
  "    if not d.startswith('/') or '${' in d or d.startswith('~'): unresolved.append({'field': 'skills.external_dirs', 'path': d, 'reason': 'Fabric requires an absolute sandbox path without ~ or variable expansion'}); continue",
  "    configured_folders.append(d)",
  "enabled_skills = []; seen = set()",
  "for rdir, is_home in [(hdir / 'skills', True)] + [(Path(d), False) for d in configured_folders]:",
  "    try: names = sorted(os.listdir(rdir))",
  "    except OSError: continue",
  "    for n in names:",
  "        if n.startswith('.'): continue",
  "        if is_home and n in bundled_paths: continue",
  "        sd = rdir / n; sds = str(sd)",
  "        if sds in seen: continue",
  "        try: st = os.lstat(sd)",
  "        except OSError: continue",
  "        if not stat.S_ISDIR(st.st_mode) or stat.S_ISLNK(st.st_mode): continue",
  "        md = read_no_follow(sd / 'SKILL.md')",
  "        if md is None: continue",
  "        sname = frontmatter_name(md, n)",
  "        if sname in disabled_set: continue",
  "        seen.add(sds); enabled_skills.append({'name': sname, 'path': sds, 'files': list_skill_files(sd)})",
  "out = {'skills': {'enabledSkills': enabled_skills, 'configuredFolders': configured_folders, 'unresolvedDirectories': unresolved, 'disabledSkills': disabled_skills}}",
  "if bundled: out['skills']['bundled'] = bundled",
  "if unsupported_bundled: out['skills']['unsupportedBundledReason'] = unsupported_bundled",
  "sys.stdout.write(json.dumps(out))",
];

function buildHermesInspectPythonScript(sandboxRoot = "/sandbox"): string {
  return [...buildPythonHelpers(sandboxRoot), ...PYTHON_HERMES_SKILLS_SECTION].join("\n");
}

function buildDeepAgentsInspectPythonScript(sandboxRoot = "/sandbox"): string {
  return [
    ...buildPythonHelpers(sandboxRoot),
    "enabled_skills = []; seen = set()",
    "for rdir in [ROOT / '.deepagents' / 'agent' / 'skills', ROOT / '.agents' / 'skills']:",
    "    try: names = sorted(os.listdir(rdir))",
    "    except OSError: continue",
    "    for n in names:",
    "        if n.startswith('.'): continue",
    "        sd = rdir / n; sds = str(sd)",
    "        if sds in seen: continue",
    "        try: st = os.lstat(sd)",
    "        except OSError: continue",
    "        if not stat.S_ISDIR(st.st_mode) or stat.S_ISLNK(st.st_mode): continue",
    "        md = read_no_follow(sd / 'SKILL.md')",
    "        if md is None: continue",
    "        seen.add(sds); enabled_skills.append({'name': frontmatter_name(md, n), 'path': sds, 'files': list_skill_files(sd)})",
    "out = {'skills': {'enabledSkills': enabled_skills, 'configuredFolders': [], 'unresolvedDirectories': [], 'disabledSkills': []}}",
    "sys.stdout.write(json.dumps(out))",
  ].join("\n");
}

export function buildAgentToolingInspectCommand(
  agent: "openclaw" | "hermes" | "langchain-deepagents-code",
  sandboxRoot = "/sandbox",
): readonly string[] {
  if (agent === "openclaw") {
    return ["node", "-e", buildOpenClawInspectNodeScript(sandboxRoot)];
  }
  if (agent === "hermes") {
    return [
      "sh",
      "-c",
      'if [ -x /opt/hermes/.venv/bin/python ]; then exec /opt/hermes/.venv/bin/python -I -c "$1"; fi; exec python3 -I -c "$1"',
      "sh",
      buildHermesInspectPythonScript(sandboxRoot),
    ];
  }
  return [
    "sh",
    "-c",
    'if [ -x /opt/venv/bin/python3 ]; then exec /opt/venv/bin/python3 -I -c "$1"; fi; exec python3 -I -c "$1"',
    "sh",
    buildDeepAgentsInspectPythonScript(sandboxRoot),
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function parseObservedSkill(raw: unknown): ObservedSkillEntry | null {
  if (!isRecord(raw) || typeof raw.name !== "string" || typeof raw.path !== "string") return null;
  return { name: raw.name, path: raw.path, files: stringList(raw.files) };
}

function parseUnresolvedDirs(
  raw: unknown,
): ReadonlyArray<{ field: string; path: string; reason: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ field: string; path: string; reason: string }> = [];
  for (const item of raw) {
    if (
      isRecord(item) &&
      typeof item.field === "string" &&
      typeof item.path === "string" &&
      typeof item.reason === "string"
    ) {
      out.push({ field: item.field, path: item.path, reason: item.reason });
    }
  }
  return out;
}

function parseDisabledSkillItems(raw: unknown): ReadonlyArray<{ field: string; name: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ field: string; name: string }> = [];
  for (const item of raw) {
    if (isRecord(item) && typeof item.field === "string" && typeof item.name === "string") {
      out.push({ field: item.field, name: item.name });
    }
  }
  return out;
}

function parseBundledSelection(
  raw: unknown,
): ObservedExportAgentTooling["skills"]["bundled"] | undefined {
  if (!isRecord(raw)) return undefined;
  const out: { enabled?: boolean; include?: string[]; exclude?: string[] } = {};
  if (typeof raw.enabled === "boolean") out.enabled = raw.enabled;
  if (Array.isArray(raw.include)) out.include = stringList(raw.include);
  if (Array.isArray(raw.exclude)) out.exclude = stringList(raw.exclude);
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseSkillsSection(
  rawSkills: Record<string, unknown>,
): ObservedExportAgentTooling["skills"] {
  const enabledSkills: ObservedSkillEntry[] = [];
  for (const item of Array.isArray(rawSkills.enabledSkills) ? rawSkills.enabledSkills : []) {
    const parsed = parseObservedSkill(item);
    if (parsed) enabledSkills.push(parsed);
  }
  const bundled = parseBundledSelection(rawSkills.bundled);
  return {
    enabledSkills,
    configuredFolders: stringList(rawSkills.configuredFolders),
    unresolvedDirectories: parseUnresolvedDirs(rawSkills.unresolvedDirectories),
    disabledSkills: parseDisabledSkillItems(rawSkills.disabledSkills),
    ...(bundled ? { bundled } : {}),
    ...(typeof rawSkills.unsupportedBundledReason === "string"
      ? { unsupportedBundledReason: rawSkills.unsupportedBundledReason }
      : {}),
  };
}

export function parseAgentToolingInspectOutput(
  _agent: "openclaw" | "hermes" | "langchain-deepagents-code",
  rawStdout: string,
): ObservedExportAgentTooling {
  if (Buffer.byteLength(rawStdout, "utf8") > AGENT_TOOLING_OUTPUT_MAX_BYTES) {
    throw new Error("Live agent tooling inspection output exceeded the size budget.");
  }
  const parsed: unknown = JSON.parse(rawStdout);
  if (!isRecord(parsed)) {
    throw new Error("Live agent tooling inspection returned a non-object payload.");
  }
  const rawSkills = isRecord(parsed.skills) ? parsed.skills : {};
  return {
    skills: parseSkillsSection(rawSkills),
  };
}

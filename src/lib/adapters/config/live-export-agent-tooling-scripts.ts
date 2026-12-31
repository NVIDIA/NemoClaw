// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type {
  ObservedExportAgentTooling,
  ObservedSkillEntry,
} from "../../domain/config/export-tooling-evidence";

/** Bound untrusted stdout collected from inside a sandbox. */
export const AGENT_TOOLING_OUTPUT_MAX_BYTES = 262_144;

const OPENCLAW_BASELINE_PLUGINS = new Set([
  "bonjour",
  "nemoclaw",
  "nemoclaw-kimi-inference-compat",
  "nemoclaw-gemini-inference-compat",
  "diagnostics-otel",
  "brave",
  "tavily",
  "telegram",
  "discord",
  "openclaw-weixin",
  "slack",
  "whatsapp",
  "msteams",
  "googlechat",
  "a2a",
  "reef",
  "x",
]);

const OPENCLAW_NEMOCLAW_PLUGIN_LOAD_ROOT = "/usr/local/share/nemoclaw";

const OPENCLAW_EXPORTED_TOOL_KEYS = new Set(["toolSearch", "codeMode", "exec", "allow", "deny"]);

function toolSettingOmissionReason(
  agent: "openclaw" | "hermes" | "langchain-deepagents-code",
  key: string,
): string {
  if (agent === "openclaw" && key === "alsoAllow") {
    return "nvidia.fabric.openclaw does not accept tools.alsoAllow; configure MCP servers under agent.mcp.servers (exposure: harness_native) or list allowed tools in agent.tools.enabled on the destination deployment.";
  }
  if (agent === "openclaw" && key === "web") {
    return "nvidia.fabric.openclaw does not accept tools.web; managed Brave or Tavily search exports via spec.integrations and the OpenClaw search plugin volume, and custom tools.web.fetch or search overrides require destination image configuration.";
  }
  return "the selected Fabric adapter schema does not accept this native tool setting.";
}

const HERMES_PLUGIN_CONTROL_KEYS = new Set([
  "auto_apply",
  "auto_update_check_hours",
  "clone_timeout_seconds",
  "hook_callback_timeout",
  "isolation",
  "load_timeout_seconds",
]);

export function emptyObservedAgentTooling(): ObservedExportAgentTooling {
  return {
    skills: {
      enabledSkills: [],
      configuredFolders: [],
      unresolvedDirectories: [],
      disabledSkills: [],
    },
    toolSettings: {
      blockedTools: [],
      omittedToolSettings: [],
      omittedPlugins: [],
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
  "const toolsObj = cfg.tools && typeof cfg.tools === 'object' && !Array.isArray(cfg.tools) ? cfg.tools : {};",
  "const enabledTools = Array.isArray(toolsObj.allow) && toolsObj.allow.every((t) => typeof t === 'string') ? [...toolsObj.allow] : undefined;",
  "const blockedTools = Array.isArray(toolsObj.deny) && toolsObj.deny.every((t) => typeof t === 'string') ? [...toolsObj.deny] : [];",
  "const openclawToolSearch = typeof toolsObj.toolSearch === 'boolean' ? toolsObj.toolSearch : toolsObj.toolSearch && typeof toolsObj.toolSearch === 'object' && !Array.isArray(toolsObj.toolSearch) ? true : undefined;",
  "const openclawCodeMode = typeof toolsObj.codeMode === 'boolean' ? toolsObj.codeMode : undefined;",
  "const openclawNotifyOnExit = typeof toolsObj.exec?.notifyOnExit === 'boolean' ? toolsObj.exec.notifyOnExit : undefined;",
  "const isDefaultAlsoAllow = Array.isArray(toolsObj.alsoAllow) && toolsObj.alsoAllow.every((entry) => entry === 'bundle-mcp');",
  "const isDefaultWebTools = (() => { const w = toolsObj.web; if (!w || typeof w !== 'object' || Array.isArray(w)) return false; const wk = Object.keys(w); if (!wk.every((k) => k === 'fetch' || k === 'search')) return false; if (w.fetch !== undefined) { const f = w.fetch; if (!f || typeof f !== 'object' || Array.isArray(f)) return false; const fk = Object.keys(f); if (!fk.every((k) => k === 'enabled' || k === 'useTrustedEnvProxy') || f.enabled !== true || (f.useTrustedEnvProxy !== undefined && f.useTrustedEnvProxy !== true)) return false; } if (w.search !== undefined) { const s = w.search; if (!s || typeof s !== 'object' || Array.isArray(s)) return false; const sk = Object.keys(s); if (s.enabled === false) { if (sk.length !== 1) return false; } else if (s.enabled === true && (s.provider === 'brave' || s.provider === 'tavily')) { if (!sk.every((k) => k === 'enabled' || k === 'provider')) return false; } else { return false; } } return true; })();",
  "const extraToolKeys = Object.keys(toolsObj).filter((k) => !(k === 'alsoAllow' && isDefaultAlsoAllow) && !(k === 'web' && isDefaultWebTools)).sort();",
  "const pluginsObj = cfg.plugins && typeof cfg.plugins === 'object' && !Array.isArray(cfg.plugins) ? cfg.plugins : {};",
  "const memoryCoreDreaming = typeof pluginsObj.entries?.['memory-core']?.config?.dreaming?.enabled === 'boolean' ? pluginsObj.entries['memory-core'].config.dreaming.enabled : undefined;",
  "const pluginEntries = [];",
  "if (pluginsObj.entries && typeof pluginsObj.entries === 'object') {",
  "  for (const [id, pv] of Object.entries(pluginsObj.entries).sort(([a], [b]) => a.localeCompare(b))) {",
  "    if (id === 'memory-core' && pv && typeof pv === 'object' && pv.enabled === undefined) continue;",
  "    pluginEntries.push({ id, enabled: Boolean(pv && typeof pv === 'object' && pv.enabled !== false) });",
  "  }",
  "}",
  "const pluginLoadPaths = Array.isArray(pluginsObj.load?.paths) ? pluginsObj.load.paths.filter((p) => typeof p === 'string') : [];",
  "const pluginInstalls = pluginsObj.installs && typeof pluginsObj.installs === 'object' ? Object.keys(pluginsObj.installs).sort() : [];",
  "const mcpServerNames = cfg.mcp && typeof cfg.mcp === 'object' && cfg.mcp.servers && typeof cfg.mcp.servers === 'object' && !Array.isArray(cfg.mcp.servers) ? Object.keys(cfg.mcp.servers).sort() : [];",
  "process.stdout.write(JSON.stringify({ skills: { enabledSkills, configuredFolders, unresolvedDirectories, disabledSkills, ...(bundled ? { bundled } : {}), ...(unsupportedBundledReason ? { unsupportedBundledReason } : {}) }, rawTools: { enabledTools, blockedTools, openclawToolSearch, openclawCodeMode, openclawNotifyOnExit, extraToolKeys }, rawPlugins: { memoryCoreDreaming, pluginEntries, pluginLoadPaths, pluginInstalls }, mcpServerNames }));",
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
];

const PYTHON_HERMES_TOOLS_AND_PLUGINS_SECTION = [
  "agent_cfg = cfg.get('agent') if isinstance(cfg.get('agent'), dict) else {}",
  "blocked = [t for t in (agent_cfg.get('disabled_toolsets') or []) if isinstance(t, str)] if isinstance(agent_cfg.get('disabled_toolsets'), list) else []",
  "tools_cfg = cfg.get('tools') if isinstance(cfg.get('tools'), dict) else {}",
  "extra_tool_keys = sorted([k for k in tools_cfg.keys() if k != 'tool_search' and isinstance(k, str)])",
  "plugins_cfg = cfg.get('plugins') if isinstance(cfg.get('plugins'), dict) else {}",
  "enabled_plugins = [p for p in (plugins_cfg.get('enabled') or []) if isinstance(p, str) and p != 'nemoclaw'] if isinstance(plugins_cfg.get('enabled'), list) else []",
  "plugin_entries = sorted([k for k in (plugins_cfg.get('entries') or {}).keys() if isinstance(k, str)]) if isinstance(plugins_cfg.get('entries'), dict) else []",
  "plugin_dirs = []",
  "for sub in ('plugins', 'installs'):",
  "    pdir = hdir / sub",
  "    try:",
  "        for n in sorted(os.listdir(pdir)):",
  "            if not n.startswith('.') and n != 'nemoclaw': plugin_dirs.append({'id': n, 'path': str(pdir / n), 'field': f'.hermes/{sub}'})",
  "    except OSError: pass",
  "controls = {}",
  "for ck in ('auto_apply', 'auto_update_check_hours', 'clone_timeout_seconds', 'hook_callback_timeout', 'isolation', 'load_timeout_seconds'):",
  "    if ck in plugins_cfg and isinstance(plugins_cfg[ck], (bool, int, float, str)): controls[ck] = plugins_cfg[ck]",
  "mcp_server_names = sorted([k for k in (cfg.get('mcp_servers') or {}).keys() if isinstance(k, str)]) if isinstance(cfg.get('mcp_servers'), dict) else []",
  "out = {'skills': {'enabledSkills': enabled_skills, 'configuredFolders': configured_folders, 'unresolvedDirectories': unresolved, 'disabledSkills': disabled_skills}, 'rawTools': {'blockedTools': blocked, 'extraToolKeys': extra_tool_keys}, 'rawPlugins': {'enabledPlugins': enabled_plugins, 'pluginEntries': plugin_entries, 'pluginDirs': plugin_dirs, 'controls': controls}, 'mcpServerNames': mcp_server_names}",
  "if bundled: out['skills']['bundled'] = bundled",
  "if unsupported_bundled: out['skills']['unsupportedBundledReason'] = unsupported_bundled",
  "sys.stdout.write(json.dumps(out))",
];

function buildHermesInspectPythonScript(sandboxRoot = "/sandbox"): string {
  return [
    ...buildPythonHelpers(sandboxRoot),
    ...PYTHON_HERMES_SKILLS_SECTION,
    ...PYTHON_HERMES_TOOLS_AND_PLUGINS_SECTION,
  ].join("\n");
}

export function buildAgentToolingInspectCommand(
  agent: "openclaw" | "hermes",
  sandboxRoot = "/sandbox",
): readonly string[] {
  if (agent === "openclaw") {
    return ["node", "-e", buildOpenClawInspectNodeScript(sandboxRoot)];
  }
  return [
    "sh",
    "-c",
    'if [ -x /opt/hermes/.venv/bin/python ]; then exec /opt/hermes/.venv/bin/python -I -c "$1"; fi; exec python3 -I -c "$1"',
    "sh",
    buildHermesInspectPythonScript(sandboxRoot),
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

type OmittedPluginItem = { id: string; sourceField: string; path?: string; reason: string };

function collectOpenClawEnabledEntries(
  rawEntries: unknown,
  seen: Set<string>,
): OmittedPluginItem[] {
  if (!Array.isArray(rawEntries)) return [];
  const omitted: OmittedPluginItem[] = [];
  for (const item of rawEntries) {
    if (!isRecord(item) || typeof item.id !== "string" || item.enabled !== true) continue;
    if (OPENCLAW_BASELINE_PLUGINS.has(item.id)) continue;
    seen.add(item.id);
    omitted.push({
      id: item.id,
      sourceField: `plugins.entries.${item.id}`,
      reason:
        "external or user-enabled OpenClaw plugins require a prepared volume or bundled entry under harness.settings.plugins.",
    });
  }
  return omitted;
}

function collectOpenClawOmittedPlugins(rawPlugins: Record<string, unknown>): OmittedPluginItem[] {
  const seen = new Set<string>();
  const omitted = collectOpenClawEnabledEntries(rawPlugins.pluginEntries, seen);
  for (const id of stringList(rawPlugins.pluginInstalls)) {
    if (OPENCLAW_BASELINE_PLUGINS.has(id) || seen.has(id)) continue;
    seen.add(id);
    omitted.push({
      id,
      sourceField: `plugins.installs.${id}`,
      reason:
        "installed OpenClaw plugin packages are not copied by export; prepare a plugin volume and configure harness.settings.plugins.external.",
    });
  }
  for (const loadPath of stringList(rawPlugins.pluginLoadPaths)) {
    if (
      loadPath === OPENCLAW_NEMOCLAW_PLUGIN_LOAD_ROOT ||
      loadPath.startsWith(`${OPENCLAW_NEMOCLAW_PLUGIN_LOAD_ROOT}/`)
    ) {
      continue;
    }
    omitted.push({
      id: loadPath,
      sourceField: "plugins.load.paths",
      path: loadPath,
      reason:
        "plugin load paths require a mounted volume and matching harness.settings.plugins.external entries.",
    });
  }
  return omitted;
}

function collectHermesPluginDirs(rawDirs: unknown, seen: Set<string>): OmittedPluginItem[] {
  if (!Array.isArray(rawDirs)) return [];
  const omitted: OmittedPluginItem[] = [];
  for (const item of rawDirs) {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.field !== "string") continue;
    seen.add(item.id);
    omitted.push({
      id: item.id,
      sourceField: `${item.field}/${item.id}`,
      ...(typeof item.path === "string" ? { path: item.path } : {}),
      reason:
        "Hermes plugin directories require a mounted volume with plugin.yaml and importable dependencies under harness.settings.plugins.external.",
    });
  }
  return omitted;
}

function collectHermesOmittedPlugins(rawPlugins: Record<string, unknown>): OmittedPluginItem[] {
  const seen = new Set<string>();
  const omitted = collectHermesPluginDirs(rawPlugins.pluginDirs, seen);
  const sources = [
    [stringList(rawPlugins.enabledPlugins), "plugins.enabled"],
    [stringList(rawPlugins.pluginEntries), "plugins.entries"],
  ] as const;
  for (const [ids, prefix] of sources) {
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      omitted.push({
        id,
        sourceField: `${prefix}.${id}`,
        reason:
          "verify whether the plugin ships with the v1 Hermes image (harness.settings.plugins.bundled) or provide its folder via harness.settings.plugins.external.",
      });
    }
  }
  return omitted;
}

function extractHermesControls(
  rawPlugins: Record<string, unknown>,
): ObservedExportAgentTooling["toolSettings"]["hermesPluginControls"] {
  if (!isRecord(rawPlugins.controls)) return undefined;
  const controls: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawPlugins.controls)) {
    if (!HERMES_PLUGIN_CONTROL_KEYS.has(key)) continue;
    if (key === "isolation" && value !== "in_process" && value !== "host") continue;
    controls[key] = value;
  }
  return Object.keys(controls).length > 0
    ? (controls as ObservedExportAgentTooling["toolSettings"]["hermesPluginControls"])
    : undefined;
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

function parseToolSettingsSection(
  agent: "openclaw" | "hermes" | "langchain-deepagents-code",
  rawTools: Record<string, unknown>,
  rawPlugins: Record<string, unknown>,
): ObservedExportAgentTooling["toolSettings"] {
  const omittedToolSettings = stringList(rawTools.extraToolKeys)
    .filter((k) => !(agent === "openclaw" && OPENCLAW_EXPORTED_TOOL_KEYS.has(k)))
    .map((k) => ({
      field: `tools.${k}`,
      reason: toolSettingOmissionReason(agent, k),
    }));
  const omittedPlugins =
    agent === "openclaw"
      ? collectOpenClawOmittedPlugins(rawPlugins)
      : collectHermesOmittedPlugins(rawPlugins);
  const hermesControls = agent === "hermes" ? extractHermesControls(rawPlugins) : undefined;
  return {
    ...(Array.isArray(rawTools.enabledTools)
      ? { enabledTools: stringList(rawTools.enabledTools) }
      : {}),
    blockedTools: stringList(rawTools.blockedTools),
    ...(typeof rawTools.openclawToolSearch === "boolean"
      ? { openclawToolSearch: rawTools.openclawToolSearch }
      : {}),
    ...(typeof rawTools.openclawCodeMode === "boolean"
      ? { openclawCodeMode: rawTools.openclawCodeMode }
      : {}),
    ...(typeof rawTools.openclawNotifyOnExit === "boolean"
      ? { openclawNotifyOnExit: rawTools.openclawNotifyOnExit }
      : {}),
    ...(typeof rawPlugins.memoryCoreDreaming === "boolean"
      ? { memoryCoreDreaming: rawPlugins.memoryCoreDreaming }
      : {}),
    ...(hermesControls ? { hermesPluginControls: hermesControls } : {}),
    omittedToolSettings,
    omittedPlugins,
  };
}

export function parseAgentToolingInspectOutput(
  agent: "openclaw" | "hermes",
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
  const rawTools = isRecord(parsed.rawTools) ? parsed.rawTools : {};
  const rawPlugins = isRecord(parsed.rawPlugins) ? parsed.rawPlugins : {};
  const prefix = agent === "hermes" ? "mcp_servers." : "mcp.servers.";
  const configuredMcpServers = stringList(parsed.mcpServerNames).map((server) => ({
    server,
    sourceField: `${prefix}${server}`,
  }));
  return {
    skills: parseSkillsSection(rawSkills),
    toolSettings: parseToolSettingsSection(agent, rawTools, rawPlugins),
    ...(configuredMcpServers.length > 0 ? { configuredMcpServers } : {}),
  };
}

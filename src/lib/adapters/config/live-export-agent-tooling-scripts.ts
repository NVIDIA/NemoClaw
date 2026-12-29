// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type {
  ObservedExportAgentTooling,
  ObservedMcpServer,
  ObservedRemoteMcpServer,
  ObservedSkillEntry,
  ObservedStdioMcpServer,
} from "../../domain/config/export-tooling-evidence";
import {
  MCP_EXPORT_CLASSIFIER_SPEC,
  isAllowedMcpCredentialHeaderName,
  isProvenSafeMcpLiteralHeader,
  isProvenSafeMcpStdioArg,
  isProvenSafeMcpStdioCommand,
  isProvenSafeMcpStdioEnv,
} from "../../domain/mcp-credential-target";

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
    mcpServers: [],
    toolSettings: {
      blockedTools: [],
      omittedToolSettings: [],
      omittedPlugins: [],
    },
  };
}

const SERIALIZED_MCP_CLASSIFIER_SPEC = JSON.stringify(MCP_EXPORT_CLASSIFIER_SPEC);

const NODE_IO_HELPERS = [
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  "let JSON5 = null;",
  'try { JSON5 = require("/usr/local/lib/node_modules/openclaw/node_modules/json5"); } catch {}',
  "const MAX_BYTES = 524288;",
  `const MCP_SPEC = ${SERIALIZED_MCP_CLASSIFIER_SPEC};`,
  "const CRED_KEY_RE = new RegExp(MCP_SPEC.patterns.credentialKeySuffixI + '$', 'i');",
  "const PUB_KEY_RE = new RegExp(MCP_SPEC.patterns.publicKeySuffixI + '$', 'i');",
  "const SECRET_VAL_RE = new RegExp(MCP_SPEC.patterns.secretValuePrefix);",
  "const TPL_SYNTAX_RE = new RegExp(MCP_SPEC.patterns.templateSyntaxSearchI, 'i');",
  "const OS_ENV_RE = new RegExp('^(?:' + MCP_SPEC.patterns.openshellHeaderPlaceholderFullI + ')$', 'i');",
  "const TPL_ENV_RE = new RegExp('^(?:' + MCP_SPEC.patterns.envTemplateHeaderPlaceholderFullI + ')$', 'i');",
  "const SAFE_HDR_VAL_RE = new RegExp('^(?:' + MCP_SPEC.patterns.safeLiteralHeaderValueFull + ')$');",
  "const OPAQUE_HDR_VAL_RE = new RegExp('^(?:' + MCP_SPEC.patterns.opaqueHeaderTokenFull + ')$');",
  "const SAFE_ENV_VAL_RE = new RegExp('^(?:' + MCP_SPEC.patterns.safeStdioEnvValueFull + ')$');",
  "const OPAQUE_SHORT_VAL_RE = new RegExp('^(?:' + MCP_SPEC.patterns.opaqueShortTokenFull + ')$');",
  "const SAFE_QRY_VAL_RE = new RegExp('^(?:' + MCP_SPEC.patterns.safeQueryValueFull + ')$');",
  "const SAFE_ARG_PATH_RE = new RegExp('^(?:' + MCP_SPEC.patterns.safeStdioArgPathFull + ')$');",
  "const SAFE_ARG_FLAG_RE = new RegExp('^(?:' + MCP_SPEC.patterns.safeStdioArgFlagFull + ')$');",
  "const SAFE_CMD_NAME_RE = new RegExp('^(?:' + MCP_SPEC.patterns.safeStdioCommandNameFull + ')$');",
  "const SAFE_ARG_LIT_RE = new RegExp('^(?:' + MCP_SPEC.patterns.safeStdioArgLiteralFullI + ')$', 'i');",
  "const SAFE_HDR_NAMES = new Set(MCP_SPEC.safeLiteralHeaderNames);",
  "const SAFE_CRED_HDR_NAMES = new Set(MCP_SPEC.credentialHeaderNames);",
  "const SAFE_ENV_NAMES = new Set(MCP_SPEC.safeStdioEnvNames);",
  "const SAFE_QRY_KEYS = new Set(MCP_SPEC.safeQueryKeys);",
  "function isSecretKey(k) { return typeof k === 'string' && !/[\\r\\n]/.test(k) && !PUB_KEY_RE.test(k) && CRED_KEY_RE.test(k); }",
  "function isSecretVal(v) { return typeof v === 'string' && (SECRET_VAL_RE.test(v) || v.toLowerCase().includes(MCP_SPEC.patterns.openshellResolveTokenLower)); }",
  "function isSafeQueryPair(k, v) { return typeof k === 'string' && SAFE_QRY_KEYS.has(k.toLowerCase()) && typeof v === 'string' && !isSecretVal(v) && !TPL_SYNTAX_RE.test(v) && SAFE_QRY_VAL_RE.test(v) && !OPAQUE_SHORT_VAL_RE.test(v); }",
  "function isSafeCredHdr(k, bearer) { if (typeof k !== 'string') return false; const l = k.toLowerCase(); return SAFE_CRED_HDR_NAMES.has(l) && (!bearer || l === MCP_SPEC.bearerCredentialHeaderName); }",
  "function isSafeHeaderPair(k, v) { return typeof k === 'string' && SAFE_HDR_NAMES.has(k.toLowerCase()) && typeof v === 'string' && !isSecretVal(v) && !TPL_SYNTAX_RE.test(v) && SAFE_HDR_VAL_RE.test(v) && !OPAQUE_HDR_VAL_RE.test(v); }",
  "function isSafeEnvPair(k, v) { return typeof k === 'string' && SAFE_ENV_NAMES.has(k) && typeof v === 'string' && !isSecretVal(v) && !TPL_SYNTAX_RE.test(v) && SAFE_ENV_VAL_RE.test(v) && !OPAQUE_SHORT_VAL_RE.test(v); }",
  "function readNoFollow(p) {",
  "  let fd; try { fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); } catch { return null; }",
  "  try { const st = fs.fstatSync(fd); if (!st.isFile() || st.size > MAX_BYTES) return null; const buf = Buffer.alloc(st.size); fs.readSync(fd, buf, 0, st.size, 0); return buf.toString('utf8'); } finally { fs.closeSync(fd); }",
  "}",
  "function parseJsonFile(p, allowJson5) {",
  "  const raw = readNoFollow(p); if (!raw || !raw.trim()) return null;",
  "  try { return allowJson5 && JSON5 ? JSON5.parse(raw) : JSON.parse(raw); } catch { return JSON.parse(raw); }",
  "}",
  "function frontmatterName(md, fallback) {",
  "  const lines = md.split(/\\r?\\n/); if (lines[0]?.trim() !== '---') return fallback;",
  "  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---'); if (end < 0) return fallback;",
  "  for (const line of lines.slice(1, end)) { const m = /^name\\s*:\\s*['\"]?([A-Za-z0-9._-]+)['\"]?\\s*$/.exec(line.trim()); if (m) return m[1]; }",
  "  return fallback;",
  "}",
  "function listSkillFiles(dir) {",
  "  const out = [];",
  "  function walk(cur, rel) {",
  "    let entries; try { entries = fs.readdirSync(cur).sort(); } catch { return; }",
  "    for (const name of entries) {",
  "      if (name.startsWith('.') || out.length >= 256) continue;",
  "      const full = path.posix.join(cur, name); const nextRel = rel ? `${rel}/${name}` : name;",
  "      let st; try { st = fs.lstatSync(full); } catch { continue; }",
  "      if (st.isSymbolicLink()) continue;",
  "      if (st.isDirectory()) walk(full, nextRel);",
  "      else if (st.isFile()) out.push(nextRel);",
  "    }",
  "  }",
  "  walk(dir, ''); return out;",
  "}",
];

const NODE_MCP_HELPERS = [
  "function sanitizeUrl(raw) {",
  "  try {",
  "    const u = new URL(raw);",
  "    const beforeQuery = raw.split(/[?#]/)[0] || raw;",
  "    const embedded = Boolean(u.username || u.password || u.hash || [...u.searchParams.entries()].some(([k, v]) => !isSafeQueryPair(k, v)));",
  "    const base = `${u.protocol}//${u.host}${u.pathname === '/' && !beforeQuery.endsWith('/') ? '' : u.pathname}`;",
  "    return { url: embedded ? base : `${base}${u.search}`, embedded };",
  "  } catch { return { url: '<invalid-url>', embedded: false }; }",
  "}",
  "function parseHeaderCred(headers) {",
  "  const safe = {}; let cred = null; let literalCount = 0; let unverifiedTemplate = false;",
  "  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return { safe, cred, literalCount, unverifiedTemplate };",
  "  for (const [k, v] of Object.entries(headers)) {",
  "    if (typeof v !== 'string') continue;",
  "    const mOs = OS_ENV_RE.exec(v.trim());",
  "    const mEnv = TPL_ENV_RE.exec(v.trim());",
  "    const hasTpl = TPL_SYNTAX_RE.test(v);",
  "    if (mOs && isSafeCredHdr(k, Boolean(mOs[1])) && !cred && !unverifiedTemplate) { cred = { env: mOs[2], origin: 'openshell-placeholder', authStyle: mOs[1] ? 'bearer' : 'header', headerName: k }; }",
  "    else if (mEnv && isSafeCredHdr(k, Boolean(mEnv[1])) && !cred && !unverifiedTemplate) { cred = { env: mEnv[2], origin: 'env-template', authStyle: mEnv[1] ? 'bearer' : 'header', headerName: k }; }",
  "    else if (hasTpl) { unverifiedTemplate = true; }",
  "    else if (isSafeHeaderPair(k, v)) { safe[k] = v; }",
  "    else { literalCount += 1; }",
  "  }",
  "  return { safe, cred, literalCount, unverifiedTemplate };",
  "}",
  "function isSafeStdioPathArg(v) { if (typeof v !== 'string' || v.length > 256 || !SAFE_ARG_PATH_RE.test(v)) return false; const segs = v.slice(1).split('/'); return !segs.some((s) => s === '.' || s === '..') && !isSecretKey(segs[segs.length - 1] || ''); }",
  "function isSafeStdioArg(a) { if (typeof a !== 'string' || !a || a.length > 256 || isSecretVal(a) || TPL_SYNTAX_RE.test(a)) return false; if (isSafeStdioPathArg(a)) return true; if (SAFE_ARG_FLAG_RE.test(a)) return !isSecretKey(a.replace(/^-+/, '')); const eq = a.indexOf('='); if (eq > 0) { const f = a.slice(0, eq); const v = a.slice(eq + 1); return SAFE_ARG_FLAG_RE.test(f) && !isSecretKey(f.replace(/^-+/, '')) && (isSafeStdioPathArg(v) || SAFE_ARG_LIT_RE.test(v)); } return SAFE_ARG_LIT_RE.test(a); }",
  "function isSafeStdioCmd(c) { if (typeof c !== 'string' || !c || c.length > 256 || isSecretVal(c) || TPL_SYNTAX_RE.test(c)) return false; return isSafeStdioPathArg(c) || (SAFE_CMD_NAME_RE.test(c) && !isSecretKey(c)); }",
  "function inspectStdio(name, sourceField, sourceKind, enabled, cmd, rawArgs, rawEnv) {",
  "  const args = Array.isArray(rawArgs) ? rawArgs.filter((a) => typeof a === 'string') : [];",
  "  const unsafeCmd = Boolean(cmd) && !isSafeStdioCmd(cmd);",
  "  const safeCmd = unsafeCmd ? '<unsafe-command>' : cmd;",
  "  const embeddedSecretArg = unsafeCmd || args.some((a) => !isSafeStdioArg(a));",
  "  const safeArgs = embeddedSecretArg ? [] : args;",
  "  const safeEnv = {}; let secretEnvCount = 0;",
  "  if (rawEnv && typeof rawEnv === 'object' && !Array.isArray(rawEnv)) {",
  "    for (const [k, v] of Object.entries(rawEnv)) {",
  "      if (typeof v !== 'string') continue;",
  "      if (isSafeEnvPair(k, v)) safeEnv[k] = v;",
  "      else secretEnvCount += 1;",
  "    }",
  "  }",
  "  const candidates = [safeCmd, ...safeArgs].filter((s) => typeof s === 'string' && s.startsWith('/'));",
  "  const requiredFiles = [...new Set(candidates)].sort();",
  "  const missingFiles = requiredFiles.filter((f) => { try { return !fs.existsSync(f); } catch { return true; } });",
  "  return { kind: 'stdio', name, sourceField, sourceKind, enabled, command: safeCmd, args: safeArgs, embeddedSecretArg, safeEnv, secretEnvCount, requiredFiles, missingFiles };",
  "}",
  "function inspectServer(name, val, sourceField, sourceKind) {",
  "  if (!val || typeof val !== 'object' || Array.isArray(val)) return { kind: 'remote', name, sourceField, sourceKind, enabled: true, transport: '', url: '<invalid-url>', embeddedCredentials: false, safeCustomHeaders: {}, literalSecretHeaderCount: 0, oauthConfigured: false };",
  "  const enabled = val.enabled !== false;",
  "  const rawUrl = typeof val.url === 'string' ? val.url : (typeof val.baseUrl === 'string' ? val.baseUrl : null);",
  "  const cmd = typeof val.command === 'string' ? val.command : null;",
  "  const transport = typeof val.transport === 'string' ? val.transport : (typeof val.type === 'string' ? val.type : '');",
  "  if (cmd !== null || transport === 'stdio' || transport === 'command' || transport === 'process') {",
  "    return inspectStdio(name, sourceField, sourceKind, enabled, (cmd || rawUrl || '').trim(), val.args, val.env);",
  "  }",
  "  const { url, embedded } = rawUrl ? sanitizeUrl(rawUrl) : { url: '<invalid-url>', embedded: false };",
  "  const { safe, cred, literalCount, unverifiedTemplate } = parseHeaderCred(val.headers);",
  "  return { kind: 'remote', name, sourceField, sourceKind, enabled, transport, url, embeddedCredentials: embedded, ...(cred ? { credentialEnv: cred.env, credentialOrigin: cred.origin, authStyle: cred.authStyle, headerName: cred.headerName } : {}), safeCustomHeaders: safe, ...(unverifiedTemplate ? { unverifiedTemplateHeader: true } : {}), literalSecretHeaderCount: literalCount, oauthConfigured: Boolean(val.auth === 'oauth' || val.oauth || val.authentication) };",
  "}",
];

const NODE_OPENCLAW_COLLECTOR = [
  "const cfgDir = path.posix.join(ROOT, '.openclaw');",
  "const cfgPath = path.posix.join(cfgDir, 'openclaw.json');",
  "let cfg = {};",
  "let cfgExists = false;",
  "try { fs.lstatSync(cfgPath); cfgExists = true; } catch (err) { if (!err || err.code !== 'ENOENT') process.exit(2); }",
  "if (cfgExists) {",
  "  let parsedCfg = null;",
  "  try { parsedCfg = parseJsonFile(cfgPath, true); } catch { process.exit(2); }",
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
  "  else if (Array.isArray(ab) && ab.every((s) => typeof s === 'string')) bundled = { include: [...ab].sort() };",
  "  else if (ab !== true) unsupportedBundledReason = 'skills.allowBundled has an unsupported form';",
  "}",
  "const defaultRoots = [path.posix.join(cfgDir, 'workspace/skills'), path.posix.join(cfgDir, 'workspace/.agents/skills'), path.posix.join(cfgDir, 'skills')];",
  "const extraDirs = Array.isArray(cfg.skills?.load?.extraDirs) ? cfg.skills.load.extraDirs.filter((d) => typeof d === 'string') : [];",
  "const configuredFolders = []; const unresolvedDirectories = [];",
  "for (const d of extraDirs) {",
  "  if (!d.startsWith('/') || d.includes('${') || d.startsWith('~')) { unresolvedDirectories.push({ field: 'skills.load.extraDirs', path: d, reason: 'Fabric requires an absolute sandbox path without ~ or variable expansion' }); continue; }",
  "  let st; try { st = fs.lstatSync(d); } catch { st = null; }",
  "  if (!st || !st.isDirectory() || st.isSymbolicLink()) { unresolvedDirectories.push({ field: 'skills.load.extraDirs', path: d, reason: 'directory is missing or a symbolic link in the source sandbox' }); continue; }",
  "  configuredFolders.push(d);",
  "}",
  "const enabledSkills = []; const seenPaths = new Set();",
  "for (const root of [...defaultRoots, ...configuredFolders]) {",
  "  let entries; try { entries = fs.readdirSync(root).sort(); } catch { continue; }",
  "  for (const entryName of entries) {",
  "    if (entryName.startsWith('.')) continue;",
  "    const skillDir = path.posix.join(root, entryName);",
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
  "const mcpServers = []; const seenMcpNames = new Set(); let legacyMcpConflict;",
  "if (cfg.mcp?.servers && typeof cfg.mcp.servers === 'object' && !Array.isArray(cfg.mcp.servers)) {",
  "  for (const [k, v] of Object.entries(cfg.mcp.servers).sort(([a], [b]) => a.localeCompare(b))) {",
  "    seenMcpNames.add(k);",
  "    const s = inspectServer(k, v, `mcp.servers.${k}`, 'native'); if (s) mcpServers.push(s);",
  "  }",
  "}",
  "for (const [lp, prefix] of [[path.posix.join(cfgDir, 'workspace/config/mcporter.json'), 'mcporter.mcpServers'], [path.posix.join(cfgDir, '.mcp.json'), '.mcp.mcpServers']]) {",
  "  const lcfg = parseJsonFile(lp, false);",
  "  if (lcfg?.mcpServers && typeof lcfg.mcpServers === 'object' && !Array.isArray(lcfg.mcpServers)) {",
  "    for (const [k, v] of Object.entries(lcfg.mcpServers).sort(([a], [b]) => a.localeCompare(b))) {",
  "      if (seenMcpNames.has(k)) { legacyMcpConflict ??= k; continue; }",
  "      seenMcpNames.add(k);",
  "      const s = inspectServer(k, v, `${prefix}.${k}`, 'legacy'); if (s) mcpServers.push(s);",
  "    }",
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
  "process.stdout.write(JSON.stringify({ skills: { enabledSkills, configuredFolders, unresolvedDirectories, disabledSkills, ...(bundled ? { bundled } : {}), ...(unsupportedBundledReason ? { unsupportedBundledReason } : {}) }, mcpServers, ...(legacyMcpConflict ? { legacyMcpConflict } : {}), rawTools: { enabledTools, blockedTools, openclawToolSearch, openclawCodeMode, openclawNotifyOnExit, extraToolKeys }, rawPlugins: { memoryCoreDreaming, pluginEntries, pluginLoadPaths, pluginInstalls } }));",
];

function buildOpenClawInspectNodeScript(sandboxRoot = "/sandbox"): string {
  return [
    `const ROOT = ${JSON.stringify(sandboxRoot)};`,
    ...NODE_IO_HELPERS,
    ...NODE_MCP_HELPERS,
    ...NODE_OPENCLAW_COLLECTOR,
  ].join("\n");
}

const PYTHON_IO_HELPERS = [
  "MAX_BYTES = 524288",
  `MCP_SPEC = json.loads(${JSON.stringify(SERIALIZED_MCP_CLASSIFIER_SPEC)})`,
  "_P = MCP_SPEC['patterns']",
  "CRED_KEY_RE = re.compile(_P['credentialKeySuffixI'] + r'\\Z', re.I | re.A)",
  "PUB_KEY_RE = re.compile(_P['publicKeySuffixI'] + r'\\Z', re.I | re.A)",
  "SECRET_VAL_RE = re.compile(_P['secretValuePrefix'], re.A)",
  "TPL_SYNTAX_RE = re.compile(_P['templateSyntaxSearchI'], re.I | re.A)",
  "OS_ENV_RE = re.compile(_P['openshellHeaderPlaceholderFullI'], re.I | re.A)",
  "TPL_ENV_RE = re.compile(_P['envTemplateHeaderPlaceholderFullI'], re.I | re.A)",
  "SAFE_HDR_VAL_RE = re.compile(_P['safeLiteralHeaderValueFull'], re.A)",
  "OPAQUE_HDR_VAL_RE = re.compile(_P['opaqueHeaderTokenFull'], re.A)",
  "SAFE_ENV_VAL_RE = re.compile(_P['safeStdioEnvValueFull'], re.A)",
  "OPAQUE_SHORT_VAL_RE = re.compile(_P['opaqueShortTokenFull'], re.A)",
  "SAFE_QRY_VAL_RE = re.compile(_P['safeQueryValueFull'], re.A)",
  "SAFE_ARG_PATH_RE = re.compile(_P['safeStdioArgPathFull'], re.A)",
  "SAFE_ARG_FLAG_RE = re.compile(_P['safeStdioArgFlagFull'], re.A)",
  "SAFE_CMD_NAME_RE = re.compile(_P['safeStdioCommandNameFull'], re.A)",
  "SAFE_ARG_LIT_RE = re.compile(_P['safeStdioArgLiteralFullI'], re.I | re.A)",
  "SAFE_HDR_NAMES = set(MCP_SPEC['safeLiteralHeaderNames'])",
  "SAFE_CRED_HDR_NAMES = set(MCP_SPEC['credentialHeaderNames'])",
  "SAFE_ENV_NAMES = set(MCP_SPEC['safeStdioEnvNames'])",
  "SAFE_QRY_KEYS = set(MCP_SPEC['safeQueryKeys'])",
  "def is_secret_key(k): return isinstance(k, str) and '\\r' not in k and '\\n' not in k and not PUB_KEY_RE.search(k) and bool(CRED_KEY_RE.search(k))",
  "def is_secret_val(v): return isinstance(v, str) and (bool(SECRET_VAL_RE.search(v)) or _P['openshellResolveTokenLower'] in v.lower())",
  "def is_safe_query_pair(k, v): return isinstance(k, str) and k.lower() in SAFE_QRY_KEYS and isinstance(v, str) and not is_secret_val(v) and not bool(TPL_SYNTAX_RE.search(v)) and bool(SAFE_QRY_VAL_RE.fullmatch(v)) and not bool(OPAQUE_SHORT_VAL_RE.fullmatch(v))",
  "def is_safe_cred_hdr(k, bearer): return isinstance(k, str) and k.lower() in SAFE_CRED_HDR_NAMES and (not bearer or k.lower() == MCP_SPEC['bearerCredentialHeaderName'])",
  "def is_safe_hdr_pair(k, v): return isinstance(k, str) and k.lower() in SAFE_HDR_NAMES and isinstance(v, str) and not is_secret_val(v) and not bool(TPL_SYNTAX_RE.search(v)) and bool(SAFE_HDR_VAL_RE.fullmatch(v)) and not bool(OPAQUE_HDR_VAL_RE.fullmatch(v))",
  "def is_safe_env_pair(k, v): return isinstance(k, str) and k in SAFE_ENV_NAMES and isinstance(v, str) and not is_secret_val(v) and not bool(TPL_SYNTAX_RE.search(v)) and bool(SAFE_ENV_VAL_RE.fullmatch(v)) and not bool(OPAQUE_SHORT_VAL_RE.fullmatch(v))",
  "def read_no_follow(p):",
  "    try: fd = os.open(str(p), os.O_RDONLY | os.O_CLOEXEC | os.O_NONBLOCK | os.O_NOFOLLOW)",
  "    except OSError: return None",
  "    try:",
  "        st = os.fstat(fd)",
  "        if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_BYTES: return None",
  "        return os.read(fd, st.st_size).decode('utf-8', errors='replace')",
  "    finally: os.close(fd)",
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
  "            if n.startswith('.') or len(out) >= 256: continue",
  "            full = cur / n; nr = f'{rel}/{n}' if rel else n",
  "            try: st = os.lstat(full)",
  "            except OSError: continue",
  "            if stat.S_ISLNK(st.st_mode): continue",
  "            if stat.S_ISDIR(st.st_mode): walk(full, nr)",
  "            elif stat.S_ISREG(st.st_mode): out.append(nr)",
  "    walk(d, ''); return out",
];

const PYTHON_MCP_HELPERS = [
  "def sanitize_url(raw):",
  "    try:",
  "        u = urllib.parse.urlsplit(raw)",
  "        if not u.scheme or not u.hostname: return ('<invalid-url>', False)",
  "        before_q = re.split(r'[?#]', raw, maxsplit=1)[0]",
  "        q_pairs = urllib.parse.parse_qsl(u.query, keep_blank_values=True)",
  "        embedded = bool(u.username or u.password or u.fragment or any(not is_safe_query_pair(k, v) for k, v in q_pairs))",
  "        host = f'{u.hostname}:{u.port}' if u.port else u.hostname",
  "        p = '' if (u.path in ('', '/') and not before_q.endswith('/')) else u.path",
  "        base = f'{u.scheme}://{host}{p}'",
  "        return (base if embedded or not u.query else f'{base}?{u.query}', embedded)",
  "    except Exception: return ('<invalid-url>', False)",
  "def parse_headers(headers):",
  "    safe = {}; cred = None; lit = 0; unv = False",
  "    if not isinstance(headers, dict): return (safe, cred, lit, unv)",
  "    for k, v in headers.items():",
  "        if not isinstance(k, str) or not isinstance(v, str): continue",
  "        mos = OS_ENV_RE.fullmatch(v.strip()); mtpl = TPL_ENV_RE.fullmatch(v.strip())",
  "        has_tpl = bool(TPL_SYNTAX_RE.search(v))",
  "        if mos and is_safe_cred_hdr(k, bool(mos.group(1))) and cred is None and not unv: cred = {'env': mos.group(2), 'origin': 'openshell-placeholder', 'authStyle': 'bearer' if mos.group(1) else 'header', 'headerName': k}",
  "        elif mtpl and is_safe_cred_hdr(k, bool(mtpl.group(1))) and cred is None and not unv: cred = {'env': mtpl.group(2), 'origin': 'env-template', 'authStyle': 'bearer' if mtpl.group(1) else 'header', 'headerName': k}",
  "        elif has_tpl: unv = True",
  "        elif is_safe_hdr_pair(k, v): safe[k] = v",
  "        else: lit += 1",
  "    return (safe, cred, lit, unv)",
  "def is_safe_stdio_path_arg(v):",
  "    if not isinstance(v, str) or len(v) > 256 or not SAFE_ARG_PATH_RE.fullmatch(v): return False",
  "    segs = v[1:].split('/')",
  "    return all(s not in ('.', '..') for s in segs) and not is_secret_key(segs[-1])",
  "def is_safe_stdio_arg(a):",
  "    if not isinstance(a, str) or not a or len(a) > 256 or is_secret_val(a) or bool(TPL_SYNTAX_RE.search(a)): return False",
  "    if is_safe_stdio_path_arg(a): return True",
  "    if SAFE_ARG_FLAG_RE.fullmatch(a): return not is_secret_key(a.lstrip('-'))",
  "    if '=' in a:",
  "        f, v = a.split('=', 1)",
  "        return bool(SAFE_ARG_FLAG_RE.fullmatch(f)) and not is_secret_key(f.lstrip('-')) and (is_safe_stdio_path_arg(v) or bool(SAFE_ARG_LIT_RE.fullmatch(v)))",
  "    return bool(SAFE_ARG_LIT_RE.fullmatch(a))",
  "def is_safe_stdio_cmd(c):",
  "    if not isinstance(c, str) or not c or len(c) > 256 or is_secret_val(c) or bool(TPL_SYNTAX_RE.search(c)): return False",
  "    return is_safe_stdio_path_arg(c) or (bool(SAFE_CMD_NAME_RE.fullmatch(c)) and not is_secret_key(c))",
  "def inspect_stdio(name, sf, sk, enabled, cmd, raw_args, raw_env):",
  "    args = [a for a in raw_args if isinstance(a, str)] if isinstance(raw_args, list) else []",
  "    unsafe_cmd = bool(cmd) and not is_safe_stdio_cmd(cmd)",
  "    safe_cmd = '<unsafe-command>' if unsafe_cmd else cmd",
  "    emb = unsafe_cmd or any(not is_safe_stdio_arg(a) for a in args)",
  "    safe_args = [] if emb else args",
  "    safe_env = {}; sec_cnt = 0",
  "    if isinstance(raw_env, dict):",
  "        for k, v in raw_env.items():",
  "            if not isinstance(k, str) or not isinstance(v, str): continue",
  "            if is_safe_env_pair(k, v): safe_env[k] = v",
  "            else: sec_cnt += 1",
  "    req = sorted({s for s in [safe_cmd, *safe_args] if isinstance(s, str) and s.startswith('/')})",
  "    miss = [f for f in req if not os.path.exists(f)]",
  "    return {'kind': 'stdio', 'name': name, 'sourceField': sf, 'sourceKind': sk, 'enabled': enabled, 'command': safe_cmd, 'args': safe_args, 'embeddedSecretArg': emb, 'safeEnv': safe_env, 'secretEnvCount': sec_cnt, 'requiredFiles': req, 'missingFiles': miss}",
  "def inspect_server(name, val, sf, sk):",
  "    if not isinstance(val, dict): return {'kind': 'remote', 'name': name, 'sourceField': sf, 'sourceKind': sk, 'enabled': True, 'transport': '', 'url': '<invalid-url>', 'embeddedCredentials': False, 'safeCustomHeaders': {}, 'literalSecretHeaderCount': 0, 'oauthConfigured': False}",
  "    enabled = val.get('enabled') is not False",
  "    raw_url = val.get('url') if isinstance(val.get('url'), str) else None",
  "    cmd = val.get('command') if isinstance(val.get('command'), str) else None",
  "    tr = val.get('transport') if isinstance(val.get('transport'), str) else (val.get('type') if isinstance(val.get('type'), str) else '')",
  "    if cmd is not None or tr in ('stdio', 'command', 'process'):",
  "        return inspect_stdio(name, sf, sk, enabled, (cmd or raw_url or '').strip(), val.get('args'), val.get('env'))",
  "    url, emb = sanitize_url(raw_url) if raw_url else ('<invalid-url>', False)",
  "    safe, cred, lit, unv = parse_headers(val.get('headers'))",
  "    out = {'kind': 'remote', 'name': name, 'sourceField': sf, 'sourceKind': sk, 'enabled': enabled, 'transport': tr, 'url': url, 'embeddedCredentials': emb, 'safeCustomHeaders': safe, 'literalSecretHeaderCount': lit, 'oauthConfigured': bool(val.get('auth') == 'oauth' or val.get('oauth') or val.get('authentication'))}",
  "    if unv: out['unverifiedTemplateHeader'] = True",
  "    if cred: out.update({'credentialEnv': cred['env'], 'credentialOrigin': cred['origin'], 'authStyle': cred['authStyle'], 'headerName': cred['headerName']})",
  "    return out",
];

function buildPythonHelpers(sandboxRoot: string): string[] {
  return [
    "import json, os, pathlib, re, stat, sys, urllib.parse",
    `ROOT = pathlib.Path(${JSON.stringify(sandboxRoot)})`,
    ...PYTHON_IO_HELPERS,
    ...PYTHON_MCP_HELPERS,
  ];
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
  "    try: st = os.lstat(d)",
  "    except OSError: st = None",
  "    if not st or not stat.S_ISDIR(st.st_mode) or stat.S_ISLNK(st.st_mode): unresolved.append({'field': 'skills.external_dirs', 'path': d, 'reason': 'directory is missing or a symbolic link in the source sandbox'}); continue",
  "    configured_folders.append(d)",
  "enabled_skills = []; seen = set()",
  "for r_idx, root in enumerate([hdir / 'skills', *[pathlib.Path(d) for d in configured_folders]]):",
  "    try: names = sorted(os.listdir(root))",
  "    except OSError: continue",
  "    for n in names:",
  "        if n.startswith('.'): continue",
  "        if r_idx == 0 and n in bundled_paths: continue",
  "        sd = root / n; sds = str(sd)",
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

const PYTHON_HERMES_MCP_AND_PLUGINS_SECTION = [
  "mcp_servers = []",
  "raw_mcp = cfg.get('mcp_servers') if isinstance(cfg.get('mcp_servers'), dict) else {}",
  "for k in sorted(raw_mcp.keys()):",
  "    if isinstance(k, str):",
  "        s = inspect_server(k, raw_mcp[k], f'mcp_servers.{k}', 'native')",
  "        if s: mcp_servers.append(s)",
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
  "out = {'skills': {'enabledSkills': enabled_skills, 'configuredFolders': configured_folders, 'unresolvedDirectories': unresolved, 'disabledSkills': disabled_skills}, 'mcpServers': mcp_servers, 'rawTools': {'blockedTools': blocked, 'extraToolKeys': extra_tool_keys}, 'rawPlugins': {'enabledPlugins': enabled_plugins, 'pluginEntries': plugin_entries, 'pluginDirs': plugin_dirs, 'controls': controls}}",
  "if bundled: out['skills']['bundled'] = bundled",
  "if unsupported_bundled: out['skills']['unsupportedBundledReason'] = unsupported_bundled",
  "sys.stdout.write(json.dumps(out))",
];

function buildHermesInspectPythonScript(sandboxRoot = "/sandbox"): string {
  return [
    ...buildPythonHelpers(sandboxRoot),
    ...PYTHON_HERMES_SKILLS_SECTION,
    ...PYTHON_HERMES_MCP_AND_PLUGINS_SECTION,
  ].join("\n");
}

function buildDeepAgentsInspectPythonScript(sandboxRoot = "/sandbox"): string {
  return [
    ...buildPythonHelpers(sandboxRoot),
    "ddir = ROOT / '.deepagents'",
    "mcp_servers = []; seen_names = set(); conflict = None",
    "for sk, fn, pfx in [('native', '.mcp.json', 'mcpServers'), ('legacy', '.nemoclaw-mcp.json', 'legacy.mcpServers')]:",
    "    raw = read_no_follow(ddir / fn)",
    "    if not raw: continue",
    "    try: data = json.loads(raw)",
    "    except Exception: continue",
    "    srvs = data.get('mcpServers') if isinstance(data, dict) else None",
    "    if not isinstance(srvs, dict): continue",
    "    for k in sorted(srvs.keys()):",
    "        if not isinstance(k, str): continue",
    "        if k in seen_names:",
    "            if conflict is None: conflict = k",
    "            continue",
    "        seen_names.add(k)",
    "        s = inspect_server(k, srvs[k], f'{pfx}.{k}', sk)",
    "        if s: mcp_servers.append(s)",
    "out = {'skills': {'enabledSkills': [], 'configuredFolders': [], 'unresolvedDirectories': [], 'disabledSkills': []}, 'mcpServers': mcp_servers, 'rawTools': {'blockedTools': [], 'extraToolKeys': []}, 'rawPlugins': {}}",
    "if conflict: out['legacyMcpConflict'] = conflict",
    "sys.stdout.write(json.dumps(out))",
  ].join("\n");
}

export function buildAgentToolingInspectCommand(
  agent: "openclaw" | "hermes" | "langchain-deepagents-code",
  sandboxRoot = "/sandbox",
): readonly string[] {
  switch (agent) {
    case "openclaw":
      return ["node", "-e", buildOpenClawInspectNodeScript(sandboxRoot)];
    case "hermes":
      return [
        "/bin/sh",
        "-c",
        `if [ -x /opt/hermes/.venv/bin/python ]; then exec /opt/hermes/.venv/bin/python -I -c "$1"; fi; exec python3 -I -c "$1"`,
        "sh",
        buildHermesInspectPythonScript(sandboxRoot),
      ];
    case "langchain-deepagents-code":
      return [
        "/bin/sh",
        "-c",
        `if [ -x /opt/venv/bin/python3 ]; then exec /opt/venv/bin/python3 -I -c "$1"; fi; exec python3 -I -c "$1"`,
        "sh",
        buildDeepAgentsInspectPythonScript(sandboxRoot),
      ];
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function sanitizeAllowedStdioEnv(raw: unknown): {
  readonly safe: Readonly<Record<string, string>>;
  readonly droppedCount: number;
} {
  if (!isRecord(raw)) return { safe: {}, droppedCount: 0 };
  const safe: Record<string, string> = {};
  let droppedCount = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") continue;
    if (isProvenSafeMcpStdioEnv(key, value)) safe[key] = value;
    else droppedCount += 1;
  }
  return { safe, droppedCount };
}

function sanitizeAllowedRemoteHeaders(raw: unknown): {
  readonly safe: Readonly<Record<string, string>>;
  readonly droppedCount: number;
} {
  if (!isRecord(raw)) return { safe: {}, droppedCount: 0 };
  const safe: Record<string, string> = {};
  let droppedCount = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") continue;
    if (isProvenSafeMcpLiteralHeader(key, value)) safe[key] = value;
    else droppedCount += 1;
  }
  return { safe, droppedCount };
}

function parseObservedSkill(raw: unknown): ObservedSkillEntry | null {
  if (!isRecord(raw) || typeof raw.name !== "string" || typeof raw.path !== "string") return null;
  return { name: raw.name, path: raw.path, files: stringList(raw.files) };
}

function parseCredentialOrigin(
  value: unknown,
): "openshell-placeholder" | "env-template" | undefined {
  return value === "openshell-placeholder" || value === "env-template" ? value : undefined;
}

function parseRemoteCredentialFields(raw: Record<string, unknown>): {
  readonly fields: Partial<
    Pick<ObservedRemoteMcpServer, "credentialEnv" | "credentialOrigin" | "authStyle" | "headerName">
  >;
  readonly rejectedHeader: boolean;
} {
  if (typeof raw.credentialEnv !== "string") return { fields: {}, rejectedHeader: false };
  const authStyle = raw.authStyle === "header" ? "header" : "bearer";
  const headerName = typeof raw.headerName === "string" ? raw.headerName : "Authorization";
  if (!isAllowedMcpCredentialHeaderName(headerName, authStyle)) {
    return { fields: {}, rejectedHeader: true };
  }
  const origin = parseCredentialOrigin(raw.credentialOrigin);
  return {
    fields: {
      credentialEnv: raw.credentialEnv,
      ...(origin ? { credentialOrigin: origin } : {}),
      authStyle,
      ...(typeof raw.headerName === "string" ? { headerName: raw.headerName } : {}),
    },
    rejectedHeader: false,
  };
}

function parseRemoteServer(raw: Record<string, unknown>): ObservedRemoteMcpServer | null {
  if (
    typeof raw.name !== "string" ||
    typeof raw.sourceField !== "string" ||
    typeof raw.url !== "string"
  ) {
    return null;
  }
  const literalCount =
    typeof raw.literalSecretHeaderCount === "number" ? raw.literalSecretHeaderCount : 0;
  const headerCheck = sanitizeAllowedRemoteHeaders(raw.safeCustomHeaders);
  const credCheck = parseRemoteCredentialFields(raw);
  const unverified = raw.unverifiedTemplateHeader === true || credCheck.rejectedHeader;
  return {
    kind: "remote",
    name: raw.name,
    sourceField: raw.sourceField,
    sourceKind: raw.sourceKind === "legacy" ? "legacy" : "native",
    enabled: raw.enabled !== false,
    transport: typeof raw.transport === "string" ? raw.transport : "",
    url: raw.url,
    ...(raw.embeddedCredentials === true ? { embeddedCredentials: true } : {}),
    ...credCheck.fields,
    safeCustomHeaders: headerCheck.safe,
    ...(unverified ? { unverifiedTemplateHeader: true } : {}),
    literalSecretHeaderCount: literalCount + headerCheck.droppedCount,
    oauthConfigured: raw.oauthConfigured === true,
  };
}

function sanitizeStdioCommandAndArgs(
  command: string,
  rawArgs: readonly string[],
  reportedEmbedded: boolean,
): { command: string; args: string[]; embeddedSecretArg: boolean } {
  const trimmedCmd = command.trim();
  const unsafeCmd = trimmedCmd.length > 0 && !isProvenSafeMcpStdioCommand(trimmedCmd);
  const embeddedSecretArg =
    reportedEmbedded || unsafeCmd || rawArgs.some((arg) => !isProvenSafeMcpStdioArg(arg));
  return {
    command: unsafeCmd ? "<unsafe-command>" : command,
    args: embeddedSecretArg ? [] : [...rawArgs],
    embeddedSecretArg,
  };
}

function parseStdioServer(raw: Record<string, unknown>): ObservedStdioMcpServer | null {
  if (
    typeof raw.name !== "string" ||
    typeof raw.sourceField !== "string" ||
    typeof raw.command !== "string"
  ) {
    return null;
  }
  const envCheck = sanitizeAllowedStdioEnv(raw.safeEnv);
  const rawSecretEnvCount = typeof raw.secretEnvCount === "number" ? raw.secretEnvCount : 0;
  const sanitized = sanitizeStdioCommandAndArgs(
    raw.command,
    stringList(raw.args),
    raw.embeddedSecretArg === true,
  );
  return {
    kind: "stdio",
    name: raw.name,
    sourceField: raw.sourceField,
    sourceKind: raw.sourceKind === "legacy" ? "legacy" : "native",
    enabled: raw.enabled !== false,
    command: sanitized.command,
    args: sanitized.args,
    ...(sanitized.embeddedSecretArg ? { embeddedSecretArg: true } : {}),
    safeEnv: envCheck.safe,
    secretEnvCount: rawSecretEnvCount + envCheck.droppedCount,
    requiredFiles: stringList(raw.requiredFiles),
    missingFiles: stringList(raw.missingFiles),
  };
}

function parseMcpServer(raw: unknown): ObservedMcpServer | null {
  if (!isRecord(raw)) return null;
  if (raw.kind === "remote") return parseRemoteServer(raw);
  if (raw.kind === "stdio") return parseStdioServer(raw);
  return null;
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
  return raw.flatMap((d) =>
    isRecord(d) &&
    typeof d.field === "string" &&
    typeof d.path === "string" &&
    typeof d.reason === "string"
      ? [{ field: d.field, path: d.path, reason: d.reason }]
      : [],
  );
}

function parseDisabledSkillItems(raw: unknown): ReadonlyArray<{ field: string; name: string }> {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((d) =>
    isRecord(d) && typeof d.field === "string" && typeof d.name === "string"
      ? [{ field: d.field, name: d.name }]
      : [],
  );
}

function parseBundledSelection(
  raw: unknown,
): ObservedExportAgentTooling["skills"]["bundled"] | undefined {
  if (!isRecord(raw)) return undefined;
  const include = Array.isArray(raw.include) ? stringList(raw.include) : undefined;
  const exclude = Array.isArray(raw.exclude) ? stringList(raw.exclude) : undefined;
  const bundled = {
    ...(typeof raw.enabled === "boolean" ? { enabled: raw.enabled } : {}),
    ...(include ? { include } : {}),
    ...(exclude ? { exclude } : {}),
  };
  return Object.keys(bundled).length > 0 ? bundled : undefined;
}

function parseSkillsSection(
  rawSkills: Record<string, unknown>,
): ObservedExportAgentTooling["skills"] {
  const enabledSkills = Array.isArray(rawSkills.enabledSkills)
    ? rawSkills.enabledSkills.flatMap((s) => {
        const parsed = parseObservedSkill(s);
        return parsed ? [parsed] : [];
      })
    : [];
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
  agent: "openclaw" | "hermes" | "langchain-deepagents-code",
  stdout: string,
): ObservedExportAgentTooling {
  if (Buffer.byteLength(stdout, "utf8") > AGENT_TOOLING_OUTPUT_MAX_BYTES) {
    throw new Error("Agent tooling inspection output exceeded the size limit.");
  }
  const parsed: unknown = JSON.parse(stdout);
  if (!isRecord(parsed) || !isRecord(parsed.skills)) {
    throw new Error("Agent tooling inspection output is malformed.");
  }
  const mcpServers = Array.isArray(parsed.mcpServers)
    ? parsed.mcpServers.flatMap((s) => {
        const server = parseMcpServer(s);
        return server ? [server] : [];
      })
    : [];
  const rawTools = isRecord(parsed.rawTools) ? parsed.rawTools : {};
  const rawPlugins = isRecord(parsed.rawPlugins) ? parsed.rawPlugins : {};
  return {
    skills: parseSkillsSection(parsed.skills),
    mcpServers,
    ...(typeof parsed.legacyMcpConflict === "string"
      ? { legacyMcpConflict: parsed.legacyMcpConflict }
      : {}),
    toolSettings: parseToolSettingsSection(agent, rawTools, rawPlugins),
  };
}

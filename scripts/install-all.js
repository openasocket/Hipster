#!/usr/bin/env node
'use strict';

const { migrateCodexConfig } = require('./codex-config');
// Cross-platform (Windows, macOS, Linux) auto-discovery installer, harness updater,
// and Live-Glass Validation Toolchain provisioner for Hipster (Slick Sammy).
//
// 1. Syncs Hipster skills, subagents, hooks, and .mcp.json across all 8 compatible AI coding
//    agent harnesses (Claude Code, OpenAI Codex, GitHub Copilot CLI, Grok CLI, Antigravity CLI,
//    Gemini CLI, Pi / Oh My Pi, OpenCode / Kilo Code).
// 2. Discovers and provisions the user's Browser, Mobile, and Desktop live-glass validation
//    tooling (Headless Chrome/Chromium CDP, chrome-devtools-mcp across MCP-capable harnesses,
//    iOS Simulator xcrun simctl, Android adb, Electron loopback CDP, and native OS accessibility),
//    saving the capability manifest to ~/.config/hipster/environment.json.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  readRegularFileBounded,
  writeAtomicNoFollow,
  appendNoFollow,
  safeCopyTree,
  safeCopyFile,
  isPlainObject,
  resolveWinPathExts,
} = require('../lib/fs-safe');
const { syncCursorHarness, mergeCursorHooksJson } = require('./cursor-sync');
const { detectGlassTooling, writeEnvironmentManifest } = require('../hooks/glass');
const { getCrewConfigDir, validatePersonaDescriptor } = require('../hooks/ensemble');
const { atomicWriteJson } = require('../hooks/lib');
const {
  normalizeToolingMode,
  resolveInstallerToolingOptions,
  writePersistedToolingConfig,
  hipsterConfigPath,
} = require('../hooks/tooling');
const {
  normalizeAntigravityMode,
  resolveAntigravityMode,
  applyAntigravityPluginMode,
  syncAntigravityGlobalRule,
} = require('./antigravity-mode');

const ROOT = path.resolve(__dirname, '..');
const REPO_SLUG = 'openasocket/Hipster';
const REPO_URL = 'https://github.com/openasocket/Hipster';
const REPO_GIT_URL = 'https://github.com/openasocket/Hipster.git';
const MAX_PRESENCE_LINE_BYTES = 4096;
const MAX_CONFIG_BYTES = 1024 * 1024;
const UNSAFE_SPAWN_CHAR_RE = /[&|<>^%!;\r\n\0"`']/;
const CLAUDE_DEFAULT_IMPORT_LINE = '@~/.claude/CLAUDE.md';
const CLAUDE_BRIDGE_START = '<!-- crew-claude-bridge:start -->';
const CLAUDE_BRIDGE_END = '<!-- crew-claude-bridge:end -->';
const CLAUDE_PROFILE_NAME_RE = /^\.claude-[A-Za-z0-9._-]+$/;
const CHROME_DEVTOOLS_MCP_KEYCHAIN_ARGS = Object.freeze([
  '--chrome-arg=--use-mock-keychain',
  '--chrome-arg=--password-store=basic',
]);
const CHROME_DEVTOOLS_MCP_ARGS = Object.freeze([
  '-y',
  'chrome-devtools-mcp@latest',
  ...CHROME_DEVTOOLS_MCP_KEYCHAIN_ARGS,
]);

const SYNC_ITEMS = [
  'AGENTS.md',
  'README.md',
  'SPEC.md',
  'CREW_PROTOCOL.md',
  'crew-persona.json',
  'package.json',
  'plugin.json',
  'gemini-extension.json',
  '.mcp.json',
  '.crew',
  '.claude-plugin',
  '.cursor-plugin',
  'rules',
  '.codex-plugin',
  '.github',
  '.grok-plugin',
  '.opencode',
  'pi-extension',
  'agents',
  'skills',
  'hooks',
  'lib',
  'assets',
  'favicon.ico',
];

const CANONICAL_HARNESSES = Object.freeze([
  'claude',
  'codex',
  'copilot',
  'grok',
  'antigravity',
  'gemini',
  'pi',
  'opencode',
]);

const ALLOWED_HARNESSES = Object.freeze([
  ...CANONICAL_HARNESSES,
  'cursor',
]);

const ALLOWED_HARNESS_SET = new Set(ALLOWED_HARNESSES);

const HARNESS_LABELS = Object.freeze({
  claude: 'Claude Code',
  codex: 'OpenAI Codex',
  copilot: 'GitHub Copilot CLI',
  grok: 'Grok CLI',
  antigravity: 'Antigravity CLI',
  gemini: 'Gemini CLI',
  pi: 'Pi / Oh My Pi',
  opencode: 'OpenCode / Kilo',
  cursor: 'Cursor',
});

function parseHarnessList(rawValue, flagName = '--harness') {
  if (typeof rawValue !== 'string' || !rawValue.trim()) {
    throw new Error(`Invalid ${flagName}: expected one or more of ${ALLOWED_HARNESSES.join(', ')}`);
  }
  const seen = new Set();
  const parsed = [];
  for (const rawToken of rawValue.split(',')) {
    const id = rawToken.trim().toLowerCase();
    if (!id) {
      throw new Error(`Invalid ${flagName}: empty harness value (allowed: ${ALLOWED_HARNESSES.join(', ')})`);
    }
    if (!ALLOWED_HARNESS_SET.has(id)) {
      throw new Error(`Invalid ${flagName}: unknown harness "${rawToken.trim()}" (allowed: ${ALLOWED_HARNESSES.join(', ')})`);
    }
    if (!seen.has(id)) {
      seen.add(id);
      parsed.push(id);
    }
  }
  return parsed;
}

function normalizeSelectedHarnesses(harnesses, flagName = '--harness') {
  if (harnesses === undefined || harnesses === null) return null;
  const items = Array.isArray(harnesses) ? harnesses : [harnesses];
  if (items.length === 0) {
    throw new Error(`Invalid ${flagName}: expected one or more of ${ALLOWED_HARNESSES.join(', ')}`);
  }
  const seen = new Set();
  const normalized = [];
  for (const entry of items) {
    if (typeof entry !== 'string') {
      throw new Error(`Invalid ${flagName}: expected string harness name (allowed: ${ALLOWED_HARNESSES.join(', ')})`);
    }
    for (const id of parseHarnessList(entry, flagName)) {
      if (!seen.has(id)) {
        seen.add(id);
        normalized.push(id);
      }
    }
  }
  return normalized;
}

function readCurrentVersion() {
  try {
    const raw = readRegularFileBounded(path.join(ROOT, 'package.json'), 64 * 1024, 'package.json', ROOT);
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) return '0.2.1';
    return (typeof parsed.version === 'string' && parsed.version.trim()) ? parsed.version.trim() : '0.2.1';
  } catch {
    return '0.2.1';
  }
}

function getHomeDir(env = process.env) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

function findBinaryOnPath(binaryName, env = process.env) {
  const safeEnv = env || process.env;
  const isWin = process.platform === 'win32';
  const home = getHomeDir(safeEnv);
  const pathSep = isWin ? ';' : ':';
  const explicitEmptyPath = Object.prototype.hasOwnProperty.call(safeEnv, 'PATH') && String(safeEnv.PATH) === '';
  const rawDirs = (safeEnv.PATH || '').split(pathSep).filter(Boolean);
  const homeExtraDirs = isWin
    ? [
        path.join(home, '.grok', 'bin'),
        path.join(home, 'AppData', 'Roaming', 'npm'),
        path.join(home, 'AppData', 'Local', 'Programs'),
      ]
    : [
        path.join(home, '.grok', 'bin'),
        path.join(home, '.local', 'bin'),
      ];
  const systemExtraDirs = isWin || explicitEmptyPath ? [] : ['/opt/homebrew/bin', '/usr/local/bin'];
  const searchDirs = [...new Set([...rawDirs, ...homeExtraDirs, ...systemExtraDirs])];
  const exts = isWin ? resolveWinPathExts(safeEnv) : [''];

  for (const dir of searchDirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, isWin ? `${binaryName}${ext}` : binaryName);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (!isWin) {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      } catch {
        continue;
      }
    }
  }
  return null;
}

function validateWindowsShimPath(targetPath, platform = process.platform) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error('Invalid Windows shim target: expected non-empty path');
  }
  if (/[\x00-\x1f]/.test(targetPath)) {
    throw new Error('Invalid Windows shim target: control characters are forbidden');
  }
  if (/["%]/.test(targetPath)) {
    throw new Error('Invalid Windows shim target: quotes and % variables are forbidden');
  }
  if (/\\$/.test(targetPath)) {
    throw new Error('Invalid Windows shim target: trailing backslash is forbidden');
  }
  if (platform !== 'win32' && /\\/.test(targetPath)) {
    throw new Error('Invalid Windows shim target: backslash is forbidden on POSIX');
  }
  return targetPath;
}

function formatWindowsCmdShim(targetPath, platform = process.platform) {
  const validated = validateWindowsShimPath(targetPath, platform);
  return `@echo off\r\nnode "${validated}" %*\r\n`;
}

function resolveCmdShim(cmdPath) {
  if (typeof cmdPath !== 'string' || !cmdPath.trim() || /[\r\n\0]/.test(cmdPath)) {
    throw new Error('Invalid .cmd/.bat shim path');
  }
  const resolvedShim = path.resolve(cmdPath);
  const shimDir = path.dirname(resolvedShim);
  const raw = readRegularFileBounded(resolvedShim, 64 * 1024, 'cmd shim');

  const match = raw.match(/(?:%dp0%|%~dp0)[\\/]([^"\r\n]+?\.(?:js|cjs|mjs))(?=["'\s]|$)/i);
  if (!match) {
    throw new Error(`Refused .cmd/.bat shim without contained JS entrypoint: ${resolvedShim}`);
  }
  const relRaw = match[1].trim();
  if (!relRaw || UNSAFE_SPAWN_CHAR_RE.test(relRaw)) {
    throw new Error(`Refused unsafe entrypoint in .cmd/.bat shim: ${resolvedShim}`);
  }
  const relPosix = relRaw.replace(/\\/g, '/');
  const resolvedEntry = path.resolve(shimDir, relPosix);
  const relFromShimDir = path.relative(shimDir, resolvedEntry);
  if (!relFromShimDir || relFromShimDir.startsWith('..') || path.isAbsolute(relFromShimDir)) {
    throw new Error(`Refused escaped .cmd/.bat shim entrypoint: ${resolvedShim}`);
  }
  assertNoAncestorSymlinks(resolvedEntry, 'cmd shim entrypoint', shimDir);
  const st = fs.lstatSync(resolvedEntry);
  if (!st.isFile()) {
    throw new Error(`Expected regular file for .cmd/.bat shim entrypoint: ${resolvedEntry}`);
  }
  return resolvedEntry;
}

function buildSafeSpawnSpec(binPath, args = []) {
  if (typeof binPath !== 'string' || !binPath.trim()) {
    throw new Error('Invalid executable path: expected non-empty string');
  }
  if (UNSAFE_SPAWN_CHAR_RE.test(binPath)) {
    throw new Error(`Refused unsafe characters in executable path: ${binPath}`);
  }
  if (/[.\s\\]$/.test(binPath)) {
    throw new Error(`Refused trailing dot, space, or backslash on executable path: ${binPath}`);
  }
  if (!Array.isArray(args)) {
    throw new Error('Invalid spawn args: expected array');
  }
  const cleanArgs = args.map((a) => {
    if (typeof a !== 'string') {
      throw new Error('Invalid spawn argument: expected string');
    }
    if (UNSAFE_SPAWN_CHAR_RE.test(a)) {
      throw new Error(`Refused unsafe characters in spawn argument: ${a.slice(0, 64)}`);
    }
    return a;
  });

  if (/\.(?:cmd|bat)$/i.test(binPath)) {
    const entry = resolveCmdShim(binPath);
    return { command: process.execPath, args: [entry, ...cleanArgs], shell: false };
  }
  return { command: binPath, args: cleanArgs, shell: false };
}

function runCliSafe(binPath, args, env = process.env, timeoutMs = 25000, cwd = ROOT) {
  if (!binPath || !Array.isArray(args)) return { ok: false, status: -1, stdout: '', stderr: 'invalid command' };
  let spec;
  try {
    spec = buildSafeSpawnSpec(binPath, args);
  } catch (err) {
    return { ok: false, status: -1, stdout: '', stderr: err && err.message ? err.message : 'invalid command' };
  }
  const res = spawnSync(spec.command, spec.args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: res.status === 0,
    status: res.status ?? -1,
    stdout: String(res.stdout || '').trim(),
    stderr: String(res.stderr || '').trim(),
  };
}

function copyTreeFiltered(srcDir, destDir, stopDir = null) {
  assertNoAncestorSymlinks(destDir, 'plugin destination', stopDir);
  assertNoSymlinksInTree(destDir, 'plugin destination');
  fs.mkdirSync(destDir, { recursive: true });
  for (const item of SYNC_ITEMS) {
    const srcPath = path.join(srcDir, item);
    if (!fs.existsSync(srcPath)) continue;
    const destPath = path.join(destDir, item);
    safeCopyTree(srcPath, destPath, item, stopDir);
  }
}

function getLatestCommitSha() {
  const gitBin = findBinaryOnPath('git');
  if (!gitBin) return '';
  const res = runCliSafe(gitBin, ['rev-parse', 'HEAD'], process.env, 5000);
  return res.ok ? res.stdout.slice(0, 40) : '';
}

function readJsonObjectOrDefault(filePath, maxBytes, label, defaultObj, stopDir = null) {
  assertNoAncestorSymlinks(filePath, label, stopDir);
  let raw;
  try {
    raw = readRegularFileBounded(filePath, maxBytes, label, stopDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return defaultObj;
    throw err;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Invalid JSON in ${label}: file is empty`);
  }
  const parsed = JSON.parse(trimmed);
  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid JSON in ${label}: expected JSON object`);
  }
  return parsed;
}

function ensureChromeDevtoolsKeychainArgs(args) {
  if (!Array.isArray(args)) return { args, changed: false };
  if (!args.some((a) => /chrome-devtools-mcp(?:@[^\s]+)?$/i.test(String(a)))) {
    return { args: [...args], changed: false };
  }
  const next = [...args];
  let changed = false;
  if (!next.some((a) => /^--(?:chrome-arg|chromeArg)=--use-mock-keychain$/i.test(String(a)))) {
    next.push('--chrome-arg=--use-mock-keychain');
    changed = true;
  }
  if (!next.some((a) => /^--(?:chrome-arg|chromeArg)=--password-store=basic$/i.test(String(a)))) {
    next.push('--chrome-arg=--password-store=basic');
    changed = true;
  }
  return { args: next, changed };
}

function ensureJsonMcpServer(jsonFilePath, serverName, serverSpec, stopDir = null, options = {}) {
  const label = path.basename(jsonFilePath);
  const createIfMissing = options.createIfMissing !== false;
  const data = readJsonObjectOrDefault(jsonFilePath, MAX_CONFIG_BYTES, label, null, stopDir);
  if (data === null) {
    if (!createIfMissing) return false;
    const fresh = { mcpServers: { [serverName]: serverSpec } };
    writeAtomicNoFollow(jsonFilePath, JSON.stringify(fresh, null, 2) + '\n', label, 0o644, stopDir);
    return true;
  }
  if (data.mcpServers !== undefined && !isPlainObject(data.mcpServers)) {
    throw new Error(`Invalid JSON in ${label}: mcpServers must be an object`);
  }
  data.mcpServers = isPlainObject(data.mcpServers) ? data.mcpServers : {};
  if (!data.mcpServers[serverName]) {
    if (!createIfMissing) return false;
    data.mcpServers[serverName] = serverSpec;
    writeAtomicNoFollow(jsonFilePath, JSON.stringify(data, null, 2) + '\n', label, 0o644, stopDir);
    return true;
  }
  const existing = data.mcpServers[serverName];
  if (isPlainObject(existing) && Array.isArray(existing.args)) {
    const upgraded = ensureChromeDevtoolsKeychainArgs(existing.args);
    if (upgraded.changed) {
      existing.args = upgraded.args;
      writeAtomicNoFollow(jsonFilePath, JSON.stringify(data, null, 2) + '\n', label, 0o644, stopDir);
      return true;
    }
  }
  return false;
}

function stripTomlComment(line) {
  let inDouble = false;
  let inSingle = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
    } else if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlQuotedString(text, startIdx, label = '[plugins].enabled') {
  const quote = text[startIdx];
  let pos = startIdx + 1;
  let value = '';
  if (quote === "'") {
    while (pos < text.length && text[pos] !== "'") {
      if (text[pos] === '\n' || text[pos] === '\r') {
        throw new Error(`Unterminated literal string in ${label}`);
      }
      value += text[pos];
      pos += 1;
    }
    if (pos >= text.length) {
      throw new Error(`Unterminated literal string in ${label}`);
    }
    return { value, nextPos: pos + 1 };
  }

  while (pos < text.length) {
    const ch = text[pos];
    if (ch === '"') {
      return { value, nextPos: pos + 1 };
    }
    if (ch === '\n' || ch === '\r') {
      throw new Error(`Unterminated string in ${label}`);
    }
    if (ch === '\\') {
      pos += 1;
      if (pos >= text.length) {
        throw new Error(`Unterminated escape sequence in ${label}`);
      }
      const esc = text[pos];
      if (esc === '"' || esc === '\\') value += esc;
      else if (esc === 'n') value += '\n';
      else if (esc === 'r') value += '\r';
      else if (esc === 't') value += '\t';
      else if (esc === 'b') value += '\b';
      else if (esc === 'f') value += '\f';
      else if (esc === 'u' && pos + 4 < text.length) {
        const hex = text.slice(pos + 1, pos + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error(`Invalid \\u escape in ${label}`);
        value += String.fromCharCode(parseInt(hex, 16));
        pos += 4;
      } else if (esc === 'U' && pos + 8 < text.length) {
        const hex = text.slice(pos + 1, pos + 9);
        if (!/^[0-9a-fA-F]{8}$/.test(hex)) throw new Error(`Invalid \\U escape in ${label}`);
        value += String.fromCodePoint(parseInt(hex, 16));
        pos += 8;
      } else {
        throw new Error(`Invalid escape sequence \\${esc} in ${label}`);
      }
      pos += 1;
      continue;
    }
    value += ch;
    pos += 1;
  }
  throw new Error(`Unterminated string in ${label}`);
}

function scanTomlStringArray(text, label = '[plugins].enabled') {
  let pos = 0;
  while (pos < text.length && /\s/.test(text[pos])) pos += 1;
  if (text[pos] !== '[') {
    throw new Error(`Invalid TOML in ${label}: must be an array`);
  }
  pos += 1;
  const items = [];
  let expectingValueOrEnd = true;

  while (pos < text.length) {
    while (pos < text.length && /\s/.test(text[pos])) pos += 1;
    if (pos >= text.length) {
      return { complete: false, items };
    }
    const ch = text[pos];
    if (ch === ']') {
      pos += 1;
      while (pos < text.length && /\s/.test(text[pos])) pos += 1;
      if (pos < text.length) {
        throw new Error(`Unexpected trailing content after ${label} array`);
      }
      return { complete: true, items };
    }
    if (!expectingValueOrEnd) {
      if (ch === ',') {
        pos += 1;
        expectingValueOrEnd = true;
        continue;
      }
      throw new Error(`Expected comma or ] in ${label} array`);
    }
    if (ch === '"' || ch === "'") {
      const parsed = parseTomlQuotedString(text, pos, label);
      items.push(parsed.value);
      pos = parsed.nextPos;
      expectingValueOrEnd = false;
      continue;
    }
    throw new Error(`Invalid non-string element in ${label} array`);
  }
  return { complete: false, items };
}

function ensureCodexChromeDevtoolsToml(tomlContent, { createIfMissing = true } = {}) {
  const text = String(tomlContent || '');
  const lines = text.split(/\r?\n/);
  const isChromeDevtoolsTable = (name) => /^mcp_servers\.(?:chrome-devtools|"chrome-devtools"|'chrome-devtools')$/i.test(name);

  let inTarget = false;
  let sawTarget = false;
  let inArray = false;
  let arrayStartLine = -1;
  let arrayBuf = '';

  for (let i = 0; i < lines.length; i += 1) {
    const stripped = stripTomlComment(lines[i]);
    const trimmed = stripped.trim();

    if (inArray) {
      arrayBuf += '\n' + stripped;
      let scan;
      try {
        scan = scanTomlStringArray(arrayBuf, '[mcp_servers.chrome-devtools].args');
      } catch {
        return { content: text, changed: false, action: null };
      }
      if (scan.complete) {
        const upgraded = ensureChromeDevtoolsKeychainArgs(scan.items);
        if (!upgraded.changed) {
          return { content: text, changed: false, action: null };
        }
        const replacement = `args = [${upgraded.args.map((a) => JSON.stringify(a)).join(', ')}]`;
        const nextLines = [
          ...lines.slice(0, arrayStartLine),
          replacement,
          ...lines.slice(i + 1),
        ];
        return { content: nextLines.join('\n'), changed: true, action: 'upgraded chrome-devtools MCP' };
      }
      continue;
    }

    const tableMatch = trimmed.match(/^(?:\[\[([^\[\]]+)\]\]|\[([^\[\]]+)\])$/);
    if (tableMatch) {
      const isArrayTable = Boolean(tableMatch[1]);
      const tableName = (tableMatch[1] || tableMatch[2] || '').trim();
      inTarget = !isArrayTable && isChromeDevtoolsTable(tableName);
      if (inTarget) sawTarget = true;
      continue;
    }

    if (inTarget && /^args\s*=/.test(trimmed)) {
      const eqIdx = stripped.indexOf('=');
      const rhs = stripped.slice(eqIdx + 1).trim();
      if (!rhs.startsWith('[')) {
        return { content: text, changed: false, action: null };
      }
      let scan;
      try {
        scan = scanTomlStringArray(rhs, '[mcp_servers.chrome-devtools].args');
      } catch {
        return { content: text, changed: false, action: null };
      }
      if (scan.complete) {
        const upgraded = ensureChromeDevtoolsKeychainArgs(scan.items);
        if (!upgraded.changed) {
          return { content: text, changed: false, action: null };
        }
        const replacement = `args = [${upgraded.args.map((a) => JSON.stringify(a)).join(', ')}]`;
        const nextLines = [...lines];
        nextLines[i] = replacement;
        return { content: nextLines.join('\n'), changed: true, action: 'upgraded chrome-devtools MCP' };
      }
      inArray = true;
      arrayStartLine = i;
      arrayBuf = rhs;
    }
  }

  if (!sawTarget && createIfMissing) {
    const formattedArgs = CHROME_DEVTOOLS_MCP_ARGS.map((a) => JSON.stringify(a)).join(', ');
    const section = `[mcp_servers.chrome-devtools]\ncommand = "npx"\nargs = [${formattedArgs}]\n`;
    const next = text.trim() ? `${text.trimEnd()}\n\n${section}` : section;
    return { content: next, changed: true, action: 'wired chrome-devtools MCP' };
  }

  return { content: text, changed: false, action: null };
}

function mergeGrokEnabledPluginsToml(tomlContent, pluginId) {
  if (typeof pluginId !== 'string' || !pluginId.trim() || /[\r\n\0"']/.test(pluginId)) {
    throw new Error('Invalid pluginId for Grok config.toml');
  }
  const cleanPluginId = pluginId.trim();
  const text = String(tomlContent || '');
  const lines = text.split('\n');

  const collected = [];
  const seen = new Set();
  const addPlugin = (val) => {
    const clean = String(val || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      collected.push(clean);
    }
  };

  let inPlugins = false;
  let sawPluginsSection = false;
  let pluginsEndLine = lines.length;
  let inArray = false;
  let arrayStartLine = -1;
  let arrayBuf = '';
  let sawEnabledInPlugins = false;
  let insertLine = -1;
  const removedLines = new Set();

  for (let i = 0; i < lines.length; i += 1) {
    const stripped = stripTomlComment(lines[i]);
    const trimmed = stripped.trim();

    if (inArray) {
      arrayBuf += '\n' + stripped;
      const scan = scanTomlStringArray(arrayBuf);
      if (scan.complete) {
        for (const item of scan.items) addPlugin(item);
        if (insertLine === -1) insertLine = arrayStartLine;
        for (let k = arrayStartLine; k <= i; k += 1) removedLines.add(k);
        inArray = false;
        arrayStartLine = -1;
        arrayBuf = '';
      }
      continue;
    }

    const tableMatch = trimmed.match(/^(?:\[\[([^\[\]]+)\]\]|\[([^\[\]]+)\])$/);
    if (tableMatch) {
      if (inPlugins && pluginsEndLine === lines.length) {
        pluginsEndLine = i;
      }
      const isArrayTable = Boolean(tableMatch[1]);
      const tableName = (tableMatch[1] || tableMatch[2] || '').trim();
      inPlugins = !isArrayTable && tableName === 'plugins';
      if (inPlugins) {
        sawPluginsSection = true;
        pluginsEndLine = lines.length;
        sawEnabledInPlugins = false;
      }
      continue;
    }

    if (inPlugins && /^enabled\s*=/.test(trimmed)) {
      const eqIdx = stripped.indexOf('=');
      const rhs = stripped.slice(eqIdx + 1).trim();
      if (!rhs.startsWith('[')) {
        throw new Error('Invalid TOML in [plugins]: enabled must be an array');
      }
      sawEnabledInPlugins = true;
      arrayStartLine = i;
      arrayBuf = rhs;
      const scan = scanTomlStringArray(arrayBuf);
      if (scan.complete) {
        for (const item of scan.items) addPlugin(item);
        if (insertLine === -1) insertLine = i;
        removedLines.add(i);
        arrayStartLine = -1;
        arrayBuf = '';
      } else {
        inArray = true;
      }
      continue;
    }

    if (inPlugins && sawEnabledInPlugins) {
      if (/^(?:"(?:\\.|[^"\\])*"|'(?:[^']*)')\s*,?\s*$/.test(trimmed)) {
        const orphan = scanTomlStringArray(`[${trimmed.replace(/,\s*$/, '')}]`);
        for (const item of orphan.items) addPlugin(item);
        removedLines.add(i);
        continue;
      }
      if (trimmed === ']') {
        removedLines.add(i);
        continue;
      }
    }
  }

  if (inArray) {
    throw new Error('Unclosed array for [plugins].enabled');
  }

  addPlugin(cleanPluginId);
  const formattedArray = `enabled = [${collected.map((p) => JSON.stringify(p)).join(', ')}]`;

  if (!sawPluginsSection) {
    if (!text.trim()) {
      return `[plugins]\n${formattedArray}\n`;
    }
    return `${text.trimEnd()}\n\n[plugins]\n${formattedArray}\n`;
  }

  const out = [];
  if (insertLine !== -1) {
    for (let i = 0; i < lines.length; i += 1) {
      if (i === insertLine) out.push(formattedArray);
      if (!removedLines.has(i)) out.push(lines[i]);
    }
  } else {
    let insertAt = pluginsEndLine;
    while (insertAt > 0 && !lines[insertAt - 1].trim()) {
      insertAt -= 1;
    }
    for (let i = 0; i < lines.length; i += 1) {
      if (i === insertAt) out.push(formattedArray);
      out.push(lines[i]);
    }
    if (insertAt === lines.length) out.push(formattedArray);
  }
  return out.join('\n');
}

function lstatExists(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

function resolveStopDir(targetRoot, home) {
  const resolvedHome = path.resolve(home);
  const resolvedTarget = path.resolve(targetRoot);
  const insideHome =
    resolvedTarget === resolvedHome || resolvedTarget.startsWith(`${resolvedHome}${path.sep}`);
  return insideHome ? resolvedHome : path.dirname(resolvedTarget);
}

function isClaudeProfileDirectory(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    for (const marker of ['settings.json', '.claude.json', 'plugins', 'projects']) {
      if (lstatExists(path.join(dirPath, marker))) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function discoverClaudeConfigRoots(home, env, binPath) {
  const explicit = env && typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim()
    ? env.CLAUDE_CONFIG_DIR.trim()
    : '';
  if (explicit) {
    const root = path.resolve(explicit);
    return lstatExists(root) || binPath ? [root] : [];
  }

  const roots = [];
  const defaultRoot = path.join(home, '.claude');
  if (lstatExists(defaultRoot) || binPath) {
    roots.push(defaultRoot);
  }

  try {
    const homeSt = fs.lstatSync(home);
    if (!homeSt.isSymbolicLink() && homeSt.isDirectory()) {
      const entries = fs.readdirSync(home).sort();
      for (const name of entries) {
        if (!CLAUDE_PROFILE_NAME_RE.test(name)) continue;
        const candidate = path.join(home, name);
        if (isClaudeProfileDirectory(candidate)) {
          roots.push(candidate);
        }
      }
    }
  } catch {
    // Ignore unreadable home directory
  }

  return roots;
}

function hasClaudeDefaultImport(text, defaultClaudeRoot = null) {
  const src = String(text || '');
  const resolvedDefaultMd =
    typeof defaultClaudeRoot === 'string' && defaultClaudeRoot.trim()
      ? path.join(path.resolve(defaultClaudeRoot.trim()), 'CLAUDE.md')
      : '';
  for (const rawLine of src.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('@')) continue;
    const ref = line.slice(1).trim();
    if (
      ref === '~/.claude/CLAUDE.md' ||
      ref === '$HOME/.claude/CLAUDE.md' ||
      (resolvedDefaultMd && ref === resolvedDefaultMd)
    ) {
      return true;
    }
  }
  return false;
}

function stripMarkedBridgeBlocksLinear(text, startMarker, endMarker) {
  const src = String(text || '');
  let out = '';
  let pos = 0;
  while (pos < src.length) {
    const startIdx = src.indexOf(startMarker, pos);
    if (startIdx === -1) {
      out += src.slice(pos);
      break;
    }
    const endIdx = src.indexOf(endMarker, startIdx + startMarker.length);
    if (endIdx === -1) {
      out += src.slice(pos);
      break;
    }
    const sliceEnd = startIdx > pos && src[startIdx - 1] === '\n' ? startIdx - 1 : startIdx;
    out += src.slice(pos, sliceEnd);
    out += '\n';
    let nextPos = endIdx + endMarker.length;
    if (nextPos < src.length && src[nextPos] === '\n') {
      nextPos += 1;
    }
    pos = nextPos;
  }
  return out;
}

function collapseExtraBlankLines(text) {
  const lines = String(text || '').split('\r\n').join('\n').split('\n');
  const out = [];
  let blankRun = 0;
  for (const line of lines) {
    if (line === '') {
      blankRun += 1;
      if (blankRun <= 1) out.push(line);
    } else {
      blankRun = 0;
      out.push(line);
    }
  }
  return out.join('\n');
}

function syncSecondaryClaudeMdHygiene(claudeRoot, defaultClaudeRoot, stopDir = null, env = process.env) {
  if (typeof claudeRoot !== 'string' || !claudeRoot.trim() || claudeRoot.includes('\0')) {
    throw new Error('Invalid Claude config root');
  }
  const resolvedRoot = path.resolve(claudeRoot.trim());
  const claudeMdPath = path.join(resolvedRoot, 'CLAUDE.md');
  assertNoAncestorSymlinks(claudeMdPath, 'Claude CLAUDE.md', stopDir);
  const existingStat = assertNotSymlinkIfExists(claudeMdPath, 'Claude CLAUDE.md');
  if (existingStat && !existingStat.isFile()) {
    throw new Error(`Invalid Claude CLAUDE.md: must be a regular file (${claudeMdPath})`);
  }

  const resolvedDefault =
    typeof defaultClaudeRoot === 'string' && defaultClaudeRoot.trim()
      ? path.resolve(defaultClaudeRoot.trim())
      : '';
  if (!resolvedDefault || resolvedRoot === resolvedDefault) {
    return {
      changed: false,
      inheritedDefaultClaudeMd: false,
      deduplicatedBridge: false,
      path: claudeMdPath,
    };
  }

  if (String((env && env.CREW_CLAUDE_NO_IMPORT) || '').trim() === '1') {
    return {
      changed: false,
      inheritedDefaultClaudeMd: false,
      deduplicatedBridge: false,
      path: claudeMdPath,
    };
  }

  let defaultClaudeMdExists = false;
  let defaultHasCrewBridge = false;
  try {
    const defMdPath = path.join(resolvedDefault, 'CLAUDE.md');
    const defStopDir = resolveStopDir(defMdPath, path.dirname(resolvedDefault));
    assertNoAncestorSymlinks(defMdPath, 'Default Claude CLAUDE.md', defStopDir);
    const defSt = assertNotSymlinkIfExists(defMdPath, 'Default Claude CLAUDE.md');
    if (defSt && defSt.isFile() && defSt.size > 0 && defSt.size <= MAX_CONFIG_BYTES) {
      const defText = readRegularFileBounded(defMdPath, MAX_CONFIG_BYTES, 'Default Claude CLAUDE.md', defStopDir);
      defaultClaudeMdExists = Boolean(defText.trim());
      defaultHasCrewBridge = defText.includes(CLAUDE_BRIDGE_START) && defText.includes(CLAUDE_BRIDGE_END);
    }
  } catch {
    defaultClaudeMdExists = false;
    defaultHasCrewBridge = false;
  }

  if (!defaultClaudeMdExists) {
    return {
      changed: false,
      inheritedDefaultClaudeMd: false,
      deduplicatedBridge: false,
      path: claudeMdPath,
    };
  }

  const existing = existingStat
    ? readRegularFileBounded(claudeMdPath, MAX_CONFIG_BYTES, 'Claude CLAUDE.md', stopDir)
    : '';
  let body = existing;
  let deduplicatedBridge = false;
  if (defaultHasCrewBridge && body.includes(CLAUDE_BRIDGE_START) && body.includes(CLAUDE_BRIDGE_END)) {
    body = stripMarkedBridgeBlocksLinear(body, CLAUDE_BRIDGE_START, CLAUDE_BRIDGE_END);
    deduplicatedBridge = true;
  }
  body = collapseExtraBlankLines(body).trim();
  if (!hasClaudeDefaultImport(body, resolvedDefault)) {
    body = body ? `${CLAUDE_DEFAULT_IMPORT_LINE}\n\n${body}` : CLAUDE_DEFAULT_IMPORT_LINE;
  }
  const next = `${body}\n`;
  if (next === existing) {
    return {
      changed: false,
      inheritedDefaultClaudeMd: true,
      deduplicatedBridge: false,
      path: claudeMdPath,
    };
  }
  writeAtomicNoFollow(claudeMdPath, next, 'Claude CLAUDE.md', 0o600, stopDir);
  return {
    changed: true,
    inheritedDefaultClaudeMd: true,
    deduplicatedBridge,
    path: claudeMdPath,
  };
}

function syncSingleClaudeConfigRoot(claudeRoot, binPath, home, version, commitSha, opts) {
  const stopDir = resolveStopDir(claudeRoot, home);
  assertNoAncestorSymlinks(claudeRoot, 'claude root', stopDir);
  const rootSt = assertNotSymlinkIfExists(claudeRoot, 'claude root');
  if (rootSt && !rootSt.isDirectory()) {
    throw new Error(`Invalid claude root: must be a directory (${claudeRoot})`);
  }
  fs.mkdirSync(claudeRoot, { recursive: true });

  const actions = [];
  if (binPath) {
    const cliEnv = { ...opts.env, CLAUDE_CONFIG_DIR: claudeRoot };
    runCliSafe(binPath, ['plugin', 'marketplace', 'add', REPO_SLUG], cliEnv);
    runCliSafe(binPath, ['plugin', 'marketplace', 'update', 'hipster'], cliEnv);
    const up = runCliSafe(binPath, ['plugin', 'update', 'hipster@hipster'], cliEnv);
    if (!up.ok) {
      runCliSafe(binPath, ['plugin', 'install', 'hipster@hipster'], cliEnv);
    }
    actions.push('CLI updated');
  }

  const pluginsRoot = path.join(claudeRoot, 'plugins');
  assertNoAncestorSymlinks(pluginsRoot, 'claude plugins root', claudeRoot);
  fs.mkdirSync(pluginsRoot, { recursive: true });

  const nowIso = new Date().toISOString();
  const mpDir = path.join(pluginsRoot, 'marketplaces', 'hipster');
  copyTreeFiltered(ROOT, mpDir, claudeRoot);

  const cacheParent = path.join(pluginsRoot, 'cache', 'hipster', 'hipster');
  const targetCacheDir = path.join(cacheParent, version);
  copyTreeFiltered(ROOT, targetCacheDir, claudeRoot);
  if (fs.existsSync(cacheParent)) {
    for (const sub of fs.readdirSync(cacheParent)) {
      const subPath = path.join(cacheParent, sub);
      const st = assertNotSymlinkIfExists(subPath, 'claude cache entry');
      if (sub !== version && st && st.isDirectory()) {
        copyTreeFiltered(ROOT, subPath, claudeRoot);
      }
    }
  }

  const knownMpFile = path.join(pluginsRoot, 'known_marketplaces.json');
  const known = readJsonObjectOrDefault(knownMpFile, MAX_CONFIG_BYTES, 'known_marketplaces.json', {}, claudeRoot);
  known.hipster = {
    source: { source: 'github', repo: REPO_SLUG },
    installLocation: mpDir,
    lastUpdated: nowIso,
  };
  writeAtomicNoFollow(knownMpFile, JSON.stringify(known, null, 2) + '\n', 'known_marketplaces.json', 0o644, claudeRoot);

  const installedFile = path.join(pluginsRoot, 'installed_plugins.json');
  const installedData = readJsonObjectOrDefault(
    installedFile,
    MAX_CONFIG_BYTES,
    'installed_plugins.json',
    { version: 2, plugins: {} },
    claudeRoot
  );
  if (installedData.plugins !== undefined && !isPlainObject(installedData.plugins)) {
    throw new Error('Invalid JSON in installed_plugins.json: plugins must be an object');
  }
  installedData.plugins = isPlainObject(installedData.plugins) ? installedData.plugins : {};
  const prevEntry = Array.isArray(installedData.plugins['hipster@hipster']) && installedData.plugins['hipster@hipster'][0];
  installedData.plugins['hipster@hipster'] = [
    {
      scope: (prevEntry && prevEntry.scope) || 'user',
      installPath: targetCacheDir,
      version,
      installedAt: (prevEntry && prevEntry.installedAt) || nowIso,
      lastUpdated: nowIso,
      ...(commitSha ? { gitCommitSha: commitSha } : {}),
    },
  ];
  writeAtomicNoFollow(installedFile, JSON.stringify(installedData, null, 2) + '\n', 'installed_plugins.json', 0o644, claudeRoot);

  const settingsFile = path.join(claudeRoot, 'settings.json');
  const settings = readJsonObjectOrDefault(settingsFile, MAX_CONFIG_BYTES, 'settings.json', {}, claudeRoot);
  if (settings.enabledPlugins !== undefined && !isPlainObject(settings.enabledPlugins)) {
    throw new Error('Invalid JSON in settings.json: enabledPlugins must be an object');
  }
  if (settings.extraKnownMarketplaces !== undefined && !isPlainObject(settings.extraKnownMarketplaces)) {
    throw new Error('Invalid JSON in settings.json: extraKnownMarketplaces must be an object');
  }
  settings.enabledPlugins = isPlainObject(settings.enabledPlugins) ? settings.enabledPlugins : {};
  settings.enabledPlugins['hipster@hipster'] = opts.noHooks ? false : true;
  settings.extraKnownMarketplaces = isPlainObject(settings.extraKnownMarketplaces) ? settings.extraKnownMarketplaces : {};
  settings.extraKnownMarketplaces.hipster = {
    source: { source: 'github', repo: REPO_SLUG },
  };
  writeAtomicNoFollow(settingsFile, JSON.stringify(settings, null, 2) + '\n', 'settings.json', 0o600, claudeRoot);

  const claudeMdRes = syncSecondaryClaudeMdHygiene(claudeRoot, path.join(home, '.claude'), stopDir, opts.env);
  if (claudeMdRes.changed) {
    actions.push(claudeMdRes.deduplicatedBridge ? '@~/.claude/CLAUDE.md linked + bridge deduped' : '@~/.claude/CLAUDE.md linked');
  }

  actions.push(`cache + .mcp.json synced -> v${version}${opts.noHooks ? ' (managed --no-hooks)' : ''}`);
  return { actions, claudeRoot };
}

function syncClaudeCode(binPath, home, version, commitSha, opts) {
  const roots = discoverClaudeConfigRoots(home, opts.env, binPath);
  if (roots.length === 0) return { id: 'claude', harness: HARNESS_LABELS.claude, detected: false, action: 'skipped (not installed)' };
  const profileSuffix = roots.length > 1
    ? ` across ${roots.length} profiles (${roots.map((r) => path.basename(r)).join(', ')})`
    : '';
  if (opts.dryRun) {
    return {
      id: 'claude',
      harness: HARNESS_LABELS.claude,
      detected: true,
      binary: binPath || roots[0],
      profiles: roots,
      action: `would update to v${version}${profileSuffix} + wire .mcp.json (chrome-devtools)`,
    };
  }

  let primaryActions = [];
  for (let i = 0; i < roots.length; i += 1) {
    const synced = syncSingleClaudeConfigRoot(roots[i], binPath, home, version, commitSha, opts);
    if (i === 0) primaryActions = synced.actions;
  }

  return {
    id: 'claude',
    harness: HARNESS_LABELS.claude,
    detected: true,
    binary: binPath || roots[0],
    profiles: roots,
    action: `${primaryActions.join(' · ')}${profileSuffix}`,
  };
}

function syncCodex(binPath, home, version, opts) {
  migrateCodexConfig({ home, env: opts.env, binary: binPath, dryRun: opts.dryRun });
  const codexRoot = opts.env.CODEX_HOME || path.join(home, '.codex');
  const stopDir = opts.env.CODEX_HOME ? null : home;
  const hasDir = fs.existsSync(codexRoot);
  if (!binPath && !hasDir) return { id: 'codex', harness: HARNESS_LABELS.codex, detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { id: 'codex', harness: HARNESS_LABELS.codex, detected: true, binary: binPath || codexRoot, action: `would update to v${version} + wire chrome-devtools MCP` };
  }

  assertNoAncestorSymlinks(codexRoot, 'codex root', stopDir);
  fs.mkdirSync(codexRoot, { recursive: true });

  const actions = [];
  if (binPath) {
    runCliSafe(binPath, ['plugin', 'marketplace', 'add', REPO_SLUG], opts.env);
    runCliSafe(binPath, ['plugin', 'add', 'hipster@hipster'], opts.env);
  }

  const cacheParent = path.join(codexRoot, 'plugins', 'cache', 'hipster', 'hipster');
  const targetCacheDir = path.join(cacheParent, version);
  copyTreeFiltered(ROOT, targetCacheDir, codexRoot);
  if (fs.existsSync(cacheParent)) {
    for (const sub of fs.readdirSync(cacheParent)) {
      const subPath = path.join(cacheParent, sub);
      const st = assertNotSymlinkIfExists(subPath, 'codex cache entry');
      if (sub !== version && st && st.isDirectory()) {
        copyTreeFiltered(ROOT, subPath, codexRoot);
      }
    }
  }
  actions.push(`cache synced -> v${version}`);

  const configToml = path.join(codexRoot, 'config.toml');
  assertNoAncestorSymlinks(configToml, 'config.toml', codexRoot);
  let toml = '';
  let configExisted = false;
  try {
    toml = readRegularFileBounded(configToml, MAX_CONFIG_BYTES, 'config.toml', codexRoot);
    configExisted = true;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }

  let changed = !configExisted;
  const appendSection = (base, section) => (base.trim() ? `${base.trimEnd()}\n\n${section}` : section);
  const mcpRes = ensureCodexChromeDevtoolsToml(toml, { createIfMissing: Boolean(opts.hasNpx) });
  if (mcpRes.changed) {
    toml = mcpRes.content;
    if (mcpRes.action) actions.push(mcpRes.action);
    changed = true;
  }
  if (!toml.includes('[marketplaces.hipster]')) {
    toml = appendSection(toml, `[marketplaces.hipster]\nsource_type = "git"\nsource = "${REPO_GIT_URL}"\n`);
    changed = true;
  }
  if (!toml.includes('[plugins."hipster@hipster"]')) {
    toml = appendSection(toml, '[plugins."hipster@hipster"]\nenabled = true\n');
    changed = true;
  } else if (/(\[plugins\."hipster@hipster"\]\s*\n\s*enabled\s*=\s*)false/i.test(toml)) {
    toml = toml.replace(/(\[plugins\."hipster@hipster"\]\s*\n\s*enabled\s*=\s*)false/gi, '$1true');
    changed = true;
  }
  if (changed) {
    writeAtomicNoFollow(configToml, toml.trimEnd() + '\n', 'config.toml', 0o600, codexRoot);
    actions.push('registered in config.toml');
  }

  return { id: 'codex', harness: HARNESS_LABELS.codex, detected: true, binary: binPath || codexRoot, action: actions.join(' · ') || `updated to v${version}` };
}

function syncGrok(binPath, home, version, commitSha, opts) {
  const grokRoot = path.join(home, '.grok');
  const hasDir = fs.existsSync(grokRoot);
  if (!binPath && !hasDir) return { id: 'grok', harness: HARNESS_LABELS.grok, detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { id: 'grok', harness: HARNESS_LABELS.grok, detected: true, binary: binPath || grokRoot, action: `would update to v${version} + Headless CDP glass.js` };
  }

  assertNoAncestorSymlinks(grokRoot, 'grok root', home);
  fs.mkdirSync(grokRoot, { recursive: true });

  const actions = [];
  if (binPath) {
    runCliSafe(binPath, ['plugin', 'install', REPO_SLUG, '--trust'], opts.env);
  }

  const nowIso = new Date().toISOString();
  const installedDir = path.join(grokRoot, 'installed-plugins');
  assertNoAncestorSymlinks(installedDir, 'grok installed-plugins', grokRoot);
  fs.mkdirSync(installedDir, { recursive: true });

  const entries = fs.readdirSync(installedDir).filter((e) => e.startsWith('hipster'));
  const targetFolder = entries[0] || 'hipster-local';
  const targetPath = path.join(installedDir, targetFolder);
  copyTreeFiltered(ROOT, targetPath, grokRoot);

  const regFile = path.join(installedDir, 'registry.json');
  const reg = readJsonObjectOrDefault(regFile, MAX_CONFIG_BYTES, 'registry.json', { version: 1, repos: {} }, grokRoot);
  if (reg.repos !== undefined && !isPlainObject(reg.repos)) {
    throw new Error('Invalid JSON in registry.json: repos must be an object');
  }
  reg.repos = isPlainObject(reg.repos) ? reg.repos : {};
  const existing = reg.repos[targetFolder];
  reg.repos[targetFolder] = {
    kind: {
      type: 'Git',
      url: REPO_URL,
      commit: commitSha || (existing && existing.kind && existing.kind.commit) || 'HEAD',
    },
    installed_at: (existing && existing.installed_at) || nowIso,
    updated_at: nowIso,
    path: targetPath,
    plugins: { hipster: {} },
  };
  writeAtomicNoFollow(regFile, JSON.stringify(reg, null, 2) + '\n', 'registry.json', 0o644, grokRoot);
  actions.push(`synced ${targetFolder} -> v${version}`);

  const cfgFile = path.join(grokRoot, 'config.toml');
  assertNoAncestorSymlinks(cfgFile, 'config.toml', grokRoot);
  let rawToml = '';
  let cfgExisted = false;
  try {
    rawToml = readRegularFileBounded(cfgFile, MAX_CONFIG_BYTES, 'config.toml', grokRoot);
    cfgExisted = true;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  const normalized = mergeGrokEnabledPluginsToml(rawToml, 'hipster');
  if (!cfgExisted || normalized !== rawToml) {
    writeAtomicNoFollow(cfgFile, normalized, 'config.toml', 0o600, grokRoot);
    actions.push('merged into config.toml');
  }

  return { id: 'grok', harness: HARNESS_LABELS.grok, detected: true, binary: binPath || grokRoot, action: actions.join(' · ') || `updated to v${version}` };
}

function syncAntigravity(binPath, home, version, opts) {
  const agyPluginsRoot = path.join(home, '.gemini', 'config', 'plugins');
  const agyPluginDir = path.join(agyPluginsRoot, 'hipster');
  const hasDir = fs.existsSync(agyPluginsRoot);
  const antigravityMode = resolveAntigravityMode({ antigravityMode: opts && opts.antigravityMode }, opts && opts.env);
  if (!binPath && !hasDir) return { id: 'antigravity', harness: HARNESS_LABELS.antigravity, detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return {
      id: 'antigravity',
      harness: HARNESS_LABELS.antigravity,
      detected: true,
      binary: binPath || agyPluginDir,
      action: `would update to v${version} (mode=${antigravityMode}) + verify chrome-devtools-plugin`,
    };
  }

  const actions = [];
  if (binPath) {
    runCliSafe(binPath, ['plugin', 'install', REPO_URL], opts.env);
  }
  assertNotSymlinkIfExists(agyPluginDir, 'pluginDir');
  assertNotSymlinkIfExists(path.join(agyPluginDir, 'agents'), 'agents');
  assertNotSymlinkIfExists(path.join(agyPluginDir, 'agents.disabled'), 'agents.disabled');
  assertNoAncestorSymlinks(agyPluginsRoot, 'antigravity plugins root', home);
  fs.mkdirSync(agyPluginsRoot, { recursive: true });

  copyTreeFiltered(ROOT, agyPluginDir, home);
  actions.push(`synced ~/.gemini/config/plugins/hipster -> v${version}`);

  const modeRes = applyAntigravityPluginMode(agyPluginDir, antigravityMode);
  const ruleRes = syncAntigravityGlobalRule(home, antigravityMode);
  actions.push(`mode=${antigravityMode}`);
  if (modeRes.changed) {
    actions.push(antigravityMode === 'skills' ? 'agents -> agents.disabled' : 'agents.disabled -> agents');
  }
  if (ruleRes.changed) {
    actions.push(antigravityMode === 'skills' ? 'updated GEMINI.md 1x rule' : 'removed GEMINI.md 1x rule');
  }

  const mcpCfgPath = path.join(home, '.gemini', 'config', 'mcp_config.json');
  if (ensureJsonMcpServer(
    mcpCfgPath,
    'chrome-devtools',
    { command: 'npx', args: [...CHROME_DEVTOOLS_MCP_ARGS] },
    home,
    { createIfMissing: Boolean(opts.hasNpx) }
  )) {
    actions.push('registered chrome-devtools in mcp_config.json');
  }
  const agyAltMcpCfgPath = path.join(home, '.gemini', 'antigravity', 'mcp_config.json');
  if (ensureJsonMcpServer(
    agyAltMcpCfgPath,
    'chrome-devtools',
    { command: 'npx', args: [...CHROME_DEVTOOLS_MCP_ARGS] },
    home,
    { createIfMissing: false }
  )) {
    actions.push('upgraded chrome-devtools in antigravity/mcp_config.json');
  }
  return { id: 'antigravity', harness: HARNESS_LABELS.antigravity, detected: true, binary: binPath || agyPluginDir, action: actions.join(' · ') };
}

function syncGeminiCli(binPath, home, version, opts) {
  const geminiExtRoot = path.join(home, '.gemini', 'extensions');
  const hasDir = fs.existsSync(geminiExtRoot);
  if (!binPath && !hasDir) return { id: 'gemini', harness: HARNESS_LABELS.gemini, detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { id: 'gemini', harness: HARNESS_LABELS.gemini, detected: true, binary: binPath || geminiExtRoot, action: `would update to v${version} + wire chrome-devtools MCP` };
  }

  assertNoAncestorSymlinks(geminiExtRoot, 'gemini extensions root', home);
  fs.mkdirSync(geminiExtRoot, { recursive: true });

  const actions = [];
  const extDir = path.join(geminiExtRoot, 'hipster');
  copyTreeFiltered(ROOT, extDir, home);
  actions.push(`synced ~/.gemini/extensions/hipster -> v${version}`);
  const settingsPath = path.join(home, '.gemini', 'settings.json');
  if (ensureJsonMcpServer(
    settingsPath,
    'chrome-devtools',
    { command: 'npx', args: [...CHROME_DEVTOOLS_MCP_ARGS] },
    home,
    { createIfMissing: Boolean(opts.hasNpx) }
  )) {
    actions.push('registered chrome-devtools in settings.json');
  }
  return { id: 'gemini', harness: HARNESS_LABELS.gemini, detected: true, binary: binPath || extDir, action: actions.join(' · ') };
}

function syncCopilotCli(binPath, version, opts) {
  if (!binPath) return { id: 'copilot', harness: HARNESS_LABELS.copilot, detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { id: 'copilot', harness: HARNESS_LABELS.copilot, detected: true, binary: binPath, action: `would update to v${version}` };
  }
  runCliSafe(binPath, ['plugin', 'marketplace', 'add', REPO_SLUG], opts.env);
  const up = runCliSafe(binPath, ['plugin', 'update', 'hipster@hipster'], opts.env);
  if (!up.ok) runCliSafe(binPath, ['plugin', 'install', 'hipster@hipster'], opts.env);
  return { id: 'copilot', harness: HARNESS_LABELS.copilot, detected: true, binary: binPath, action: `CLI updated -> v${version}` };
}

function syncPi(bins, home, version, opts) {
  const piBin = bins.pi || bins.omp;
  const piDir = path.join(home, '.pi', 'agent', 'extensions');
  if (piBin || fs.existsSync(piDir)) {
    if (opts.dryRun) {
      return { id: 'pi', harness: HARNESS_LABELS.pi, detected: true, binary: piBin || piDir, action: `would sync pi-extension -> v${version}` };
    }
    if (piBin) runCliSafe(piBin, ['install', ROOT], opts.env);
    return { id: 'pi', harness: HARNESS_LABELS.pi, detected: true, binary: piBin || piDir, action: `synced pi-extension -> v${version}` };
  }
  return { id: 'pi', harness: HARNESS_LABELS.pi, detected: false, action: 'skipped (not installed)' };
}

function syncOpenCode(bins, home, version, opts) {
  const ocBin = bins.opencode || bins.kilo;
  const ocDir = path.join(home, '.config', 'opencode', 'plugins');
  if (ocBin || fs.existsSync(path.join(home, '.config', 'opencode'))) {
    if (opts.dryRun) {
      return { id: 'opencode', harness: HARNESS_LABELS.opencode, detected: true, binary: ocBin || ocDir, action: `would sync hipster.mjs -> v${version}` };
    }
    assertNoAncestorSymlinks(ocDir, 'opencode plugins dir', home);
    fs.mkdirSync(ocDir, { recursive: true });
    safeCopyFile(
      path.join(ROOT, '.opencode', 'plugins', 'hipster.mjs'),
      path.join(ocDir, 'hipster.mjs'),
      MAX_CONFIG_BYTES,
      'hipster.mjs',
      0o644,
      home
    );
    const actions = [`synced hipster.mjs -> v${version}`];
    const ocConfigPath = path.join(home, '.config', 'opencode', 'opencode.json');
    assertNoAncestorSymlinks(ocConfigPath, 'opencode.json', home);
    let ocRaw = null;
    try {
      ocRaw = readRegularFileBounded(ocConfigPath, MAX_CONFIG_BYTES, 'opencode.json', home);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
    if (ocRaw !== null) {
      let ocData = null;
      try { ocData = JSON.parse(ocRaw); } catch {}
      if (isPlainObject(ocData) && isPlainObject(ocData.mcp) && isPlainObject(ocData.mcp['chrome-devtools']) && Array.isArray(ocData.mcp['chrome-devtools'].command)) {
        const upgraded = ensureChromeDevtoolsKeychainArgs(ocData.mcp['chrome-devtools'].command);
        if (upgraded.changed) {
          ocData.mcp['chrome-devtools'].command = upgraded.args;
          writeAtomicNoFollow(ocConfigPath, JSON.stringify(ocData, null, 2) + '\n', 'opencode.json', 0o644, home);
          actions.push('upgraded chrome-devtools in opencode.json');
        }
      }
    }
    return { id: 'opencode', harness: HARNESS_LABELS.opencode, detected: true, binary: ocBin || ocDir, action: actions.join(' · ') };
  }
  return { id: 'opencode', harness: HARNESS_LABELS.opencode, detected: false, action: 'skipped (not installed)' };
}

function syncPiAndOpenCode(bins, home, version, opts) {
  return [
    syncPi(bins, home, version, opts),
    syncOpenCode(bins, home, version, opts),
  ];
}

function parseCliArgs(argv = []) {
  const opts = {
    dryRun: false,
    installBrowser: false,
    json: false,
    help: false,
    autoPull: false,
    noHooks: false,
    harnesses: null,
    sloptimizeMode: undefined,
    graphNavigationMode: undefined,
    antigravityMode: undefined,
  };
  const harnessValues = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--install-browser') opts.installBrowser = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--pull') opts.autoPull = true;
    else if (arg === '--no-pull') opts.autoPull = false;
    else if (arg === '--no-hooks') opts.noHooks = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--harness' || arg === '--harnesses') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        throw new Error(`Invalid ${arg}: missing value (expected one or more of ${ALLOWED_HARNESSES.join(', ')})`);
      }
      i += 1;
      for (const id of parseHarnessList(next, arg)) {
        if (!harnessValues.includes(id)) harnessValues.push(id);
      }
    } else if (arg.startsWith('--harness=')) {
      const val = arg.slice('--harness='.length);
      for (const id of parseHarnessList(val, '--harness')) {
        if (!harnessValues.includes(id)) harnessValues.push(id);
      }
    } else if (arg.startsWith('--harnesses=')) {
      const val = arg.slice('--harnesses='.length);
      for (const id of parseHarnessList(val, '--harnesses')) {
        if (!harnessValues.includes(id)) harnessValues.push(id);
      }
    } else if (arg === '--sloptimize') opts.sloptimizeMode = 'enabled';
    else if (arg === '--no-sloptimize') opts.sloptimizeMode = 'disabled';
    else if (arg.startsWith('--sloptimize=')) {
      const val = arg.slice('--sloptimize='.length);
      if (!val.trim()) {
        throw new Error('Invalid --sloptimize: expected auto, enabled, or disabled');
      }
      opts.sloptimizeMode = normalizeToolingMode(val, '--sloptimize');
    } else if (arg === '--graph-nav') opts.graphNavigationMode = 'enabled';
    else if (arg === '--no-graph-nav') opts.graphNavigationMode = 'disabled';
    else if (arg.startsWith('--graph-nav=')) {
      const val = arg.slice('--graph-nav='.length);
      if (!val.trim()) {
        throw new Error('Invalid --graph-nav: expected auto, enabled, or disabled');
      }
      opts.graphNavigationMode = normalizeToolingMode(val, '--graph-nav');
    } else if (arg === '--antigravity-skills') {
      opts.antigravityMode = 'skills';
    } else if (arg === '--antigravity-agents') {
      opts.antigravityMode = 'agents';
    } else if (arg === '--antigravity-mode') {
      throw new Error('Invalid --antigravity-mode: expected skills or agents');
    } else if (arg.startsWith('--antigravity-mode=')) {
      const val = arg.slice('--antigravity-mode='.length);
      opts.antigravityMode = normalizeAntigravityMode(val, '--antigravity-mode', { requireValue: true });
    } else {
      throw new Error(`Unknown option: ${String(arg).slice(0, 80)}`);
    }
  }

  if (harnessValues.length > 0) {
    opts.harnesses = harnessValues;
  }

  return opts;
}

function formatUsage() {
  return [
    'Usage: node scripts/install-all.js [options]',
    '',
    'Options:',
    '  --dry-run                              Preview harness sync and tooling policy without writing files',
    '  --harness <id[,id...]>                 Target only specific harness(es) (repeatable/CSV; alias: --harnesses)',
    '  --install-browser                      Attempt headless Chrome provisioning when missing',
    '  --json                                 Emit machine-readable JSON report',
    '  --pull                                 Fast-forward pull origin/main (clean main branch only)',
    '  --no-pull                              Skip git pull before syncing (default)',
    '  --no-hooks                             Skip eager hook/plugin activation (CrewFlashMob managed mode)',
    '  --sloptimize[=auto|enabled|disabled]   Configure SlopTimize (st) token-savings mode (default: auto)',
    '  --no-sloptimize                        Disable SlopTimize (st) token-savings prefixing',
    '  --graph-nav[=auto|enabled|disabled]    Configure CrewGraph (crew-graph) graph-navigation mode (default: auto)',
    '  --no-graph-nav                         Disable CrewGraph (crew-graph) graph navigation',
    '  --antigravity-mode=<skills|agents>     Configure Antigravity 1x skills vs 4x custom-agents mode (default: skills)',
    '  --antigravity-skills                   Use Antigravity 1x skills mode (alias for --antigravity-mode=skills)',
    '  --antigravity-agents                   Use Antigravity 4x custom-agents mode (alias for --antigravity-mode=agents)',
    '  -h, --help                             Show this help message',
  ].join('\n');
}

function provisionEnvironmentTooling(options = {}) {
  const env = options.env || process.env;
  const dryRun = Boolean(options.dryRun);
  const installBrowser = Boolean(options.installBrowser);
  const npxBin = findBinaryOnPath('npx', env);
  const toolingIntegration = resolveInstallerToolingOptions({
    env,
    sloptimizeMode: options.sloptimizeMode,
    graphNavigationMode: options.graphNavigationMode,
  });

  let tooling = detectGlassTooling(env);

  // If no Chromium browser was found and the user requested --install-browser (or npx is available during non-dry-run),
  // attempt to install a portable Chromium browser or pre-warm chrome-devtools-mcp.
  const provisioningNotes = [];
  if (!tooling.browser.headlessCdp && installBrowser && !dryRun && npxBin) {
    const res = runCliSafe(npxBin, ['-y', '@puppeteer/browsers', 'install', 'chrome@stable'], env, 120000);
    if (res.ok) {
      provisioningNotes.push('Installed Chrome via @puppeteer/browsers');
      tooling = detectGlassTooling(env);
    }
  }

  if (!dryRun) {
    writePersistedToolingConfig(toolingIntegration, env);
    writeEnvironmentManifest(env, { toolingIntegration });
  }

  const capabilities = [
    {
      surface: 'Browser · Inline <script> Gate',
      detected: true,
      detail: 'Node built-in vm.Script compiler (active in PreToolUse guard & /hipster verify)',
    },
    {
      surface: 'Browser · Headless Chrome CDP',
      detected: tooling.browser.headlessCdp,
      detail: tooling.browser.headlessCdp
        ? `${tooling.browser.chromeBinary} (--headless=new live DOM & console.error verifier ready)`
        : 'not found (install Google Chrome/Chromium or run: node scripts/install-all.js --install-browser)',
    },
    {
      surface: 'Browser · Chrome DevTools MCP',
      detected: tooling.browser.chromeDevtoolsMcp,
      detail: tooling.browser.chromeDevtoolsMcp
        ? 'chrome-devtools-mcp wired via .mcp.json & harness configs'
        : 'npx not found on PATH (install Node.js/npm to enable chrome-devtools-mcp)',
    },
    {
      surface: 'Mobile  · Responsive & Touch CDP',
      detected: tooling.mobile.mobileWebCdp,
      detail: tooling.mobile.mobileWebCdp
        ? `Ready (${tooling.mobile.viewports.join(', ')})`
        : 'requires Chrome/Chromium binary',
    },
    {
      surface: 'Mobile  · Native iOS / Android',
      detected: Boolean(tooling.mobile.iosSimctl || tooling.mobile.androidAdb),
      detail: [
        tooling.mobile.iosSimctl ? 'iOS Simulator (xcrun simctl ready)' : (process.platform === 'darwin' ? 'iOS simctl not detected (install Xcode)' : null),
        tooling.mobile.androidAdb ? 'Android (adb ready)' : 'Android adb not on PATH (optional)',
      ].filter(Boolean).join(' · '),
    },
    {
      surface: 'Desktop · Electron & Native OS',
      detected: Boolean(tooling.desktop.electronCdp),
      detail: [
        'Loopback Electron/CEF CDP (127.0.0.1:<port>/json/list)',
        tooling.desktop.macosAccessibility ? 'macOS System Events AX + screencapture' : null,
        tooling.desktop.linuxX11 ? 'Linux X11 (xdotool)' : null,
        tooling.desktop.windowsUia ? 'Windows UIAutomation' : null,
      ].filter(Boolean).join(' · '),
    },
  ];

  return {
    tooling,
    capabilities,
    provisioningNotes,
    toolingIntegration,
    configPath: hipsterConfigPath(env),
  };
}

function readAndValidatePersonaManifest(rootDir = ROOT) {
  const manifestPath = path.join(rootDir, 'crew-persona.json');
  const rawText = readRegularFileBounded(manifestPath, 32 * 1024, 'crew-persona.json', rootDir);
  const parsed = JSON.parse(rawText);
  if (!isPlainObject(parsed)) {
    throw new Error('crew-persona.json must be a JSON object');
  }
  if (parsed.schemaVersion !== 1) {
    throw new Error(`crew-persona.json schemaVersion must be 1, got ${JSON.stringify(parsed.schemaVersion)}`);
  }
  const checked = validatePersonaDescriptor(parsed, { rawText, fileName: `${parsed.id}.json` });
  if (!checked.valid) {
    throw new Error(`Invalid crew-persona.json: ${checked.reason}`);
  }
  if (!Array.isArray(parsed.skills) || parsed.skills.length === 0) {
    throw new Error('crew-persona.json must declare a non-empty skills array');
  }
  if (typeof parsed.memoryNamespace !== 'string' || !parsed.memoryNamespace.trim()) {
    throw new Error('crew-persona.json must declare memoryNamespace');
  }
  if (typeof parsed.installerScript !== 'string' || !parsed.installerScript.trim()) {
    throw new Error('crew-persona.json must declare installerScript');
  }
  if (parsed.tooling !== undefined) {
    if (!isPlainObject(parsed.tooling)) {
      throw new Error('crew-persona.json tooling must be a JSON object');
    }
    const resolvedRoot = path.resolve(rootDir);
    for (const key of ['engine', 'toolInstaller']) {
      const val = parsed.tooling[key];
      if (val === undefined) continue;
      if (typeof val !== 'string' || !val.trim()) {
        throw new Error(`crew-persona.json tooling.${key} must be a non-empty relative path string`);
      }
      const trimmed = val.trim();
      if (
        trimmed !== val ||
        trimmed.includes('\\') ||
        trimmed.startsWith('/') ||
        trimmed.startsWith('~') ||
        /^[A-Za-z]:/.test(trimmed) ||
        trimmed.split('/').includes('..')
      ) {
        throw new Error(`crew-persona.json tooling.${key} must be a relative repo path without traversal`);
      }
      const resolvedTarget = path.resolve(resolvedRoot, trimmed);
      const rel = path.relative(resolvedRoot, resolvedTarget);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`crew-persona.json tooling.${key} must stay inside repository root`);
      }
    }
    for (const key of ['datasets', 'foundryBuiltins']) {
      const list = parsed.tooling[key];
      if (list === undefined) continue;
      if (!Array.isArray(list) || list.some((item) => typeof item !== 'string' || !item.trim())) {
        throw new Error(`crew-persona.json tooling.${key} must be an array of non-empty strings`);
      }
    }
  }
  return parsed;
}

function registerPersonaPresence(options = {}) {
  const env = options.env || process.env;
  const dryRun = Boolean(options.dryRun);
  const rootDir = options.rootDir || ROOT;
  const manifest = readAndValidatePersonaManifest(rootDir);

  const crewDir = getCrewConfigDir(env);
  const registryDir = path.join(crewDir, 'registry');
  const personasDir = path.join(registryDir, 'personas');
  const descriptorPath = path.join(personasDir, `${manifest.id}.json`);
  const presencePath = path.join(registryDir, 'presence.jsonl');

  if (dryRun) {
    return {
      dryRun: true,
      registered: false,
      id: manifest.id,
      handle: manifest.handle,
      version: manifest.version,
      pipelinePriority: manifest.pipelinePriority,
      storeFile: manifest.storeFile,
      crewConfigDir: crewDir,
      descriptorPath,
      presencePath,
      action: `would register ${manifest.id} -> ${descriptorPath} (+ presence.jsonl)`,
    };
  }

  // Atomic drop-in write of ONLY this persona's descriptor (tmp + rename).
  // Strip installerTargets and tooling before writing so Rust #[serde(deny_unknown_fields)] accepts the drop-in JSON.
  const descriptor = { ...manifest };
  delete descriptor.installerTargets;
  delete descriptor.tooling;
  atomicWriteJson(descriptorPath, descriptor, 0o600);

  const presenceEvent = {
    tsIso: new Date().toISOString(),
    event: 'installed',
    id: manifest.id,
    handle: manifest.handle,
    version: manifest.version,
    pipelinePriority: manifest.pipelinePriority,
    storeFile: manifest.storeFile,
  };
  const line = JSON.stringify(presenceEvent).replace(/[\r\n]+/g, ' ');
  if (Buffer.byteLength(line + '\n', 'utf8') >= MAX_PRESENCE_LINE_BYTES) {
    throw new Error(`presence.jsonl event exceeds ${MAX_PRESENCE_LINE_BYTES} bytes`);
  }
  const stopDir = env.CREW_CONFIG_DIR ? path.dirname(crewDir) : getHomeDir(env);
  assertNoAncestorSymlinks(registryDir, 'registry directory', stopDir);
  fs.mkdirSync(registryDir, { recursive: true, mode: 0o700 });
  appendNoFollow(presencePath, line + '\n', 'presence.jsonl', 0o600, stopDir);

  return {
    dryRun: false,
    registered: true,
    id: manifest.id,
    handle: manifest.handle,
    version: manifest.version,
    pipelinePriority: manifest.pipelinePriority,
    storeFile: manifest.storeFile,
    crewConfigDir: crewDir,
    descriptorPath,
    presencePath,
    event: presenceEvent,
    action: `registered ${manifest.id} -> ${descriptorPath}`,
  };
}

function safeAutoPull({ repoDir = ROOT, env = process.env, dryRun = false } = {}) {
  if (dryRun) {
    return { ok: true, pulled: false, skipped: true, reason: 'dry-run' };
  }
  assertNoAncestorSymlinks(repoDir, 'repoDir');
  const gitBin = findBinaryOnPath('git', env);
  if (!gitBin) {
    throw new Error('Refused auto-pull: git binary not found on PATH');
  }
  const gitEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };
  const hardenedFlags = [
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.symlinks=false',
  ];

  const branchRes = runCliSafe(gitBin, [...hardenedFlags, 'rev-parse', '--abbrev-ref', 'HEAD'], gitEnv, 10000, repoDir);
  if (!branchRes.ok || branchRes.stdout !== 'main') {
    throw new Error(`Refused auto-pull: branch is "${branchRes.stdout || 'unknown'}", expected "main"`);
  }

  const remoteRes = runCliSafe(gitBin, [...hardenedFlags, 'remote', 'get-url', 'origin'], gitEnv, 10000, repoDir);
  if (!remoteRes.ok || !remoteRes.stdout) {
    throw new Error('Refused auto-pull: missing "origin" remote');
  }

  const statusRes = runCliSafe(gitBin, [...hardenedFlags, 'status', '--porcelain'], gitEnv, 10000, repoDir);
  if (!statusRes.ok || statusRes.stdout !== '') {
    throw new Error('Refused auto-pull: working tree is not clean');
  }

  const pullRes = runCliSafe(
    gitBin,
    [...hardenedFlags, 'pull', '--ff-only', 'origin', 'main', '--tags'],
    gitEnv,
    30000,
    repoDir
  );
  if (!pullRes.ok || pullRes.status !== 0) {
    throw new Error(`Auto-pull failed (exit ${pullRes.status}): ${pullRes.stderr || pullRes.stdout || 'unknown error'}`);
  }
  return { ok: true, pulled: true, branch: 'main', remote: remoteRes.stdout };
}

function isSecurityError(err) {
  if (!err) return false;
  if (err.isSecurityError === true || err.code === 'ESYMLINK') return true;
  const msg = String(err.message || '');
  return /Refused (?:nested )?symlink|refuses symlink/i.test(msg);
}

function runHarnessIsolated(id, fn) {
  try {
    return fn();
  } catch (err) {
    if (isSecurityError(err)) throw err;
    const message = err && err.message ? err.message : String(err);
    return {
      id,
      harness: HARNESS_LABELS[id] || id,
      detected: true,
      status: 'error',
      error: message,
      action: `error (${message})`,
    };
  }
}

function syncAllHarnesses(options = {}) {
  const env = options.env || process.env;
  const dryRun = Boolean(options.dryRun);
  const installBrowser = Boolean(options.installBrowser);
  const noHooks = Boolean(options.noHooks || String((env && env.CREW_MANAGED_INSTALL) || '').trim() === '1');
  const antigravityMode = resolveAntigravityMode(options, env);
  const selectedHarnesses = normalizeSelectedHarnesses(options.harnesses, '--harness');
  const selectedSet = selectedHarnesses ? new Set(selectedHarnesses) : null;
  const isSelected = (id) => !selectedSet || selectedSet.has(id);

  let pullResult = null;
  if (options.autoPull === true && !dryRun) {
    pullResult = safeAutoPull({ repoDir: options.repoDir || ROOT, env, dryRun });
  }

  const home = getHomeDir(env);
  const version = readCurrentVersion();
  const commitSha = getLatestCommitSha();

  const bins = {
    claude: isSelected('claude') ? findBinaryOnPath('claude', env) : null,
    codex: isSelected('codex') ? findBinaryOnPath('codex', env) : null,
    copilot: isSelected('copilot') ? findBinaryOnPath('copilot', env) : null,
    grok: isSelected('grok') ? findBinaryOnPath('grok', env) : null,
    agy: isSelected('antigravity') ? findBinaryOnPath('agy', env) : null,
    gemini: isSelected('gemini') ? findBinaryOnPath('gemini', env) : null,
    pi: isSelected('pi') ? findBinaryOnPath('pi', env) : null,
    omp: isSelected('pi') ? findBinaryOnPath('omp', env) : null,
    opencode: isSelected('opencode') ? findBinaryOnPath('opencode', env) : null,
    kilo: isSelected('opencode') ? findBinaryOnPath('kilo', env) : null,
    npx: findBinaryOnPath('npx', env),
  };

  const opts = { env, dryRun, hasNpx: Boolean(bins.npx), antigravityMode, noHooks };
  const results = [];
  if (isSelected('claude')) results.push(runHarnessIsolated('claude', () => syncClaudeCode(bins.claude, home, version, commitSha, opts)));
  if (isSelected('codex')) results.push(runHarnessIsolated('codex', () => syncCodex(bins.codex, home, version, opts)));
  if (isSelected('grok')) results.push(runHarnessIsolated('grok', () => syncGrok(bins.grok, home, version, commitSha, opts)));
  if (isSelected('antigravity')) results.push(runHarnessIsolated('antigravity', () => syncAntigravity(bins.agy, home, version, opts)));
  if (isSelected('gemini')) results.push(runHarnessIsolated('gemini', () => syncGeminiCli(bins.gemini, home, version, opts)));
  if (isSelected('copilot')) results.push(runHarnessIsolated('copilot', () => syncCopilotCli(bins.copilot, version, opts)));
  if (isSelected('pi')) results.push(runHarnessIsolated('pi', () => syncPi(bins, home, version, opts)));
  if (isSelected('opencode')) results.push(runHarnessIsolated('opencode', () => syncOpenCode(bins, home, version, opts)));
  if (isSelected('cursor')) {
    results.push(runHarnessIsolated('cursor', () => syncCursorHarness({ rootDir: ROOT, pluginId: 'hipster', version, env, home, dryRun, syncItems: SYNC_ITEMS, noHooks })));
  }

  const envProvision = provisionEnvironmentTooling({
    env,
    dryRun,
    installBrowser,
    sloptimizeMode: options.sloptimizeMode,
    graphNavigationMode: options.graphNavigationMode,
  });
  const registry = registerPersonaPresence({ env, dryRun });

  return {
    version,
    platform: `${process.platform} (${os.arch()})`,
    dryRun,
    antigravityMode,
    selectedHarnesses,
    ...(pullResult ? { pullResult } : {}),
    results,
    registry,
    tooling: envProvision.tooling,
    toolingIntegration: envProvision.toolingIntegration,
    capabilities: envProvision.capabilities,
  };
}

function formatSyncReport(report) {
  const lines = [
    `Hipster (Slick Sammy) Multi-Harness Installer & Updater (v${report.version} · ${report.platform}${report.dryRun ? ' · DRY RUN' : ''})`,
    '─'.repeat(86),
  ];
  for (const r of report.results) {
    const icon = r.error ? '✗' : (r.detected ? '✓' : '○');
    const name = (r.harness || HARNESS_LABELS[r.id] || String(r.id || 'Unknown')).padEnd(20, ' ');
    lines.push(`  ${icon} ${name} : ${r.action}`);
  }
  lines.push('─'.repeat(86));
  const updatedCount = report.results.filter((r) => r.detected && !r.error).length;
  if (Array.isArray(report.selectedHarnesses) && report.selectedHarnesses.length > 0) {
    const unit = report.results.length === 1 ? 'harness' : 'harnesses';
    lines.push(`  Harnesses updated : ${updatedCount} / ${report.results.length} selected agent ${unit} detected (${report.selectedHarnesses.join(', ')})`);
  } else {
    lines.push(`  Harnesses updated : ${updatedCount} / ${report.results.length} compatible agent harnesses detected`);
  }
  if (report.registry) {
    const regIcon = report.registry.registered ? '✓' : '○';
    lines.push(`  ${regIcon} Crew Presence     : ${report.registry.action}`);
  }
  if (report.toolingIntegration) {
    const t = report.toolingIntegration;
    lines.push(`  ✓ Tooling Policy    : sloptimize=${t.sloptimize} · graph-nav=${t.graphNavigation}${report.dryRun ? ' (dry-run)' : ''}`);
  }
  if (report.antigravityMode) {
    const modeLabel = report.antigravityMode === 'skills' ? 'skills (1x)' : 'agents (4x)';
    lines.push(`  ✓ Antigravity Mode  : ${modeLabel}${report.dryRun ? ' (dry-run)' : ''}`);
  }

  if (Array.isArray(report.capabilities) && report.capabilities.length > 0) {
    lines.push('');
    lines.push('Live-Glass Validation Toolchain (Browser · Mobile · Desktop)');
    lines.push('─'.repeat(86));
    for (const cap of report.capabilities) {
      const icon = cap.detected ? '✓' : '○';
      const label = cap.surface.padEnd(32, ' ');
      lines.push(`  ${icon} ${label} : ${cap.detail}`);
    }
    lines.push('─'.repeat(86));
  }
  return lines.join('\n');
}

if (require.main === module) {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err && err.message ? err.message : String(err)}\n\n${formatUsage()}\n`);
    process.exit(1);
  }
  if (opts.help) {
    process.stdout.write(formatUsage() + '\n');
    process.exit(0);
  }

  let report;
  try {
    report = syncAllHarnesses({
      dryRun: opts.dryRun,
      installBrowser: opts.installBrowser,
      autoPull: opts.autoPull,
      noHooks: opts.noHooks,
      harnesses: opts.harnesses,
      sloptimizeMode: opts.sloptimizeMode,
      graphNavigationMode: opts.graphNavigationMode,
      antigravityMode: opts.antigravityMode,
    });
  } catch (err) {
    process.stderr.write(`Error: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  }
  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    process.stdout.write(formatSyncReport(report) + '\n');
  }
}

module.exports = {
  CANONICAL_HARNESSES,
  ALLOWED_HARNESSES,
  HARNESS_LABELS,
  parseHarnessList,
  normalizeSelectedHarnesses,
  syncCursorHarness,
  mergeCursorHooksJson,
  findBinaryOnPath,
  validateWindowsShimPath,
  formatWindowsCmdShim,
  resolveCmdShim,
  buildSafeSpawnSpec,
  safeAutoPull,
  mergeGrokEnabledPluginsToml,
  CHROME_DEVTOOLS_MCP_KEYCHAIN_ARGS,
  CHROME_DEVTOOLS_MCP_ARGS,
  ensureChromeDevtoolsKeychainArgs,
  ensureJsonMcpServer,
  ensureCodexChromeDevtoolsToml,
  readAndValidatePersonaManifest,
  registerPersonaPresence,
  provisionEnvironmentTooling,
  syncAllHarnesses,
  formatSyncReport,
  parseCliArgs,
  formatUsage,
  normalizeToolingMode,
  resolveInstallerToolingOptions,
  normalizeAntigravityMode,
  resolveAntigravityMode,
  applyAntigravityPluginMode,
  syncAntigravityGlobalRule,
  CLAUDE_DEFAULT_IMPORT_LINE,
  CLAUDE_BRIDGE_START,
  CLAUDE_BRIDGE_END,
  isClaudeProfileDirectory,
  discoverClaudeConfigRoots,
  hasClaudeDefaultImport,
  stripMarkedBridgeBlocksLinear,
  syncSecondaryClaudeMdHygiene,
};

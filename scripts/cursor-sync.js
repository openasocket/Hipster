'use strict';
// Cross-platform Cursor IDE / CLI sync helper (scripts/cursor-sync.js).
// Zero external dependencies, zero shell interpolation, fail-closed symlink checks,
// and idempotent multi-persona merging into ~/.cursor/hooks.json.

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  readRegularFileBounded,
  writeAtomicNoFollow,
  safeCopyTree,
  safeCopyFile,
  isPlainObject,
} = require('../lib/fs-safe');

const MAX_CURSOR_FILE_BYTES = 1024 * 1024;

const CURSOR_EVENTS = [
  { event: 'sessionStart' },
  { event: 'subagentStart' },
  { event: 'beforeSubmitPrompt' },
  { event: 'preToolUse', matcher: 'Write|Edit|MultiEdit|StrReplace|Shell|Bash' },
];

function resolveCursorRoot(home, env = process.env) {
  if (env && env.CURSOR_CONFIG_DIR && String(env.CURSOR_CONFIG_DIR).trim()) {
    return path.resolve(String(env.CURSOR_CONFIG_DIR).trim());
  }
  return path.join(home || os.homedir(), '.cursor');
}

function findCursorBinary(env = process.env) {
  const safeEnv = env || process.env;
  const isWin = process.platform === 'win32';
  const home = (safeEnv && (safeEnv.HOME || safeEnv.USERPROFILE)) || os.homedir();
  const pathSep = isWin ? ';' : ':';
  const explicitEmptyPath = Object.prototype.hasOwnProperty.call(safeEnv, 'PATH') && String(safeEnv.PATH) === '';
  const rawDirs = ((safeEnv && safeEnv.PATH) || '').split(pathSep).filter(Boolean);
  const homeExtraDirs = isWin
    ? [path.join(home, 'AppData', 'Local', 'Programs', 'cursor', 'resources', 'app', 'bin')]
    : [path.join(home, '.local', 'bin')];
  const systemExtraDirs = isWin || explicitEmptyPath ? [] : ['/usr/local/bin', '/opt/homebrew/bin'];
  const dirs = [...new Set([...rawDirs, ...homeExtraDirs, ...systemExtraDirs])];
  const names = isWin ? ['cursor.cmd', 'cursor.exe', 'cursor-agent.cmd', 'cursor-agent.exe'] : ['cursor', 'cursor-agent'];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (!isWin) {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      } catch { /* next */ }
    }
  }
  return null;
}

function mergeCursorHooksJson(existing, pluginId, pluginDir) {
  const base = existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...existing } : {};
  base.version = 1;
  const hooks = base.hooks && typeof base.hooks === 'object' && !Array.isArray(base.hooks)
    ? { ...base.hooks }
    : {};
  const adapterPath = path.join(pluginDir, 'hooks', 'cursor-adapter.js').replace(/\\/g, '/');
  const marker = `/${pluginId}/hooks/cursor-adapter.js`;
  const winMarker = `\\${pluginId}\\hooks\\cursor-adapter.js`;

  for (const spec of CURSOR_EVENTS) {
    const prev = Array.isArray(hooks[spec.event]) ? hooks[spec.event] : [];
    const filtered = prev.filter((item) => {
      if (!item || typeof item !== 'object') return true;
      const cmd = String(item.command || '');
      return !cmd.includes(marker) && !cmd.includes(winMarker) && item._crewPersona !== pluginId;
    });
    const entry = {
      command: `node "${adapterPath}" ${spec.event}`,
      timeout: 10,
    };
    if (spec.matcher) entry.matcher = spec.matcher;
    filtered.push(entry);
    hooks[spec.event] = filtered;
  }

  base.hooks = hooks;
  return base;
}

function syncCursorHarness({ rootDir, pluginId, version, env = process.env, home, dryRun = false, syncItems = [], noHooks = false }) {
  const resolvedHome = home || (env && (env.HOME || env.USERPROFILE)) || os.homedir();
  const cursorRoot = resolveCursorRoot(resolvedHome, env);
  const binPath = findCursorBinary(env);
  const hasDir = fs.existsSync(cursorRoot);

  if (!binPath && !hasDir) {
    return {
      harness: 'Cursor',
      id: 'cursor',
      detected: false,
      status: 'skipped',
      pruned: [],
      targets: [],
      copiedCount: 0,
      action: 'skipped (not installed)',
    };
  }

  if (dryRun) {
    return {
      harness: 'Cursor',
      id: 'cursor',
      detected: true,
      binary: binPath || cursorRoot,
      status: 'would-sync',
      pruned: [],
      targets: [cursorRoot],
      copiedCount: 0,
      action: `would sync plugin, rules, skills, agents & hooks -> v${version}`,
    };
  }

  if (typeof pluginId !== 'string' || !pluginId.trim() || /[\/\\\0]|\.\./.test(pluginId)) {
    throw new Error(`Invalid Cursor pluginId: ${String(pluginId)}`);
  }

  const rootStopDir = env && env.CURSOR_CONFIG_DIR ? null : resolvedHome;
  assertNoAncestorSymlinks(cursorRoot, 'cursor root', rootStopDir);
  fs.mkdirSync(cursorRoot, { recursive: true });

  const pluginsDir = path.join(cursorRoot, 'plugins');
  const pluginDest = path.join(pluginsDir, pluginId);
  assertNoAncestorSymlinks(pluginDest, 'cursor plugin dir', cursorRoot);
  assertNoSymlinksInTree(pluginDest, 'cursor plugin dir');
  fs.mkdirSync(pluginDest, { recursive: true });

  const items = syncItems.length > 0
    ? syncItems
    : ['AGENTS.md', 'README.md', 'package.json', 'crew-persona.json', '.cursor-plugin', 'rules', 'skills', 'agents', 'hooks', 'lib', 'assets'];
  for (const item of items) {
    const src = path.join(rootDir, item);
    if (!fs.existsSync(src)) continue;
    safeCopyTree(src, path.join(pluginDest, item), `cursor ${item}`, cursorRoot);
  }

  // Sync skills into ~/.cursor/skills/<skill-name>
  const srcSkills = path.join(rootDir, 'skills');
  if (fs.existsSync(srcSkills)) {
    const destSkills = path.join(cursorRoot, 'skills');
    assertNoAncestorSymlinks(destSkills, 'cursor skills dir', cursorRoot);
    fs.mkdirSync(destSkills, { recursive: true });
    for (const name of fs.readdirSync(srcSkills)) {
      const srcSkillDir = path.join(srcSkills, name);
      const srcSkillStat = fs.lstatSync(srcSkillDir);
      if (srcSkillStat.isSymbolicLink() || !srcSkillStat.isDirectory()) continue;
      const skillMd = path.join(srcSkillDir, 'SKILL.md');
      const skillMdStat = assertNotSymlinkIfExists(skillMd, 'SKILL.md');
      if (!skillMdStat || !skillMdStat.isFile()) continue;
      const target = path.join(destSkills, name);
      safeCopyTree(srcSkillDir, target, 'cursor skill dir', cursorRoot);
    }
  }

  // Sync agents into ~/.cursor/agents/
  const srcAgents = path.join(rootDir, 'agents');
  if (fs.existsSync(srcAgents)) {
    const destAgents = path.join(cursorRoot, 'agents');
    assertNoAncestorSymlinks(destAgents, 'cursor agents dir', cursorRoot);
    fs.mkdirSync(destAgents, { recursive: true });
    for (const name of fs.readdirSync(srcAgents)) {
      if (!name.endsWith('.md')) continue;
      const srcFile = path.join(srcAgents, name);
      const st = fs.lstatSync(srcFile);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const target = path.join(destAgents, name);
      safeCopyFile(srcFile, target, MAX_CURSOR_FILE_BYTES, 'cursor agent file', 0o644, cursorRoot);
    }
  }

  // Sync Cursor MDC rule into ~/.cursor/rules/<pluginId>.mdc
  const srcRules = path.join(rootDir, 'rules');
  if (fs.existsSync(srcRules)) {
    const destRules = path.join(cursorRoot, 'rules');
    assertNoAncestorSymlinks(destRules, 'cursor rules dir', cursorRoot);
    fs.mkdirSync(destRules, { recursive: true });
    for (const name of fs.readdirSync(srcRules)) {
      if (!name.endsWith('.mdc')) continue;
      const srcFile = path.join(srcRules, name);
      const st = fs.lstatSync(srcFile);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const target = path.join(destRules, name);
      safeCopyFile(srcFile, target, MAX_CURSOR_FILE_BYTES, 'cursor rule file', 0o644, cursorRoot);
    }
  }

  if (noHooks) {
    return {
      harness: 'Cursor',
      id: 'cursor',
      detected: true,
      binary: binPath || cursorRoot,
      status: 'synced',
      pruned: [],
      targets: [pluginDest],
      copiedCount: items.length,
      action: `synced plugin, rules, skills & agents (hooks skipped: --no-hooks) -> v${version}`,
    };
  }

  // Idempotently merge Cursor hooks into ~/.cursor/hooks.json (preserving sibling personas & user hooks)
  const hooksFile = path.join(cursorRoot, 'hooks.json');
  assertNoAncestorSymlinks(hooksFile, 'cursor hooks.json', cursorRoot);
  let existingHooks = {};
  let hooksRaw = null;
  try {
    hooksRaw = readRegularFileBounded(hooksFile, MAX_CURSOR_FILE_BYTES, 'cursor hooks.json', cursorRoot);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  if (hooksRaw !== null) {
    const trimmed = hooksRaw.trim();
    if (!trimmed) {
      throw new Error('Invalid JSON in cursor hooks.json: file is empty');
    }
    const parsedHooks = JSON.parse(trimmed);
    if (!isPlainObject(parsedHooks)) {
      throw new Error('Invalid JSON in cursor hooks.json: expected JSON object');
    }
    existingHooks = parsedHooks;
  }
  const mergedHooks = mergeCursorHooksJson(existingHooks, pluginId, pluginDest);
  writeAtomicNoFollow(
    hooksFile,
    JSON.stringify(mergedHooks, null, 2) + '\n',
    'cursor hooks.json',
    0o600,
    cursorRoot
  );

  return {
    harness: 'Cursor',
    id: 'cursor',
    detected: true,
    binary: binPath || cursorRoot,
    status: 'synced',
    pruned: [],
    targets: [pluginDest],
    copiedCount: items.length,
    action: `synced plugin, rules, skills, agents & hooks -> v${version}`,
  };
}

module.exports = {
  CURSOR_EVENTS,
  resolveCursorRoot,
  findCursorBinary,
  mergeCursorHooksJson,
  syncCursorHarness,
};

'use strict';
// Reversible Antigravity 1x skills vs 4x custom-agents mode helper.
// Zero external dependencies; fail-closed against symlink targets.

const fs = require('fs');
const path = require('path');
const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  readRegularFileBounded,
  writeAtomicNoFollow,
  safeCopyTree,
  isPlainObject,
} = require('../lib/fs-safe');

const SKILLS_ALIASES = new Set(['skills', 'skill', '1x', 'off', 'disabled', 'false', '0']);
const AGENTS_ALIASES = new Set(['agents', 'agent', 'custom', '4x', 'on', 'enabled', 'true', '1']);

const RULE_START_MARKER = '<!-- crew-antigravity-1x:start -->';
const RULE_END_MARKER = '<!-- crew-antigravity-1x:end -->';

function findFencedRuleSpan(text) {
  const s = String(text || '');
  const start = s.indexOf(RULE_START_MARKER);
  if (start === -1) return null;
  const endIdx = s.indexOf(RULE_END_MARKER, start + RULE_START_MARKER.length);
  if (endIdx === -1) return null;
  return { start, end: endIdx + RULE_END_MARKER.length };
}

const ANTIGRAVITY_1X_RULE_BLOCK = [
  RULE_START_MARKER,
  '## Antigravity 1x Delegation Rule (Skills Mode)',
  '',
  '- Never use `define_subagent` or custom plugin agents on Antigravity (avoids the 4x custom-agent quota multiplier).',
  '- Execute inline with installed skills, or delegate via built-in `research`/`self` after reading `~/.gemini/config/plugins/<persona>/agents.disabled/<role>.md` or `skills/<skill>/SKILL.md`.',
  '- Revert anytime with `--antigravity-mode=agents`.',
  RULE_END_MARKER,
].join('\n');

const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_RULE_BYTES = 512 * 1024;

/**
 * Normalizes an Antigravity mode value (`skills` or `agents`) with explicit aliases.
 */
function normalizeAntigravityMode(raw, flagName = '--antigravity-mode', opts = {}) {
  const requireValue = Boolean(opts && opts.requireValue);
  if (raw === undefined || raw === null) {
    if (requireValue) {
      throw new Error(`Invalid ${flagName}: expected skills or agents`);
    }
    return 'skills';
  }
  const normalized = String(raw).trim().toLowerCase();
  if (!normalized) {
    if (requireValue) {
      throw new Error(`Invalid ${flagName}: expected skills or agents`);
    }
    return 'skills';
  }
  if (SKILLS_ALIASES.has(normalized)) return 'skills';
  if (AGENTS_ALIASES.has(normalized)) return 'agents';
  throw new Error(`Invalid ${flagName}: expected skills or agents`);
}

/**
 * Resolves Antigravity mode with precedence: CLI option > CREW_ANTIGRAVITY_MODE > 'skills'.
 */
function resolveAntigravityMode(options = {}, env = process.env) {
  const safeOptions = options && typeof options === 'object' ? options : {};
  const safeEnv = env && typeof env === 'object' ? env : process.env;

  if (
    safeOptions.antigravityMode !== undefined &&
    safeOptions.antigravityMode !== null &&
    String(safeOptions.antigravityMode).trim() !== ''
  ) {
    return normalizeAntigravityMode(safeOptions.antigravityMode, '--antigravity-mode', { requireValue: true });
  }

  if (
    safeEnv.CREW_ANTIGRAVITY_MODE !== undefined &&
    safeEnv.CREW_ANTIGRAVITY_MODE !== null &&
    String(safeEnv.CREW_ANTIGRAVITY_MODE).trim() !== ''
  ) {
    return normalizeAntigravityMode(safeEnv.CREW_ANTIGRAVITY_MODE, 'CREW_ANTIGRAVITY_MODE', { requireValue: true });
  }

  return 'skills';
}

/**
 * Keeps `plugin.json` and `.cursor-plugin/plugin.json` `"agents"` field synchronized
 * with whether `agents/` is active (`enableAgents === true`) or disabled (`false`).
 */
function syncManifestAgentsField(pluginDir, enableAgents) {
  const relManifests = ['plugin.json', path.join('.cursor-plugin', 'plugin.json')];
  let anyChanged = false;

  for (const relLabel of relManifests) {
    const manifestPath = path.join(pluginDir, relLabel);
    const st = assertNotSymlinkIfExists(manifestPath, relLabel);
    if (!st) continue;

    const raw = readRegularFileBounded(manifestPath, MAX_MANIFEST_BYTES, relLabel, pluginDir);
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      throw new Error(`Invalid ${relLabel}: expected JSON object`);
    }

    if (!enableAgents) {
      if (Object.prototype.hasOwnProperty.call(parsed, 'agents')) {
        delete parsed.agents;
        writeAtomicNoFollow(
          manifestPath,
          JSON.stringify(parsed, null, 2) + '\n',
          relLabel,
          0o644,
          pluginDir
        );
        anyChanged = true;
      }
    } else if (parsed.agents !== './agents') {
      parsed.agents = './agents';
      writeAtomicNoFollow(
        manifestPath,
        JSON.stringify(parsed, null, 2) + '\n',
        relLabel,
        0o644,
        pluginDir
      );
      anyChanged = true;
    }
  }

  return anyChanged;
}

/**
 * Switches an installed Antigravity plugin directory between 'skills' (agents -> agents.disabled)
 * and 'agents' (agents.disabled -> agents), failing closed if any target or nested entry is a symlink.
 */
function applyAntigravityPluginMode(pluginDir, mode = 'skills') {
  const resolvedMode = normalizeAntigravityMode(mode, 'mode');
  if (!pluginDir || typeof pluginDir !== 'string') {
    throw new Error('Invalid pluginDir: expected non-empty path');
  }

  const pluginStat = assertNotSymlinkIfExists(pluginDir, 'pluginDir');
  const agentsPath = path.join(pluginDir, 'agents');
  const disabledPath = path.join(pluginDir, 'agents.disabled');
  const agentsStat = assertNotSymlinkIfExists(agentsPath, 'agents');
  const disabledStat = assertNotSymlinkIfExists(disabledPath, 'agents.disabled');

  if (!pluginStat) {
    return { mode: resolvedMode, changed: false, pluginDir };
  }
  assertNoAncestorSymlinks(pluginDir, 'pluginDir');
  if (!pluginStat.isDirectory()) {
    throw new Error(`Expected directory for pluginDir: ${pluginDir}`);
  }
  if (agentsStat && !agentsStat.isDirectory()) {
    throw new Error(`Expected directory for agents: ${agentsPath}`);
  }
  if (disabledStat && !disabledStat.isDirectory()) {
    throw new Error(`Expected directory for agents.disabled: ${disabledPath}`);
  }

  assertNoSymlinksInTree(agentsPath, 'agents');
  assertNoSymlinksInTree(disabledPath, 'agents.disabled');

  if (resolvedMode === 'skills') {
    let moved = false;
    if (agentsStat && agentsStat.isDirectory()) {
      safeCopyTree(agentsPath, disabledPath, 'agents.disabled', pluginDir);
      fs.rmSync(agentsPath, { recursive: true, force: true });
      moved = true;
    }
    const manifestChanged = syncManifestAgentsField(pluginDir, false);
    if (moved) {
      return { mode: 'skills', changed: true, from: agentsPath, to: disabledPath, pluginDir };
    }
    return { mode: 'skills', changed: manifestChanged, pluginDir };
  }

  let moved = false;
  let restoredFromDisabled = false;
  if (agentsStat && agentsStat.isDirectory()) {
    if (disabledStat && disabledStat.isDirectory()) {
      fs.rmSync(disabledPath, { recursive: true, force: true });
      moved = true;
    }
  } else if (disabledStat && disabledStat.isDirectory()) {
    safeCopyTree(disabledPath, agentsPath, 'agents', pluginDir);
    fs.rmSync(disabledPath, { recursive: true, force: true });
    moved = true;
    restoredFromDisabled = true;
  }

  const agentsPresent = Boolean((agentsStat && agentsStat.isDirectory()) || restoredFromDisabled);
  const manifestChanged = agentsPresent ? syncManifestAgentsField(pluginDir, true) : false;

  if (restoredFromDisabled) {
    return { mode: 'agents', changed: true, from: disabledPath, to: agentsPath, pluginDir };
  }
  return { mode: 'agents', changed: moved || manifestChanged, pluginDir };
}

/**
 * Atomically manages the Antigravity 1x fenced rule block in ~/.gemini/GEMINI.md.
 * Refuses symlinks on .gemini, ancestors, or GEMINI.md.
 */
function syncAntigravityGlobalRule(home, mode = 'skills') {
  const resolvedMode = normalizeAntigravityMode(mode, 'mode');
  if (!home || typeof home !== 'string') {
    throw new Error('Invalid home: expected non-empty path');
  }

  const geminiDir = path.join(home, '.gemini');
  const geminiMdPath = path.join(geminiDir, 'GEMINI.md');

  const geminiDirStat = assertNotSymlinkIfExists(geminiDir, '.gemini');
  if (geminiDirStat && !geminiDirStat.isDirectory()) {
    throw new Error(`Expected directory for .gemini: ${geminiDir}`);
  }
  const geminiMdStat = assertNotSymlinkIfExists(geminiMdPath, 'GEMINI.md');
  if (geminiMdStat && !geminiMdStat.isFile()) {
    throw new Error(`Expected regular file for GEMINI.md: ${geminiMdPath}`);
  }
  assertNoAncestorSymlinks(geminiMdPath, 'GEMINI.md', home);

  const existing = geminiMdStat ? readRegularFileBounded(geminiMdPath, MAX_RULE_BYTES, 'GEMINI.md', home) : '';

  const existingSpan = findFencedRuleSpan(existing);

  if (resolvedMode === 'skills') {
    let next;
    if (existingSpan) {
      next = `${existing.slice(0, existingSpan.start)}${ANTIGRAVITY_1X_RULE_BLOCK}${existing.slice(existingSpan.end)}`;
    } else if (!existing.trim()) {
      next = `${ANTIGRAVITY_1X_RULE_BLOCK}\n`;
    } else {
      next = `${existing.trimEnd()}\n\n${ANTIGRAVITY_1X_RULE_BLOCK}\n`;
    }
    if (geminiMdStat && next === existing) {
      return { mode: 'skills', changed: false, path: geminiMdPath };
    }
    fs.mkdirSync(geminiDir, { recursive: true });
    assertNotSymlinkIfExists(geminiDir, '.gemini');
    assertNotSymlinkIfExists(geminiMdPath, 'GEMINI.md');
    writeAtomicNoFollow(geminiMdPath, next, 'GEMINI.md', 0o600, home);
    return { mode: 'skills', changed: true, path: geminiMdPath };
  }

  if (!geminiMdStat || !existingSpan) {
    return { mode: 'agents', changed: false, path: geminiMdPath };
  }

  const before = existing.slice(0, existingSpan.start);
  const after = existing.slice(existingSpan.end);
  let next;
  if (!before.trim() && !after.trim()) {
    next = '';
  } else if (!before.trim()) {
    next = after.replace(/^[ \t]*\r?\n+/, '');
  } else if (!after.trim()) {
    next = `${before.trimEnd()}\n`;
  } else {
    next = `${before.trimEnd()}\n\n${after.replace(/^[ \t]*\r?\n+/, '')}`;
  }
  writeAtomicNoFollow(geminiMdPath, next, 'GEMINI.md', 0o600, home);
  return { mode: 'agents', changed: true, path: geminiMdPath };
}

module.exports = {
  RULE_START_MARKER,
  RULE_END_MARKER,
  ANTIGRAVITY_1X_RULE_BLOCK,
  normalizeAntigravityMode,
  resolveAntigravityMode,
  syncManifestAgentsField,
  applyAntigravityPluginMode,
  syncAntigravityGlobalRule,
};

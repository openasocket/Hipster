'use strict';
// Reversible Antigravity 1x skills vs 4x custom-agents mode helper.
// Zero external dependencies; fail-closed against symlink targets.

const fs = require('fs');
const path = require('path');

const SKILLS_ALIASES = new Set(['skills', 'skill', '1x', 'off', 'disabled', 'false', '0']);
const AGENTS_ALIASES = new Set(['agents', 'agent', 'custom', '4x', 'on', 'enabled', 'true', '1']);

const RULE_START_MARKER = '<!-- crew-antigravity-1x:start -->';
const RULE_END_MARKER = '<!-- crew-antigravity-1x:end -->';
const FENCED_RULE_RE = /<!-- crew-antigravity-1x:start -->[\s\S]*?<!-- crew-antigravity-1x:end -->/;

const ANTIGRAVITY_1X_RULE_BLOCK = [
  RULE_START_MARKER,
  '## Antigravity 1x Delegation Rule (Skills Mode)',
  '',
  '- Never use `define_subagent` or custom plugin agents on Antigravity (avoids the 4x custom-agent quota multiplier).',
  '- Execute inline with installed skills, or delegate via built-in `research`/`self` after reading `~/.gemini/config/plugins/<persona>/agents.disabled/<role>.md` or `skills/<skill>/SKILL.md`.',
  '- Revert anytime with `--antigravity-mode=agents`.',
  RULE_END_MARKER,
].join('\n');

let atomicNonce = 0;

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

function lstatIfExists(targetPath, label) {
  let st;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refused symlink ${label}: ${targetPath}`);
  }
  return st;
}

function atomicWriteText(filePath, content) {
  const dir = path.dirname(filePath);
  atomicNonce += 1;
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${atomicNonce}`);
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

/**
 * Switches an installed Antigravity plugin directory between 'skills' (agents -> agents.disabled)
 * and 'agents' (agents.disabled -> agents), failing closed if any target is a symlink.
 */
function applyAntigravityPluginMode(pluginDir, mode = 'skills') {
  const resolvedMode = normalizeAntigravityMode(mode, 'mode');
  if (!pluginDir || typeof pluginDir !== 'string') {
    throw new Error('Invalid pluginDir: expected non-empty path');
  }

  const pluginStat = lstatIfExists(pluginDir, 'pluginDir');
  const agentsPath = path.join(pluginDir, 'agents');
  const disabledPath = path.join(pluginDir, 'agents.disabled');
  const agentsStat = lstatIfExists(agentsPath, 'agents');
  const disabledStat = lstatIfExists(disabledPath, 'agents.disabled');

  if (!pluginStat) {
    return { mode: resolvedMode, changed: false, pluginDir };
  }
  if (!pluginStat.isDirectory()) {
    throw new Error(`Expected directory for pluginDir: ${pluginDir}`);
  }
  if (agentsStat && !agentsStat.isDirectory()) {
    throw new Error(`Expected directory for agents: ${agentsPath}`);
  }
  if (disabledStat && !disabledStat.isDirectory()) {
    throw new Error(`Expected directory for agents.disabled: ${disabledPath}`);
  }

  if (resolvedMode === 'skills') {
    if (agentsStat && agentsStat.isDirectory()) {
      fs.cpSync(agentsPath, disabledPath, { recursive: true, force: true, dereference: false });
      fs.rmSync(agentsPath, { recursive: true, force: true });
      return { mode: 'skills', changed: true, from: agentsPath, to: disabledPath, pluginDir };
    }
    return { mode: 'skills', changed: false, pluginDir };
  }

  if (disabledStat && disabledStat.isDirectory()) {
    fs.cpSync(disabledPath, agentsPath, { recursive: true, force: true, dereference: false });
    fs.rmSync(disabledPath, { recursive: true, force: true });
    return { mode: 'agents', changed: true, from: disabledPath, to: agentsPath, pluginDir };
  }
  return { mode: 'agents', changed: false, pluginDir };
}

/**
 * Atomically manages the Antigravity 1x fenced rule block in ~/.gemini/GEMINI.md.
 * Refuses symlinks on .gemini or GEMINI.md.
 */
function syncAntigravityGlobalRule(home, mode = 'skills') {
  const resolvedMode = normalizeAntigravityMode(mode, 'mode');
  if (!home || typeof home !== 'string') {
    throw new Error('Invalid home: expected non-empty path');
  }

  const geminiDir = path.join(home, '.gemini');
  const geminiMdPath = path.join(geminiDir, 'GEMINI.md');

  const geminiDirStat = lstatIfExists(geminiDir, '.gemini');
  if (geminiDirStat && !geminiDirStat.isDirectory()) {
    throw new Error(`Expected directory for .gemini: ${geminiDir}`);
  }
  const geminiMdStat = lstatIfExists(geminiMdPath, 'GEMINI.md');
  if (geminiMdStat && !geminiMdStat.isFile()) {
    throw new Error(`Expected regular file for GEMINI.md: ${geminiMdPath}`);
  }

  const existing = geminiMdStat ? fs.readFileSync(geminiMdPath, 'utf8') : '';

  if (resolvedMode === 'skills') {
    let next;
    if (FENCED_RULE_RE.test(existing)) {
      next = existing.replace(FENCED_RULE_RE, ANTIGRAVITY_1X_RULE_BLOCK);
    } else if (!existing.trim()) {
      next = `${ANTIGRAVITY_1X_RULE_BLOCK}\n`;
    } else {
      next = `${existing.replace(/\s+$/, '')}\n\n${ANTIGRAVITY_1X_RULE_BLOCK}\n`;
    }
    if (geminiMdStat && next === existing) {
      return { mode: 'skills', changed: false, path: geminiMdPath };
    }
    fs.mkdirSync(geminiDir, { recursive: true });
    lstatIfExists(geminiDir, '.gemini');
    lstatIfExists(geminiMdPath, 'GEMINI.md');
    atomicWriteText(geminiMdPath, next);
    return { mode: 'skills', changed: true, path: geminiMdPath };
  }

  if (!geminiMdStat || !FENCED_RULE_RE.test(existing)) {
    return { mode: 'agents', changed: false, path: geminiMdPath };
  }

  const match = existing.match(FENCED_RULE_RE);
  const before = existing.slice(0, match.index);
  const after = existing.slice(match.index + match[0].length);
  let next;
  if (!before.trim() && !after.trim()) {
    next = '';
  } else if (!before.trim()) {
    next = after.replace(/^[ \t]*\r?\n+/, '');
  } else if (!after.trim()) {
    next = `${before.replace(/\s+$/, '')}\n`;
  } else {
    next = `${before.replace(/\s+$/, '')}\n\n${after.replace(/^[ \t]*\r?\n+/, '')}`;
  }
  atomicWriteText(geminiMdPath, next);
  return { mode: 'agents', changed: true, path: geminiMdPath };
}

module.exports = {
  RULE_START_MARKER,
  RULE_END_MARKER,
  ANTIGRAVITY_1X_RULE_BLOCK,
  normalizeAntigravityMode,
  resolveAntigravityMode,
  applyAntigravityPluginMode,
  syncAntigravityGlobalRule,
};

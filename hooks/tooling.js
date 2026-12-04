'use strict';
// Configurable tri-state tooling policy (auto | enabled | disabled) for
// SlopTimize (`st`) token savings and RustyGraphify / `st graph` navigation.
// Zero external dependencies; safe for standalone and Crew-managed sessions.

const fs = require('fs');
const path = require('path');
const { configBase, atomicWriteJson } = require('./lib');
const { getCrewConfigDir } = require('./ensemble');
const { resolveWinPathExts, readRegularFileBounded } = require('../lib/fs-safe');

const VALID_TOOLING_MODES = new Set(['auto', 'enabled', 'disabled']);
const MAX_TOOLING_CONFIG_BYTES = 256 * 1024;

/**
 * Normalizes a tri-state tooling mode value (`auto`, `enabled`, `disabled`),
 * accepting boolean-like aliases (`on/true/1/yes`, `off/false/0/no`).
 */
function normalizeToolingMode(raw, flagName = 'tooling mode') {
  if (raw === undefined || raw === null || raw === '') return 'auto';
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === 'true' || normalized === 'on' || normalized === '1' || normalized === 'yes') {
    return 'enabled';
  }
  if (normalized === 'false' || normalized === 'off' || normalized === '0' || normalized === 'no') {
    return 'disabled';
  }
  if (!VALID_TOOLING_MODES.has(normalized)) {
    throw new Error(`Invalid ${flagName}: expected auto, enabled, or disabled`);
  }
  return normalized;
}

function safeMode(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  try {
    return normalizeToolingMode(raw);
  } catch {
    return null;
  }
}

function hipsterConfigPath(env = process.env) {
  return path.join(configBase(env), 'hipster', 'config.json');
}

/**
 * Searches ONLY directories explicitly listed on `env.PATH` (no host fallback
 * directories) so hermetic tests and `command -v` checks behave identically.
 */
function findBinaryStrictOnPath(binaryName, env = process.env) {
  const safeEnv = env || process.env;
  const dirs = String(safeEnv.PATH || '').split(path.delimiter).filter(Boolean);
  if (dirs.length === 0) return null;

  const isWin = process.platform === 'win32';
  const exts = isWin ? resolveWinPathExts(safeEnv) : [''];

  for (const dir of dirs) {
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

/**
 * Verifies a prompt guide path refers to a regular non-symlink file.
 */
function verifyExistingPromptFile(filePath) {
  if (typeof filePath !== 'string') return null;
  const trimmed = filePath.trim();
  if (!trimmed) return null;
  try {
    const st = fs.lstatSync(trimmed);
    if (st.isFile() && !st.isSymbolicLink()) return trimmed;
  } catch {
    return null;
  }
  return null;
}

function readPersistedToolingConfig(env = process.env) {
  const empty = {
    sloptimize: undefined,
    graphNavigation: undefined,
    sloptimizePromptPath: null,
    graphNavigationPromptPath: null,
  };
  try {
    const raw = readRegularFileBounded(hipsterConfigPath(env), MAX_TOOLING_CONFIG_BYTES, 'config.json');
    const parsed = JSON.parse(raw);
    const ti = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.toolingIntegration : null;
    if (!ti || typeof ti !== 'object' || Array.isArray(ti)) return empty;
    return {
      sloptimize: safeMode(ti.sloptimize) || undefined,
      graphNavigation: safeMode(ti.graphNavigation) || undefined,
      sloptimizePromptPath: verifyExistingPromptFile(ti.sloptimizePromptPath),
      graphNavigationPromptPath: verifyExistingPromptFile(ti.graphNavigationPromptPath),
    };
  } catch {
    return empty;
  }
}

function readCrewRegistryToolingConfig(env = process.env) {
  const empty = {
    sloptimize: undefined,
    graphNavigation: undefined,
    sloptimizePromptPath: null,
    graphNavigationPromptPath: null,
  };
  try {
    const regPath = path.join(getCrewConfigDir(env), 'registry.json');
    const raw = readRegularFileBounded(regPath, MAX_TOOLING_CONFIG_BYTES, 'registry.json');
    const parsed = JSON.parse(raw);
    const execModel = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.executiveModel : null;
    if (!execModel || typeof execModel !== 'object' || Array.isArray(execModel)) return empty;
    const ti = execModel.toolingIntegration && typeof execModel.toolingIntegration === 'object'
      ? execModel.toolingIntegration
      : {};
    return {
      sloptimize: safeMode(ti.sloptimize) || undefined,
      graphNavigation: safeMode(ti.graphNavigation) || undefined,
      sloptimizePromptPath: verifyExistingPromptFile(execModel.sloptimizePromptPath || ti.sloptimizePromptPath),
      graphNavigationPromptPath: verifyExistingPromptFile(execModel.graphNavigationPromptPath || ti.graphNavigationPromptPath),
    };
  } catch {
    return empty;
  }
}

function writePersistedToolingConfig(toolingIntegration, env = process.env) {
  const fp = hipsterConfigPath(env);
  let existing = {};
  try {
    const parsed = JSON.parse(readRegularFileBounded(fp, MAX_TOOLING_CONFIG_BYTES, 'config.json'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      existing = parsed;
    }
  } catch {
    existing = {};
  }

  const nextTooling = {
    sloptimize: normalizeToolingMode(toolingIntegration && toolingIntegration.sloptimize, 'sloptimize'),
    graphNavigation: normalizeToolingMode(toolingIntegration && toolingIntegration.graphNavigation, 'graphNavigation'),
    sloptimizePromptPath: verifyExistingPromptFile(toolingIntegration && toolingIntegration.sloptimizePromptPath) || null,
    graphNavigationPromptPath: verifyExistingPromptFile(toolingIntegration && toolingIntegration.graphNavigationPromptPath) || null,
  };

  const next = {
    ...existing,
    toolingIntegration: nextTooling,
  };
  atomicWriteJson(fp, next, 0o600);
  return { configPath: fp, toolingIntegration: nextTooling };
}

function resolveInstallerToolingOptions(options = {}) {
  const env = options.env || process.env;
  const crewReg = readCrewRegistryToolingConfig(env);

  let sloptimize;
  if (options.sloptimizeMode !== undefined) {
    sloptimize = normalizeToolingMode(options.sloptimizeMode, '--sloptimize');
  } else if (env.CREW_SLOPTIMIZE_MODE !== undefined && String(env.CREW_SLOPTIMIZE_MODE).trim() !== '') {
    sloptimize = normalizeToolingMode(env.CREW_SLOPTIMIZE_MODE, 'CREW_SLOPTIMIZE_MODE');
  } else if (String(env.ST_DISABLED || '').trim() === '1') {
    sloptimize = 'disabled';
  } else {
    sloptimize = 'auto';
  }

  let graphNavigation;
  if (options.graphNavigationMode !== undefined) {
    graphNavigation = normalizeToolingMode(options.graphNavigationMode, '--graph-nav');
  } else if (env.CREW_GRAPH_NAVIGATION_MODE !== undefined && String(env.CREW_GRAPH_NAVIGATION_MODE).trim() !== '') {
    graphNavigation = normalizeToolingMode(env.CREW_GRAPH_NAVIGATION_MODE, 'CREW_GRAPH_NAVIGATION_MODE');
  } else {
    graphNavigation = 'auto';
  }

  const sloptimizePromptPath =
    verifyExistingPromptFile(env.CREW_SLOPTIMIZE_PROMPT) ||
    verifyExistingPromptFile(crewReg.sloptimizePromptPath) ||
    null;
  const graphNavigationPromptPath =
    verifyExistingPromptFile(env.CREW_GRAPH_NAVIGATION_PROMPT) ||
    verifyExistingPromptFile(crewReg.graphNavigationPromptPath) ||
    null;

  return {
    sloptimize,
    graphNavigation,
    sloptimizePromptPath,
    graphNavigationPromptPath,
  };
}

function resolveRuntimeToolingPolicy(cwd = process.cwd(), env = process.env) {
  const safeEnv = env || process.env;
  const persisted = readPersistedToolingConfig(safeEnv);
  const crewReg = readCrewRegistryToolingConfig(safeEnv);

  const stDisabledFlag = String(safeEnv.ST_DISABLED || '').trim() === '1';
  const crewSlopDisabledFlag = String(safeEnv.CREW_SLOPTIMIZE_ENABLED || '').trim() === '0';
  const crewSlopForcedEnabled = String(safeEnv.CREW_SLOPTIMIZE_ENABLED || '').trim() === '1';

  const configuredMode =
    safeMode(safeEnv.CREW_SLOPTIMIZE_MODE) ||
    safeMode(persisted.sloptimize) ||
    safeMode(crewReg.sloptimize) ||
    'auto';
  const effectiveMode = (stDisabledFlag || crewSlopDisabledFlag) ? 'disabled' : configuredMode;

  const stBin = findBinaryStrictOnPath('st', safeEnv);
  const stInstalled = Boolean(stBin);
  const slopActive =
    !stDisabledFlag &&
    !crewSlopDisabledFlag &&
    effectiveMode !== 'disabled' &&
    (stInstalled || crewSlopForcedEnabled);
  const slopReason = stDisabledFlag
    ? 'ST_DISABLED=1'
    : (crewSlopDisabledFlag
        ? 'CREW_SLOPTIMIZE_ENABLED=0'
        : (effectiveMode === 'disabled' ? 'disabled' : (slopActive ? effectiveMode : 'st-absent')));
  const slopPromptPath = slopActive
    ? (verifyExistingPromptFile(safeEnv.CREW_SLOPTIMIZE_PROMPT) ||
       verifyExistingPromptFile(persisted.sloptimizePromptPath) ||
       verifyExistingPromptFile(crewReg.sloptimizePromptPath) ||
       null)
    : null;

  const crewGraphDisabledFlag = String(safeEnv.CREW_GRAPH_NAVIGATION_ENABLED || '').trim() === '0';
  const crewGraphForcedEnabled = String(safeEnv.CREW_GRAPH_NAVIGATION_ENABLED || '').trim() === '1';
  const configuredGraphMode =
    safeMode(safeEnv.CREW_GRAPH_NAVIGATION_MODE) ||
    safeMode(persisted.graphNavigation) ||
    safeMode(crewReg.graphNavigation) ||
    'auto';
  const effectiveGraphMode = crewGraphDisabledFlag ? 'disabled' : configuredGraphMode;

  const rgBin = findBinaryStrictOnPath('rustygraphify', safeEnv);
  const hasLocalGraph = Boolean(cwd) && fs.existsSync(path.join(cwd, 'rustygraphify-out', 'graph.json'));
  const hasSloptimizeDir = Boolean(cwd) && fs.existsSync(path.join(cwd, '.sloptimize'));
  const hasServerUrl = Boolean(String(safeEnv.SLOP_SERVER_URL || '').trim());
  const stUsable = stInstalled && !stDisabledFlag && !crewSlopDisabledFlag && effectiveMode !== 'disabled';

  const graphActive =
    !crewGraphDisabledFlag &&
    effectiveGraphMode !== 'disabled' &&
    (crewGraphForcedEnabled ||
      Boolean((rgBin && hasLocalGraph) || (stUsable && (hasLocalGraph || hasSloptimizeDir || hasServerUrl))));
  const graphReason = crewGraphDisabledFlag
    ? 'CREW_GRAPH_NAVIGATION_ENABLED=0'
    : (effectiveGraphMode === 'disabled' ? 'disabled' : (graphActive ? effectiveGraphMode : 'unconfigured'));
  const graphPromptPath = graphActive
    ? (verifyExistingPromptFile(safeEnv.CREW_GRAPH_NAVIGATION_PROMPT) ||
       verifyExistingPromptFile(persisted.graphNavigationPromptPath) ||
       verifyExistingPromptFile(crewReg.graphNavigationPromptPath) ||
       null)
    : null;

  return {
    sloptimize: {
      mode: effectiveMode,
      configuredMode,
      active: slopActive,
      useStPrefix: slopActive,
      stInstalled,
      reason: slopReason,
      promptPath: slopPromptPath,
    },
    graphNavigation: {
      mode: effectiveGraphMode,
      configuredMode: configuredGraphMode,
      active: graphActive,
      rustygraphifyInstalled: Boolean(rgBin),
      hasLocalGraph,
      reason: graphReason,
      promptPath: graphPromptPath,
    },
  };
}

function formatShellCommand(cmd, policyOrEnv, cwd = process.cwd()) {
  const trimmed = String(cmd || '').trim();
  if (!trimmed) return '';
  const policy = policyOrEnv && policyOrEnv.sloptimize
    ? policyOrEnv
    : resolveRuntimeToolingPolicy(cwd, policyOrEnv || process.env);
  if (policy.sloptimize && policy.sloptimize.useStPrefix && !/^st(?:\s|$)/.test(trimmed)) {
    return `st ${trimmed}`;
  }
  return trimmed;
}

function formatRuntimeToolingLine(cwd = process.cwd(), env = process.env) {
  const p = resolveRuntimeToolingPolicy(cwd, env);
  const stPart = p.sloptimize.active
    ? `st:on(${p.sloptimize.mode})`
    : `st:off(${p.sloptimize.reason}, no st prefix)`;
  const graphPart = p.graphNavigation.active
    ? `graph-nav:on(${p.graphNavigation.mode})`
    : `graph-nav:off(${p.graphNavigation.reason})`;
  return `Tooling [${stPart} | ${graphPart}]`;
}

module.exports = {
  VALID_TOOLING_MODES,
  normalizeToolingMode,
  hipsterConfigPath,
  findBinaryStrictOnPath,
  verifyExistingPromptFile,
  readPersistedToolingConfig,
  readCrewRegistryToolingConfig,
  writePersistedToolingConfig,
  resolveInstallerToolingOptions,
  resolveRuntimeToolingPolicy,
  formatShellCommand,
  formatRuntimeToolingLine,
};

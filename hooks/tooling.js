'use strict';
// Configurable tri-state tooling policy (auto | enabled | disabled) for
// SlopTimize (`st`) token savings and CrewGraph (`crew-graph`) navigation
// with Option A solo-persona / CrewFlashMob graph ownership handoff.
// Zero external dependencies; safe for standalone and Crew-managed sessions.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { configBase, atomicWriteJson } = require('./lib');
const { getHomeDir, getCrewConfigDir } = require('./ensemble');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  resolveWinPathExts,
  readRegularFileBounded,
} = require('../lib/fs-safe');

const VALID_TOOLING_MODES = new Set(['auto', 'enabled', 'disabled']);
const MAX_TOOLING_CONFIG_BYTES = 256 * 1024;
const MAX_GRAPH_READ_BYTES = 8 * 1024 * 1024;
const FLASHMOB_OWNER = 'crew-flashmob';
const HIPSTER_OWNER = 'hipster';
const CREW_GRAPH_BINARY = 'crew-graph';
const CREW_GRAPH_REPO_URL = 'https://github.com/openasocket/crew-graph';
const OWNER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const GRAPH_STORE_CANDIDATES = Object.freeze([
  Object.freeze({ rel: '.crew/graph.json', source: 'crew-graph' }),
  Object.freeze({ rel: '.propellerhead-graph/graph.json', source: 'propeller-graph' }),
  Object.freeze({ rel: 'rustygraphify-out/graph.json', source: 'rustygraphify' }),
]);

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

function resolveStopDirForConfig(configDir, env = process.env) {
  const home = (env && (env.HOME || env.USERPROFILE)) || os.homedir();
  if (!home) return path.dirname(configDir);
  const resolvedHome = path.resolve(home);
  const resolvedCfg = path.resolve(configDir);
  if (resolvedCfg === resolvedHome || resolvedCfg.startsWith(`${resolvedHome}${path.sep}`)) {
    return resolvedHome;
  }
  return path.dirname(resolvedCfg);
}

function isValidOwnerId(raw) {
  return typeof raw === 'string' && OWNER_ID_RE.test(raw.trim());
}

/**
 * Reads `$CREW_CONFIG_DIR/graph-owner.json` fail-closed (rejects symlinks via ESYMLINK).
 */
function readGraphOwner(env = process.env, options = {}) {
  const safeEnv = env || process.env;
  const crewDir = options && options.crewConfigDir
    ? path.resolve(String(options.crewConfigDir))
    : getCrewConfigDir(safeEnv);
  const ownerPath = path.join(crewDir, 'graph-owner.json');
  const stopDir = resolveStopDirForConfig(crewDir, safeEnv);

  assertNoAncestorSymlinks(ownerPath, 'graph-owner.json', stopDir);
  const st = assertNotSymlinkIfExists(ownerPath, 'graph-owner.json');
  if (!st || !st.isFile()) {
    return {
      exists: false,
      owner: null,
      ownedByFlashmob: false,
      version: null,
      binary: CREW_GRAPH_BINARY,
      storePath: '.crew/graph.json',
      repoUrl: CREW_GRAPH_REPO_URL,
      ownerFile: '$CREW_CONFIG_DIR/graph-owner.json',
    };
  }

  const raw = readRegularFileBounded(ownerPath, MAX_TOOLING_CONFIG_BYTES, 'graph-owner.json', stopDir);
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      exists: true,
      owner: null,
      ownedByFlashmob: false,
      version: null,
      binary: CREW_GRAPH_BINARY,
      storePath: '.crew/graph.json',
      repoUrl: CREW_GRAPH_REPO_URL,
      ownerFile: '$CREW_CONFIG_DIR/graph-owner.json',
      invalid: true,
    };
  }

  const owner = parsed && isValidOwnerId(parsed.owner) ? parsed.owner.trim() : null;
  return {
    exists: true,
    owner,
    ownedByFlashmob: owner === FLASHMOB_OWNER,
    version: parsed && typeof parsed.version === 'string' ? parsed.version : null,
    binary: parsed && typeof parsed.binary === 'string' ? parsed.binary : CREW_GRAPH_BINARY,
    storePath: parsed && typeof parsed.storePath === 'string' ? parsed.storePath : '.crew/graph.json',
    repoUrl: parsed && typeof parsed.repoUrl === 'string' ? parsed.repoUrl : CREW_GRAPH_REPO_URL,
    ownerFile: '$CREW_CONFIG_DIR/graph-owner.json',
  };
}

/**
 * Normalizes metadata from `crew.code-graph.v1`, `propellerhead.code-graph.v1`,
 * and legacy `graph.json` payloads without assuming mutability.
 */
function summarizeCodeGraph(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      schema: null,
      owner: null,
      summary: null,
      nodeCount: null,
      edgeCount: null,
      fileCount: 0,
      fromToEdgeCount: 0,
    };
  }

  const schema = typeof parsed.schema === 'string' ? parsed.schema : null;
  const owner = isValidOwnerId(parsed.owner) ? parsed.owner.trim() : null;
  const summary = parsed.summary && typeof parsed.summary === 'object' && !Array.isArray(parsed.summary)
    ? parsed.summary
    : null;

  const nodes = Array.isArray(parsed.nodes) ? parsed.nodes : null;
  const edges = Array.isArray(parsed.edges)
    ? parsed.edges
    : (Array.isArray(parsed.links) ? parsed.links : null);

  let nodeCount = null;
  if (nodes) nodeCount = nodes.length;
  else if (parsed.stats && Number.isInteger(parsed.stats.nodeCount)) nodeCount = parsed.stats.nodeCount;
  else if (summary && Number.isInteger(summary.nodeCount)) nodeCount = summary.nodeCount;

  let edgeCount = null;
  if (edges) edgeCount = edges.length;
  else if (parsed.stats && Number.isInteger(parsed.stats.edgeCount)) edgeCount = parsed.stats.edgeCount;
  else if (summary && Number.isInteger(summary.edgeCount)) edgeCount = summary.edgeCount;

  const files = new Set();
  if (nodes) {
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      const f = node.file || node.path || node.id;
      if (typeof f === 'string' && f.trim()) files.add(f.trim());
    }
  }

  let fromToEdgeCount = 0;
  if (edges) {
    for (const edge of edges) {
      if (!edge || typeof edge !== 'object') continue;
      const from = edge.from ?? edge.source;
      const to = edge.to ?? edge.target;
      if (typeof from === 'string' && from.trim() && typeof to === 'string' && to.trim()) {
        fromToEdgeCount += 1;
      }
    }
  }

  return {
    schema,
    owner,
    summary,
    nodeCount,
    edgeCount,
    fileCount: files.size,
    fromToEdgeCount,
  };
}

/**
 * Inspects local code-graph files read-only in priority order:
 * `.crew/graph.json` -> `.propellerhead-graph/graph.json` -> `rustygraphify-out/graph.json`.
 * Rejects symlinks fail-closed via `lib/fs-safe.js`.
 */
function inspectLocalCodeGraph(cwd = process.cwd()) {
  if (!cwd || typeof cwd !== 'string' || !cwd.trim()) {
    return {
      present: false,
      path: null,
      source: 'none',
      owner: null,
      schema: null,
      summary: null,
      nodeCount: null,
      edgeCount: null,
      fileCount: 0,
      fromToEdgeCount: 0,
    };
  }

  const resolvedCwd = path.resolve(cwd);
  for (const cand of GRAPH_STORE_CANDIDATES) {
    const fullPath = path.join(resolvedCwd, ...cand.rel.split('/'));
    assertNoAncestorSymlinks(fullPath, cand.rel, resolvedCwd);
    const st = assertNotSymlinkIfExists(fullPath, cand.rel);
    if (!st || !st.isFile()) continue;

    let meta = {
      schema: null,
      owner: null,
      summary: null,
      nodeCount: null,
      edgeCount: null,
      fileCount: 0,
      fromToEdgeCount: 0,
    };
    if (st.size > 0 && st.size <= MAX_GRAPH_READ_BYTES) {
      try {
        const raw = readRegularFileBounded(fullPath, MAX_GRAPH_READ_BYTES, cand.rel, resolvedCwd);
        meta = summarizeCodeGraph(JSON.parse(raw));
      } catch {
        // leave metadata null if unparseable
      }
    }

    return {
      present: true,
      path: cand.rel,
      source: cand.source,
      owner: meta.owner,
      schema: meta.schema,
      summary: meta.summary,
      nodeCount: meta.nodeCount,
      edgeCount: meta.edgeCount,
      fileCount: meta.fileCount,
      fromToEdgeCount: meta.fromToEdgeCount,
    };
  }

  return {
    present: false,
    path: null,
    source: 'none',
    owner: null,
    schema: null,
    summary: null,
    nodeCount: null,
    edgeCount: null,
    fileCount: 0,
    fromToEdgeCount: 0,
  };
}

/**
 * Resolves Option A ownership handoff: yields graph writes to `crew-flashmob`
 * whenever `$CREW_CONFIG_DIR/graph-owner.json` or `.crew/graph.json` claims `crew-flashmob`.
 */
function resolveGraphOwnership(cwd = process.cwd(), env = process.env, options = {}) {
  const safeEnv = env || process.env;
  const globalOwner = readGraphOwner(safeEnv, options);
  const localGraph = inspectLocalCodeGraph(cwd);
  const ownedByFlashmob = Boolean(globalOwner.ownedByFlashmob || localGraph.owner === FLASHMOB_OWNER);
  const owner = ownedByFlashmob
    ? FLASHMOB_OWNER
    : (globalOwner.owner || localGraph.owner || HIPSTER_OWNER);
  const canWrite = !ownedByFlashmob;
  const buildCommand = ownedByFlashmob
    ? (localGraph.present ? 'crew-flashmob graph refresh' : 'crew-flashmob graph build')
    : 'crew-graph build --json --owner hipster --respect-owner';
  const buildArgs = ownedByFlashmob
    ? null
    : ['build', '--json', '--owner', HIPSTER_OWNER, '--respect-owner'];

  return {
    owner,
    ownedByFlashmob,
    canWrite,
    globalOwner,
    localGraph,
    buildCommand,
    buildArgs,
  };
}

function findCrewGraphBinary(env = process.env, options = {}) {
  const safeEnv = env || process.env;
  const fromPath = findBinaryStrictOnPath(CREW_GRAPH_BINARY, safeEnv);
  if (fromPath) return fromPath;
  if (options && options.includeUserBins === false) return null;

  const isWin = process.platform === 'win32';
  const binNames = isWin ? ['crew-graph.exe', 'crew-graph'] : ['crew-graph'];
  const searchDirs = [];

  const rawHome = (safeEnv.HOME || safeEnv.USERPROFILE || (safeEnv === process.env ? getHomeDir(safeEnv) : '') || '').trim();
  if (rawHome) {
    searchDirs.push({ dir: path.join(rawHome, '.local', 'bin'), stopDir: path.resolve(rawHome) });
    searchDirs.push({ dir: path.join(rawHome, '.cargo', 'bin'), stopDir: path.resolve(rawHome) });
  }
  if (safeEnv.CREW_CONFIG_DIR || rawHome) {
    const crewDir = getCrewConfigDir(safeEnv);
    searchDirs.push({ dir: path.join(crewDir, 'bin'), stopDir: resolveStopDirForConfig(crewDir, safeEnv) });
  }

  for (const { dir, stopDir } of searchDirs) {
    for (const binName of binNames) {
      const candidate = path.join(dir, binName);
      try {
        assertNoAncestorSymlinks(candidate, 'crew-graph binary', stopDir);
        const st = fs.lstatSync(candidate);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (!isWin) fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        continue;
      }
    }
  }
  return null;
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

  const cgBin = findCrewGraphBinary(safeEnv);
  const pgBin = findBinaryStrictOnPath('propeller-graph', safeEnv);
  const rgBin = findBinaryStrictOnPath('rustygraphify', safeEnv);

  let ownership = null;
  let ownerTampered = false;
  try {
    ownership = resolveGraphOwnership(cwd, safeEnv);
  } catch (err) {
    if (err && err.code === 'ESYMLINK') {
      ownerTampered = true;
    } else {
      throw err;
    }
  }

  const hasLocalGraph = Boolean(ownership && ownership.localGraph && ownership.localGraph.present);
  const hasSloptimizeDir = Boolean(cwd) && fs.existsSync(path.join(cwd, '.sloptimize'));
  const hasServerUrl = Boolean(String(safeEnv.SLOP_SERVER_URL || '').trim());
  const stUsable = stInstalled && !stDisabledFlag && !crewSlopDisabledFlag && effectiveMode !== 'disabled';

  const needsBootstrap = Boolean(
    !ownerTampered &&
    !crewGraphDisabledFlag &&
    effectiveGraphMode !== 'disabled' &&
    cgBin &&
    !hasLocalGraph
  );
  const graphActive =
    !ownerTampered &&
    !crewGraphDisabledFlag &&
    effectiveGraphMode !== 'disabled' &&
    (crewGraphForcedEnabled ||
      Boolean(((cgBin || pgBin || rgBin) && hasLocalGraph) || (stUsable && (hasLocalGraph || hasSloptimizeDir || hasServerUrl))));
  const graphReason = ownerTampered
    ? 'symlink-rejected'
    : (crewGraphDisabledFlag
        ? 'CREW_GRAPH_NAVIGATION_ENABLED=0'
        : (effectiveGraphMode === 'disabled'
            ? 'disabled'
            : (graphActive ? effectiveGraphMode : (needsBootstrap ? 'bootstrap-needed' : 'unconfigured'))));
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
      crewGraphInstalled: Boolean(cgBin),
      propellerGraphInstalled: Boolean(pgBin),
      rustygraphifyInstalled: Boolean(rgBin),
      hasLocalGraph,
      needsBootstrap,
      graphPath: ownership && ownership.localGraph ? ownership.localGraph.path : null,
      graphSource: ownership && ownership.localGraph ? ownership.localGraph.source : 'none',
      graphOwner: ownership ? ownership.owner : null,
      ownedByFlashmob: ownership ? ownership.ownedByFlashmob : false,
      canWriteGraph: ownership ? ownership.canWrite : false,
      recommendedCommand: ownership ? ownership.buildCommand : null,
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
    ? (p.graphNavigation.ownedByFlashmob
        ? `graph-nav:on(${p.graphNavigation.mode}, owner:crew-flashmob)`
        : `graph-nav:on(${p.graphNavigation.mode})`)
    : `graph-nav:off(${p.graphNavigation.reason})`;
  return `Tooling [${stPart} | ${graphPart}]`;
}

module.exports = {
  VALID_TOOLING_MODES,
  FLASHMOB_OWNER,
  HIPSTER_OWNER,
  CREW_GRAPH_BINARY,
  CREW_GRAPH_REPO_URL,
  GRAPH_STORE_CANDIDATES,
  normalizeToolingMode,
  hipsterConfigPath,
  findBinaryStrictOnPath,
  findCrewGraphBinary,
  verifyExistingPromptFile,
  readPersistedToolingConfig,
  readCrewRegistryToolingConfig,
  writePersistedToolingConfig,
  readGraphOwner,
  summarizeCodeGraph,
  inspectLocalCodeGraph,
  resolveGraphOwnership,
  resolveInstallerToolingOptions,
  resolveRuntimeToolingPolicy,
  formatShellCommand,
  formatRuntimeToolingLine,
};

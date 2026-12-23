'use strict';
// Dynamic Self-Describing Persona Discovery & Multi-Peer Ensemble Coexistence (`hooks/ensemble.js`)
// Implements Crew/docs/11 §4.1 & §4.5:
//
// 1. Dynamic Drop-In Presence Registry ($CREW_CONFIG_DIR/registry/personas/*.json):
//    - Loads all valid persona descriptors merged over the built-in 13-persona fallback map
//      (headhoncho:10 .. dealmaker:130) so any newly installed Universal persona or DomainCraft
//      pack is discovered automatically with zero edits to peer repos.
//    - Enforces all §4.5 anti-hijack invariants on load:
//        * rejects symlinks (lstatSync().isSymbolicLink()), non-regular files, and files > 32768 bytes
//        * rejects invalid JSON, raw secrets/URLs/IPs/emails/absolute local paths
//        * rejects invalid id (!/^[a-z][a-z0-9-]{1,47}$/), reserved platform IDs (RESERVED_PERSONA_IDS),
//          and storeFile === ".crew.json" or storeFile !== "." + id + ".json"
//        * clamps any non-core/unsigned descriptor (kind !== "universal" or id not in official 13 core IDs)
//          whose pipelinePriority < 200 to 200 (cannot hijack Ensemble leadership)
//    - Sorts all peers deterministically by (pipelinePriority ASC, id ASC).
// 2. Singleton vs. Multi-Peer Ensemble Coexistence:
//    - Elects a single deterministic Ensemble Leader (`leaderId`, `isEnsembleLeader`) for any N personas.
//    - Adapts "End every reply with ..." to domain-routed Ensemble mode when 2+ peers are active.

const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_DESCRIPTOR_BYTES = 32768;
const PERSONA_ID_RE = /^[a-z][a-z0-9-]{1,47}$/;
const MIN_NON_CORE_PRIORITY = 200;
const RESERVED_PERSONA_IDS = Object.freeze(new Set(['crew', 'ai-audit', 'maestro', 'all', 'coordinator']));

const SUPPORTED_ENSEMBLE_HARNESSES = Object.freeze([
  'claude',
  'codex',
  'copilot',
  'grok',
  'antigravity',
  'gemini',
  'pi',
  'opencode',
  'cursor',
]);

const HARNESS_ALIASES = Object.freeze({
  claude: 'claude',
  'claude-code': 'claude',
  claudecode: 'claude',
  codex: 'codex',
  'openai-codex': 'codex',
  grok: 'grok',
  'grok-cli': 'grok',
  antigravity: 'antigravity',
  agy: 'antigravity',
  'antigravity-cli': 'antigravity',
  cursor: 'cursor',
  'cursor-agent': 'cursor',
  copilot: 'copilot',
  'github-copilot': 'copilot',
  gemini: 'gemini',
  'gemini-cli': 'gemini',
  pi: 'pi',
  omp: 'pi',
  'oh-my-pi': 'pi',
  opencode: 'opencode',
  kilo: 'opencode',
  kilocode: 'opencode',
  crew: 'crew',
  'crew-app': 'crew',
});

function nonEmptyEnv(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function normalizeHarnessId(raw) {
  if (!nonEmptyEnv(raw)) return null;
  const key = String(raw).trim().toLowerCase().replace(/[_\s]+/g, '-');
  if (Object.prototype.hasOwnProperty.call(HARNESS_ALIASES, key)) {
    return HARNESS_ALIASES[key];
  }
  return SUPPORTED_ENSEMBLE_HARNESSES.includes(key) || key === 'crew' ? key : null;
}

/**
 * Layer 2 (<1 ms) runtime harness detection. Zero filesystem reads, zero child processes.
 * Precedence:
 *   1. CREW_HARNESS explicit override
 *   2. Active harness runtime environment variables
 *   3. null (standalone / unknown)
 */
function detectHarness(env = process.env) {
  const safe = env || {};
  const override = normalizeHarnessId(safe.CREW_HARNESS);
  if (override) return override;

  if (nonEmptyEnv(safe.CLAUDE_PLUGIN_ROOT) || nonEmptyEnv(safe.CLAUDECODE) || nonEmptyEnv(safe.CLAUDE_CODE_ENTRYPOINT)) {
    return 'claude';
  }
  if (nonEmptyEnv(safe.CODEX_THREAD_ID) || nonEmptyEnv(safe.CODEX_SANDBOX) || nonEmptyEnv(safe.CODEX_CI)) {
    return 'codex';
  }
  if (nonEmptyEnv(safe.GROK_SESSION_ID) || nonEmptyEnv(safe.GROK_WORKSPACE_ROOT) || nonEmptyEnv(safe.GROK_HOOK_EVENT)) {
    return 'grok';
  }
  if (nonEmptyEnv(safe.ANTIGRAVITY_CLI) || nonEmptyEnv(safe.ANTIGRAVITY_AGENT) || nonEmptyEnv(safe.AGY_SESSION_ID)) {
    return 'antigravity';
  }
  if (nonEmptyEnv(safe.CURSOR_PLUGIN_ROOT) || nonEmptyEnv(safe.CURSOR_TRACE_ID)) {
    return 'cursor';
  }
  if (nonEmptyEnv(safe.COPILOT_CLI) || nonEmptyEnv(safe.GITHUB_COPILOT_CLI)) {
    return 'copilot';
  }
  if (nonEmptyEnv(safe.GEMINI_CLI) || nonEmptyEnv(safe.GEMINI_EXTENSION_ROOT)) {
    return 'gemini';
  }
  if (nonEmptyEnv(safe.PI_CODING_AGENT_DIR) || nonEmptyEnv(safe.OMP_SESSION_ID)) {
    return 'pi';
  }
  if (nonEmptyEnv(safe.OPENCODE_SESSION_ID) || nonEmptyEnv(safe.KILO_SESSION_ID)) {
    return 'opencode';
  }
  if (nonEmptyEnv(safe.CREW_APP) || nonEmptyEnv(safe.CREW_RUN_ID)) {
    return 'crew';
  }
  return null;
}

const DESCRIPTOR_SENSITIVE_RE = /(?:-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----|\b(?:https?|wss?|ftps?|sftp|ssh|file):\/\/\S+|\b(?:\d{1,3}\.){3}\d{1,3}\b|(?<![A-Za-z0-9_.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b|(?<![A-Za-z0-9_.-])[\w-]+(?:\.[\w-]+){0,16}\.(?:internal|corp|local|lan|amazonaws\.com|rds\.amazonaws\.com|svc\.cluster\.local)\b|(?<![A-Za-z0-9_./-])\/{1,3}(?:Users|home|private|var\/folders|root|Volumes|etc|tmp)\/[^\s"'<>]+|(?<![A-Za-z0-9_])[A-Za-z]:(?:\\|\/)[^\s"'<>]+|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:sk|rk)_live_[A-Za-z0-9]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|xox[abpors]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35})\b)/i;

const CORE_PERSONA_DEFAULTS = Object.freeze({
  headhoncho: Object.freeze({
    id: 'headhoncho',
    handle: 'HeadHoncho',
    kind: 'universal',
    squad: 'governance',
    pipelinePriority: 10,
    storeFile: '.headhoncho.json',
  }),
  rainmaker: Object.freeze({
    id: 'rainmaker',
    handle: 'RainMaker',
    kind: 'universal',
    squad: 'build',
    pipelinePriority: 20,
    storeFile: '.rainmaker.json',
  }),
  propellerhead: Object.freeze({
    id: 'propellerhead',
    handle: 'PropellerHead',
    kind: 'universal',
    squad: 'build',
    pipelinePriority: 30,
    storeFile: '.propellerhead.json',
  }),
  neckbeard: Object.freeze({
    id: 'neckbeard',
    handle: 'NeckBeard',
    kind: 'universal',
    squad: 'build',
    pipelinePriority: 40,
    storeFile: '.neckbeard.json',
  }),
  hipster: Object.freeze({
    id: 'hipster',
    handle: 'Hipster',
    kind: 'universal',
    squad: 'build',
    pipelinePriority: 50,
    storeFile: '.hipster.json',
  }),
  edgelord: Object.freeze({
    id: 'edgelord',
    handle: 'EdgeLord',
    kind: 'universal',
    squad: 'build',
    pipelinePriority: 60,
    storeFile: '.edgelord.json',
  }),
  infrasmith: Object.freeze({
    id: 'infrasmith',
    handle: 'InfraSmith',
    kind: 'universal',
    squad: 'ops',
    pipelinePriority: 70,
    storeFile: '.infrasmith.json',
  }),
  storyteller: Object.freeze({
    id: 'storyteller',
    handle: 'StoryTeller',
    kind: 'universal',
    squad: 'growth',
    pipelinePriority: 80,
    storeFile: '.storyteller.json',
  }),
  cloutchaser: Object.freeze({
    id: 'cloutchaser',
    handle: 'CloutChaser',
    kind: 'universal',
    squad: 'growth',
    pipelinePriority: 90,
    storeFile: '.cloutchaser.json',
  }),
  userchamp: Object.freeze({
    id: 'userchamp',
    handle: 'UserChamp',
    kind: 'universal',
    squad: 'ops',
    pipelinePriority: 100,
    storeFile: '.userchamp.json',
  }),
  redline: Object.freeze({
    id: 'redline',
    handle: 'RedLine',
    kind: 'universal',
    squad: 'ops',
    pipelinePriority: 110,
    storeFile: '.redline.json',
  }),
  measureup: Object.freeze({
    id: 'measureup',
    handle: 'MeasureUp',
    kind: 'universal',
    squad: 'growth',
    pipelinePriority: 120,
    storeFile: '.measureup.json',
  }),
  dealmaker: Object.freeze({
    id: 'dealmaker',
    handle: 'DealMaker',
    kind: 'universal',
    squad: 'growth',
    pipelinePriority: 130,
    storeFile: '.dealmaker.json',
  }),
});

const CORE_PERSONA_IDS = Object.freeze(new Set(Object.keys(CORE_PERSONA_DEFAULTS)));

const CREW_PIPELINE_ORDER = Object.freeze(Object.keys(CORE_PERSONA_DEFAULTS));

const CREW_STORE_FILES = Object.freeze(
  CREW_PIPELINE_ORDER.reduce((acc, id) => {
    acc[id] = CORE_PERSONA_DEFAULTS[id].storeFile;
    return acc;
  }, {})
);

function getHomeDir(env = process.env) {
  return (env && (env.HOME || env.USERPROFILE)) || os.homedir();
}

function getCrewConfigDir(env = process.env) {
  const safeEnv = env || process.env;
  if (safeEnv.CREW_CONFIG_DIR && String(safeEnv.CREW_CONFIG_DIR).trim()) {
    return path.resolve(String(safeEnv.CREW_CONFIG_DIR).trim());
  }
  return path.join(getHomeDir(safeEnv), '.config', 'crew');
}

function getRegistryPersonasDir(env = process.env) {
  return path.join(getCrewConfigDir(env), 'registry', 'personas');
}

function isNonSymlinkDir(targetPath) {
  try {
    if (!targetPath) return false;
    const st = fs.lstatSync(targetPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function isNonSymlinkEntry(targetPath) {
  try {
    if (!targetPath) return false;
    const st = fs.lstatSync(targetPath);
    return !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function resolveClaudeReadRoots(env = process.env) {
  const safeEnv = env || process.env;
  const home = getHomeDir(safeEnv);
  const defaultRoot = path.resolve(path.join(home, '.claude'));
  const explicit = typeof safeEnv.CLAUDE_CONFIG_DIR === 'string' ? safeEnv.CLAUDE_CONFIG_DIR.trim() : '';
  const primary = explicit ? path.resolve(explicit) : defaultRoot;
  const roots = [];
  if (isNonSymlinkDir(primary)) {
    roots.push(primary);
  }
  if (defaultRoot !== primary && isNonSymlinkDir(defaultRoot)) {
    roots.push(defaultRoot);
  }
  return roots;
}

function readClaudeEnabledPluginsSafe(rootDir) {
  try {
    if (!isNonSymlinkDir(rootDir)) return null;
    const settingsPath = path.join(rootDir, 'settings.json');
    const st = fs.lstatSync(settingsPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > 1024 * 1024) {
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    if (parsed && parsed.enabledPlugins && typeof parsed.enabledPlugins === 'object' && !Array.isArray(parsed.enabledPlugins)) {
      return parsed.enabledPlugins;
    }
  } catch {
    /* ignore malformed settings */
  }
  return null;
}

function safeExists(targetPath) {
  try {
    return Boolean(targetPath) && fs.existsSync(targetPath);
  } catch {
    return false;
  }
}

function safeReadDirLower(dirPath) {
  if (!safeExists(dirPath)) return null;
  try {
    return fs.readdirSync(dirPath).map((entry) => String(entry).toLowerCase());
  } catch {
    return null;
  }
}

function comparePeers(a, b) {
  if (a.pipelinePriority !== b.pipelinePriority) {
    return a.pipelinePriority - b.pipelinePriority;
  }
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function validatePersonaDescriptor(raw, opts = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, reason: 'descriptor must be a JSON object' };
  }

  const rawJson = typeof opts.rawText === 'string' ? opts.rawText : JSON.stringify(raw);
  if (Buffer.byteLength(rawJson, 'utf8') > MAX_DESCRIPTOR_BYTES) {
    return { valid: false, reason: `descriptor exceeds ${MAX_DESCRIPTOR_BYTES} bytes` };
  }
  if (DESCRIPTOR_SENSITIVE_RE.test(rawJson)) {
    return { valid: false, reason: 'descriptor contains forbidden secret, URL, IP, email, or absolute local path' };
  }

  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!PERSONA_ID_RE.test(id)) {
    return { valid: false, reason: `invalid persona id "${id}" (must match ${PERSONA_ID_RE})` };
  }
  if (RESERVED_PERSONA_IDS.has(id)) {
    return { valid: false, reason: `reserved persona id "${id}" cannot be registered` };
  }

  const expectedStoreFile = `.${id}.json`;
  if (typeof raw.storeFile !== 'string' || raw.storeFile === '.crew.json' || raw.storeFile !== expectedStoreFile) {
    return {
      valid: false,
      reason: `storeFile "${String(raw.storeFile)}" must strictly equal "${expectedStoreFile}" and cannot target ".crew.json"`,
    };
  }

  // Prevent a mismatched file from spoofing a core persona ID
  if (opts.fileName && CORE_PERSONA_IDS.has(id) && opts.fileName !== `${id}.json`) {
    return { valid: false, reason: `core persona "${id}" must be stored in "${id}.json"` };
  }

  const kind = typeof raw.kind === 'string' && raw.kind.trim()
    ? raw.kind.trim().toLowerCase()
    : 'domaincraft';

  const isOfficialCore = CORE_PERSONA_IDS.has(id) && kind === 'universal';
  const rawPriority = Number(raw.pipelinePriority);
  let pipelinePriority;

  if (isOfficialCore) {
    const coreMin = CORE_PERSONA_DEFAULTS[id].pipelinePriority;
    pipelinePriority = Number.isFinite(rawPriority) ? Math.max(coreMin, Math.floor(rawPriority)) : coreMin;
  } else {
    // §4.5 Anti-Hijack Invariant: clamp any non-core/unsigned descriptor's pipelinePriority < 200 to 200
    pipelinePriority = Number.isFinite(rawPriority)
      ? Math.max(MIN_NON_CORE_PRIORITY, Math.floor(rawPriority))
      : MIN_NON_CORE_PRIORITY;
  }

  const handle = typeof raw.handle === 'string' && raw.handle.trim()
    ? raw.handle.trim().slice(0, 64)
    : (CORE_PERSONA_DEFAULTS[id] && CORE_PERSONA_DEFAULTS[id].handle) || id;

  const squad = typeof raw.squad === 'string' && raw.squad.trim()
    ? raw.squad.trim().toLowerCase().slice(0, 32)
    : (CORE_PERSONA_DEFAULTS[id] && CORE_PERSONA_DEFAULTS[id].squad) || 'domaincraft';

  return {
    valid: true,
    descriptor: {
      schemaVersion: Number(raw.schemaVersion) || 1,
      id,
      handle,
      version: typeof raw.version === 'string' ? raw.version.trim().slice(0, 32) : '0.0.0',
      kind,
      squad,
      pipelinePriority,
      storeFile: expectedStoreFile,
      wireEnvelope: typeof raw.wireEnvelope === 'string' ? raw.wireEnvelope.trim().slice(0, 64) : '',
      gates: Array.isArray(raw.gates) ? raw.gates.map((g) => String(g).trim()).filter(Boolean).slice(0, 6) : [],
      enclaveAware: Boolean(raw.enclaveAware),
      registered: true,
      source: 'registry',
    },
  };
}

function loadPersonaRegistry(env = process.env) {
  const safeEnv = env || process.env;
  const byId = new Map();
  const registeredIds = new Set();

  for (const id of CREW_PIPELINE_ORDER) {
    byId.set(id, {
      ...CORE_PERSONA_DEFAULTS[id],
      registered: false,
      source: 'fallback',
    });
  }

  const registryDir = getRegistryPersonasDir(safeEnv);
  try {
    if (fs.existsSync(registryDir)) {
      const dirStat = fs.lstatSync(registryDir);
      if (!dirStat.isSymbolicLink() && dirStat.isDirectory()) {
        const entries = fs.readdirSync(registryDir).filter((name) => name.endsWith('.json')).sort();
        for (const entry of entries) {
          const fullPath = path.join(registryDir, entry);
          try {
            const st = fs.lstatSync(fullPath);
            if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_DESCRIPTOR_BYTES) {
              continue;
            }
            const rawText = fs.readFileSync(fullPath, 'utf8');
            if (Buffer.byteLength(rawText, 'utf8') > MAX_DESCRIPTOR_BYTES) {
              continue;
            }
            const parsed = JSON.parse(rawText);
            const checked = validatePersonaDescriptor(parsed, { rawText, fileName: entry });
            if (!checked.valid) continue;
            byId.set(checked.descriptor.id, checked.descriptor);
            registeredIds.add(checked.descriptor.id);
          } catch {
            /* reject malformed/unreadable descriptor silently */
          }
        }
      }
    }
  } catch {
    /* fallback to built-in 13-persona map */
  }

  const personas = Array.from(byId.values()).sort(comparePeers);
  const pipelineOrder = personas.map((p) => p.id);
  const storeFiles = {};
  for (const p of personas) {
    storeFiles[p.id] = p.storeFile;
  }

  return {
    registryDir,
    personas,
    byId,
    pipelineOrder,
    storeFiles,
    registeredIds,
  };
}

function getDynamicStoreFiles(env = process.env) {
  return loadPersonaRegistry(env).storeFiles;
}

function getSiblingStoreFiles(selfId = 'hipster', env = process.env) {
  const normalizedSelf = String(selfId || '').toLowerCase().trim();
  const registry = loadPersonaRegistry(env);
  const out = new Set();
  for (const p of registry.personas) {
    if (p.id !== normalizedSelf) {
      out.add(p.storeFile);
    }
  }
  return out;
}

function detectCrewEnsemble(selfId, cwd = process.cwd(), env = process.env) {
  const safeEnv = env || process.env;
  const normalizedSelf = String(selfId || '').toLowerCase().trim();
  const registry = loadPersonaRegistry(safeEnv);

  if (
    safeEnv.CREW_SOLO_PERSONA &&
    String(safeEnv.CREW_SOLO_PERSONA).toLowerCase().trim() === normalizedSelf
  ) {
    return {
      selfId: normalizedSelf,
      installedPeers: normalizedSelf ? [normalizedSelf] : [],
      peerOrder: registry.pipelineOrder,
      isEnsemble: false,
      isEnsembleLeader: true,
      leaderId: normalizedSelf,
    };
  }

  const home = getHomeDir(safeEnv);
  const xdgConfig = safeEnv.XDG_CONFIG_HOME || path.join(home, '.config');
  const explicitClaude = typeof safeEnv.CLAUDE_CONFIG_DIR === 'string' ? safeEnv.CLAUDE_CONFIG_DIR.trim() : '';
  const defaultClaudeRoot = path.resolve(path.join(home, '.claude'));
  const claudeRoot = explicitClaude ? path.resolve(explicitClaude) : defaultClaudeRoot;
  const claudeReadRoots = resolveClaudeReadRoots(safeEnv);
  const fallbackClaudeRoot = claudeReadRoots.find((r) => r !== claudeRoot) || null;
  const codexRoot = safeEnv.CODEX_HOME || path.join(home, '.codex');
  const copilotRoot = safeEnv.COPILOT_HOME || path.join(home, '.copilot');
  const grokInstalledDir = path.join(home, '.grok', 'installed-plugins');
  const agyPluginsDir = path.join(home, '.gemini', 'config', 'plugins');
  const geminiExtDir = path.join(home, '.gemini', 'extensions');
  const piExtDirs = [
    path.join(home, '.pi', 'agent', 'extensions'),
    path.join(home, '.omp', 'agent', 'extensions'),
    path.join(home, '.omp', 'extensions'),
  ];
  const openCodeDirs = Array.from(
    new Set([
      path.join(xdgConfig, 'opencode', 'plugins'),
      path.join(home, '.config', 'opencode', 'plugins'),
    ])
  );
  const _cursorBase = (safeEnv && safeEnv.CURSOR_CONFIG_DIR)
    ? path.resolve(String(safeEnv.CURSOR_CONFIG_DIR))
    : path.join(home, '.cursor');

  // Layer 2 (<1 ms) harness scoping: when running inside a known harness, scan ONLY that
  // harness's config/plugin dir (+ current workspace stores) instead of stat'ing all 8+ harnesses.
  // If CREW_HARNESS is not explicitly forced and the ambient harness root doesn't exist in this
  // HOME (e.g., running cross-harness tests from inside an Antigravity/Claude shell), fall back.
  const activeHarness = detectHarness(safeEnv);
  const explicitOverride = Boolean(safeEnv && safeEnv.CREW_HARNESS && String(safeEnv.CREW_HARNESS).trim());
  const harnessRootFor = {
    claude: claudeReadRoots[0] || claudeRoot,
    codex: codexRoot,
    copilot: copilotRoot,
    grok: path.join(home, '.grok'),
    antigravity: agyPluginsDir,
    gemini: geminiExtDir,
    pi: path.join(home, '.pi'),
    opencode: openCodeDirs[0],
    cursor: _cursorBase,
  };
  const scopedHarness =
    activeHarness &&
    SUPPORTED_ENSEMBLE_HARNESSES.includes(activeHarness) &&
    (explicitOverride || (harnessRootFor[activeHarness] && safeExists(harnessRootFor[activeHarness])))
      ? activeHarness
      : null;
  const shouldScan = (h) => !scopedHarness || scopedHarness === h;

  const detected = new Set();
  if (normalizedSelf && registry.byId.has(normalizedSelf)) {
    detected.add(normalizedSelf);
  }

  // 0. Drop-In Presence Registry ($CREW_CONFIG_DIR/registry/personas/*.json)
  for (const regId of registry.registeredIds) {
    detected.add(regId);
  }

  let claudeEnabled = null;
  let fallbackClaudeEnabled = null;
  if (shouldScan('claude')) {
    claudeEnabled = readClaudeEnabledPluginsSafe(claudeRoot);
    if (fallbackClaudeRoot) {
      fallbackClaudeEnabled = readClaudeEnabledPluginsSafe(fallbackClaudeRoot);
    }
  }

  const grokEntries = shouldScan('grok') ? safeReadDirLower(grokInstalledDir) : null;
  const copilotInstalledEntries = shouldScan('copilot') ? safeReadDirLower(path.join(copilotRoot, 'installed-plugins')) : null;
  const copilotPluginsEntries = shouldScan('copilot') ? safeReadDirLower(path.join(copilotRoot, 'plugins')) : null;

  for (const descriptor of registry.personas) {
    const id = descriptor.id;
    if (detected.has(id)) continue;

    // 1. Claude Code (.claude)
    if (shouldScan('claude')) {
      if (claudeEnabled && claudeEnabled[`${id}@${id}`] === true) {
        detected.add(id);
        continue;
      }
      const claudeExplicitlyDisabled = Boolean(
        claudeEnabled && claudeEnabled[`${id}@${id}`] === false
      );
      if (
        !claudeExplicitlyDisabled &&
        (isNonSymlinkEntry(path.join(claudeRoot, 'plugins', 'marketplaces', id)) ||
          isNonSymlinkEntry(path.join(claudeRoot, 'plugins', 'cache', id)))
      ) {
        detected.add(id);
        continue;
      }
      if (!claudeExplicitlyDisabled && fallbackClaudeRoot) {
        if (fallbackClaudeEnabled && fallbackClaudeEnabled[`${id}@${id}`] === true) {
          detected.add(id);
          continue;
        }
        const fallbackExplicitlyDisabled = Boolean(
          fallbackClaudeEnabled && fallbackClaudeEnabled[`${id}@${id}`] === false
        );
        if (
          !fallbackExplicitlyDisabled &&
          (isNonSymlinkEntry(path.join(fallbackClaudeRoot, 'plugins', 'marketplaces', id)) ||
            isNonSymlinkEntry(path.join(fallbackClaudeRoot, 'plugins', 'cache', id)))
        ) {
          detected.add(id);
          continue;
        }
      }
    }

    // 2. OpenAI Codex (.codex)
    if (
      shouldScan('codex') &&
      (safeExists(path.join(codexRoot, 'plugins', 'cache', id)) ||
        safeExists(path.join(codexRoot, 'plugins', id)))
    ) {
      detected.add(id);
      continue;
    }

    // 3. GitHub Copilot CLI (.copilot)
    if (
      shouldScan('copilot') &&
      (safeExists(path.join(copilotRoot, 'plugins', id)) ||
        safeExists(path.join(copilotRoot, 'installed-plugins', id)) ||
        safeExists(path.join(copilotRoot, 'plugins', 'cache', id)) ||
        safeExists(path.join(copilotRoot, 'marketplace-cache', id)) ||
        (copilotInstalledEntries &&
          copilotInstalledEntries.some((e) => e === id || e.startsWith(`${id}@`))) ||
        (copilotPluginsEntries &&
          copilotPluginsEntries.some((e) => e === id || e.startsWith(`${id}@`))))
    ) {
      detected.add(id);
      continue;
    }

    // 4. Grok CLI (.grok/installed-plugins)
    if (shouldScan('grok') && grokEntries && grokEntries.some((e) => e === id || e.startsWith(`${id}-`))) {
      detected.add(id);
      continue;
    }

    // 5. Antigravity CLI (.gemini/config/plugins)
    if (shouldScan('antigravity') && safeExists(path.join(agyPluginsDir, id))) {
      detected.add(id);
      continue;
    }

    // 6. Gemini CLI (.gemini/extensions)
    if (shouldScan('gemini') && safeExists(path.join(geminiExtDir, id))) {
      detected.add(id);
      continue;
    }

    // 7. Pi / Oh My Pi (.pi/agent/extensions & .omp)
    if (shouldScan('pi')) {
      let foundPi = false;
      for (const dir of piExtDirs) {
        if (
          safeExists(path.join(dir, id)) ||
          safeExists(path.join(dir, `${id}.js`)) ||
          safeExists(path.join(dir, `${id}.mjs`))
        ) {
          foundPi = true;
          break;
        }
      }
      if (foundPi) {
        detected.add(id);
        continue;
      }
    }

    // 8. OpenCode / Kilo Code ($XDG_CONFIG_HOME/opencode/plugins & ~/.config/opencode/plugins)
    if (shouldScan('opencode')) {
      let foundOpenCode = false;
      for (const dir of openCodeDirs) {
        if (
          safeExists(path.join(dir, `${id}.mjs`)) ||
          safeExists(path.join(dir, `${id}.js`)) ||
          safeExists(path.join(dir, id))
        ) {
          foundOpenCode = true;
          break;
        }
      }
      if (foundOpenCode) {
        detected.add(id);
        continue;
      }
    }

    // Cursor IDE / CLI (.cursor/plugins/<id> & .cursor/skills/<id>)
    if (
      shouldScan('cursor') &&
      (fs.existsSync(path.join(_cursorBase, 'plugins', id)) || fs.existsSync(path.join(_cursorBase, 'skills', id)))
    ) {
      detected.add(id);
      continue;
    }

    // 9. Repo-local single-owner store (.{id}.json)
    if (cwd && safeExists(path.join(cwd, descriptor.storeFile))) {
      detected.add(id);
    }
  }

  const installedPeers = registry.pipelineOrder.filter((id) => detected.has(id));
  const leaderId = installedPeers[0] || normalizedSelf;
  const isEnsemble = installedPeers.length >= 2;
  const isEnsembleLeader = leaderId === normalizedSelf;

  return {
    selfId: normalizedSelf,
    installedPeers,
    peerOrder: registry.pipelineOrder,
    personas: installedPeers.map((id) => registry.byId.get(id)).filter(Boolean),
    isEnsemble,
    isEnsembleLeader,
    leaderId,
  };
}

function formatEnsembleRules(rawRulesText, ensembleInfo) {
  const text = String(rawRulesText || '');
  if (!ensembleInfo || !ensembleInfo.isEnsemble) {
    return text;
  }

  const adapted = text.replace(
    /End every reply with ([^.\n]+)\./i,
    'When acting as the lead specialist for this domain (or when invoked directly via its slash command / subagent), end your reply with $1.'
  );

  if (ensembleInfo.isEnsembleLeader) {
    const installed = Array.isArray(ensembleInfo.installedPeers) ? ensembleInfo.installedPeers : [];
    const peers = installed.join(' -> ');
    const gates = [];
    if (installed.includes('hipster')) {
      gates.push(
        '- Live-Glass UI Gate (Hipster): Whenever UI/web/HTML/CSS/frontend files are created or modified, you MUST run live browser verification (via chrome-devtools MCP or `hipster-verifier` subagent / `node hooks/glass.js`) auditing desktop 1440x900 + mobile 390x844 across every tab/view, recursive alpha-composited WCAG AA contrast (`out = fg * alpha + bg * (1 - alpha)`), and zero unintended visible overlays/modals BEFORE finishing (cap <= 3 remediation loops).'
      );
    }
    if (installed.includes('edgelord')) {
      gates.push(
        '- Red-Team & DLP Gate (EdgeLord): Whenever source files are created or modified, you MUST invoke `edgelord-redteam` (or run static source DLP scanning across comments/fixtures for Luhn PANs, real-format SSNs, raw API keys, and non-empty `.innerHTML =` sinks, plus boundary/IDOR/injection attacks) BEFORE finishing (cap <= 3 remediation loops).'
      );
    }
    const gateBlock = gates.length > 0 ? `\nMandatory Pre-Completion Specialist Gates (do NOT leave peer plugins passive):\n${gates.join('\n')}\n` : '';
    const header =
      `[Crew Universe Ensemble Active: ${peers}]\n` +
      'Multiple Crew Universe personas are active in unison on this harness. Route each task to its owning domain specialist and apply each active persona\'s 3 Gates without stacking competing footers (Governance: HeadHoncho; Build: RainMaker, PropellerHead, NeckBeard, Hipster, EdgeLord; Ship & Run: InfraSmith, UserChamp, RedLine; Growth: StoryTeller, CloutChaser, MeasureUp, DealMaker). Emit only the 3-line footer of the persona owning the primary task domain.\n' +
      gateBlock + '\n';
    return header + adapted;
  }

  return adapted;
}


// --- Lazy / Intelligent Persona Loading & Subagent Scoping ---
const UTILITY_SUBAGENT_TYPES = new Set([
  "explore",
  "plan",
  "claude-code-guide",
  "statusline-setup",
  "research",
  "image-generator",
  "compaction",
  "summarizer",
]);

const PERSONA_INTENT_PATTERNS = Object.freeze({
  rainmaker: /\b(rainmaker|value\s*val|valentino|valentina|scope|cutline|mvp|prioriti[sz]|backlog|roi|market|competitor|pricing|moneti[sz]|triage|north\s*star|worth\s+building|should\s+we\s+build)\b/i,
  propellerhead: /\b(propellerhead|decomp|danny|dani|post[\s-]?mortem|pre[\s-]?mortem|root[\s-]?cause|5[\s-]?whys|fault[\s-]?tree|bug|crash|outage|failing\s+test|stack\s*trace|architect|decompos|slice|dag|invariant|migration|plan)\b/i,
  neckbeard: /\b(neckbeard|larry|lari|implement|refactor|endpoint|api|database|sql|sqlite|postgres|auth|jwt|session|token|security|boundary|scale|perf|latency|cache|concurrency|race|fix|build|code|function|module|rust|typescript|python|backend|server|cli)\b/i,
  hipster: /\b(hipster|sammy|samuel|samantha|ui|ux|dx|css|html|layout|design|page|landing|website|frontend|react|component|drawer|modal|theme|brand|color|contrast|a11y|accessibility|mobile|viewport|responsive|pptx?|powerpoint|presentation|keynote|deck|slides?|docx?|pdf|polish|slop|live[\s-]?glass|diagrams?|flowcharts?|sequence\s+diagram|architecture\s+diagram|swimlanes?|mermaid|draw\.?io|excalidraw)\b/i,
  edgelord: /\b(edgelord|ruckus|ronnie|ronica|red[\s-]?team|fuzz|chaos|pentest|exploit|idor|ssrf|xss|sqli|injection|traversal|symlink|bypass|hostile|adversarial|stress[\s-]?test|load[\s-]?test|toctou|double[\s-]?submit|audit|vulnerab|breach)\b/i,
});

const PERSONA_ROSTER_LINES = Object.freeze({
  headhoncho: "- HeadHoncho (/headhoncho): Executive governance, vision & escalation policy",
  rainmaker: "- RainMaker (/rainmaker): Product scope, ValueScore backlog, ROI & 80% cutline",
  propellerhead: "- PropellerHead (/propellerhead): Feature DAG slicing, pre-mortem & post-mortem root-cause",
  neckbeard: "- NeckBeard (/neckbeard): Minimal boundary-safe code, load/scale & security invariants",
  hipster: "- Hipster (/hipster): 5s UX/DX, slop-deck-to-masterpiece PPTX/DOCX/PDF, brand systems & live-glass verification",
  edgelord: "- EdgeLord (/edgelord): Adversarial red-team, hostile fuzzing, concurrency chaos & DLP",
  infrasmith: "- InfraSmith (/infrasmith): CI/CD, IaC, containers, rollback & production operations",
  storyteller: "- StoryTeller (/storyteller): Product narrative, launch copy & release notes",
  cloutchaser: "- CloutChaser (/cloutchaser): Distribution, SEO & growth loops",
  userchamp: "- UserChamp (/userchamp): Customer empathy, support triage & onboarding",
  redline: "- RedLine (/redline): Legal, privacy, licensing & compliance review",
  measureup: "- MeasureUp (/measureup): Analytics, telemetry funnels & experiment rigor",
  dealmaker: "- DealMaker (/dealmaker): Pricing, packaging & enterprise commercial readiness",
});

function isEagerMode(env = process.env) {
  const safe = env || process.env;
  const v = String(safe.CREW_EAGER_LOAD || "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

function shouldDeferSessionStart(ensembleInfo, env = process.env) {
  return Boolean(ensembleInfo && ensembleInfo.isEnsemble && !isEagerMode(env));
}

function formatEnsembleRosterIndex(ensembleInfo) {
  if (!ensembleInfo || !ensembleInfo.isEnsemble || !ensembleInfo.isEnsembleLeader) return "";
  const installed = Array.isArray(ensembleInfo.installedPeers) ? ensembleInfo.installedPeers : [];
  const peers = installed.join(" -> ");
  const lines = installed.map((id) => PERSONA_ROSTER_LINES[id] || `- ${id} (/${id}): Domain specialist`);
  const gates = [];
  if (installed.includes("hipster")) {
    gates.push("- Live-Glass UI Gate (Hipster): Verify created/modified UI/web/HTML/CSS or PPTX/DOCX/PDF deliverables via live browser DOM/contrast/mobile or brand/overflow checks before finishing (cap <= 3 loops).");
  }
  if (installed.includes("edgelord")) {
    gates.push("- Red-Team & DLP Gate (EdgeLord): Audit created/modified source files for secrets/PII, innerHTML sinks, and trust-boundary attacks before finishing (cap <= 3 loops).");
  }
  const gateBlock = gates.length > 0 ? `\nMandatory Pre-Completion Specialist Gates:\n${gates.join("\n")}\n` : "";
  return (
    `[Crew Universe Ensemble Active: ${peers}]\n` +
    "Lazy persona loading active (only relevant personas hydrate on demand; set CREW_EAGER_LOAD=1 to load all upfront). Deterministic PreToolUse safety guards remain active at 0 token cost. Governance: HeadHoncho; Build: RainMaker, PropellerHead, NeckBeard, Hipster, EdgeLord; Ship & Run: InfraSmith, UserChamp, RedLine; Growth: StoryTeller, CloutChaser, MeasureUp, DealMaker. Emit only the 3-line footer of the persona owning the primary task domain.\n" +
    `Installed Specialists:\n${lines.join("\n")}\n` +
    gateBlock
  ).trim();
}

function matchesPersonaIntent(personaId, prompt) {
  const id = String(personaId || "").trim().toLowerCase();
  const text = String(prompt || "").trim();
  if (!id || !text) return false;
  const re = PERSONA_INTENT_PATTERNS[id];
  if (re && re.test(text)) return true;
  return new RegExp(`\\b${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text);
}

function safeSessionKey(sessionId) {
  const raw = String(sessionId || "default").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80);
  return raw || "default";
}

function hydrationMarkerPath(stateDirPath, personaId, sessionId) {
  return path.join(stateDirPath, `${safeSessionKey(sessionId)}.${String(personaId || "crew").toLowerCase()}.hydrated`);
}

function isPersonaHydrated(personaId, sessionId, stateDirPath) {
  if (!stateDirPath) return false;
  try {
    return fs.existsSync(hydrationMarkerPath(stateDirPath, personaId, sessionId));
  } catch {
    return false;
  }
}

function markPersonaHydrated(personaId, sessionId, stateDirPath) {
  if (!stateDirPath) return;
  try {
    fs.mkdirSync(stateDirPath, { recursive: true });
    fs.writeFileSync(hydrationMarkerPath(stateDirPath, personaId, sessionId), "1");
  } catch { /* best-effort */ }
}

function clearPersonaHydrated(personaId, sessionId, stateDirPath) {
  if (!stateDirPath) return;
  try {
    const p = hydrationMarkerPath(stateDirPath, personaId, sessionId);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch { /* best-effort */ }
}

function extractSubagentType(input) {
  if (!input || typeof input !== "object") return "";
  const raw = input.agent_type || input.subagent_type || input.agent_name || input.agent || "";
  return String(raw).trim().toLowerCase();
}

function decideSubagentInjection(personaId, input, ensembleInfo, env = process.env) {
  const selfId = String(personaId || "").trim().toLowerCase();
  const agentType = extractSubagentType(input);
  if (agentType) {
    if (UTILITY_SUBAGENT_TYPES.has(agentType)) return "skip";
    const baseName = agentType.includes(":") ? agentType.split(":").pop() : agentType;
    if (
      baseName === selfId ||
      baseName.startsWith(`${selfId}-`) ||
      agentType.startsWith(`${selfId}:`)
    ) {
      return "full";
    }
    const knownPeers = new Set([
      ...Object.keys(PERSONA_ROSTER_LINES),
      ...((ensembleInfo && Array.isArray(ensembleInfo.installedPeers)) ? ensembleInfo.installedPeers : []),
    ]);
    for (const peer of knownPeers) {
      if (peer !== selfId && (baseName === peer || baseName.startsWith(`${peer}-`) || agentType.startsWith(`${peer}:`))) {
        return "skip";
      }
    }
    if (!ensembleInfo || !ensembleInfo.isEnsemble || isEagerMode(env)) return "full";
    return ensembleInfo.isEnsembleLeader ? "roster" : "skip";
  }
  if (!ensembleInfo || !ensembleInfo.isEnsemble || isEagerMode(env)) return "full";
  return ensembleInfo.isEnsembleLeader ? "roster" : "skip";
}

module.exports = {
  MAX_DESCRIPTOR_BYTES,
  PERSONA_ID_RE,
  MIN_NON_CORE_PRIORITY,
  RESERVED_PERSONA_IDS,
  SUPPORTED_ENSEMBLE_HARNESSES,
  CORE_PERSONA_DEFAULTS,
  CORE_PERSONA_IDS,
  CREW_PIPELINE_ORDER,
  CREW_STORE_FILES,
  detectHarness,
  getHomeDir,
  getCrewConfigDir,
  getRegistryPersonasDir,
  resolveClaudeReadRoots,
  validatePersonaDescriptor,
  loadPersonaRegistry,
  getDynamicStoreFiles,
  getSiblingStoreFiles,
  detectCrewEnsemble,
  formatEnsembleRules,
  isEagerMode,
  shouldDeferSessionStart,
  formatEnsembleRosterIndex,
  matchesPersonaIntent,
  isPersonaHydrated,
  markPersonaHydrated,
  clearPersonaHydrated,
  extractSubagentType,
  decideSubagentInjection,
};

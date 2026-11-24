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

const DESCRIPTOR_SENSITIVE_RE = /(?:-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----|\b(?:https?|wss?|ftps?|sftp|ssh|file):\/\/\S+|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[\w.+-]+@[\w-]+\.[\w.-]+\b|\b[\w-]+(?:\.[\w-]+)*\.(?:internal|corp|local|lan|amazonaws\.com|rds\.amazonaws\.com|svc\.cluster\.local)\b|(?<![A-Za-z0-9_.-])\/{1,}(?:Users|home|private|var\/folders|root|Volumes|etc|tmp)\/[^\s"'<>]+|(?<![A-Za-z0-9_])[A-Za-z]:(?:\\|\/)[^\s"'<>]+|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:sk|rk)_live_[A-Za-z0-9]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|xox[abpors]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35})\b)/i;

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
  const claudeRoot = safeEnv.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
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

  const detected = new Set();
  if (normalizedSelf && registry.byId.has(normalizedSelf)) {
    detected.add(normalizedSelf);
  }

  // 0. Drop-In Presence Registry ($CREW_CONFIG_DIR/registry/personas/*.json)
  for (const regId of registry.registeredIds) {
    detected.add(regId);
  }

  let claudeEnabled = null;
  const claudeSettingsPath = path.join(claudeRoot, 'settings.json');
  if (safeExists(claudeSettingsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
      if (parsed && parsed.enabledPlugins && typeof parsed.enabledPlugins === 'object') {
        claudeEnabled = parsed.enabledPlugins;
      }
    } catch {
      /* ignore malformed settings */
    }
  }

  const grokEntries = safeReadDirLower(grokInstalledDir);
  const copilotInstalledEntries = safeReadDirLower(path.join(copilotRoot, 'installed-plugins'));
  const copilotPluginsEntries = safeReadDirLower(path.join(copilotRoot, 'plugins'));

  for (const descriptor of registry.personas) {
    const id = descriptor.id;
    if (detected.has(id)) continue;

    // 1. Claude Code (.claude)
    if (claudeEnabled && claudeEnabled[`${id}@${id}`] === true) {
      detected.add(id);
      continue;
    }
    const claudeExplicitlyDisabled = Boolean(
      claudeEnabled && claudeEnabled[`${id}@${id}`] === false
    );
    if (
      !claudeExplicitlyDisabled &&
      (safeExists(path.join(claudeRoot, 'plugins', 'marketplaces', id)) ||
        safeExists(path.join(claudeRoot, 'plugins', 'cache', id)))
    ) {
      detected.add(id);
      continue;
    }

    // 2. OpenAI Codex (.codex)
    if (
      safeExists(path.join(codexRoot, 'plugins', 'cache', id)) ||
      safeExists(path.join(codexRoot, 'plugins', id))
    ) {
      detected.add(id);
      continue;
    }

    // 3. GitHub Copilot CLI (.copilot)
    if (
      safeExists(path.join(copilotRoot, 'plugins', id)) ||
      safeExists(path.join(copilotRoot, 'installed-plugins', id)) ||
      safeExists(path.join(copilotRoot, 'plugins', 'cache', id)) ||
      safeExists(path.join(copilotRoot, 'marketplace-cache', id)) ||
      (copilotInstalledEntries &&
        copilotInstalledEntries.some((e) => e === id || e.startsWith(`${id}@`))) ||
      (copilotPluginsEntries &&
        copilotPluginsEntries.some((e) => e === id || e.startsWith(`${id}@`)))
    ) {
      detected.add(id);
      continue;
    }

    // 4. Grok CLI (.grok/installed-plugins)
    if (grokEntries && grokEntries.some((e) => e === id || e.startsWith(`${id}-`))) {
      detected.add(id);
      continue;
    }

    // 5. Antigravity CLI (.gemini/config/plugins)
    if (safeExists(path.join(agyPluginsDir, id))) {
      detected.add(id);
      continue;
    }

    // 6. Gemini CLI (.gemini/extensions)
    if (safeExists(path.join(geminiExtDir, id))) {
      detected.add(id);
      continue;
    }

    // 7. Pi / Oh My Pi (.pi/agent/extensions & .omp)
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

    // 8. OpenCode / Kilo Code ($XDG_CONFIG_HOME/opencode/plugins & ~/.config/opencode/plugins)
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
    const peers = Array.isArray(ensembleInfo.installedPeers)
      ? ensembleInfo.installedPeers.join(' -> ')
      : '';
    const header =
      `[Crew Universe Ensemble Active: ${peers}]\n` +
      'Multiple Crew Universe personas are active in unison on this harness. Route each task to its owning domain specialist and apply each active persona\'s 3 Gates without stacking competing footers (Governance: HeadHoncho; Build: RainMaker, PropellerHead, NeckBeard, Hipster, EdgeLord; Ship & Run: InfraSmith, UserChamp, RedLine; Growth: StoryTeller, CloutChaser, MeasureUp, DealMaker). Emit only the 3-line footer of the persona owning the primary task domain.\n\n';
    return header + adapted;
  }

  return adapted;
}

module.exports = {
  MAX_DESCRIPTOR_BYTES,
  PERSONA_ID_RE,
  MIN_NON_CORE_PRIORITY,
  RESERVED_PERSONA_IDS,
  CORE_PERSONA_DEFAULTS,
  CORE_PERSONA_IDS,
  CREW_PIPELINE_ORDER,
  CREW_STORE_FILES,
  getHomeDir,
  getCrewConfigDir,
  getRegistryPersonasDir,
  validatePersonaDescriptor,
  loadPersonaRegistry,
  getDynamicStoreFiles,
  getSiblingStoreFiles,
  detectCrewEnsemble,
  formatEnsembleRules,
};

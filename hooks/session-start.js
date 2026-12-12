'use strict';
const _act = require('./activation');
// SessionStart: load the Hipster ruleset for this session's level and active persona.
// In Multi-Peer Ensemble mode (default lazy loading; CREW_EAGER_LOAD=1 for upfront):
//   - Only the elected Ensemble Leader emits a compact Crew Roster Index (~250 tokens).
//   - Non-leader peers defer (0 bytes) and hydrate on demand via UserPromptSubmit when relevant.
// In Singleton mode (or CREW_SOLO_PERSONA=hipster), loads immediately.

const path = require('path');
const { readInput, readLevel, writeLevel, defaultPersona, stateDir, emitContext, rules, defaultLevel } = require('./lib');
const { readProjectConfig, formatProjectContext } = require('./glass');
const {
  detectCrewEnsemble,
  formatEnsembleRules,
  shouldDeferSessionStart,
  formatEnsembleRosterIndex,
  markPersonaHydrated,
} = require('./ensemble');
const {
  DEFAULT_INJECTION_MAX_TOKENS,
  detectWorkspaceEnclave,
  formatMemoryInjection,
} = require('./memory');
const { maybeSpawnBackgroundUpdateCheck } = require('../lib/auto-update');

function triggerSoloAutoUpdate(input = {}, env = process.env, opts = {}) {
  try {
    const safeInput = input && typeof input === 'object' ? input : {};
    const safeEnv = env && typeof env === 'object' ? env : process.env;
    return maybeSpawnBackgroundUpdateCheck({
      env: safeEnv,
      harness: safeInput.harness || null,
      ...opts,
    });
  } catch {
    return { spawned: false, reason: 'error' };
  }
}

function buildFullHipsterContext(input = {}, env = process.env, ensembleInfoOverride = null, levelOverride = null) {
  const safeInput = input || {};
  const safeEnv = env || process.env;
  const level = levelOverride || readLevel(safeInput.session_id, safeEnv);
  if (level === 'off') return '';

  const cwd = safeInput.cwd || process.cwd();
  const cfg = readProjectConfig(cwd, safeEnv);
  const persona = (cfg && cfg.persona) || defaultPersona(safeEnv);
  const ensembleInfo = ensembleInfoOverride || detectCrewEnsemble('hipster', cwd, safeEnv);
  let text = formatEnsembleRules(rules(level, persona), ensembleInfo);

  try {
    const ctx = formatProjectContext(cwd, safeEnv, { includeCrew: ensembleInfo.isEnsembleLeader });
    if (ctx) text += '\n\n' + ctx;
  } catch { /* best-effort */ }

  try {
    const enclaveId = detectWorkspaceEnclave(cwd, safeEnv);
    const memCtx = formatMemoryInjection(
      {
        text: [safeInput.prompt || '', path.basename(path.resolve(cwd)), (cfg && cfg.activeFlow) || ''].filter(Boolean).join(' '),
        domain: 'ux dx glass brand a11y layout cli',
        tags: ['ux', 'dx', 'glass', 'brand', 'a11y', enclaveId],
      },
      { enclaveId, env: safeEnv, maxTokens: DEFAULT_INJECTION_MAX_TOKENS }
    );
    if (memCtx) text += '\n\n' + memCtx;
  } catch { /* best-effort */ }

  return text;
}

function buildSessionContext(input = {}, env = process.env) {
  const safeInput = input || {};
  const safeEnv = env || process.env;
  triggerSoloAutoUpdate(safeInput, safeEnv);
  const sessionId = safeInput.session_id || safeInput.sessionId || '';
  const act = _act.resolveActivation('hipster', sessionId, safeEnv, {
    personaStateDir: stateDir(safeEnv),
    defaultLevelFn: typeof defaultLevel === 'function' ? defaultLevel : null,
  });
  if (!act.active) return '';
  const level = act.level;
  try { writeLevel(sessionId, level, safeEnv); } catch { /* best-effort */ }

  const cwd = safeInput.cwd || process.cwd();
  const ensembleInfo = detectCrewEnsemble('hipster', cwd, safeEnv);
  if (act.mode === 'crew') {
    if (ensembleInfo.isEnsembleLeader || (ensembleInfo.installedPeers && ensembleInfo.installedPeers.length <= 1)) {
      let roster = _act.formatCrewRosterBanner(ensembleInfo, level);
      try {
        const ctx = formatProjectContext(cwd, safeEnv, { includeCrew: true });
        const peersLine = ctx && ctx.split('\n').find((l) => l.includes('Crew Peers [active]'));
        if (peersLine) roster += '\n' + peersLine;
      } catch { /* best-effort */ }
      return roster;
    }
    return '';
  }
  if (shouldDeferSessionStart(ensembleInfo, safeEnv) && act.mode !== 'orchestrated' && act.mode !== 'persona' && act.mode !== 'env') {
    if (ensembleInfo.isEnsembleLeader) {
      let roster = formatEnsembleRosterIndex(ensembleInfo);
      try {
        const ctx = formatProjectContext(cwd, safeEnv, { includeCrew: true });
        const peersLine = ctx && ctx.split('\n').find((l) => l.includes('Crew Peers [active]'));
        if (peersLine) roster += '\n' + peersLine;
      } catch { /* best-effort */ }
      return roster;
    }
    return '';
  }

  _act.markHydrated('hipster', sessionId, stateDir(safeEnv));
  markPersonaHydrated('hipster', sessionId, stateDir(safeEnv));
  return buildFullHipsterContext(safeInput, safeEnv, ensembleInfo, level);
}

module.exports = { buildSessionContext, buildFullHipsterContext, buildFullContext: buildFullHipsterContext, triggerSoloAutoUpdate };

if (require.main === module) {
  (async () => {
    const input = await readInput();
    const text = buildSessionContext(input, process.env);
    if (text) emitContext('SessionStart', text);
  })().finally(() => setTimeout(() => process.exit(0), 0));
}

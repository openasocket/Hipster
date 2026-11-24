'use strict';
// SessionStart: load the Hipster ruleset for this session's level and active persona,
// adapt for Singleton vs. Dynamic Crew Universe Ensemble coexistence (§4.5), inject compact
// .hipster.json UX/DX design invariants & live-glass proofs, Crew Peers [active] only when
// Hipster is Singleton or the elected Ensemble Leader, and Deviation-Driven $CREW_CONFIG_DIR
// 3-Tier Memory (§4.3, silent when empty so solo empty stdout stays <= 1100t).

const path = require('path');
const { readInput, readLevel, writeLevel, defaultPersona, emitContext, rules } = require('./lib');
const { readProjectConfig, formatProjectContext } = require('./glass');
const { detectCrewEnsemble, formatEnsembleRules } = require('./ensemble');
const {
  DEFAULT_INJECTION_MAX_TOKENS,
  detectWorkspaceEnclave,
  formatMemoryInjection,
} = require('./memory');

function buildSessionContext(input = {}, env = process.env) {
  const safeInput = input || {};
  const safeEnv = env || process.env;
  const level = readLevel(safeInput.session_id, safeEnv);
  try { writeLevel(safeInput.session_id, level, safeEnv); } catch { /* best-effort */ }
  if (level === 'off') return '';

  const cwd = safeInput.cwd || process.cwd();
  const cfg = readProjectConfig(cwd, safeEnv);
  const persona = (cfg && cfg.persona) || defaultPersona(safeEnv);
  const ensembleInfo = detectCrewEnsemble('hipster', cwd, safeEnv);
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

module.exports = { buildSessionContext };

if (require.main === module) {
  (async () => {
    const input = await readInput();
    const text = buildSessionContext(input, process.env);
    if (text) emitContext('SessionStart', text);
  })().finally(() => setTimeout(() => process.exit(0), 0));
}

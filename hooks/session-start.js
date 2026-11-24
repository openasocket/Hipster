'use strict';
// SessionStart: load the Hipster ruleset for this session's level and active persona,
// adapt for Singleton vs. 13-Persona Crew Universe Ensemble coexistence, inject .hipster.json
// UX/DX design invariants & live-glass proofs, and include Crew Peers [active] only when
// Hipster is Singleton or the elected Ensemble Leader.

const { readInput, readLevel, writeLevel, defaultPersona, emitContext, rules } = require('./lib');
const { readProjectConfig, formatProjectContext } = require('./glass');
const { detectCrewEnsemble, formatEnsembleRules } = require('./ensemble');

(async () => {
  const input = await readInput();
  const level = readLevel(input.session_id);
  try { writeLevel(input.session_id, level); } catch { /* best-effort */ }
  if (level === 'off') return;

  const cwd = input.cwd || process.cwd();
  const cfg = readProjectConfig(cwd);
  const persona = (cfg && cfg.persona) || defaultPersona();
  const ensembleInfo = detectCrewEnsemble('hipster', cwd, process.env);
  let text = formatEnsembleRules(rules(level, persona), ensembleInfo);

  try {
    const ctx = formatProjectContext(cwd, process.env, { includeCrew: ensembleInfo.isEnsembleLeader });
    if (ctx) text += '\n\n' + ctx;
  } catch { /* best-effort */ }

  emitContext('SessionStart', text);
})().finally(() => setTimeout(() => process.exit(0), 0));

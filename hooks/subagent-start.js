'use strict';
// SubagentStart: session context never reaches child subagents automatically, so hand them
// the Hipster ruleset (Singleton or Ensemble-adapted), active persona, .hipster.json design
// invariants, and Crew peer summary (only when Singleton or Ensemble Leader).
// HIPSTER_SUBAGENTS=0 turns this off.

const { readInput, readLevel, defaultPersona, emitContext, rules } = require('./lib');
const { readProjectConfig, formatProjectContext } = require('./glass');
const { detectCrewEnsemble, formatEnsembleRules } = require('./ensemble');

(async () => {
  if (process.env.HIPSTER_SUBAGENTS === '0') return;
  const input = await readInput();
  const level = readLevel(input.session_id);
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

  emitContext('SubagentStart', text);
})().finally(() => setTimeout(() => process.exit(0), 0));

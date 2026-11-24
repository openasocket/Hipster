'use strict';
// SubagentStart: session context never reaches child subagents automatically, so hand them
// the Hipster ruleset (Singleton or Ensemble-adapted), active persona, .hipster.json design
// invariants, Crew peer summary (only when Singleton or Ensemble Leader), and active
// $CREW_CONFIG_DIR 3-Tier Memory (silent when empty). HIPSTER_SUBAGENTS=0 turns this off.

const path = require('path');
const { readInput, readLevel, defaultPersona, emitContext, rules } = require('./lib');
const { readProjectConfig, formatProjectContext } = require('./glass');
const { detectCrewEnsemble, formatEnsembleRules } = require('./ensemble');
const {
  DEFAULT_INJECTION_MAX_TOKENS,
  detectWorkspaceEnclave,
  formatMemoryInjection,
} = require('./memory');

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

  try {
    const enclaveId = detectWorkspaceEnclave(cwd, process.env);
    const memCtx = formatMemoryInjection(
      {
        text: [input.prompt || '', path.basename(path.resolve(cwd)), (cfg && cfg.activeFlow) || ''].filter(Boolean).join(' '),
        domain: 'ux dx glass brand a11y layout cli',
        tags: ['ux', 'dx', 'glass', 'brand', 'a11y', enclaveId],
      },
      { enclaveId, env: process.env, maxTokens: DEFAULT_INJECTION_MAX_TOKENS }
    );
    if (memCtx) text += '\n\n' + memCtx;
  } catch { /* best-effort */ }

  emitContext('SubagentStart', text);
})().finally(() => setTimeout(() => process.exit(0), 0));

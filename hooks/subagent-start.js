'use strict';
// SubagentStart: inject Hipster ruleset only when the spawned subagent matches Hipster
// (or in Singleton / CREW_EAGER_LOAD=1 mode). Skips utility subagents (Explore/Plan/research)
// and sibling Crew persona subagents to avoid multi-thousand-token context bloat.
// HIPSTER_SUBAGENTS=0 turns this off completely.

const path = require('path');
const { readInput, readLevel, defaultPersona, emitContext, rules } = require('./lib');
const { readProjectConfig, formatProjectContext } = require('./glass');
const {
  detectCrewEnsemble,
  formatEnsembleRules,
  formatEnsembleRosterIndex,
  decideSubagentInjection,
} = require('./ensemble');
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
  const ensembleInfo = detectCrewEnsemble('hipster', cwd, process.env);
  const mode = decideSubagentInjection('hipster', input, ensembleInfo, process.env);
  if (mode === 'skip') return;
  if (mode === 'roster') {
    const roster = formatEnsembleRosterIndex(ensembleInfo);
    if (roster) emitContext('SubagentStart', roster);
    return;
  }

  const cfg = readProjectConfig(cwd);
  const persona = (cfg && cfg.persona) || defaultPersona();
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

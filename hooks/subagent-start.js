'use strict';
const _act = require('./activation');
// SubagentStart: inject Hipster ruleset only when the spawned subagent matches Hipster
// (or in Singleton / CREW_EAGER_LOAD=1 mode). Skips utility subagents (Explore/Plan/research)
// and sibling Crew persona subagents to avoid multi-thousand-token context bloat.
// HIPSTER_SUBAGENTS=0 turns this off completely.

const path = require('path');
const { readInput, readLevel, defaultPersona, emitContext, rules,   stateDir,
  defaultLevel,
} = require('./lib');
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
  const _sid = input.session_id || input.sessionId || '';
  const _cwd0 = input.cwd || process.cwd();
  const _ens0 = detectCrewEnsemble('hipster', _cwd0, process.env);
  if (_act.isSubagentUtilityOrSibling('hipster', input, _ens0)) return;
  const _selfSub = _act.isSubagentTargetingSelf('hipster', input);
  const _sDir = typeof stateDir === 'function' ? stateDir(process.env) : null;
  const _actRes = _act.resolveActivation('hipster', _sid, process.env, {
    personaStateDir: _sDir,
    defaultLevelFn: typeof defaultLevel === 'function' ? defaultLevel : null,
  });
  if (!_selfSub && !_actRes.active) return;
  const level = _actRes.active ? _actRes.level : (typeof defaultLevel === 'function' && defaultLevel(process.env) !== 'off' ? defaultLevel(process.env) : 'full');
  if (!_selfSub && _actRes.mode === 'crew') {
    if (_ens0.isEnsembleLeader || (_ens0.installedPeers && _ens0.installedPeers.length <= 1)) {
      const roster = _act.formatCrewRosterBanner(_ens0, level);
      if (roster) emitContext('SubagentStart', roster);
    }
    return;
  }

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

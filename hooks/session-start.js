'use strict';
// SessionStart: load the Hipster ruleset for this session's level and active persona,
// inject .hipster.json UX/DX design invariants & live-glass proofs, and include active
// 5-Character Crew peer context (.rainmaker.json, .propellerhead.json, .neckbeard.json, .edgelord.json).

const { readInput, readLevel, writeLevel, defaultPersona, emitContext, rules } = require('./lib');
const { readProjectConfig, formatProjectContext } = require('./glass');

(async () => {
  const input = await readInput();
  const level = readLevel(input.session_id);
  try { writeLevel(input.session_id, level); } catch { /* best-effort */ }
  if (level === 'off') return;

  const cwd = input.cwd || process.cwd();
  const cfg = readProjectConfig(cwd);
  const persona = (cfg && cfg.persona) || defaultPersona();
  let text = rules(level, persona);

  try {
    const ctx = formatProjectContext(cwd);
    if (ctx) text += '\n\n' + ctx;
  } catch { /* best-effort */ }

  emitContext('SessionStart', text);
})().finally(() => setTimeout(() => process.exit(0), 0));

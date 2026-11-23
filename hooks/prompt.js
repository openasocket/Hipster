'use strict';
// UserPromptSubmit:
//   - "/hipster <level>", "/sammy <level>", "$hipster <level>", "@hipster <level>", and "stop hipster" change session level.
//   - "/hipster persona [samuel|samantha]" views or toggles Slick Sammy's persona in .hipster.json.
//   - "/hipster verify [path|--mobile|--dom]" compiles inline <script> blocks and/or renders live DOM/Mobile glass via Headless Chrome.
//   - "/hipster tooling" displays detected Browser, Mobile, and Desktop live-glass validation capabilities.
//   - "/hipster flow <text>" sets activeFlow in .hipster.json.
//   - "/hipster invariant <rule>" appends a design invariant to .hipster.json.
//   - "/hipster friction <summary>" appends a removed friction record to .hipster.json.
//   - "/hipster share [on|off]" toggles git sharing of .hipster.json.
//   - "/hipster taste [like|avoid|ref|record|reset ...]" manages local user stylistic inclinations & anti-rut history.
//   - "/hipster crew" displays active 5-Character Crew status.
//   - "/hipster gain" displays local UX/DX & live-glass telemetry summary.

const {
  readInput,
  readLevel,
  writeLevel,
  normalizeLevel,
  normalizePersona,
  personaDisplayName,
  emitContext,
  rules,
} = require('./lib');
const {
  verifyFileOrDirScripts,
  verifyLiveGlassSurface,
  formatToolingSummaryLine,
  readProjectConfig,
  writeProjectConfig,
  writeTasteProfile,
  formatTasteSummary,
  detectStylisticRut,
  formatProjectContext,
  formatCrewContext,
  formatGainSummary,
} = require('./glass');

function parseCommand(prompt) {
  const raw = String(prompt || '').trim();
  const p = raw.toLowerCase();
  if (/^(stop hipster|hipster off|stop sammy|sammy off)\b/.test(p)) return 'off';
  if (/^[/@$](?:hipster(?::hipster)?|sammy|samuel|samantha)-verify(?:\s+([\s\S]+))?$/i.test(raw)) {
    const mV = raw.match(/^[/@$](?:hipster(?::hipster)?|sammy|samuel|samantha)-verify(?:\s+([\s\S]+))?$/i);
    return { action: 'verify', value: (mV && mV[1] ? mV[1].trim() : '') };
  }
  const m = raw.match(/^[/@$](?:hipster(?::hipster)?|sammy|samuel|samantha)(?:\s+([\s\S]+))?$/i);
  if (!m) return null;
  if (!m[1]) return 'on';
  const rest = m[1].trim();
  const tokens = rest.split(/\s+/);
  const sub = tokens[0].toLowerCase();

  if (tokens.length === 1) {
    const lvl = normalizeLevel(sub);
    if (lvl) return lvl;
    const pers = normalizePersona(sub);
    if (pers) return { action: 'persona', value: pers };
    if (sub === 'persona') return { action: 'persona', value: '' };
    if (sub === 'verify') return { action: 'verify', value: '' };
    if (sub === 'tooling') return { action: 'tooling' };
    if (sub === 'crew') return { action: 'crew' };
    if (sub === 'gain' || sub === 'stats') return { action: 'gain' };
    if (sub === 'flow') return { action: 'flow', value: '' };
    if (sub === 'share') return { action: 'share', value: '' };
    if (sub === 'taste') return { action: 'taste', op: 'show', value: '' };
    return 'unknown';
  }

  if (sub === 'persona') {
    const pers = normalizePersona(tokens[1]);
    return pers ? { action: 'persona', value: pers } : 'unknown';
  }
  if (sub === 'verify') return { action: 'verify', value: rest.slice(6).trim() };
  if (sub === 'tooling') return { action: 'tooling' };
  if (sub === 'flow') return { action: 'flow', value: rest.slice(4).trim() };
  if (sub === 'invariant') return { action: 'invariant', value: rest.slice(9).trim() };
  if (sub === 'friction') return { action: 'friction', value: rest.slice(8).trim() };
  if (sub === 'taste') {
    const op = tokens[1].toLowerCase();
    const afterSub = rest.slice(5).trim();
    const arg = afterSub.slice(tokens[1].length).trim();
    if (op === 'reset' || op === 'clear') return { action: 'taste', op: 'reset', value: '' };
    if (op === 'show' || op === 'list' || op === 'status') return { action: 'taste', op: 'show', value: '' };
    if (['like', 'prefer', 'inclination', 'avoid', 'dislike', 'ban', 'ref', 'reference', 'record', 'shipped', 'unlike', 'unavoid', 'unref'].includes(op)) {
      if (!arg) return 'unknown';
      return { action: 'taste', op, value: arg };
    }
    return 'unknown';
  }
  if (sub === 'crew') return { action: 'crew' };
  if (sub === 'gain' || sub === 'stats') return { action: 'gain' };
  if (sub === 'share') {
    const mode = tokens[1].toLowerCase();
    return mode === 'on' || mode === 'off' ? { action: 'share', value: mode } : 'unknown';
  }
  return 'unknown';
}

function handleSubcommand(cmd, cwd, env = process.env) {
  if (cmd.action === 'taste') {
    if (cmd.op === 'show') {
      return `${formatTasteSummary(env)}\n\nCommands: /hipster taste like <cue> | avoid <cue> | ref <cue> | record <direction> [| surface=website|app | motif=<tag> | polarity=light|dark|adaptive|chromatic | type=<pairing>] | reset`;
    }
    if (cmd.op === 'reset') {
      writeTasteProfile({ reset: true }, env);
      return `HIPSTER local user taste profile cleared (~/.config/hipster/taste-profile.json). Confirm in one short line.`;
    }
    let saved;
    let verbLabel = 'updated';
    if (cmd.op === 'like' || cmd.op === 'prefer' || cmd.op === 'inclination') {
      saved = writeTasteProfile({ addInclination: cmd.value }, env);
      verbLabel = `inclination saved ("${cmd.value}")`;
    } else if (cmd.op === 'unlike') {
      saved = writeTasteProfile({ removeInclination: cmd.value }, env);
      verbLabel = `inclination removed ("${cmd.value}")`;
    } else if (cmd.op === 'avoid' || cmd.op === 'dislike' || cmd.op === 'ban') {
      saved = writeTasteProfile({ addAvoid: cmd.value }, env);
      verbLabel = `hard avoid saved ("${cmd.value}")`;
    } else if (cmd.op === 'unavoid') {
      saved = writeTasteProfile({ removeAvoid: cmd.value }, env);
      verbLabel = `avoid removed ("${cmd.value}")`;
    } else if (cmd.op === 'ref' || cmd.op === 'reference') {
      saved = writeTasteProfile({ addReference: cmd.value }, env);
      verbLabel = `structural reference saved ("${cmd.value}" — synthesize principles, never clone wholesale)`;
    } else if (cmd.op === 'unref') {
      saved = writeTasteProfile({ removeReference: cmd.value }, env);
      verbLabel = `reference removed ("${cmd.value}")`;
    } else if (cmd.op === 'record' || cmd.op === 'shipped') {
      saved = writeTasteProfile({ recordDirection: cmd.value }, env);
      const rut = detectStylisticRut(saved);
      verbLabel = rut.inRut
        ? `direction recorded — ANTI-RUT TRIGGERED (${rut.warning})`
        : `direction recorded (${saved.recentDirections.length} recent tracked)`;
    }
    return `HIPSTER user taste profile ${verbLabel}. Confirm in one short line.\n\n${formatTasteSummary(env)}`;
  }

  if (cmd.action === 'persona') {
    if (!cmd.value) {
      const cfg = readProjectConfig(cwd);
      const current = (cfg && cfg.persona) || 'samuel';
      return `HIPSTER active persona: ${personaDisplayName(current)}. Switch with /hipster persona samuel|samantha. Confirm in one short line.`;
    }
    const saved = writeProjectConfig(cwd, { persona: cmd.value });
    return `HIPSTER persona switched to ${personaDisplayName(saved.persona)} (${saved.shared ? '.hipster.json, shared' : 'local'}). Confirm in one short line.\n\n${formatProjectContext(cwd)}`;
  }

  if (cmd.action === 'tooling') {
    return `HIPSTER Live-Glass Validation Stack:\n${formatToolingSummaryLine()}\n\n${formatProjectContext(cwd)}`;
  }

  if (cmd.action === 'verify') {
    const rawVal = String(cmd.value || '').trim();
    const isMobile = /(?:^|\s)--mobile(?:\s|$)/i.test(rawVal);
    const isDom = isMobile || /(?:^|\s)--dom(?:\s|$)/i.test(rawVal);
    const targetArg = rawVal.replace(/(?:^|\s)--(?:mobile|dom)(?=\s|$)/gi, '').trim();

    if (isDom && targetArg) {
      const liveRes = verifyLiveGlassSurface(targetArg, { root: cwd, viewport: isMobile ? 'mobile' : 'desktop' });
      const status = liveRes.valid ? (isMobile ? 'verified-live-mobile' : 'verified-live-dom') : 'failed';
      writeProjectConfig(cwd, {
        glassStatus: status,
        addProof: {
          flow: `${isMobile ? 'Mobile (390x844)' : 'Desktop (1440x900)'} live-glass check (${targetArg})`,
          surface: liveRes.surface,
          status: liveRes.valid ? 'passed' : 'failed',
        },
      });
      if (!liveRes.valid) {
        const errLines = liveRes.errors.map((e) => `line ${e.line} (${e.message})`).join('; ');
        return `HIPSTER Live-Glass (${liveRes.viewport}) Verification FAILED: ${errLines}\n\n${formatProjectContext(cwd)}`;
      }
      return `HIPSTER Live-Glass (${liveRes.viewport}) Verification PASSED via ${liveRes.surface} (${liveRes.scriptsChecked} inline <script>(s), DOM rendered: ${liveRes.domRendered}).\n\n${formatProjectContext(cwd)}`;
    }

    const res = verifyFileOrDirScripts(targetArg, cwd);
    const status = res.valid ? 'verified-vm-script' : 'failed';
    const flowLabel = targetArg ? `HTML inline <script> check (${targetArg})` : `Workspace HTML inline <script> scan (${res.filesChecked} file(s), ${res.scriptsChecked} script(s))`;
    writeProjectConfig(cwd, {
      glassStatus: status,
      addProof: {
        flow: flowLabel,
        surface: 'vm.Script',
        status: res.valid ? 'passed' : 'failed',
      },
    });
    if (!res.valid) {
      const errLines = res.errors.map((e) => `${e.file}:line ${e.line} (${e.message})`).join('; ');
      return `HIPSTER Live-Glass Verification FAILED (${res.errors.length} broken inline <script> block(s)): ${errLines}\n\n${formatProjectContext(cwd)}`;
    }
    return `HIPSTER Live-Glass Verification PASSED (${res.filesChecked} HTML file(s), ${res.scriptsChecked} inline <script> block(s) compiled cleanly via vm.Script).\n\n${formatProjectContext(cwd)}`;
  }

  if (cmd.action === 'flow') {
    if (!cmd.value) {
      const cfg = readProjectConfig(cwd);
      return `HIPSTER active flow: ${(cfg && cfg.activeFlow) || 'unset'}. Set with /hipster flow <description>. Confirm in one short line.`;
    }
    const saved = writeProjectConfig(cwd, { activeFlow: cmd.value });
    return `HIPSTER active UX/DX flow saved (${saved.shared ? '.hipster.json, shared' : 'local'}): "${saved.activeFlow}". Confirm in one short line.\n\n${formatProjectContext(cwd)}`;
  }

  if (cmd.action === 'invariant') {
    const saved = writeProjectConfig(cwd, { addInvariant: cmd.value });
    return `HIPSTER design invariant added (${saved.designInvariants.length} total). Confirm in one short line.\n\n${formatProjectContext(cwd)}`;
  }

  if (cmd.action === 'friction') {
    const saved = writeProjectConfig(cwd, { addFriction: cmd.value });
    return `HIPSTER removed-friction record saved (${saved.frictionRemoved.length} total). Confirm in one short line.\n\n${formatProjectContext(cwd)}`;
  }

  if (cmd.action === 'crew') {
    const crewSummary = formatCrewContext(cwd) || 'No sibling Crew stores (.rainmaker.json, .propellerhead.json, .neckbeard.json, .edgelord.json) initialized in this workspace yet.';
    return `HIPSTER (Slick Sammy — Samuel / Samantha) 5-Character Crew Status:\n${crewSummary}\n\n${formatProjectContext(cwd)}`;
  }

  if (cmd.action === 'gain') {
    return formatGainSummary(cwd);
  }

  if (cmd.action === 'share') {
    if (!cmd.value) {
      const cfg = readProjectConfig(cwd);
      const shared = !cfg || cfg.shared !== false;
      return `HIPSTER sharing is currently ${shared ? 'ON (stored in .hipster.json for git commit)' : 'OFF (stored locally in ~/.config/hipster/projects/ and excluded via .git/info/exclude)'}. Toggle with /hipster share on|off. Confirm in one short line.`;
    }
    const shared = cmd.value === 'on';
    writeProjectConfig(cwd, { shared });
    return shared
      ? `HIPSTER sharing enabled: sanitized UX/DX invariants and live-glass proofs written to .hipster.json (ready to commit to git). Confirm in one short line.\n\n${formatProjectContext(cwd)}`
      : 'HIPSTER sharing disabled: .hipster.json moved to local storage (~/.config/hipster/projects/) and added to .git/info/exclude. Confirm in one short line.';
  }

  return '';
}

async function main() {
  const input = await readInput();
  const cmd = parseCommand(input.prompt);
  if (!cmd) return;
  const id = input.session_id;
  const cwd = input.cwd || process.cwd();
  const current = readLevel(id);

  if (typeof cmd === 'object' && cmd.action) {
    emitContext('UserPromptSubmit', handleSubcommand(cmd, cwd));
    return;
  }

  if (cmd === 'unknown') {
    emitContext(
      'UserPromptSubmit',
      `HIPSTER: unknown command or level. Use lite, full, paranoid, off, persona samuel|samantha, taste [like|avoid|ref|record|reset], verify [path|--dom|--mobile], tooling, flow <text>, invariant <rule>, friction <text>, share on|off, crew, or gain. Level stays ${current}.`
    );
    return;
  }

  const next = cmd === 'on' ? (current === 'off' ? 'full' : current) : cmd;
  writeLevel(id, next);
  const cfg = readProjectConfig(cwd);
  const persona = (cfg && cfg.persona) || 'samuel';
  emitContext(
    'UserPromptSubmit',
    next === 'off'
      ? 'HIPSTER MODE OFF for this session. Confirm in one short line.'
      : `HIPSTER level is now ${next}. Confirm in one short line.\n\n${rules(next, persona)}`
  );
}

module.exports = { parseCommand, handleSubcommand };

if (require.main === module) main().finally(() => setTimeout(() => process.exit(0), 0));

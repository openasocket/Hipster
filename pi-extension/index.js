// Hipster (Slick Sammy — Samuel / Samantha) native extension for Pi and Oh My Pi (omp).
// Renders live TUI status indicator, registers /hipster and /sammy commands,
// and injects active Hipster gates, .hipster.json design invariants, and 5-Character Crew context.

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  LEVELS,
  DEFAULT_LEVEL,
  normalizeLevel,
  normalizePersona,
  personaDisplayName,
  defaultLevel,
  defaultPersona,
  readGuardStats,
  rules,
} = require('../hooks/lib.js');
const {
  verifyFileOrDirScripts,
  readProjectConfig,
  writeProjectConfig,
  writeTasteProfile,
  formatTasteSummary,
  formatProjectContext,
} = require('../hooks/glass.js');
const {
  normalizeBrandSlug,
  normalizeBrandMode,
  readBrandProfile,
  ingestBrandSource,
  formatBrandSummary,
} = require('../hooks/brand.js');
const {
  verifyDiagramFile,
  extractLegacyDiagramFile,
  formatDiagramTypesSummary,
} = require('../hooks/diagram.js');

export function parseHipsterCommand(rawInput, currentLevel = DEFAULT_LEVEL) {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) {
    return currentLevel && currentLevel !== 'off'
      ? { type: 'status' }
      : { type: 'set-level', level: DEFAULT_LEVEL };
  }
  const parts = trimmed.split(/\s+/);
  const verb = parts[0].toLowerCase();
  if (verb === 'status') return { type: 'status' };
  if (verb === 'verify') return { type: 'verify', value: trimmed.slice(6).trim() };
  if (verb === 'diagram') {
    const rest = trimmed.slice(7).trim();
    if (!rest) return { type: 'diagram', op: 'types', value: '' };
    const sub = parts[1].toLowerCase();
    const arg = rest.slice(parts[1].length).trim();
    if (sub === 'types' || sub === 'list') return { type: 'diagram', op: 'types', value: '' };
    if (sub === 'verify' && arg) return { type: 'diagram', op: 'verify', value: arg };
    if (sub === 'import' && arg) return { type: 'diagram', op: 'import', value: arg };
    return { type: 'diagram', op: 'types', value: rest };
  }
  if (verb === 'flow') return { type: 'flow', value: trimmed.slice(4).trim() };
  if (verb === 'brand') {
    if (parts.length === 1) return { type: 'brand', op: 'show', value: '' };
    const op = parts[1].toLowerCase();
    const afterSub = trimmed.slice(5).trim();
    const val = afterSub.slice(parts[1].length).trim();
    if (op === 'show' || op === 'status' || op === 'list' || op === 'unbind') return { type: 'brand', op, value: '' };
    if (op === 'mode' && ['strict', 'flexible', 'off'].includes(val.toLowerCase())) return { type: 'brand', op: 'mode', value: val.toLowerCase() };
    if (['ingest', 'analyze', 'extract', 'use'].includes(op) && val) return { type: 'brand', op: op === 'use' ? 'use' : 'ingest', value: val };
    return { type: 'invalid' };
  }
  if (verb === 'taste') {
    if (parts.length === 1) return { type: 'taste', op: 'show', value: '' };
    const op = parts[1].toLowerCase();
    const afterSub = trimmed.slice(5).trim();
    const val = afterSub.slice(parts[1].length).trim();
    if (op === 'reset' || op === 'clear') return { type: 'taste', op: 'reset', value: '' };
    if (op === 'show' || op === 'status') return { type: 'taste', op: 'show', value: '' };
    if (['like', 'avoid', 'ref', 'record'].includes(op) && val) return { type: 'taste', op, value: val };
    return { type: 'invalid' };
  }
  if (verb === 'persona') {
    const p = normalizePersona(parts[1]);
    return p ? { type: 'persona', value: p } : { type: 'invalid' };
  }
  const directPersona = normalizePersona(verb);
  if (directPersona && parts.length === 1) return { type: 'persona', value: directPersona };
  if (verb === 'share') {
    const toggle = (parts[1] || '').toLowerCase();
    return toggle === 'on' || toggle === 'off' ? { type: 'share', value: toggle } : { type: 'invalid' };
  }
  const normalized = normalizeLevel(verb);
  return normalized ? { type: 'set-level', level: normalized } : { type: 'invalid' };
}

export default function registerHipsterPi(host) {
  let activeLevel = defaultLevel();
  let agentBusy = false;

  function renderStatusStrip(ctx) {
    const ui = ctx?.ui;
    if (!ui?.setStatus) return;
    if (activeLevel === 'off') {
      ui.setStatus('hipster', undefined);
      return;
    }
    let paint = (_tone, text) => text;
    try {
      if (ui.theme && typeof ui.theme.fg === 'function') paint = (t, s) => ui.theme.fg(t, s);
    } catch {
      return;
    }
    const cfg = readProjectConfig(process.cwd());
    const persona = (cfg && cfg.persona) || defaultPersona();
    const dot = agentBusy ? paint('accent', '●') : paint('dim', '○');
    const badge = `${dot} 🎨 ${paint('muted', 'hipster:')} ${paint('text', activeLevel.toUpperCase())}`;
    const guard = readGuardStats();
    const details = [persona === 'samantha' ? 'Samantha' : 'Samuel'];
    if (cfg && cfg.glassStatus) details.push(cfg.glassStatus);
    if (guard && guard.total > 0) details.push(`🛡️ ${guard.total} caught`);
    const suffix = details.length ? paint('muted', ` · ${details.join(' · ')}`) : '';
    ui.setStatus('hipster', badge + suffix);
  }

  const commandSpec = {
    description: 'Configure Hipster level (lite|full|paranoid|off), persona (samuel|samantha), taste memory, live-glass verify, or git sharing',
    getArgumentCompletions: (prefix) => {
      const p = String(prefix || '').trimStart();
      return [...LEVELS, 'ultra', 'off', 'status', 'verify', 'diagram', 'diagram types', 'diagram verify ', 'diagram import ', 'brand', 'brand ingest ', 'brand use ', 'brand mode strict', 'brand mode flexible', 'brand mode off', 'brand unbind', 'taste', 'taste like ', 'taste avoid ', 'taste ref ', 'taste record ', 'persona samuel', 'persona samantha', 'share on', 'share off', 'flow ']
        .filter((opt) => opt.startsWith(p))
        .map((value) => ({ value, label: value }));
    },
    handler: async (args, ctx) => {
      const cmd = parseHipsterCommand(args, activeLevel);
      if (cmd.type === 'status') {
        const cfg = readProjectConfig(process.cwd());
        const persona = (cfg && cfg.persona) || defaultPersona();
        ctx?.ui?.notify?.(`Hipster [${activeLevel}] • ${personaDisplayName(persona)} • glass: ${(cfg && cfg.glassStatus) || 'armed'}`, 'info');
        return;
      }
      if (cmd.type === 'set-level') {
        activeLevel = cmd.level;
        host.appendEntry?.('hipster-level', { level: activeLevel });
        renderStatusStrip(ctx);
        ctx?.ui?.notify?.(`Hipster level switched to ${activeLevel}.`, 'info');
        return;
      }
      if (cmd.type === 'persona') {
        const saved = writeProjectConfig(process.cwd(), { persona: cmd.value });
        renderStatusStrip(ctx);
        ctx?.ui?.notify?.(`Hipster persona switched to ${personaDisplayName(saved.persona)}.`, 'info');
        return;
      }
      if (cmd.type === 'verify') {
        const res = verifyFileOrDirScripts(cmd.value, process.cwd());
        writeProjectConfig(process.cwd(), {
          glassStatus: res.valid ? 'verified-vm-script' : 'failed',
          addProof: {
            flow: cmd.value || `Workspace HTML scan (${res.filesChecked} file(s))`,
            surface: 'vm.Script',
            status: res.valid ? 'passed' : 'failed',
          },
        });
        renderStatusStrip(ctx);
        ctx?.ui?.notify?.(
          res.valid
            ? `Live-Glass Verify PASSED: ${res.filesChecked} file(s), ${res.scriptsChecked} inline <script>(s) valid.`
            : `Live-Glass Verify FAILED: ${res.errors.length} broken inline <script>(s).`,
          res.valid ? 'info' : 'warning'
        );
        return;
      }
      if (cmd.type === 'diagram') {
        if (cmd.op === 'verify') {
          const res = verifyDiagramFile(cmd.value, process.cwd());
          writeProjectConfig(process.cwd(), {
            glassStatus: res.valid ? 'verified-diagram' : 'failed',
            addProof: {
              flow: `Diagram verify (${cmd.value})`,
              surface: res.surface,
              status: res.valid ? 'passed' : 'failed',
            },
          });
          renderStatusStrip(ctx);
          ctx?.ui?.notify?.(
            res.valid
              ? `Diagram Verify PASSED: ${res.file} (${res.stats.nodes} nodes, ${res.stats.connectors} edges).`
              : `Diagram Verify FAILED: ${res.errors.map((e) => `${e.code}@${e.line}`).join(', ')}`,
            res.valid ? 'info' : 'warning'
          );
          return;
        }
        if (cmd.op === 'import') {
          const ext = extractLegacyDiagramFile(cmd.value, process.cwd());
          ctx?.ui?.notify?.(
            ext.valid
              ? `Imported ${ext.format}: ${ext.nodes.length} nodes, ${ext.edges.length} edges (suggested: ${ext.suggestedType}).`
              : `Diagram import failed: ${ext.error}`,
            ext.valid ? 'info' : 'warning'
          );
          return;
        }
        ctx?.ui?.notify?.(formatDiagramTypesSummary(process.cwd()), 'info');
        return;
      }
      if (cmd.type === 'flow') {
        const saved = writeProjectConfig(process.cwd(), { activeFlow: cmd.value });
        renderStatusStrip(ctx);
        ctx?.ui?.notify?.(`Saved active UX/DX flow: ${saved.activeFlow}`, 'info');
        return;
      }
      if (cmd.type === 'brand') {
        const cwd = process.cwd();
        const cfg = readProjectConfig(cwd);
        if (cmd.op === 'show' || cmd.op === 'list') {
          ctx?.ui?.notify?.(formatBrandSummary((cfg && cfg.brand) || '', (cfg && cfg.brandMode) || 'off'), 'info');
          return;
        }
        if (cmd.op === 'unbind') {
          writeProjectConfig(cwd, { brand: '', brandMode: 'off' });
          renderStatusStrip(ctx);
          ctx?.ui?.notify?.('Cleared workspace brand binding.', 'info');
          return;
        }
        if (cmd.op === 'mode' && cfg && cfg.brand) {
          const mode = normalizeBrandMode(cmd.value, 'strict');
          writeProjectConfig(cwd, { brand: cfg.brand, brandMode: mode });
          ctx?.ui?.notify?.(`Brand adherence for "${cfg.brand}" set to ${mode}.`, 'info');
          return;
        }
        if (cmd.op === 'use') {
          const slug = normalizeBrandSlug(cmd.value);
          if (slug && readBrandProfile(slug)) {
            writeProjectConfig(cwd, { brand: slug, brandMode: 'strict' });
            ctx?.ui?.notify?.(`Bound local brand "${slug}" (strict).`, 'info');
          } else {
            ctx?.ui?.notify?.(`Brand "${cmd.value}" not found in ~/.config/hipster/brands/.`, 'warning');
          }
          return;
        }
        if (cmd.op === 'ingest') {
          try {
            const saved = await ingestBrandSource(cmd.value, { root: cwd });
            writeProjectConfig(cwd, { brand: saved.slug, brandMode: 'strict' });
            ctx?.ui?.notify?.(`Ingested & bound brand "${saved.slug}" (strict).`, 'info');
          } catch (err) {
            ctx?.ui?.notify?.(`Brand ingest failed: ${err && err.message ? err.message : String(err)}`, 'warning');
          }
          return;
        }
        return;
      }
      if (cmd.type === 'taste') {
        if (cmd.op === 'reset') {
          writeTasteProfile({ reset: true });
          ctx?.ui?.notify?.('Cleared local Hipster taste profile.', 'info');
          return;
        }
        if (cmd.op === 'like') writeTasteProfile({ addInclination: cmd.value });
        else if (cmd.op === 'avoid') writeTasteProfile({ addAvoid: cmd.value });
        else if (cmd.op === 'ref') writeTasteProfile({ addReference: cmd.value });
        else if (cmd.op === 'record') writeTasteProfile({ recordDirection: cmd.value });
        ctx?.ui?.notify?.(formatTasteSummary(), 'info');
        return;
      }
      if (cmd.type === 'share') {
        const shared = cmd.value === 'on';
        writeProjectConfig(process.cwd(), { shared });
        renderStatusStrip(ctx);
        ctx?.ui?.notify?.(`Git sharing of .hipster.json ${shared ? 'enabled' : 'disabled (moved local)'}.`, 'info');
        return;
      }
      ctx?.ui?.notify?.('Usage: /hipster [lite|full|paranoid|off|persona samuel|samantha|taste [like|avoid|ref|record|reset]|verify [path]|flow <val>|share on|off]', 'warning');
    },
  };

  host.registerCommand('hipster', commandSpec);
  host.registerCommand('sammy', commandSpec);

  for (const skillCmd of ['hipster-ux', 'hipster-dx', 'hipster-diagram', 'hipster-verify', 'hipster-gain', 'hipster-memory']) {
    host.registerCommand(skillCmd, {
      description: `Run /skill:${skillCmd}`,
      handler: (args, ctx) => {
        const trimmed = String(args || '').trim();
        const prompt = trimmed ? `/skill:${skillCmd} ${trimmed}` : `/skill:${skillCmd}`;
        if (ctx?.isIdle?.() === false) {
          host.sendUserMessage(prompt, { expandPromptTemplates: true, deliverAs: 'followUp' });
        } else {
          host.sendUserMessage(prompt, { expandPromptTemplates: true });
        }
      },
    });
  }

  host.on('session_start', async (_evt, ctx) => {
    activeLevel = defaultLevel();
    renderStatusStrip(ctx);
  });

  host.on('agent_start', async (_evt, ctx) => {
    agentBusy = true;
    renderStatusStrip(ctx);
  });

  host.on('agent_end', async (_evt, ctx) => {
    agentBusy = false;
    renderStatusStrip(ctx);
  });

  host.on('before_agent_start', async (evt) => {
    if (!activeLevel || activeLevel === 'off') {
      if (evt?.systemPromptOptions?.sections) delete evt.systemPromptOptions.sections.hipster;
      return;
    }
    const cwd = process.cwd();
    const cfg = readProjectConfig(cwd);
    const persona = (cfg && cfg.persona) || defaultPersona();
    const parts = [rules(activeLevel, persona)];
    try {
      const projCtx = formatProjectContext(cwd);
      if (projCtx) parts.push(projCtx);
    } catch {}
    const bundle = parts.join('\n\n');
    if (evt?.systemPromptOptions?.sections && typeof evt.systemPromptOptions.sections === 'object') {
      evt.systemPromptOptions.sections.hipster = bundle;
      return;
    }
    if (Array.isArray(evt?.systemPrompt)) {
      return { systemPrompt: [...evt.systemPrompt, bundle] };
    }
    const prefix = evt?.systemPrompt ? `${evt.systemPrompt}\n\n` : '';
    return { systemPrompt: `${prefix}${bundle}` };
  });
}

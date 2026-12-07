'use strict';
const _act = require('./activation');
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
//   - "/hipster brand [ingest|use|mode|set|verify|list|unbind ...]" manages local corporate brand kits & strict/flexible/off adherence.
//   - "/hipster crew" displays active 5-Character Crew status.
//   - "/hipster gain" displays local UX/DX & live-glass telemetry summary.

const {
  readInput,
  readLevel,
  writeLevel,
  normalizeLevel,
  normalizePersona,
  personaDisplayName,
  stateDir,
  emitContext,
  rules,
  defaultLevel,
} = require('./lib');
const {
  detectCrewEnsemble,
  shouldDeferSessionStart,
  matchesPersonaIntent,
  isPersonaHydrated,
  markPersonaHydrated,
  clearPersonaHydrated,
} = require('./ensemble');
const { buildFullHipsterContext } = require('./session-start');
const {
  verifyFileOrDirScripts,
  verifyLiveGlassSurface,
  verifyHtmlInlineScripts,
  resolveWorktreePortBase,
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
const {
  verifyDiagramFile,
  extractLegacyDiagramFile,
  formatDiagramTypesSummary,
} = require('./diagram');
const {
  normalizeBrandSlug,
  normalizeBrandMode,
  readBrandProfile,
  writeBrandProfile,
  listBrandProfiles,
  ingestBrandSource,
  verifyArtifactFileAgainstBrand,
  formatBrandSummary,
} = require('./brand');
const {
  BUCKETS,
  detectWorkspaceEnclave,
  formatMemoryInspectorReport,
  pinMemory,
  editMemory,
  forgetMemory,
  resetMemory,
} = require('./memory');

function parseDiagramArgs(argStr) {
  const s = String(argStr || '').trim();
  if (!s) return { action: 'diagram', op: 'guide', value: '' };
  const tok = s.split(/\s+/);
  const op = tok[0].toLowerCase();
  const restArg = s.slice(tok[0].length).trim();
  if (op === 'types' || op === 'list') return { action: 'diagram', op: 'types', value: '' };
  if (op === 'verify' || op === 'check') return restArg ? { action: 'diagram', op: 'verify', value: restArg } : 'unknown';
  if (op === 'import' || op === 'extract') return restArg ? { action: 'diagram', op: 'import', value: restArg } : 'unknown';
  return { action: 'diagram', op: 'create', value: s };
}

function parseCommand(prompt) {
  const raw = String(prompt || '').trim();
  const p = raw.toLowerCase();
  if (/^(stop hipster|hipster off|stop sammy|sammy off)\b/.test(p)) return 'off';
  if (/^[/@$](?:hipster(?::hipster)?|sammy|samuel|samantha)-diagram(?:\s+([\s\S]+))?$/i.test(raw)) {
    const mD = raw.match(/^[/@$](?:hipster(?::hipster)?|sammy|samuel|samantha)-diagram(?:\s+([\s\S]+))?$/i);
    return parseDiagramArgs(mD && mD[1] ? mD[1] : '');
  }
  if (/^[/@$](?:hipster(?::hipster)?|sammy|samuel|samantha)-verify(?:\s+([\s\S]+))?$/i.test(raw)) {
    const mV = raw.match(/^[/@$](?:hipster(?::hipster)?|sammy|samuel|samantha)-verify(?:\s+([\s\S]+))?$/i);
    return { action: 'verify', value: (mV && mV[1] ? mV[1].trim() : '') };
  }
  if (/^[/@$](?:hipster(?::hipster)?|sammy|samuel|samantha)-memory(?:\s+([\s\S]+))?$/i.test(raw)) {
    const mM = raw.match(/^[/@$](?:hipster(?::hipster)?|sammy|samuel|samantha)-memory(?:\s+([\s\S]+))?$/i);
    const argStr = mM && mM[1] ? mM[1].trim() : '';
    if (!argStr) return { action: 'memory', op: 'inspect', value: '' };
    const mTok = argStr.split(/\s+/);
    const mOp = mTok[0].toLowerCase();
    const mVal = argStr.slice(mTok[0].length).trim();
    if (['inspect', 'show', 'list', 'status'].includes(mOp)) return { action: 'memory', op: 'inspect', value: mVal };
    if (['pin', 'unpin', 'edit', 'forget', 'reset'].includes(mOp)) return { action: 'memory', op: mOp, value: mVal };
    return 'unknown';
  }
  const m = raw.match(/^[/@$](?:hipster(?::hipster)?|sammy|samuel|samantha)(?:\s+([\s\S]+))?$/i);
  if (!m) return null;
  if (!m[1]) return 'on';
  const rest = m[1].trim();
  const tokens = rest.split(/\s+/);
  const sub = tokens[0].toLowerCase();

  if (tokens.length === 1) {
    if (sub === 'on' || sub === 'enable') return 'on';
    if (sub === 'disable') return 'off';
    if (sub === 'status') return { action: 'status' };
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
    if (sub === 'brand') return { action: 'brand', op: 'show', value: '' };
    if (sub === 'memory') return { action: 'memory', op: 'inspect', value: '' };
    if (sub === 'diagram') return { action: 'diagram', op: 'guide', value: '' };
    return 'unknown';
  }

  if (sub === 'diagram') return parseDiagramArgs(rest.slice(7).trim());

  if (sub === 'persona') {
    const pers = normalizePersona(tokens[1]);
    return pers ? { action: 'persona', value: pers } : 'unknown';
  }
  if (sub === 'verify') return { action: 'verify', value: rest.slice(6).trim() };
  if (sub === 'tooling') return { action: 'tooling' };
  if (sub === 'flow') return { action: 'flow', value: rest.slice(4).trim() };
  if (sub === 'invariant') return { action: 'invariant', value: rest.slice(9).trim() };
  if (sub === 'friction') return { action: 'friction', value: rest.slice(8).trim() };
  if (sub === 'brand') {
    const op = tokens[1].toLowerCase();
    const afterSub = rest.slice(5).trim();
    const arg = afterSub.slice(tokens[1].length).trim();
    if (op === 'show' || op === 'status') return { action: 'brand', op: 'show', value: '' };
    if (op === 'list' || op === 'ls') return { action: 'brand', op: 'list', value: '' };
    if (op === 'unbind' || op === 'clear' || op === 'detach') return { action: 'brand', op: 'unbind', value: '' };
    if (op === 'mode' || op === 'adherence') {
      const m = arg.toLowerCase();
      return ['strict', 'flexible', 'off'].includes(m) ? { action: 'brand', op: 'mode', value: m } : 'unknown';
    }
    if (['strict', 'flexible', 'off'].includes(op) && !arg) return { action: 'brand', op: 'mode', value: op };
    if (op === 'ingest' || op === 'analyze' || op === 'extract' || op === 'import') {
      return arg ? { action: 'brand', op: 'ingest', value: arg } : 'unknown';
    }
    if (op === 'use' || op === 'bind') {
      return arg ? { action: 'brand', op: 'use', value: arg } : 'unknown';
    }
    if (op === 'verify' || op === 'check') {
      return arg ? { action: 'brand', op: 'verify', value: arg } : 'unknown';
    }
    if (op === 'set') {
      return arg ? { action: 'brand', op: 'set', value: arg } : 'unknown';
    }
    return 'unknown';
  }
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
  if (sub === 'memory') {
    const op = tokens[1].toLowerCase();
    const afterSub = rest.slice(6).trim();
    const arg = afterSub.slice(tokens[1].length).trim();
    if (['inspect', 'show', 'list', 'status'].includes(op)) return { action: 'memory', op: 'inspect', value: arg };
    if (op === 'reset' || op === 'clear') return { action: 'memory', op: 'reset', value: arg };
    if (['pin', 'unpin', 'edit', 'forget'].includes(op)) return arg ? { action: 'memory', op, value: arg } : 'unknown';
    return 'unknown';
  }
  if (sub === 'crew') return { action: 'crew' };
  if (sub === 'gain' || sub === 'stats') return { action: 'gain' };
  if (sub === 'share') {
    const mode = tokens[1].toLowerCase();
    return mode === 'on' || mode === 'off' ? { action: 'share', value: mode } : 'unknown';
  }
  const _lvlHead = normalizeLevel(sub);
  if (_lvlHead && _lvlHead !== 'off' && tokens.length >= 2) {
    return { action: 'oneshot', level: _lvlHead, prompt: rest.slice(tokens[0].length).trim() };
  }
  if (tokens.length >= 2) {
    return { action: 'oneshot', prompt: rest };
  }
  return 'unknown';
}

async function handleBrandSubcommand(cmd, cwd, env = process.env) {
  const cfg = readProjectConfig(cwd, env);
  const currentSlug = (cfg && cfg.brand) || '';
  const currentMode = (cfg && cfg.brandMode) || 'off';

  if (cmd.op === 'show') {
    return `${formatBrandSummary(currentSlug, currentMode, env)}\n\nCommands: /hipster brand ingest <pdf|url|folder> [--name <slug>] | use <slug> | mode strict|flexible|off | set <primary|accent|display|body|mono|forbidden|logo> <val> | verify <file> | list | unbind`;
  }
  if (cmd.op === 'list') {
    const list = listBrandProfiles(env);
    if (list.length === 0) {
      return 'HIPSTER Brand Kits: none stored yet in ~/.config/hipster/brands/. Run /hipster brand ingest <pdf|url|folder> to extract one.';
    }
    const rows = list.map((b) => `  - ${b.slug} (${b.name}) · ${b.sourceKind} · colors[${b.palette.primary.slice(0, 3).join(',') || 'none'}] · fonts[${[...b.typography.display.slice(0, 1), ...b.typography.body.slice(0, 1)].join('/') || 'unset'}]`);
    return `HIPSTER Saved Local Brand Kits (${list.length}):\n${rows.join('\n')}\nActive in workspace: ${currentSlug ? `${currentSlug} (${currentMode})` : 'unbound'}`;
  }
  if (cmd.op === 'unbind') {
    writeProjectConfig(cwd, { brand: '', brandMode: 'off' }, env);
    return `HIPSTER workspace brand binding cleared (local kit kept in ~/.config/hipster/brands/). Confirm in one short line.\n\n${formatProjectContext(cwd, env)}`;
  }
  if (cmd.op === 'mode') {
    if (!currentSlug) {
      return 'HIPSTER: no brand kit is bound to this workspace yet. Run /hipster brand ingest <pdf|url|folder> or /hipster brand use <slug> first.';
    }
    const mode = normalizeBrandMode(cmd.value, 'strict');
    writeProjectConfig(cwd, { brand: currentSlug, brandMode: mode }, env);
    return `HIPSTER brand adherence for "${currentSlug}" set to ${mode.toUpperCase()}. Confirm in one short line.\n\n${formatProjectContext(cwd, env)}`;
  }
  if (cmd.op === 'use') {
    const slug = normalizeBrandSlug(cmd.value);
    const prof = slug ? readBrandProfile(slug, env) : null;
    if (!prof) {
      const avail = listBrandProfiles(env).map((b) => b.slug).join(', ') || 'none';
      return `HIPSTER: local brand kit "${cmd.value}" not found in ~/.config/hipster/brands/ (available: ${avail}). Ingest one with /hipster brand ingest <pdf|url|folder>.`;
    }
    writeProjectConfig(cwd, { brand: prof.slug, brandMode: 'strict' }, env);
    return `HIPSTER bound local brand kit "${prof.slug}" with STRICT adherence (adjust anytime with /hipster brand mode flexible|off). Confirm in one short line.\n\n${formatBrandSummary(prof.slug, 'strict', env)}`;
  }
  if (cmd.op === 'ingest') {
    const nameMatch = cmd.value.match(/(?<!\s)\s+--name\s+(\S+)/);
    const explicitName = nameMatch ? nameMatch[1] : '';
    const sourceArg = cmd.value.replace(/(?<!\s)\s+--name\s+\S+/, '').trim().replace(/^["']|["']$/g, '');
    try {
      const saved = await ingestBrandSource(sourceArg, { name: explicitName, root: cwd, env });
      writeProjectConfig(cwd, { brand: saved.slug, brandMode: 'strict' }, env);
      const lowNote = saved.extractionConfidence === 'low'
        ? '\nNote: low automated token yield (e.g., image-only scanned PDF). Refine tokens with /hipster brand set primary #HEX or /hipster brand set display FontName.'
        : '';
      return `HIPSTER ingested & bound local brand kit "${saved.slug}" (strict adherence; stored locally in ~/.config/hipster/brands/${saved.slug}.json — slug-only in .hipster.json).${lowNote}\n\n${formatBrandSummary(saved.slug, 'strict', env)}`;
    } catch (err) {
      return `HIPSTER brand ingest failed: ${err && err.message ? err.message : String(err)}. Provide a valid local folder, PDF/PPTX/DOCX/CSS file, or public https:// URL.`;
    }
  }
  if (cmd.op === 'set') {
    if (!currentSlug) {
      return 'HIPSTER: bind or ingest a brand kit first (/hipster brand ingest <source> or /hipster brand use <slug>).';
    }
    const prof = readBrandProfile(currentSlug, env);
    if (!prof) return `HIPSTER: brand kit "${currentSlug}" not found locally.`;
    const sp = cmd.value.split(/\s+/);
    const field = (sp[0] || '').toLowerCase();
    const val = cmd.value.slice(sp[0].length).trim();
    if (!val) return 'HIPSTER: provide a value, e.g. /hipster brand set primary #0F3D5E or /hipster brand set display Montserrat';
    const next = JSON.parse(JSON.stringify(prof));
    if (field === 'primary') next.palette.primary = [...next.palette.primary, ...val.split(/[,\s]+/)];
    else if (field === 'accent') next.palette.accent = [...next.palette.accent, ...val.split(/[,\s]+/)];
    else if (field === 'neutral') next.palette.neutral = [...next.palette.neutral, ...val.split(/[,\s]+/)];
    else if (field === 'forbidden') next.palette.forbidden = [...next.palette.forbidden, ...val.split(/[,\s]+/)];
    else if (field === 'display' || field === 'heading') next.typography.display = [...next.typography.display, val];
    else if (field === 'body') next.typography.body = [...next.typography.body, val];
    else if (field === 'mono') next.typography.mono = [...next.typography.mono, val];
    else if (field === 'logo') next.assets.logos = [...next.assets.logos, val];
    else if (field === 'pptx') next.assets.pptxMaster = val;
    else if (field === 'docx') next.assets.docxReference = val;
    else return `HIPSTER: unknown brand field "${field}". Use primary, accent, neutral, forbidden, display, body, mono, logo, pptx, or docx.`;
    const saved = writeBrandProfile(next, env);
    return `HIPSTER updated brand "${saved.slug}" (${field}). Confirm in one short line.\n\n${formatBrandSummary(saved.slug, currentMode, env)}`;
  }
  if (cmd.op === 'verify') {
    if (!currentSlug) return 'HIPSTER: no brand kit bound to this workspace. Run /hipster brand use <slug> or /hipster brand ingest <source>.';
    const prof = readBrandProfile(currentSlug, env);
    if (!prof) return `HIPSTER: brand kit "${currentSlug}" not found locally.`;
    const res = verifyArtifactFileAgainstBrand(cmd.value, prof, currentMode, cwd);
    writeProjectConfig(cwd, {
      addProof: {
        flow: `Brand audit (${cmd.value} · ${currentSlug}/${res.mode})`,
        surface: res.surface,
        status: res.valid ? 'passed' : 'failed',
      },
    }, env);
    if (!res.valid) {
      const errLines = res.errors.map((e) => `${e.file}: ${e.message}`).join('; ');
      return `HIPSTER Brand Verification FAILED (${currentSlug} · ${res.mode}): ${errLines}`;
    }
    const warnNote = res.warnings.length > 0 ? ` (${res.warnings.length} advisory warning(s): ${res.warnings.map((w) => w.message).join('; ')})` : '';
    return `HIPSTER Brand Verification PASSED (${cmd.value} via ${res.surface} · ${currentSlug}/${res.mode})${warnNote}.`;
  }
  return '';
}

function handleDiagramSubcommand(cmd, cwd, env = process.env) {
  if (cmd.op === 'types') {
    return formatDiagramTypesSummary(cwd, env);
  }
  if (cmd.op === 'verify') {
    const cfg = readProjectConfig(cwd, env);
    const slug = (cfg && cfg.brand) || '';
    const mode = (cfg && cfg.brandMode) || 'strict';
    const prof = slug ? readBrandProfile(slug, env) : null;
    const res = verifyDiagramFile(cmd.value, cwd, {
      brandProfile: prof,
      brandMode: mode,
      verifyHtmlInlineScripts,
    });
    writeProjectConfig(cwd, {
      glassStatus: res.valid ? 'verified-diagram' : 'failed',
      addProof: {
        flow: `Diagram geometry & contract verify (${cmd.value})`,
        surface: res.surface,
        status: res.valid ? 'passed' : 'failed',
        exitCode: res.valid ? 0 : 1,
      },
    }, env);
    if (!res.valid) {
      const errLines = res.errors.map((e) => `${e.code}@line ${e.line}: ${e.message}`).join('; ');
      return `HIPSTER Diagram Verification FAILED (exit 1; ${res.errors.length} error(s)): ${errLines}\n\n${formatProjectContext(cwd, env)}`;
    }
    const warnNote = res.warnings.length > 0 ? ` (${res.warnings.length} warning(s): ${res.warnings.map((w) => w.message).join('; ')})` : '';
    return `HIPSTER Diagram Verification PASSED (exit 0; ${res.file}, ${res.svgCount} SVG(s), ${res.stats.nodes} node(s), ${res.stats.connectors} connector(s))${warnNote}.\n\n${formatProjectContext(cwd, env)}`;
  }
  if (cmd.op === 'import') {
    const ext = extractLegacyDiagramFile(cmd.value, cwd);
    if (!ext.valid) {
      return `HIPSTER Diagram Import FAILED: ${ext.error}`;
    }
    const nodePreview = ext.nodes.slice(0, 12).map((n) => `${n.id} ("${n.label}"${n.zone ? ` in ${n.zone}` : ''})`).join(', ');
    const edgePreview = ext.edges.slice(0, 15).map((e) => `${e.from} -[${e.label || e.style}]-> ${e.to}`).join('; ');
    return [
      `HIPSTER Diagram Import (${ext.format} -> suggested type: ${ext.suggestedType})`,
      `  Source: ${ext.file || cmd.value} · ${ext.nodes.length} node(s), ${ext.edges.length} edge(s), ${ext.zones.length} zone(s)${ext.overBudget ? ' · OVER BUDGET (split into overview + detail)' : ''}`,
      ext.zones.length ? `  Zones: ${ext.zones.join(', ')}` : '',
      nodePreview ? `  Nodes: ${nodePreview}` : '',
      edgePreview ? `  Edges: ${edgePreview}` : '',
      'Next: Follow skills/hipster-diagram/SKILL.md to redraw as standalone HTML+SVG with data-hipster-diagram="1", then run node hooks/glass.js --verify-diagram <output.html>.',
    ].filter(Boolean).join('\n');
  }
  const summary = formatDiagramTypesSummary(cwd, env);
  const taskLine = cmd.value ? `\nDiagram Request: ${cmd.value}` : '';
  return [
    'HIPSTER DIAGRAM MODE ACTIVE (`skills/hipster-diagram/SKILL.md`):',
    summary,
    'Execution checklist: mark <html data-hipster-diagram="1">, enforce active Brand Kit > User Taste > domain-grounded tokens (max 1-2 accent focal nodes, 1px borders, zero shadows), keep <= 9 nodes / <= 12 edges, follow 5-layer paint order, and verify with `node hooks/glass.js --verify-diagram <file>` before replying.',
    formatProjectContext(cwd, env),
  ].filter(Boolean).join('\n\n') + taskLine;
}

function handleSubcommand(cmd, cwd, env = process.env) {
  if (cmd.action === 'diagram') {
    return handleDiagramSubcommand(cmd, cwd, env);
  }
  if (cmd.action === 'brand') {
    return handleBrandSubcommand(cmd, cwd, env);
  }

  if (cmd.action === 'memory') {
    const enclaveId = detectWorkspaceEnclave(cwd, env);
    if (cmd.op === 'inspect') {
      const bucket = BUCKETS.includes(cmd.value) ? cmd.value : undefined;
      return formatMemoryInspectorReport({ enclaveId, bucket, env });
    }
    if (cmd.op === 'pin' || cmd.op === 'unpin') {
      const res = pinMemory(cmd.value, cmd.op === 'pin', { enclaveId, env });
      return res.ok
        ? `HIPSTER memory ${cmd.op === 'pin' ? 'pinned' : 'unpinned'} (${res.bucket}: ${res.record.id}).\n\n${formatMemoryInspectorReport({ enclaveId, env })}`
        : `HIPSTER memory ${cmd.op} failed: ${res.error}`;
    }
    if (cmd.op === 'edit') {
      const sp = String(cmd.value || '').trim().split(/\s+/);
      const id = sp[0] || '';
      const nextText = String(cmd.value || '').trim().slice(id.length).trim();
      if (!id || !nextText) return 'HIPSTER: provide id and updated text, e.g. /hipster memory edit <id> <new summary>';
      const res = editMemory(id, { summary: nextText }, { enclaveId, env });
      return res.ok
        ? `HIPSTER memory updated (${res.bucket}: ${res.record.id}).\n\n${formatMemoryInspectorReport({ enclaveId, env })}`
        : `HIPSTER memory edit blocked/failed: ${res.reason || res.error}`;
    }
    if (cmd.op === 'forget') {
      const res = forgetMemory(cmd.value, { enclaveId, env });
      return res.ok
        ? `HIPSTER memory forgotten (${res.bucket}: ${res.removedId}).\n\n${formatMemoryInspectorReport({ enclaveId, env })}`
        : `HIPSTER memory forget failed: ${res.error}`;
    }
    if (cmd.op === 'reset') {
      const raw = String(cmd.value || '').trim();
      const keepPinned = /--keep-pinned/.test(raw);
      const maybeBucket = raw.replace(/--keep-pinned/g, '').trim();
      const bucket = BUCKETS.includes(maybeBucket) ? maybeBucket : undefined;
      const res = resetMemory({ enclaveId, bucket, keepPinned, env });
      return `HIPSTER memory reset complete (scope: ${res.enclaveId}, cleared: ${res.clearedBuckets.join(', ') || 'none'}).`;
    }
    return '';
  }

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
    return `HIPSTER Live-Glass Validation Stack:\n${formatToolingSummaryLine(env)}\n\n${formatProjectContext(cwd, env)}`;
  }

  if (cmd.action === 'verify') {
    const rawVal = String(cmd.value || '').trim();
    const isMobile = /(?:^|\s)--mobile(?:\s|$)/i.test(rawVal);
    const isDom = isMobile || /(?:^|\s)--dom(?:\s|$)/i.test(rawVal);
    const targetArg = rawVal.replace(/(?:^|\s)--(?:mobile|dom)(?=\s|$)/gi, '').trim();

    if (targetArg && /\.(?:pptx|potx|docx|dotx|pdf)$/i.test(targetArg)) {
      const cfg = readProjectConfig(cwd, env);
      const slug = (cfg && cfg.brand) || '';
      const mode = (cfg && cfg.brandMode) || 'strict';
      const prof = slug ? readBrandProfile(slug, env) : null;
      if (!prof) {
        return `HIPSTER: bind a local brand kit first (/hipster brand ingest <pdf|url|folder>) to verify ${targetArg}.`;
      }
      const bRes = verifyArtifactFileAgainstBrand(targetArg, prof, mode, cwd);
      writeProjectConfig(cwd, {
        addProof: {
          flow: `Corporate artifact brand verify (${targetArg} · ${slug}/${bRes.mode})`,
          surface: bRes.surface,
          status: bRes.valid ? 'passed' : 'failed',
        },
      }, env);
      if (!bRes.valid) {
        return `HIPSTER Artifact Verification FAILED (${targetArg} · ${slug}/${bRes.mode}): ${bRes.errors.map((e) => e.message).join('; ')}`;
      }
      const warnSuffix = bRes.warnings.length ? ` (${bRes.warnings.length} warning(s): ${bRes.warnings.map((w) => w.message).join('; ')})` : '';
      return `HIPSTER Artifact Verification PASSED (${targetArg} via ${bRes.surface} · ${slug}/${bRes.mode})${warnSuffix}.`;
    }

    const worktreePortBase = resolveWorktreePortBase(env);
    if (isDom && (targetArg || worktreePortBase !== null)) {
      const liveRes = verifyLiveGlassSurface(targetArg, { root: cwd, env, viewport: isMobile ? 'mobile' : 'desktop' });
      const status = liveRes.valid ? (isMobile ? 'verified-live-mobile' : 'verified-live-dom') : 'failed';
      const portMatch = targetArg.match(/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)/i);
      const proofTargetLabel = !targetArg && worktreePortBase !== null
        ? `CREW_PORT_BASE:${worktreePortBase}`
        : (portMatch && worktreePortBase !== null
          ? `CREW_PORT_BASE:${portMatch[1]}`
          : targetArg);
      writeProjectConfig(cwd, {
        glassStatus: status,
        addProof: {
          flow: `${isMobile ? 'Mobile (390x844)' : 'Desktop (1440x900)'} live-glass check (${proofTargetLabel})`,
          surface: liveRes.surface,
          status: liveRes.valid ? 'passed' : 'failed',
          exitCode: liveRes.exitCode,
        },
      }, env);
      if (!liveRes.valid) {
        const errLines = liveRes.errors.map((e) => `line ${e.line} (${e.message})`).join('; ');
        return `HIPSTER Live-Glass (${liveRes.viewport}) Verification FAILED (exit ${liveRes.exitCode ?? 1}): ${errLines}\n\n${formatProjectContext(cwd, env)}`;
      }
      return `HIPSTER Live-Glass (${liveRes.viewport}) Verification PASSED (exit ${liveRes.exitCode ?? 0}) via ${liveRes.surface} (${liveRes.scriptsChecked} inline <script>(s), DOM rendered: ${liveRes.domRendered}).\n\n${formatProjectContext(cwd, env)}`;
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
        exitCode: res.valid ? 0 : 1,
      },
    }, env);
    if (!res.valid) {
      const errLines = res.errors.map((e) => `${e.file}:line ${e.line} (${e.message})`).join('; ');
      return `HIPSTER Live-Glass Verification FAILED (exit 1; ${res.errors.length} broken inline <script> block(s)): ${errLines}\n\n${formatProjectContext(cwd, env)}`;
    }
    return `HIPSTER Live-Glass Verification PASSED (exit 0; ${res.filesChecked} HTML file(s), ${res.scriptsChecked} inline <script> block(s) compiled cleanly via vm.Script).\n\n${formatProjectContext(cwd, env)}`;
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


function _buildActivationFullContext(input, env, ensembleInfo, level) {
  try {
    const ss = require('./session-start');
    if (typeof ss.buildFullContext === 'function') {
      const out = ss.buildFullContext(input, env, ensembleInfo, level);
      if (out) return typeof out === 'string' ? out : (typeof out.text === 'string' ? out.text : '');
    }
    if (typeof ss.buildSessionStartContext === 'function') {
      const out = ss.buildSessionStartContext(input, { ...(env || process.env), HIPSTER_LEVEL: level });
      if (out) return typeof out === 'string' ? out : (typeof out.text === 'string' ? out.text : '');
    }
    if (typeof ss.buildSessionContext === 'function') {
      const out = ss.buildSessionContext(input, { ...(env || process.env), HIPSTER_LEVEL: level });
      if (out) return typeof out === 'string' ? out : (typeof out.text === 'string' ? out.text : '');
    }
  } catch { /* fallback to rules */ }
  try {
    return typeof formatEnsembleRules === 'function'
      ? formatEnsembleRules(rules(level), ensembleInfo)
      : rules(level);
  } catch {
    return '';
  }
}

function _handleActivatedPrompt(input, env = process.env) {
  const safeInput = input && typeof input === 'object' ? input : {};
  const safeEnv = env || process.env;
  const promptText = String(safeInput.prompt || '');
  const sessionId = safeInput.session_id || safeInput.sessionId || '';
  const cwd = safeInput.cwd || process.cwd();
  const sDir = typeof stateDir === 'function' ? stateDir(safeEnv) : null;
  const ensembleInfo = detectCrewEnsemble('hipster', cwd, safeEnv);
  const isLeader = Boolean(ensembleInfo.isEnsembleLeader || !ensembleInfo.installedPeers || ensembleInfo.installedPeers.length <= 1);
  const defLvl = (typeof defaultLevel === 'function' && defaultLevel(safeEnv) !== 'off') ? defaultLevel(safeEnv) : 'full';

  // 1. Global /crew on | /crew off | /crew status toggle
  const crewCmd = _act.parseCrewCommand(promptText);
  if (crewCmd) {
    if (crewCmd.crewAction === 'on') {
      _act.writeCrewSessionState(sessionId, { enabled: true, level: crewCmd.level || defLvl }, safeEnv);
      _act.writePersonaSessionState('hipster', sessionId, { enabled: null, oneShot: false, oneShotLevel: null }, safeEnv, sDir);
      _act.clearHydrated('hipster', sessionId, sDir);
      return isLeader ? _act.formatCrewRosterBanner(ensembleInfo, crewCmd.level || defLvl) : '';
    }
    if (crewCmd.crewAction === 'off') {
      _act.writeCrewSessionState(sessionId, { enabled: false }, safeEnv);
      _act.writePersonaSessionState('hipster', sessionId, { enabled: false, level: 'off', oneShot: false }, safeEnv, sDir);
      _act.clearHydrated('hipster', sessionId, sDir);
      return isLeader
        ? 'CREW MODE OFF for this session. All personas returned to standby (use /<persona> <prompt> for one-shot tasks, /<persona> on to enable one persona, or /crew on to re-enable Crew). Confirm in one short line.'
        : '';
    }
    if (crewCmd.crewAction === 'status') {
      return isLeader ? _act.formatCrewStatusBanner(ensembleInfo, sessionId, safeEnv) : '';
    }
  }

  const cmd = parseCommand(promptText);
  const actBefore = _act.resolveActivation('hipster', sessionId, safeEnv, {
    personaStateDir: sDir,
    defaultLevelFn: typeof defaultLevel === 'function' ? defaultLevel : null,
  });

  // 2. Ordinary prompt (no /<persona> command)
  if (!cmd) {
    if (_act.isPersonaBranchSlash('hipster', ["sammy","samuel","samantha"], promptText)) {
      _act.writePersonaSessionState('hipster', sessionId, { oneShot: true, oneShotLevel: actBefore.active ? actBefore.level : defLvl }, safeEnv, sDir);
      return '';
    }
    _act.clearPersonaOneShot('hipster', sessionId, safeEnv, sDir);
    const act = _act.resolveActivation('hipster', sessionId, safeEnv, {
      personaStateDir: sDir,
      defaultLevelFn: typeof defaultLevel === 'function' ? defaultLevel : null,
    });
    if (!act.active) return '';
    if ((act.mode === 'crew' || act.mode === 'persona') && !_act.isHydrated('hipster', sessionId, sDir) && _act.matchesPersonaRelevance('hipster', promptText)) {
      _act.markHydrated('hipster', sessionId, sDir);
      return _buildActivationFullContext(safeInput, safeEnv, ensembleInfo, act.level);
    }
    return '';
  }

  // 3. One-shot ("onesie-twosie") task invocation: /<id> <prompt>
  if (typeof cmd === 'object' && cmd.action === 'oneshot') {
    const oneLevel = cmd.level || (actBefore.active ? actBefore.level : defLvl);
    _act.writePersonaSessionState('hipster', sessionId, { oneShot: true, oneShotLevel: oneLevel }, safeEnv, sDir);
    const fullCtx = _buildActivationFullContext(safeInput, safeEnv, ensembleInfo, oneLevel);
    return _act.formatOneShotHeader('Hipster', 'hipster', oneLevel) + (fullCtx ? '\n\n' + fullCtx : '');
  }

  // 4. Status query: /<id> status
  if (typeof cmd === 'object' && cmd.action === 'status') {
    return _act.formatPersonaStatusLine('Hipster', 'hipster', actBefore);
  }

  // 5. Known subcommands (map, load, memory, triage, verify, persona, share, diagram, etc.)
  if (typeof cmd === 'object' && cmd.action) {
    if (cmd.action === 'diagram' && (cmd.op === 'create' || cmd.op === 'guide')) {
      const oneLevel = actBefore.active ? actBefore.level : defLvl;
      _act.writePersonaSessionState('hipster', sessionId, { oneShot: true, oneShotLevel: oneLevel }, safeEnv, sDir);
    }
    return null; // delegate to native main() subcommand handler
  }

  // 6. Explicit enable / disable / level switch
  if (cmd === 'off') {
    _act.writePersonaSessionState('hipster', sessionId, { enabled: false, level: 'off', oneShot: false }, safeEnv, sDir);
    _act.clearHydrated('hipster', sessionId, sDir);
    try { writeLevel(sessionId, 'off', safeEnv); } catch { /* best-effort */ }
    return 'HIPSTER MODE OFF for this session (returned to standby). Confirm in one short line.';
  }
  if (cmd === 'on' || cmd === 'lite' || cmd === 'full' || cmd === 'paranoid') {
    const curLvl = actBefore.active ? actBefore.level : defLvl;
    const next = cmd === 'on' ? curLvl : cmd;
    _act.writePersonaSessionState('hipster', sessionId, { enabled: true, level: next, oneShot: false }, safeEnv, sDir);
    _act.markHydrated('hipster', sessionId, sDir);
    try { writeLevel(sessionId, next, safeEnv); } catch { /* best-effort */ }
    return null; // delegate to native main() to emit persona-flavored level confirmation + rules
  }

  return null;
}

async function main() {
  const input = await readInput();
  const _activatedOut = _handleActivatedPrompt(input, process.env);
  if (_activatedOut !== null) {
    if (_activatedOut) emitContext('UserPromptSubmit', _activatedOut);
    return;
  }
  const cmd = parseCommand(input.prompt);
  const id = input.session_id;
  const cwd = input.cwd || process.cwd();
  const current = readLevel(id);
  const sDir = stateDir();

  if (!cmd) {
    if (current === 'off') return;
    const ensembleInfo = detectCrewEnsemble('hipster', cwd, process.env);
    if (
      shouldDeferSessionStart(ensembleInfo, process.env) &&
      !isPersonaHydrated('hipster', id, sDir) &&
      matchesPersonaIntent('hipster', input.prompt)
    ) {
      markPersonaHydrated('hipster', id, sDir);
      const hydrated = buildFullHipsterContext(input, process.env, ensembleInfo, current);
      if (hydrated) emitContext('UserPromptSubmit', hydrated);
    }
    return;
  }

  if (typeof cmd === 'object' && cmd.action) {
    markPersonaHydrated('hipster', id, sDir);
    const out = await handleSubcommand(cmd, cwd, process.env);
    emitContext('UserPromptSubmit', out);
    return;
  }

  if (cmd === 'unknown') {
    emitContext(
      'UserPromptSubmit',
      `HIPSTER: unknown command or level. Use lite, full, paranoid, off, persona samuel|samantha, diagram [verify|import|types|<prompt>], brand [ingest|use|mode|set|verify|list|unbind], taste [like|avoid|ref|record|reset], memory [inspect|pin|unpin|edit|forget|reset], verify [path|--dom|--mobile], tooling, flow <text>, invariant <rule>, friction <text>, share on|off, crew, or gain. Level stays ${current}.`
    );
    return;
  }

  const next = cmd === 'on' ? (current === 'off' ? 'full' : current) : cmd;
  writeLevel(id, next);
  if (next === 'off') {
    clearPersonaHydrated('hipster', id, sDir);
  } else {
    markPersonaHydrated('hipster', id, sDir);
  }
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

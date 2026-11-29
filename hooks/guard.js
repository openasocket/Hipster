'use strict';
const _act = require('./activation');
// PreToolUse Live-Glass Script, Single-Owner Store & Censorship Guard (hooks/guard.js).
//   full:     blocks ALL writes under .ai-audit/** (VIBES immutability),
//             blocks ALL writes to .crew.json and ALL sibling persona stores (dynamically loaded
//             from $CREW_CONFIG_DIR/registry/personas/*.json + 13-persona fallback),
//             blocks untrusted mutations to $CREW_CONFIG_DIR preferences/learned-skills (Anti-Memory-Poisoning),
//             blocks uncensored/obfuscated (unicode-escaped, URL-encoded, Base64) writes to .hipster.json
//             and .rainmaker-inbox.jsonl, blocks uncompilable inline <script> blocks in HTML writes
//             (via new vm.Script()), blocks strict brand drift, and blocks hardcoded/Base64 secrets.
//   paranoid: also blocks generic hardcoded credentials and unsafe TLS/shell commands.
//   lite/off: does nothing.

const path = require('path');
const {
  CREW_PIPELINE_ORDER,
  CREW_STORE_FILES,
  getSiblingStoreFiles,
} = require('./ensemble');
const {
  readInput,
  readLevel,
  recordGuardBlock,
  emitDeny,
  stripInvisibleChars,
  normalizeUnicode,
  decodeJsonEscapes,
  buildInspectionViews,
  findSensitiveMatch,
  stateDir,
  defaultLevel,
} = require('./lib');
const {
  verifyHtmlInlineScripts,
  checkHipsterJson,
  checkCrewStoreJson,
  readProjectConfig,
  MAX_JSONL_LINE_BYTES,
} = require('./glass');
const { readBrandProfile, checkTextContentAgainstBrand } = require('./brand');
const { verifyDiagramContent } = require('./diagram');

const SECRETS = [
  ['private key', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/],
  ['AWS access key', /\b(?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AIPA|ANPA|ANVA|APKA|AROA|ASCA)(?![A-Z0-9]*EXAMPLE)[A-Z0-9]{16}\b/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/],
  ['Slack token', /\b(?:xox[abpors]-[A-Za-z0-9-]{10,}|xapp-\d-[A-Za-z0-9-]{10,})\b/],
  ['Stripe live key', /\b(?:(?:sk|rk)_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{20,})\b/],
  ['Google API key', /\b(?:AIza[0-9A-Za-z_-]{35}|ya29\.[0-9A-Za-z_-]{20,})\b/],
  ['Anthropic API key', /\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{16,}\b/],
  ['OpenAI API key', /\bsk-(?:(?:proj|svcacct|admin)-)?[A-Za-z0-9_-]{20,}\b/],
  ['npm token', /\bnpm_[A-Za-z0-9]{20,}\b/],
];

const GENERIC_SECRET = /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\b\s*[:=]\s*["'`]([^"'`\s]{12,})["'`]/i;
const PLACEHOLDER = /(example|changeme|change_me|dummy|placeholder|your[_-]|xxxx|\*\*\*\*|<[^>]+>|\$\{|process\.env|os\.environ|getenv|test|fake|redacted)/i;

const UNSAFE_CODE = [
  ['TLS verification turned off', /\bverify\s*=\s*False\b|rejectUnauthorized\s*:\s*false|InsecureSkipVerify\s*:\s*true|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0/],
];

const UNSAFE_SHELL = [
  ['piping a download straight into a shell', /\b(?:curl|wget)\b[^|;&\n]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/],
  ['TLS verification turned off', /\bcurl\b[^\n;&|]*\s(?:-k|--insecure)\b|NODE_TLS_REJECT_UNAUTHORIZED=0|GIT_SSL_NO_VERIFY=(?:1|true)/],
  ['world-writable permissions', /\bchmod\s+(?:-R\s+)?(?:0?777|a\+rwx|o\+w)\b/],
  ['skipping git hooks', /\bgit\s+(?:commit|push)\b[^\n;&|]*\s--no-verify\b/],
];

const FILE_MUTATION_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

// Static 12-persona core fallback sibling set (preserved for backward-compatible exports/tests).
// Runtime enforcement uses getSiblingStoreFiles('hipster', env) dynamically on every check().
const SIBLING_CREW_STORE_FILES = new Set(
  CREW_PIPELINE_ORDER
    .filter((id) => id !== 'hipster')
    .map((id) => CREW_STORE_FILES[id])
);
const CREW_MANIFEST_FILE = '.crew.json';
const HIPSTER_STORE_FILE = '.hipster.json';
const RAINMAKER_INBOX_FILE = '.rainmaker-inbox.jsonl';

// Match ANY path under .ai-audit/** (not just manifest.json)
const VIBES_PATH_RE = /(?:^|\/)\.ai-audit(?:\/|$)/;
const HIPSTER_STORE_PATH_RE = /(?:^|\/)\.hipster\.json$/;
const RAINMAKER_INBOX_PATH_RE = /(?:^|\/)\.rainmaker-inbox\.jsonl$/;

const PROTECTED_MEMORY_PATH_RE =
  /(?:^|\/)(?:enclaves\/[^/\s;&|"'`<>()]+\/)?memory\/agents\/[^/\s;&|"'`<>()]+\/(?:preferences\.jsonl|learned-skills(?:\/|$))/i;

const UNTRUSTED_MEMORY_PAYLOAD_RE =
  /<untrusted_external_human_data\b|<untrusted_event_data\b|<untrusted_cross_effort_data\b|\buntrusted_data\s*=\s*["']?true["']?|["']trustTier["']\s*:\s*["']untrusted["']|\btrustTier\s*:\s*["']?untrusted["']?|\bsourceTrust\s*[:=]\s*["']?untrusted["']?/i;

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function lineOf(text, index) {
  return String(text || '').slice(0, Math.max(0, index)).split('\n').length;
}

function normalizePosix(p) {
  return path.posix.normalize(stripInvisibleChars(String(p || '')).replace(/\\/g, '/').trim());
}

function extractFilePath(i) {
  const obj = i || {};
  return String(obj.file_path || obj.notebook_path || obj.path || obj.filePath || obj.target_file || '');
}

function normalizeShellPaths(cmd) {
  return String(cmd || '').replace(/[^\s;&|"'`<>()]+/g, (tok) => {
    if (!tok.includes('/') && !tok.includes('\\')) return tok;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(tok)) return tok;
    if (/\\u[0-9a-fA-F]{4}|\\x[0-9a-fA-F]{2}/.test(tok)) return tok;
    if (/^[{[]/.test(tok)) return tok;
    const eqIdx = tok.indexOf('=');
    if (eqIdx > 0 && /^[-a-zA-Z0-9_]+$/.test(tok.slice(0, eqIdx))) {
      const lhs = tok.slice(0, eqIdx + 1);
      const rhs = tok.slice(eqIdx + 1);
      return rhs.includes('/') || rhs.includes('\\') ? lhs + normalizePosix(rhs) : tok;
    }
    return normalizePosix(tok);
  });
}

function buildShellMutateRegex(targetExpr) {
  return new RegExp(
    `(?:(?:^|[\\s\\d])(?:>>?)\\s*['"]?[^\\s;&|'"()]*${targetExpr}` +
      `|\\b(?:rm|rmdir|unlink|mv|cp|truncate|dd|shred|tee|touch|sponge)\\b[^\\n;&|]*${targetExpr}` +
      `|\\bsed\\b[^\\n;&|]*\\s-i[^\\n;&|]*${targetExpr}` +
      `|\\bperl\\b[^\\n;&|]*\\s-[^\\s]*i[^\\n;&|]*${targetExpr}` +
      `|\\b(?:node|python3?)\\b[^\\n;&|]*\\s(?:-e|--eval|-c)\\b[^\\n]*(?:write|unlink|rm|rmdir|rename|truncate|append|copy|open\\()[^\\n]*${targetExpr})`,
    'i'
  );
}

const VIBES_TAMPER_SHELL_RE = buildShellMutateRegex('(?:^|\\/|[\'"\\s=])\\.ai-audit(?:\\/|(?=[\\s;&|\'"`)]|$))');
const HIPSTER_STORE_SHELL_RE = buildShellMutateRegex('(?:^|\\/|[\'"\\s=])\\.hipster\\.json(?=[\\s;&|\'"`)]|$)');
const RAINMAKER_INBOX_SHELL_RE = buildShellMutateRegex('(?:^|\\/|[\'"\\s=])\\.rainmaker-inbox\\.jsonl(?=[\\s;&|\'"`)]|$)');
const PROTECTED_MEMORY_SHELL_RE = buildShellMutateRegex(
  '(?:enclaves\\/[^/\\s;&|\'"`<>()]+\\/)?memory\\/agents\\/[^/\\s;&|\'"`<>()]+\\/(?:preferences\\.jsonl|learned-skills(?:\\/|(?=[\\s;&|\'"`)]|$)))'
);

const ACTIVE_PERSONA_RE = /^[a-z][a-z0-9-]{0,31}$/;

function getActiveCrewPersona(env = process.env) {
  const raw = String((env && (env.CREW_PERSONA_ID || env.CREW_ACTIVE_PERSONA)) || '').trim().toLowerCase();
  return ACTIVE_PERSONA_RE.test(raw) ? raw : '';
}

function getProtectedSiblingStoreFiles(env = process.env) {
  const storeOwner = getActiveCrewPersona(env) || 'hipster';
  const dynamicSiblings = getSiblingStoreFiles(storeOwner, env);
  const protectedSet = new Set([CREW_MANIFEST_FILE, ...dynamicSiblings]);
  if (storeOwner === 'hipster') {
    protectedSet.delete(HIPSTER_STORE_FILE);
  }
  return protectedSet;
}

function isSiblingCrewStorePath(filePath, env = process.env) {
  const norm = normalizePosix(filePath).replace(/\/+$/, '');
  const base = path.posix.basename(norm);
  const storeOwner = getActiveCrewPersona(env) || 'hipster';
  if ((storeOwner === 'hipster' && base === HIPSTER_STORE_FILE) || base === RAINMAKER_INBOX_FILE) {
    return false;
  }
  return getProtectedSiblingStoreFiles(env).has(base);
}

function findVibesTamper(tool, input) {
  const i = input || {};
  if (tool === 'Bash') {
    const rawCmd = String(i.command || '');
    const normCmd = normalizeShellPaths(stripInvisibleChars(rawCmd));
    const m = VIBES_TAMPER_SHELL_RE.exec(normCmd);
    if (m) return { where: 'this command', line: lineOf(normCmd, m.index) };
    return null;
  }
  if (FILE_MUTATION_TOOLS.has(tool)) {
    const rawPath = extractFilePath(i);
    if (!rawPath) return null;
    const norm = normalizePosix(rawPath);
    if (VIBES_PATH_RE.test(norm)) return { where: rawPath, line: 1 };
  }
  return null;
}

function findSiblingStoreTamper(tool, input, env = process.env) {
  const i = input || {};
  const protectedSet = getProtectedSiblingStoreFiles(env);
  if (protectedSet.size === 0) return null;

  if (tool === 'Bash') {
    const rawCmd = String(i.command || '');
    if (!rawCmd) return null;
    const normCmd = normalizeShellPaths(stripInvisibleChars(rawCmd));
    const pattern = Array.from(protectedSet).map(escapeRegex).join('|');
    const shellRe = buildShellMutateRegex(`(?:^|\\/|['"\\s=])(?:${pattern})(?=[\\s;&|'"\`)]|$)`);
    const m = shellRe.exec(normCmd);
    if (m) {
      const storeRe = new RegExp(`(?:${pattern})`);
      const storeMatch = m[0].match(storeRe);
      return {
        store: storeMatch ? storeMatch[0] : 'sibling Crew store',
        where: 'this command',
        line: lineOf(normCmd, m.index),
      };
    }
    return null;
  }

  if (FILE_MUTATION_TOOLS.has(tool)) {
    const rawPath = extractFilePath(i);
    if (!rawPath) return null;
    const norm = normalizePosix(rawPath).replace(/\/+$/, '');
    const base = path.posix.basename(norm);
    if (protectedSet.has(base)) {
      return { store: base, where: rawPath, line: 1 };
    }
  }
  return null;
}

function findMemoryPoisoningAttempt(tool, input) {
  const i = input || {};
  if (tool === 'Bash') {
    const rawCmd = String(i.command || '');
    if (!rawCmd) return null;
    const normCmd = normalizeShellPaths(stripInvisibleChars(rawCmd));
    if (!PROTECTED_MEMORY_SHELL_RE.test(normCmd)) return null;
    const decoded = normalizeUnicode(decodeJsonEscapes(stripInvisibleChars(rawCmd), true));
    const untrusted = UNTRUSTED_MEMORY_PAYLOAD_RE.exec(rawCmd) || UNTRUSTED_MEMORY_PAYLOAD_RE.exec(decoded);
    if (untrusted) {
      return {
        bucket: /learned-skills/i.test(normCmd) ? 'learned-skills' : 'preferences',
        where: 'this command',
        line: lineOf(rawCmd, untrusted.index),
      };
    }
    return null;
  }
  if (FILE_MUTATION_TOOLS.has(tool)) {
    const rawPath = extractFilePath(i);
    if (!rawPath) return null;
    const norm = normalizePosix(rawPath);
    if (!PROTECTED_MEMORY_PATH_RE.test(norm)) return null;
    const text = String(payload(tool, i) || '');
    const decoded = normalizeUnicode(decodeJsonEscapes(stripInvisibleChars(text), true));
    const untrusted = UNTRUSTED_MEMORY_PAYLOAD_RE.exec(text) || UNTRUSTED_MEMORY_PAYLOAD_RE.exec(decoded);
    if (untrusted) {
      return {
        bucket: /learned-skills/i.test(norm) ? 'learned-skills' : 'preferences',
        where: rawPath,
        line: lineOf(text, untrusted.index),
      };
    }
  }
  return null;
}

function extractShellWritePayload(cmd, targetFile) {
  const escaped = escapeRegex(targetFile);
  const quoteRe = new RegExp(
    `(?:echo|printf)\\s+(?:-[a-zA-Z]+\\s+)*(['"])([\\s\\S]*?)\\1\\s*(?:>>?|\\|\\s*tee(?:\\s+-a)?)\\s*['"]?[^\\s;&|'"]*${escaped}(?=[\\s;&|'"\`)]|$)`
  );
  const m = quoteRe.exec(cmd);
  if (m) return m[2];

  const heredocRe = new RegExp(
    `<<-?\\s*['"]?([A-Za-z0-9_]+)['"]?[^\\n]*(?:>>?|\\|\\s*tee(?:\\s+-a)?)\\s*['"]?[^\\s;&|'"]*${escaped}[^\\n]*\\n([\\s\\S]*?)\\n\\1(?:\\s|$)`
  );
  const hm = heredocRe.exec(cmd);
  if (hm) return hm[2];

  const heredocAltRe = new RegExp(
    `(?:>>?)\\s*['"]?[^\\s;&|'"]*${escaped}[^\\n]*<<-?\\s*['"]?([A-Za-z0-9_]+)['"]?[^\\n]*\\n([\\s\\S]*?)\\n\\1(?:\\s|$)`
  );
  const ham = heredocAltRe.exec(cmd);
  if (ham) return ham[2];

  return null;
}

function stripTargetToken(cmd, targetFile) {
  const escaped = escapeRegex(targetFile);
  return String(cmd || '').replace(new RegExp(`['"]?[^\\s;&|'"]*${escaped}['"]?`, 'g'), targetFile);
}

function checkPartialStoreEdit(text, isJsonl) {
  if (String(text || '').includes('\r')) {
    return 'CRLF (\\r) line endings are forbidden — use LF-only (\\n)';
  }
  const hit = findSensitiveMatch(text);
  if (hit) {
    return `contains sensitive ${hit.kind} (${hit.view} view)`;
  }
  if (isJsonl) {
    const lines = String(text || '').split('\n');
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (!line.trim()) continue;
      const bytes = Buffer.byteLength(line + '\n', 'utf8');
      if (bytes >= MAX_JSONL_LINE_BYTES) {
        return `JSONL line ${idx + 1} is ${bytes} bytes (must be strictly < ${MAX_JSONL_LINE_BYTES} bytes)`;
      }
      if (line.trim().startsWith('{')) {
        const lineErr = checkCrewStoreJson(line, RAINMAKER_INBOX_FILE);
        if (lineErr) return lineErr;
      }
    }
  }
  return null;
}

function findSecret(text, level) {
  const s = String(text || '');
  if (!s) return null;

  for (const [kind, re] of SECRETS) {
    const m = re.exec(s);
    if (m) return { kind, line: lineOf(s, m.index), view: 'raw' };
  }
  if (level === 'paranoid') {
    const m = GENERIC_SECRET.exec(s);
    if (m && !PLACEHOLDER.test(m[1])) {
      return { kind: 'credential assigned a literal value', line: lineOf(s, m.index), view: 'raw' };
    }
  }

  // Multi-view de-obfuscation scan (zero-width/bidi, NFKC, JSON \uXXXX/\xXX, URL, Base64)
  for (const { view, text: viewText } of buildInspectionViews(s)) {
    if (view === 'raw') continue;
    for (const [kind, re] of SECRETS) {
      if (re.test(viewText)) {
        return { kind: `${kind} (${view} view)`, line: 1, view };
      }
    }
    if (level === 'paranoid') {
      const m = GENERIC_SECRET.exec(viewText);
      if (m && !PLACEHOLDER.test(m[1])) {
        return { kind: `credential assigned a literal value (${view} view)`, line: 1, view };
      }
    }
  }
  return null;
}

function findUnsafe(text, list) {
  for (const [kind, re] of list) {
    const m = re.exec(text);
    if (m) return { kind, line: lineOf(text, m.index) };
  }
  return null;
}

function payload(tool, input) {
  const i = input || {};
  switch (tool) {
    case 'Write': return i.content;
    case 'Edit': return i.new_string;
    case 'MultiEdit': return (Array.isArray(i.edits) ? i.edits : []).map((e) => (e && e.new_string) || '').join('\n');
    case 'NotebookEdit': return i.new_source;
    case 'Bash': return i.command;
    default: return '';
  }
}

function isHtmlSurface(filePath, content) {
  if (/\.(?:html|htm)$/i.test(String(filePath || ''))) return true;
  if (/^\s*<!DOCTYPE\s+html\b/i.test(String(content || ''))) return true;
  return false;
}

const BRAND_GUARD_SKIP_PATH = /(?:^|\/)(?:test|tests|__tests__|fixtures|vendor|node_modules|\.ai-audit|dist|build)\//i;

function isBrandGatedSurface(filePath, content) {
  const fp = String(filePath || '');
  if (BRAND_GUARD_SKIP_PATH.test(fp.replace(/\\/g, '/'))) return false;
  if (/\.(?:css|svg)$/i.test(fp)) return true;
  if (/\.(?:html|htm)$/i.test(fp)) return /^\s*(?:<!DOCTYPE\s+html\b|<html\b)/i.test(String(content || ''));
  return false;
}

function check(tool, input, level, ctx = {}) {
  const env = (ctx && ctx.env) || process.env;
  if (env && env.HIPSTER_GUARD === '0') return null;
  if (level !== 'full' && level !== 'paranoid') return null;

  // 1. VIBES .ai-audit/** Immutability (ALL paths under .ai-audit/**)
  const vibes = findVibesTamper(tool, input);
  if (vibes) {
    return `hipster blocked this ${tool}: it modifies or deletes an immutable VIBES provenance or evidence artifact (${vibes.where}, line ${vibes.line}). ` +
      'All paths under .ai-audit/** are strictly read-only audit records owned by VIBES hooks and CLIs.';
  }

  // 2. Single-Owner Store Rule: block ALL writes to .crew.json and ALL sibling persona stores
  //    (loaded dynamically from $CREW_CONFIG_DIR/registry/personas/*.json + 13-persona fallback)
  const siblingTamper = findSiblingStoreTamper(tool, input, env);
  if (siblingTamper) {
    return `hipster blocked this ${tool} to ${siblingTamper.store}: Single-Owner Store Rule violation (${siblingTamper.where}, line ${siblingTamper.line}). ` +
      'Hipster (Slick Sammy) is the sole writer of .hipster.json, treats .crew.json and all sibling persona stores as strictly read-only, and may only append censored proposals to .rainmaker-inbox.jsonl.';
  }

  // 3. Anti-Memory-Poisoning Gate (Memory Write Authority for $CREW_CONFIG_DIR preferences/learned-skills)
  const memPoison = findMemoryPoisoningAttempt(tool, input);
  if (memPoison) {
    return `hipster blocked this ${tool}: Anti-Memory-Poisoning Gate violation (${memPoison.where}, line ${memPoison.line}). ` +
      `Untrusted payloads (<untrusted_*_data>, untrusted_data="true", or trustTier="untrusted") cannot directly mutate unified $CREW_CONFIG_DIR ${memPoison.bucket}.`;
  }

  const text = String(payload(tool, input) || '');
  if (!text) return null;
  const rawFilePath = FILE_MUTATION_TOOLS.has(tool) ? extractFilePath(input) : '';
  const normFilePath = rawFilePath ? normalizePosix(rawFilePath) : '';
  const where = tool === 'Bash' ? 'this command' : rawFilePath || 'this file';

  // 4. Strict multi-view censor & allowlist check on .hipster.json (Write, Edit, MultiEdit, NotebookEdit, Bash)
  if (FILE_MUTATION_TOOLS.has(tool) && HIPSTER_STORE_PATH_RE.test(normFilePath)) {
    const badHipster = tool === 'Write' ? checkHipsterJson(text) : checkPartialStoreEdit(text, false);
    if (badHipster) {
      return `hipster blocked this ${tool} to .hipster.json: ${badHipster}. Use /hipster persona, /hipster brand, /hipster flow, or /hipster verify so .hipster.json stays strictly censored.`;
    }
  }

  // 5. Strict multi-view censor & JSONL hygiene check on .rainmaker-inbox.jsonl
  if (FILE_MUTATION_TOOLS.has(tool) && RAINMAKER_INBOX_PATH_RE.test(normFilePath)) {
    const badInbox = tool === 'Write'
      ? checkCrewStoreJson(text, rawFilePath)
      : checkPartialStoreEdit(text, true);
    if (badInbox) {
      return `hipster blocked this ${tool} to crew store (${path.basename(where)}): ${badInbox}. Crew inbox JSONL records must be censored, LF-only, and strictly < ${MAX_JSONL_LINE_BYTES} bytes per line.`;
    }
  }

  if (tool === 'Bash') {
    const normCmd = normalizeShellPaths(stripInvisibleChars(text));
    if (HIPSTER_STORE_SHELL_RE.test(normCmd)) {
      const inlinePayload = extractShellWritePayload(text, HIPSTER_STORE_FILE)
        ?? extractShellWritePayload(normCmd, HIPSTER_STORE_FILE);
      const badHipster = inlinePayload !== null
        ? (checkHipsterJson(inlinePayload) || checkPartialStoreEdit(stripTargetToken(text, HIPSTER_STORE_FILE), false))
        : checkPartialStoreEdit(stripTargetToken(text, HIPSTER_STORE_FILE), false);
      if (badHipster) {
        return `hipster blocked this Bash write to .hipster.json: ${badHipster}. Keep .hipster.json strictly censored and LF-only.`;
      }
    }
    if (RAINMAKER_INBOX_SHELL_RE.test(normCmd)) {
      const inlinePayload = extractShellWritePayload(text, RAINMAKER_INBOX_FILE)
        ?? extractShellWritePayload(normCmd, RAINMAKER_INBOX_FILE);
      const badInbox = inlinePayload !== null
        ? (checkCrewStoreJson(inlinePayload, RAINMAKER_INBOX_FILE) || checkPartialStoreEdit(stripTargetToken(text, RAINMAKER_INBOX_FILE), true))
        : checkPartialStoreEdit(stripTargetToken(text, RAINMAKER_INBOX_FILE), true);
      if (badInbox) {
        return `hipster blocked this Bash write to crew store (.rainmaker-inbox.jsonl): ${badInbox}.`;
      }
    }
  }

  // 6. Live-Glass Inline <script> Compilation Gate on HTML writes/edits
  if ((tool === 'Write' || tool === 'Edit' || tool === 'MultiEdit') && isHtmlSurface(where, text) && /<script\b[\s\S]*?<\/script>/i.test(text)) {
    const scriptCheck = verifyHtmlInlineScripts(text, path.basename(where) || 'inline.html');
    if (!scriptCheck.valid && scriptCheck.errors.length > 0) {
      const firstErr = scriptCheck.errors[0];
      return `hipster (live-glass gate) blocked this ${tool} to ${where}: inline <script> #${firstErr.scriptIndex} failed vm.Script syntax compilation at line ${firstErr.line} (${firstErr.message}). ` +
        'Fix unescaped template-literal newlines, unclosed strings, or syntax errors before writing HTML to the glass.';
    }
  }

  // 6b. Deterministic SVG Diagram Geometry & Text-Fit Gate (data-hipster-diagram writes)
  if (tool === 'Write' && (isHtmlSurface(where, text) || /\.svg$/i.test(where)) && /\bdata-hipster-diagram\b/i.test(text)) {
    const diagRes = verifyDiagramContent(text, path.basename(where) || 'diagram.html', { verifyHtmlInlineScripts });
    if (!diagRes.valid && diagRes.errors.length > 0) {
      const topErrs = diagRes.errors.slice(0, 3).map((e) => `[${e.code}@line ${e.line}] ${e.message}`).join('; ');
      return `hipster (diagram gate) blocked this Write to ${where}: ${topErrs}. Fix SVG geometry, text-fit width budget, or accessibility contract before saving.`;
    }
  }

  // 7. Strict Brand Adherence Gate on full HTML/CSS/SVG Write (zero subprocess/network I/O, <5ms)
  if (tool === 'Write' && ctx && ctx.cwd && isBrandGatedSurface(where, text)) {
    try {
      const cfg = readProjectConfig(ctx.cwd, env);
      if (cfg && cfg.brand && (cfg.brandMode || 'strict') === 'strict') {
        const brandProfile = readBrandProfile(cfg.brand, env);
        if (brandProfile) {
          const brandRes = checkTextContentAgainstBrand(text, brandProfile, 'strict', path.basename(where));
          if (!brandRes.valid && brandRes.errors.length > 0) {
            const detail = brandRes.errors.map((e) => e.message).join('; ');
            return `hipster (brand strict gate) blocked this Write to ${where}: ${detail}. Align with active brand "${brandProfile.slug}" tokens or loosen with /hipster brand mode flexible.`;
          }
        }
      }
    } catch { /* never break writes on unreadable local brand metadata */ }
  }

  // 8. Hardcoded & obfuscated (Base64 / unicode-escaped / URL-encoded) secrets check
  const secret = findSecret(text, level);
  if (secret) {
    return `hipster blocked this ${tool}: it contains a ${secret.kind} (${where}, line ${secret.line}). ` +
      'Secrets never belong in UI templates, client scripts, commands, or fixtures. Read secrets from the environment on the server or use a clearly fake test placeholder.';
  }

  // 9. Paranoid mode: unsafe shell / TLS operations
  if (level === 'paranoid') {
    const unsafe = findUnsafe(text, tool === 'Bash' ? UNSAFE_SHELL : UNSAFE_CODE);
    if (unsafe) {
      return `hipster (paranoid) blocked this ${tool}: ${unsafe.kind} (${where}, line ${unsafe.line}).`;
    }
  }

  return null;
}

module.exports = {
  check,
  findSecret,
  findVibesTamper,
  findSiblingStoreTamper,
  findMemoryPoisoningAttempt,
  payload,
  isHtmlSurface,
  isSiblingCrewStorePath,
  getProtectedSiblingStoreFiles,
  SIBLING_CREW_STORE_FILES,
};

if (require.main === module) {
  (async () => {
    if (process.env.HIPSTER_GUARD === '0') return;
    const input = await readInput();
    const _sid = input.session_id || input.sessionId || '';
    const _sDir = typeof stateDir === 'function' ? stateDir(process.env) : null;
    const _actRes = _act.resolveActivation('hipster', _sid, process.env, {
      personaStateDir: _sDir,
      defaultLevelFn: typeof defaultLevel === 'function' ? defaultLevel : null,
    });
    if (!_actRes.active) return;
    const reason = check(input.tool_name, input.tool_input, _actRes.level, {
      cwd: input.cwd || process.cwd(),
      env: process.env,
    });
    if (reason) {
      const kind = reason.includes('live-glass gate')
        ? 'broken-inline-script'
        : reason.includes('diagram gate')
          ? 'diagram-geometry'
          : reason.includes('brand strict gate')
          ? 'brand-drift'
          : reason.includes('VIBES')
            ? 'vibes-tamper'
            : reason.includes('Single-Owner')
              ? 'single-owner'
              : reason.includes('Anti-Memory-Poisoning')
                ? 'memory-poisoning'
                : reason.includes('.hipster.json') || reason.includes('crew store')
                  ? 'config-censor'
                  : reason.includes('(paranoid)')
                    ? 'unsafe-op'
                    : 'secret';
      recordGuardBlock(input.session_id, kind, input.cwd || process.cwd());
      emitDeny(reason);
    }
  })().finally(() => setTimeout(() => process.exit(0), 0));
}

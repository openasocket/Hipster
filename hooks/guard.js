'use strict';
// PreToolUse Live-Glass Script & Censorship Guard (hooks/guard.js).
//   full:     blocks uncompilable inline <script> blocks in HTML writes (via new vm.Script()),
//             hardcoded secrets, uncensored .hipster.json & Crew store writes, and VIBES .ai-audit/ tampering.
//   paranoid: also blocks generic hardcoded credentials, unsafe TLS/shell commands, and missing <img alt> attributes in HTML writes.
//   lite/off: does nothing.

const path = require('path');
const { CREW_PIPELINE_ORDER, CREW_STORE_FILES } = require('./ensemble');
const { readInput, readLevel, recordGuardBlock, emitDeny } = require('./lib');
const { verifyHtmlInlineScripts, checkHipsterJson, checkCrewStoreJson } = require('./glass');

const SECRETS = [
  ['private key', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/],
  ['AWS access key', /\b(?:AKIA|ASIA)(?![A-Z0-9]*EXAMPLE)[A-Z0-9]{16}\b/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['Stripe live key', /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Anthropic API key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['OpenAI API key', /\bsk-[A-Za-z0-9_-]*T3BlbkFJ[A-Za-z0-9_-]+/],
  ['npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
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

const VIBES_IMMUTABLE_PATH = /(?:^|\/)\.ai-audit\/(?:manifest\.json|annotations\.jsonl|audit\.db[^/]*|\.session_state\.json|\.pending[^/]*|(?:blobs|attestations|incidents|evidence|wal)(?:\/|$))/;
const VIBES_TAMPER_SHELL = /\b(?:rm|rmdir|unlink|mv|cp|truncate|dd|shred|tee)\b[^\n;&|]*\.ai-audit(?:\/(?:manifest\.json|annotations\.jsonl|audit\.db|\.session_state\.json|blobs|attestations|incidents|evidence|wal))?(?=\s|$|[;&|"'`])|(?:>|>>)\s*['"]?[^\s;&|'"]*\.ai-audit\/(?:manifest\.json|annotations\.jsonl|audit\.db|\.session_state\.json|blobs|attestations|incidents|evidence|wal)\b|\bsed\b[^\n;&|]*\s-i\b[^\n;&|]*\.ai-audit\//;

const SIBLING_CREW_STORE_FILES = new Set(
  CREW_PIPELINE_ORDER
    .filter((id) => id !== 'hipster')
    .map((id) => CREW_STORE_FILES[id])
);
const RAINMAKER_INBOX_FILE = '.rainmaker-inbox.jsonl';

function isSiblingCrewStorePath(filePath) {
  const norm = normalizePosix(filePath).replace(/\/+$/, '');
  const base = path.posix.basename(norm);
  return SIBLING_CREW_STORE_FILES.has(base) || base === RAINMAKER_INBOX_FILE;
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

function normalizePosix(p) {
  return path.posix.normalize(String(p || '').replace(/\\/g, '/').trim());
}

function findVibesTamper(tool, input) {
  const i = input || {};
  if (tool === 'Bash') {
    const rawCmd = String(i.command || '');
    const normCmd = rawCmd.replace(/\.ai-audit(?:\/[^\s;&|"'`]+)+/g, (m) => normalizePosix(m));
    const m = VIBES_TAMPER_SHELL.exec(normCmd);
    if (m) return { where: 'this command', line: lineOf(normCmd, m.index) };
    return null;
  }
  if (tool === 'Write' || tool === 'Edit' || tool === 'MultiEdit' || tool === 'NotebookEdit') {
    const rawPath = String(i.file_path || i.notebook_path || '');
    if (!rawPath) return null;
    const norm = normalizePosix(rawPath);
    if (VIBES_IMMUTABLE_PATH.test(norm)) return { where: rawPath, line: 1 };
  }
  return null;
}

function findSecret(text, level) {
  for (const [kind, re] of SECRETS) {
    const m = re.exec(text);
    if (m) return { kind, line: lineOf(text, m.index) };
  }
  if (level === 'paranoid') {
    const m = GENERIC_SECRET.exec(text);
    if (m && !PLACEHOLDER.test(m[1])) return { kind: 'credential assigned a literal value', line: lineOf(text, m.index) };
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
    case 'MultiEdit': return (i.edits || []).map((e) => e && e.new_string).join('\n');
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

function check(tool, input, level) {
  if (level !== 'full' && level !== 'paranoid') return null;

  const vibes = findVibesTamper(tool, input);
  if (vibes) {
    return `hipster blocked this ${tool}: it modifies or deletes an immutable VIBES provenance or evidence artifact (${vibes.where}, line ${vibes.line}). ` +
      'Files under .ai-audit/ (manifest.json, annotations.jsonl, blobs/, attestations/, incidents/, evidence/, audit.db) are content-addressed audit records owned by VIBES hooks and CLIs.';
  }

  const text = String(payload(tool, input) || '');
  if (!text) return null;
  const where = tool === 'Bash' ? 'this command' : `${(input && (input.file_path || input.notebook_path)) || 'this file'}`;

  // 1. Censor check on .hipster.json
  if ((tool === 'Write' || tool === 'Edit') && /(?:^|[\\/])\.hipster\.json$/.test(where)) {
    const badHipster = tool === 'Write' ? checkHipsterJson(text) : checkCrewStoreJson(text, where);
    if (badHipster) {
      return `hipster blocked this ${tool} to .hipster.json: ${badHipster}. Use /hipster persona, /hipster flow, or /hipster verify so .hipster.json stays strictly censored.`;
    }
  }

  // 2. Censor check on sibling 13-Persona Crew Universe stores (.<id>.json except .hipster.json, plus .rainmaker-inbox.jsonl)
  if ((tool === 'Write' || tool === 'Edit' || tool === 'MultiEdit') && isSiblingCrewStorePath(where)) {
    const badCrew = tool === 'Write'
      ? checkCrewStoreJson(text, where)
      : checkCrewStoreJson(JSON.stringify({ patch: text }), 'patch.json');
    if (badCrew) {
      return `hipster blocked this ${tool} to crew store (${path.basename(where)}): ${badCrew}. Crew stores must never contain secrets, URLs, internal hostnames, IPs, or absolute local paths.`;
    }
  }

  // 3. Live-Glass Inline <script> Compilation Gate on HTML writes/edits
  if ((tool === 'Write' || tool === 'Edit' || tool === 'MultiEdit') && isHtmlSurface(where, text) && /<script\b[\s\S]*?<\/script>/i.test(text)) {
    const scriptCheck = verifyHtmlInlineScripts(text, path.basename(where) || 'inline.html');
    if (!scriptCheck.valid && scriptCheck.errors.length > 0) {
      const firstErr = scriptCheck.errors[0];
      return `hipster (live-glass gate) blocked this ${tool} to ${where}: inline <script> #${firstErr.scriptIndex} failed vm.Script syntax compilation at line ${firstErr.line} (${firstErr.message}). ` +
        'Fix unescaped template-literal newlines, unclosed strings, or syntax errors before writing HTML to the glass.';
    }
  }

  // 4. Hardcoded secrets check
  const secret = findSecret(text, level);
  if (secret) {
    return `hipster blocked this ${tool}: it contains a ${secret.kind} (${where}, line ${secret.line}). ` +
      'Secrets never belong in UI templates, client scripts, commands, or fixtures. Read secrets from the environment on the server or use a clearly fake test placeholder.';
  }

  // 5. Paranoid mode: unsafe shell / TLS operations
  if (level === 'paranoid') {
    const unsafe = findUnsafe(text, tool === 'Bash' ? UNSAFE_SHELL : UNSAFE_CODE);
    if (unsafe) {
      return `hipster (paranoid) blocked this ${tool}: ${unsafe.kind} (${where}, line ${unsafe.line}).`;
    }
  }

  return null;
}

module.exports = { check, findSecret, findVibesTamper, payload, isHtmlSurface, isSiblingCrewStorePath, SIBLING_CREW_STORE_FILES };

if (require.main === module) {
  (async () => {
    if (process.env.HIPSTER_GUARD === '0') return;
    const input = await readInput();
    const reason = check(input.tool_name, input.tool_input, readLevel(input.session_id));
    if (reason) {
      const kind = reason.includes('live-glass gate')
        ? 'broken-inline-script'
        : reason.includes('VIBES')
          ? 'vibes-tamper'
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

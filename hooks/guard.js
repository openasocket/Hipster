'use strict';
const fs = require('fs');
const _act = require('./activation');
// PreToolUse Live-Glass Script, Single-Owner Store & Censorship Guard (hooks/guard.js).
//   full:     blocks ALL writes/links under .ai-audit/** (VIBES immutability, incl. symlink realpath & ln -s),
//             blocks ALL writes/links to .crew.json and ALL sibling persona stores (dynamically loaded
//             from $CREW_CONFIG_DIR/registry/personas/*.json + 13-persona fallback),
//             blocks untrusted mutations to $CREW_CONFIG_DIR preferences/learned-skills (Anti-Memory-Poisoning),
//             blocks uncensored/obfuscated (unicode-escaped, URL-encoded, Base64) writes to .hipster.json
//             and .rainmaker-inbox.jsonl, blocks uncompilable inline <script> blocks in HTML writes
//             (via new vm.Script()), blocks strict brand drift, blocks hardcoded/Base64/generic secrets (EL-04),
//             and blocks unsafe shell commands (EL-04) across Claude, Codex apply_patch, and Grok tools.
//   paranoid: also blocks unsafe TLS disable patterns in code writes.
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
  decodeUrlPercent,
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
const PLACEHOLDER = /(example|changeme|change_me|dummy|placeholder|your[_-]|xxxx|\*\*\*\*|<[^<>]+>|\$\{|process\.env|os\.environ|getenv|test|fake|redacted)/i;

const UNSAFE_CODE = [
  ['TLS verification turned off', /\bverify\s*=\s*False\b|rejectUnauthorized\s*:\s*false|InsecureSkipVerify\s*:\s*true|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0|CURLOPT_SSL_VERIFYPEER\s*,\s*(?:false|0)/],
];

const UNSAFE_SHELL_KINDS = [
  'piping a download straight into a shell',
  'TLS verification turned off',
  'world-writable permissions',
  'skipping git hooks',
];

function splitShellChainsAndPipes(line) {
  const chains = [];
  let curChain = [];
  let curStage = '';
  let quote = null;
  let esc = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    const next = line[i + 1];
    if (esc) { curStage += ch; esc = false; continue; }
    if (ch === '\\' && quote !== "'") { curStage += ch; esc = true; continue; }
    if (quote) { curStage += ch; if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; curStage += ch; continue; }
    if (ch === ';') {
      curChain.push(curStage);
      chains.push(curChain);
      curChain = [];
      curStage = '';
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      curChain.push(curStage);
      chains.push(curChain);
      curChain = [];
      curStage = '';
      i += 1;
      continue;
    }
    if (ch === '|' && next !== '>' && (i === 0 || line[i - 1] !== '>')) {
      curChain.push(curStage);
      curStage = '';
      continue;
    }
    curStage += ch;
  }
  curChain.push(curStage);
  chains.push(curChain);
  return chains;
}

function findUnsafeShell(text) {
  const lines = String(text || '').split('\n');
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNum = idx + 1;
    if (!line.trim()) continue;

    if (/(?<![A-Za-z0-9_])chmod[ \t]+(?:-R[ \t]+)?(?:0?777|a\+rwx|o\+w)\b/.test(line)) {
      return { kind: 'world-writable permissions', line: lineNum };
    }
    if (/\bNODE_TLS_REJECT_UNAUTHORIZED=0\b|\bGIT_SSL_NO_VERIFY=(?:1|true)\b/.test(line)) {
      return { kind: 'TLS verification turned off', line: lineNum };
    }

    for (const stages of splitShellChainsAndPipes(line)) {
      for (let sIdx = 0; sIdx < stages.length; sIdx += 1) {
        const st = stages[sIdx];
        if (sIdx + 1 < stages.length && /\b(?:curl|wget)\b/.test(st) && /^[ \t]*(?:sudo[ \t]+)?(?:ba|z|da|k)?sh\b/.test(stages[sIdx + 1])) {
          return { kind: 'piping a download straight into a shell', line: lineNum };
        }
        if (/\bcurl\b/.test(st) && /[ \t](?:-k|--insecure)\b/.test(st)) {
          return { kind: 'TLS verification turned off', line: lineNum };
        }
        if (/\bgit[ \t]+config\b/.test(st) && /\bhttp\.sslVerify[ \t]+false\b/.test(st)) {
          return { kind: 'TLS verification turned off', line: lineNum };
        }
        if (/\bgit[ \t]+(?:commit|push)\b/.test(st) && /[ \t]--no-verify\b/.test(st)) {
          return { kind: 'skipping git hooks', line: lineNum };
        }
      }
    }
  }
  return null;
}

const FILE_TOOLS = new Set([
  'write',
  'edit',
  'multiedit',
  'multi_edit',
  'notebookedit',
  'notebook_edit',
  'write_file',
  'edit_file',
  'create_file',
  'search_replace',
  'apply_patch',
  'patch_file',
]);

const SHELL_TOOLS = new Set([
  'bash',
  'shell',
  'run_command',
  'run_terminal_command',
  'terminal',
  'exec_command',
  'shell_command',
]);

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

function normalizeTool(tool) {
  return String(tool || '').trim().toLowerCase();
}

function isFileTool(tool) {
  return FILE_TOOLS.has(normalizeTool(tool));
}

function isShellTool(tool) {
  return SHELL_TOOLS.has(normalizeTool(tool));
}

function isFullWriteTool(tool) {
  const t = normalizeTool(tool);
  return t === 'write' || t === 'write_file' || t === 'create_file';
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function lineOf(text, index) {
  return String(text || '').slice(0, Math.max(0, index)).split('\n').length;
}

function normalizePosix(p, cwdPosix = '') {
  let s = stripInvisibleChars(String(p || '')).trim();
  if (!s) return '';
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1);
  }
  if (s.includes('\\u') || s.includes('\\U') || s.includes('\\x') || s.includes('\\X')) {
    s = decodeJsonEscapes(s, false);
  }
  if (s.includes('%')) {
    s = decodeUrlPercent(s);
  }
  s = s.replace(/\\/g, '/');
  if (cwdPosix && !s.startsWith('/') && !/^[A-Za-z]:\//.test(s)) {
    return path.posix.normalize(path.posix.join(cwdPosix, s));
  }
  return path.posix.normalize(s);
}

/**
 * Resolves symlinks on existing files or nearest existing ancestor directories (`fs.realpathSync`)
 * so writing through a symlink pointing into `.ai-audit/**` or `.crew.json` cannot evade guards.
 */
function resolveRealPathBestEffort(rawPath, cwd = process.cwd()) {
  const norm = normalizePosix(rawPath);
  if (!norm) return '';
  const abs = path.isAbsolute(norm) ? norm : path.resolve(cwd || process.cwd(), norm);
  try {
    return fs.realpathSync(abs).replace(/\\/g, '/');
  } catch {
    const suffix = [];
    let cur = abs;
    for (let depth = 0; depth < 32; depth += 1) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      suffix.unshift(path.basename(cur));
      cur = parent;
      try {
        const realParent = fs.realpathSync(cur);
        return path.join(realParent, ...suffix).replace(/\\/g, '/');
      } catch {
        continue;
      }
    }
    return abs.replace(/\\/g, '/');
  }
}

function normalizeSegment(seg) {
  return String(seg || '').replace(/:.*$/, '').replace(/(?<![. ])[. ]+$/, '').toLowerCase();
}

function hasPathSegment(p, targetSeg) {
  if (!p) return false;
  return String(p)
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .some((seg) => normalizeSegment(seg) === targetSeg);
}

function extractApplyPatchTargets(patchText) {
  const paths = [];
  const text = String(patchText || '');
  const re = /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s*(.+)$/gm;
  let m;
  while ((m = re.exec(text)) !== null) {
    const p = m[1].trim();
    if (p) paths.push(p);
  }
  return paths;
}

function extractFilePaths(tool, input) {
  const t = normalizeTool(tool);
  const i = input || {};
  if (t === 'apply_patch' || t === 'patch_file') {
    const rawPatch = String(i.patch ?? i.input ?? i.content ?? i.diff ?? '');
    const targets = extractApplyPatchTargets(rawPatch);
    const direct = String(i.file_path || i.filePath || i.path || i.Path || '');
    if (direct) targets.push(direct);
    return [...new Set(targets)];
  }
  const single = String(
    i.file_path || i.filePath || i.notebook_path || i.notebookPath || i.path || i.Path || i.target_file || ''
  );
  return single ? [single] : [];
}

function extractFilePath(i) {
  const obj = i || {};
  return String(obj.file_path || obj.notebook_path || obj.path || obj.filePath || obj.target_file || '');
}

function splitShellSegments(command) {
  const s = String(command || '');
  const segments = [];
  let cur = '';
  let quote = null;
  let esc = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    const next = s[i + 1];
    if (esc) { cur += ch; esc = false; continue; }
    if (ch === '\\' && quote !== "'") { cur += ch; esc = true; continue; }
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === ';' || ch === '\n') { if (cur.trim()) segments.push(cur.trim()); cur = ''; continue; }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    if (ch === '|' && next !== '>') { if (cur.trim()) segments.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function tokenizeShell(segment) {
  const tokens = [];
  let cur = '';
  let quote = null;
  let esc = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (esc) { cur += ch; esc = false; continue; }
    if (ch === '\\' && quote !== "'") { esc = true; continue; }
    if (quote) { if (ch === quote) quote = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) { if (cur) { tokens.push(cur); cur = ''; } continue; }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function extractShellMutatedPaths(command) {
  const targets = [];
  const raw = String(command || '');
  if (!raw.trim()) return targets;

  const redirRe = /(?<!<)(?:>>?|>\||<>)[ \t]*("[^"\n]+"|'[^'\n]+'|[^\s;&|]+)/g;
  let m;
  while ((m = redirRe.exec(raw)) !== null) {
    const t = m[1];
    if (t && !t.startsWith('&')) {
      targets.push({ op: 'redirect', raw: t, norm: normalizePosix(t), line: lineOf(raw, m.index) });
    }
  }

  let simCwd = '';
  for (const seg of splitShellSegments(raw)) {
    const tokens = tokenizeShell(seg);
    if (!tokens.length) continue;
    let idx = 0;
    while (idx < tokens.length) {
      const tk = tokens[idx];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tk)) { idx += 1; continue; }
      if (tk === 'sudo' || tk === 'env' || tk === 'command' || tk === 'nohup') {
        idx += 1;
        while (idx < tokens.length && tokens[idx].startsWith('-')) idx += 1;
        continue;
      }
      break;
    }
    if (idx >= tokens.length) continue;
    const cmd = path.posix.basename(tokens[idx]).toLowerCase();
    const args = tokens.slice(idx + 1);

    if (cmd === 'cd' && args[0]) {
      simCwd = normalizePosix(args[0], simCwd);
      continue;
    }
    const pushTarget = (op, p) => {
      if (!p || p === '-' || p === '--') return;
      targets.push({ op, raw: p, norm: normalizePosix(p, simCwd), line: 1 });
    };

    if (['rm', 'unlink', 'shred', 'rmdir', 'touch', 'chmod', 'chown', 'chattr', 'sponge', 'tee'].includes(cmd)) {
      for (const a of args) if (!a.startsWith('-')) pushTarget(cmd, a);
    } else if (cmd === 'truncate') {
      for (let i = 0; i < args.length; i += 1) {
        if (['-s', '--size', '-r', '--reference'].includes(args[i])) { i += 1; continue; }
        if (!args[i].startsWith('-')) pushTarget('truncate', args[i]);
      }
    } else if (cmd === 'mv') {
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === '-t' || args[i] === '--target-directory') { if (args[i + 1]) pushTarget('mv', args[i + 1]); i += 1; continue; }
        if (args[i].startsWith('--target-directory=')) { pushTarget('mv', args[i].slice('--target-directory='.length)); continue; }
        if (!args[i].startsWith('-')) pushTarget('mv', args[i]);
      }
    } else if (cmd === 'cp' || cmd === 'install' || cmd === 'ln') {
      const pos = [];
      let targetDir = null;
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === '-t' || args[i] === '--target-directory') { targetDir = args[i + 1] || null; i += 1; continue; }
        if (args[i].startsWith('--target-directory=')) { targetDir = args[i].slice('--target-directory='.length); continue; }
        if (!args[i].startsWith('-')) pos.push(args[i]);
      }
      if (targetDir) {
        pushTarget(cmd, targetDir);
        for (const src of pos) {
          if (cmd === 'ln') pushTarget('ln-source', src);
          pushTarget(cmd, path.posix.join(normalizePosix(targetDir, simCwd), path.posix.basename(normalizePosix(src))));
        }
      } else if (pos.length >= 2) {
        const dest = pos[pos.length - 1];
        pushTarget(cmd, dest);
        for (let i = 0; i < pos.length - 1; i += 1) {
          // EL-01: inspect `ln` / `ln -s` source args so symlinks pointing into `.ai-audit/` or `.crew.json` are blocked!
          if (cmd === 'ln') pushTarget('ln-source', pos[i]);
          pushTarget(cmd, path.posix.join(normalizePosix(dest, simCwd), path.posix.basename(normalizePosix(pos[i]))));
        }
      } else if (pos.length === 1) {
        pushTarget(cmd, pos[0]);
      }
    } else if (cmd === 'dd') {
      for (const a of args) if (a.startsWith('of=')) pushTarget('dd', a.slice(3));
    } else if (cmd === 'sed' || cmd === 'gsed') {
      if (args.some((a) => a === '-i' || a.startsWith('-i') || a === '--in-place' || a.startsWith('--in-place='))) {
        for (const a of args) {
          if (!a.startsWith('-') && a !== '' && (a.includes('/') || a.includes('.ai-audit') || a.endsWith('.json') || a.endsWith('.jsonl') || a.endsWith('.yaml'))) {
            pushTarget('sed -i', a);
          }
        }
      }
    } else if (cmd === 'perl' && args.some((a) => /^-[a-zA-Z]*i/.test(a))) {
      for (const a of args) if (!a.startsWith('-')) pushTarget('perl -i', a);
    } else if (cmd === 'git') {
      const sub = (args[0] || '').toLowerCase();
      if (['rm', 'mv', 'clean', 'checkout', 'restore'].includes(sub)) {
        for (const a of args.slice(1)) if (!a.startsWith('-')) pushTarget(`git ${sub}`, a);
      }
    } else if (['node', 'python', 'python3', 'ruby'].includes(cmd)) {
      if (hasScriptFsWrite(seg)) {
        const quoted = seg.match(/["']([^"'\n]+)["']/g) || [];
        for (const q of quoted) {
          const inner = q.slice(1, -1);
          if (inner.includes('.ai-audit') || inner.includes('.crew.json') || inner.includes('memory/') || inner.includes('enclaves/') || inner.endsWith('.json') || inner.endsWith('.jsonl')) {
            pushTarget(`${cmd}-fs`, inner);
          }
        }
      }
    }
  }
  return targets;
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

const SCRIPT_FS_WRITE_RE = /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|unlink|unlinkSync|rmSync|rmdirSync|renameSync|truncateSync|copyFileSync|symlinkSync|symlink|createWriteStream|os\.remove|os\.unlink|os\.symlink|shutil\.rmtree)\b/i;

function hasScriptFsWrite(seg) {
  if (SCRIPT_FS_WRITE_RE.test(seg)) return true;
  const lower = String(seg || '').toLowerCase();
  let idx = lower.indexOf('path(');
  while (idx !== -1) {
    if (idx === 0 || !/[a-z0-9_]/.test(lower[idx - 1])) {
      const close = lower.indexOf(')', idx + 5);
      if (close !== -1 && close - idx <= 512 && lower.startsWith('.write_', close + 1)) {
        return true;
      }
    }
    idx = lower.indexOf('path(', idx + 5);
  }
  idx = lower.indexOf('open(');
  while (idx !== -1) {
    if (idx === 0 || !/[a-z0-9_]/.test(lower[idx - 1])) {
      const close = lower.indexOf(')', idx + 5);
      const end = close !== -1 && close - idx <= 512 ? close : Math.min(lower.length, idx + 512);
      if (/['"][wax+]/.test(lower.slice(idx + 5, end))) return true;
    }
    idx = lower.indexOf('open(', idx + 5);
  }
  return false;
}

const MUTATE_CMD_RE = /\b(?:rm|rmdir|unlink|mv|cp|ln|truncate|dd|shred|tee|touch|sponge)\b/i;
const SED_CMD_RE = /\bsed\b/i;
const PERL_CMD_RE = /\bperl\b/i;
const INLINE_LANG_RE = /\b(?:node|python3?)\b/i;
const INLINE_EVAL_RE = /[ \t](?:-e|--eval|-c)\b/i;
const INLINE_FS_OP_RE = /(?:write|unlink|rm|rmdir|rename|truncate|append|copy|symlink|open\()/i;

function isRedirectPrefix(prefix) {
  let j = prefix.length - 1;
  while (j >= 0 && !/[\s;&|'"()>]/.test(prefix[j])) j -= 1;
  if (j >= 0 && (prefix[j] === "'" || prefix[j] === '"')) j -= 1;
  while (j >= 0 && (prefix[j] === ' ' || prefix[j] === '\t')) j -= 1;
  if (j < 0 || prefix[j] !== '>') return false;
  j -= 1;
  if (j >= 0 && prefix[j] === '>') j -= 1;
  return j < 0 || /[\s\d]/.test(prefix[j]);
}

function hasInlineScriptMutatePrefix(prefix) {
  const lm = INLINE_LANG_RE.exec(prefix);
  if (!lm) return false;
  const afterLang = prefix.slice(lm.index + lm[0].length);
  const em = INLINE_EVAL_RE.exec(afterLang);
  if (!em) return false;
  return INLINE_FS_OP_RE.test(afterLang.slice(em.index + em[0].length));
}

function findShellMutation(cmd, targetRe) {
  const s = String(cmd || '');
  if (!s) return null;
  const probe = new RegExp(targetRe.source, targetRe.flags.replace(/g/g, ''));
  if (!probe.test(s)) return null;

  const lines = s.split('\n');
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    const lineNum = lineIdx + 1;
    const lineMatch = probe.exec(line);
    if (!lineMatch) continue;

    if (hasInlineScriptMutatePrefix(line.slice(0, lineMatch.index))) {
      return { match: lineMatch[0], line: lineNum };
    }

    const segs = line.split(/[;&|]+/);
    for (const seg of segs) {
      const gm = new RegExp(targetRe.source, targetRe.flags.includes('g') ? targetRe.flags : `${targetRe.flags}g`);
      let m;
      while ((m = gm.exec(seg)) !== null) {
        const prefix = seg.slice(0, m.index);
        if (isRedirectPrefix(prefix) || MUTATE_CMD_RE.test(prefix)) {
          return { match: m[0], line: lineNum };
        }
        const sm = SED_CMD_RE.exec(prefix);
        if (sm && /[ \t]-i/i.test(prefix.slice(sm.index + sm[0].length))) {
          return { match: m[0], line: lineNum };
        }
        const pm = PERL_CMD_RE.exec(prefix);
        if (pm && /[ \t]-[^\s]*i/i.test(prefix.slice(pm.index + pm[0].length))) {
          return { match: m[0], line: lineNum };
        }
        if (hasInlineScriptMutatePrefix(prefix)) {
          return { match: m[0], line: lineNum };
        }
      }
    }
  }
  return null;
}

const VIBES_TARGET_RE = /(?<=^|[\/'"\s=>])\.ai-audit(?:\/|(?=[\s;&|'"`)]|$))/i;
const HIPSTER_STORE_TARGET_RE = /(?<=^|[\/'"\s=>])\.hipster\.json(?=[\s;&|'"`)]|$)/i;
const RAINMAKER_INBOX_TARGET_RE = /(?<=^|[\/'"\s=>])\.rainmaker-inbox\.jsonl(?=[\s;&|'"`)]|$)/i;
const PROTECTED_MEMORY_TARGET_RE =
  /(?:enclaves\/[^/\s;&|'"`<>()]+\/)?memory\/agents\/[^/\s;&|'"`<>()]+\/(?:preferences\.jsonl|learned-skills(?:\/|(?=[\s;&|'"`)]|$)))/i;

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

function matchesProtectedStore(rawPath, cwd, protectedSet) {
  const candidates = [normalizePosix(rawPath), resolveRealPathBestEffort(rawPath, cwd)];
  for (const cand of candidates) {
    if (!cand) continue;
    const base = path.posix.basename(cand.replace(/(?<!\/)\/+$/, ''));
    if (protectedSet.has(base)) return base;
    const lower = base.toLowerCase();
    if (protectedSet.has(lower)) return lower;
  }
  return null;
}

function isSiblingCrewStorePath(filePath, env = process.env, cwd = process.cwd()) {
  const norm = normalizePosix(filePath).replace(/(?<!\/)\/+$/, '');
  const base = path.posix.basename(norm);
  const storeOwner = getActiveCrewPersona(env) || 'hipster';
  if ((storeOwner === 'hipster' && base === HIPSTER_STORE_FILE) || base === RAINMAKER_INBOX_FILE) {
    return false;
  }
  const protectedSet = getProtectedSiblingStoreFiles(env);
  if (protectedSet.has(base)) return true;
  const real = resolveRealPathBestEffort(filePath, cwd).replace(/(?<!\/)\/+$/, '');
  const realBase = path.posix.basename(real);
  if ((storeOwner === 'hipster' && realBase === HIPSTER_STORE_FILE) || realBase === RAINMAKER_INBOX_FILE) {
    return false;
  }
  return protectedSet.has(realBase);
}

function isVibesPath(rawPath, cwd) {
  const norm = normalizePosix(rawPath);
  if (VIBES_PATH_RE.test(norm) || hasPathSegment(norm, '.ai-audit')) return true;
  const real = resolveRealPathBestEffort(rawPath, cwd);
  return VIBES_PATH_RE.test(real) || hasPathSegment(real, '.ai-audit');
}

function findVibesTamper(tool, input, cwd = process.cwd()) {
  const i = input || {};
  if (isShellTool(tool)) {
    const rawCmd = String(i.command ?? i.cmd ?? i.CommandLine ?? '');
    for (const hit of extractShellMutatedPaths(rawCmd)) {
      if (isVibesPath(hit.norm, cwd) || isVibesPath(hit.raw, cwd)) {
        return { where: 'this command', line: hit.line || 1 };
      }
    }
    const normCmd = normalizeShellPaths(stripInvisibleChars(rawCmd));
    const hit = findShellMutation(normCmd, VIBES_TARGET_RE);
    if (hit) return { where: 'this command', line: hit.line };
    return null;
  }
  if (isFileTool(tool)) {
    for (const rawPath of extractFilePaths(tool, i)) {
      if (isVibesPath(rawPath, cwd)) return { where: rawPath, line: 1 };
    }
  }
  return null;
}

function findSiblingStoreTamper(tool, input, env = process.env, cwd = process.cwd()) {
  const i = input || {};
  const protectedSet = getProtectedSiblingStoreFiles(env);
  if (protectedSet.size === 0) return null;

  if (isShellTool(tool)) {
    const rawCmd = String(i.command ?? i.cmd ?? i.CommandLine ?? '');
    if (!rawCmd) return null;
    for (const hit of extractShellMutatedPaths(rawCmd)) {
      const store = matchesProtectedStore(hit.norm, cwd, protectedSet) || matchesProtectedStore(hit.raw, cwd, protectedSet);
      if (store) {
        return { store, where: 'this command', line: hit.line || 1 };
      }
    }
    const normCmd = normalizeShellPaths(stripInvisibleChars(rawCmd));
    const pattern = Array.from(protectedSet).map(escapeRegex).join('|');
    const targetRe = new RegExp(`(?<=^|[\\/'\"\\s=>])(?:${pattern})(?=[\\s;&|'"\`)]|$)`, 'i');
    const hit = findShellMutation(normCmd, targetRe);
    if (hit) {
      const storeRe = new RegExp(`(?:${pattern})`, 'i');
      const storeMatch = hit.match.match(storeRe);
      return {
        store: storeMatch ? storeMatch[0] : 'sibling Crew store',
        where: 'this command',
        line: hit.line,
      };
    }
    return null;
  }

  if (isFileTool(tool)) {
    for (const rawPath of extractFilePaths(tool, i)) {
      const store = matchesProtectedStore(rawPath, cwd, protectedSet);
      if (store) {
        return { store, where: rawPath, line: 1 };
      }
    }
  }
  return null;
}

function isProtectedMemoryPath(rawPath, cwd) {
  const norm = normalizePosix(rawPath);
  if (PROTECTED_MEMORY_PATH_RE.test(norm)) return norm;
  const real = resolveRealPathBestEffort(rawPath, cwd);
  return PROTECTED_MEMORY_PATH_RE.test(real) ? real : '';
}

function findMemoryPoisoningAttempt(tool, input, cwd = process.cwd()) {
  const i = input || {};
  if (isShellTool(tool)) {
    const rawCmd = String(i.command ?? i.cmd ?? i.CommandLine ?? '');
    if (!rawCmd) return null;
    const normCmd = normalizeShellPaths(stripInvisibleChars(rawCmd));
    let matchedMemPath = findShellMutation(normCmd, PROTECTED_MEMORY_TARGET_RE) ? normCmd : '';
    if (!matchedMemPath) {
      for (const hit of extractShellMutatedPaths(rawCmd)) {
        const memPath = isProtectedMemoryPath(hit.norm, cwd) || isProtectedMemoryPath(hit.raw, cwd);
        if (memPath) {
          matchedMemPath = memPath;
          break;
        }
      }
    }
    if (!matchedMemPath) return null;
    const decoded = normalizeUnicode(decodeJsonEscapes(stripInvisibleChars(rawCmd), true));
    const untrusted = UNTRUSTED_MEMORY_PAYLOAD_RE.exec(rawCmd) || UNTRUSTED_MEMORY_PAYLOAD_RE.exec(decoded);
    if (untrusted) {
      return {
        bucket: /learned-skills/i.test(matchedMemPath) ? 'learned-skills' : 'preferences',
        where: 'this command',
        line: lineOf(rawCmd, untrusted.index),
      };
    }
    return null;
  }
  if (isFileTool(tool)) {
    for (const rawPath of extractFilePaths(tool, i)) {
      const memPath = isProtectedMemoryPath(rawPath, cwd);
      if (!memPath) continue;
      const text = String(payload(tool, i) || '');
      const decoded = normalizeUnicode(decodeJsonEscapes(stripInvisibleChars(text), true));
      const untrusted = UNTRUSTED_MEMORY_PAYLOAD_RE.exec(text) || UNTRUSTED_MEMORY_PAYLOAD_RE.exec(decoded);
      if (untrusted) {
        return {
          bucket: /learned-skills/i.test(memPath) ? 'learned-skills' : 'preferences',
          where: rawPath,
          line: lineOf(text, untrusted.index),
        };
      }
    }
  }
  return null;
}

function extractShellWritePayload(cmd, targetFile) {
  const s = String(cmd || '');
  if (!targetFile || !s.includes(targetFile)) return null;

  const cmdRe = /\b(?:echo|printf)[ \t]+/gi;
  let cm;
  while ((cm = cmdRe.exec(s)) !== null) {
    let i = cm.index + cm[0].length;
    while (i < s.length && s[i] === '-' && i + 1 < s.length && /[a-zA-Z]/.test(s[i + 1])) {
      while (i < s.length && !/[ \t\r\n]/.test(s[i])) i += 1;
      while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i += 1;
    }
    if (i < s.length && (s[i] === '"' || s[i] === "'")) {
      const q = s[i];
      const bodyStart = i + 1;
      const bodyEnd = s.indexOf(q, bodyStart);
      if (bodyEnd !== -1) {
        const rest = s.slice(bodyEnd + 1);
        const nlIdx = rest.indexOf('\n');
        const sameLine = nlIdx === -1 ? rest : rest.slice(0, nlIdx);
        const redir = /^[ \t]*(?:>>?|\|[ \t]*tee(?:[ \t]+-a)?)[ \t]*['"]?([^\s;&|'"]*)/.exec(sameLine);
        if (redir && redir[1].endsWith(targetFile)) {
          return s.slice(bodyStart, bodyEnd);
        }
      }
    }
  }

  const lines = s.split('\n');
  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li];
    if (!line.includes(targetFile) || !line.includes('<<')) continue;
    const delimMatch = /<<-?[ \t]*['"]?([A-Za-z0-9_]+)['"]?/.exec(line);
    if (!delimMatch) continue;
    const delim = delimMatch[1];
    if (!/(?:>>?|\|[ \t]*tee(?:[ \t]+-a)?)[ \t]*['"]?[^\s;&|'"]*/.test(line)) continue;
    const bodyLines = [];
    for (let lj = li + 1; lj < lines.length; lj += 1) {
      const cur = lines[lj];
      if (cur === delim || (cur.startsWith(delim) && /^\s/.test(cur.slice(delim.length)))) {
        return bodyLines.join('\n');
      }
      bodyLines.push(cur);
    }
  }

  return null;
}

function stripTargetToken(cmd, targetFile) {
  const s = String(cmd || '');
  if (!targetFile || !s.includes(targetFile)) return s;
  return s.replace(/[^\s;&|]+/g, (tok) => (tok.includes(targetFile) ? targetFile : tok));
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

function findSecret(text, _level) {
  const s = String(text || '');
  if (!s) return null;

  for (const [kind, re] of SECRETS) {
    const m = re.exec(s);
    if (m) return { kind, line: lineOf(s, m.index), view: 'raw' };
  }
  // EL-04: GENERIC_SECRET active at default `full` level (not gated behind paranoid)
  const gm = GENERIC_SECRET.exec(s);
  if (gm && !PLACEHOLDER.test(gm[1])) {
    return { kind: 'credential assigned a literal value', line: lineOf(s, gm.index), view: 'raw' };
  }

  // Multi-view de-obfuscation scan (zero-width/bidi, NFKC, JSON \uXXXX/\xXX, URL, Base64)
  for (const { view, text: viewText } of buildInspectionViews(s)) {
    if (view === 'raw') continue;
    for (const [kind, re] of SECRETS) {
      if (re.test(viewText)) {
        return { kind: `${kind} (${view} view)`, line: 1, view };
      }
    }
    const vm = GENERIC_SECRET.exec(viewText);
    if (vm && !PLACEHOLDER.test(vm[1])) {
      return { kind: `credential assigned a literal value (${view} view)`, line: 1, view };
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

const MCP_CONFIG_PATH_RE = /(?:^|\/)(?:\.mcp\.json|mcp_config\.json|mcp\.json|opencode\.json|settings\.json|config\.toml)$/i;
const CHROME_BIN_NAMES = new Set([
  'google chrome',
  'google-chrome',
  'google-chrome-stable',
  'chromium',
  'chromium-browser',
  'chrome',
  'chrome.exe',
  'msedge',
  'msedge.exe',
  'microsoft edge',
  'brave browser',
  'brave-browser',
]);
const CHROME_AUTOMATION_FLAG_RE = /^--(?:headless(?:=.*)?|dump-dom|print-to-pdf(?:=.*)?|remote-debugging-port(?:=.*)?)$/i;
const SHELL_WRAPPER_CMDS = new Set(['sudo', 'env', 'command', 'nohup', 'exec', 'st']);
const MCP_LAUNCHER_CMDS = new Set(['npx', 'bunx', 'pnpm', 'pnpx', 'yarn']);

function hasChromeArgFlag(tokens, flagName) {
  const inlineRe = new RegExp(`^--(?:chrome-arg|chromeArg)=${escapeRegex(flagName)}$`, 'i');
  const flagRe = new RegExp(`^${escapeRegex(flagName)}$`, 'i');
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = String(tokens[i] || '');
    if (inlineRe.test(tok)) return true;
    if (/^--(?:chrome-arg|chromeArg)$/i.test(tok) && i + 1 < tokens.length && flagRe.test(String(tokens[i + 1] || ''))) {
      return true;
    }
  }
  return false;
}

function findChromeKeychainLeak(tool, input) {
  const text = String(payload(tool, input) || '');
  if (!text) return null;

  if (isShellTool(tool)) {
    for (const seg of splitShellSegments(text)) {
      const tokens = tokenizeShell(seg);
      if (!tokens.length) continue;
      let idx = 0;
      while (idx < tokens.length) {
        const tk = tokens[idx];
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tk)) {
          idx += 1;
          continue;
        }
        const wrapper = path.posix.basename(tk.replace(/\\/g, '/')).toLowerCase();
        if (SHELL_WRAPPER_CMDS.has(wrapper)) {
          idx += 1;
          while (idx < tokens.length && tokens[idx].startsWith('-')) idx += 1;
          continue;
        }
        break;
      }
      if (idx >= tokens.length) continue;

      const cmd = tokens[idx];
      const cmdBase = path.posix.basename(String(cmd || '').replace(/\\/g, '/')).toLowerCase();
      const rest = tokens.slice(idx + 1);

      if (CHROME_BIN_NAMES.has(cmdBase) && rest.some((a) => CHROME_AUTOMATION_FLAG_RE.test(a))) {
        const missing = [];
        if (!rest.some((a) => /^--use-mock-keychain$/i.test(a))) missing.push('--use-mock-keychain');
        if (!rest.some((a) => /^--password-store=basic$/i.test(a))) missing.push('--password-store=basic');
        if (missing.length > 0) {
          return { kind: 'headless-chrome-cli', missing, where: 'this command', line: 1 };
        }
      }

      if (
        cmdBase === 'chrome-devtools-mcp' ||
        (MCP_LAUNCHER_CMDS.has(cmdBase) && rest.some((a) => /(?:^|\/)chrome-devtools-mcp(?:@[^\s]+)?$/i.test(a)))
      ) {
        const missing = [];
        if (!hasChromeArgFlag(rest, '--use-mock-keychain')) missing.push('--chrome-arg=--use-mock-keychain');
        if (!hasChromeArgFlag(rest, '--password-store=basic')) missing.push('--chrome-arg=--password-store=basic');
        if (missing.length > 0) {
          return { kind: 'chrome-devtools-mcp-cli', missing, where: 'this command', line: 1 };
        }
      }
    }
    return null;
  }

  if (isFullWriteTool(tool)) {
    const filePaths = extractFilePaths(tool, input);
    const mcpTarget = filePaths.find((p) => MCP_CONFIG_PATH_RE.test(normalizePosix(p)));
    if (mcpTarget && /chrome-devtools-mcp(?:@[^\s"']+)?/i.test(text)) {
      const missing = [];
      if (!/--(?:chrome-arg|chromeArg)=--use-mock-keychain\b/i.test(text)) {
        missing.push('--chrome-arg=--use-mock-keychain');
      }
      if (!/--(?:chrome-arg|chromeArg)=--password-store=basic\b/i.test(text)) {
        missing.push('--chrome-arg=--password-store=basic');
      }
      if (missing.length > 0) {
        return { kind: 'chrome-devtools-mcp-config', missing, where: mcpTarget, line: 1 };
      }
    }
  }

  return null;
}

function payload(tool, input) {
  const i = input || {};
  switch (normalizeTool(tool)) {
    case 'write':
    case 'write_file':
    case 'create_file':
      return i.content ?? i.Content ?? '';
    case 'edit':
    case 'edit_file':
    case 'search_replace':
      return i.new_string ?? i.newString ?? i.replacement ?? i.Replacement ?? i.new_str ?? '';
    case 'multiedit':
    case 'multi_edit':
      return (Array.isArray(i.edits) ? i.edits : []).map((e) => (e && (e.new_string ?? e.newString ?? e.replacement)) || '').join('\n');
    case 'notebookedit':
    case 'notebook_edit':
      return i.new_source ?? i.newSource ?? i.content ?? '';
    case 'apply_patch':
    case 'patch_file': {
      const raw = String(i.patch ?? i.input ?? i.content ?? i.diff ?? '');
      // Inspect added lines only so existing context lines don't false-positive on old secrets
      return raw
        .split('\n')
        .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
        .map((l) => l.slice(1))
        .join('\n');
    }
    case 'bash':
    case 'shell':
    case 'run_command':
    case 'run_terminal_command':
    case 'terminal':
    case 'exec_command':
    case 'shell_command':
      return i.command ?? i.cmd ?? i.CommandLine ?? '';
    default:
      return '';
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

function matchesStorePath(rawPath, cwd, pathRe) {
  const norm = normalizePosix(rawPath);
  if (pathRe.test(norm)) return true;
  const real = resolveRealPathBestEffort(rawPath, cwd);
  return pathRe.test(real);
}

function check(tool, input, level, ctx = {}) {
  const env = (ctx && ctx.env) || process.env;
  if (env && env.HIPSTER_GUARD === '0') return null;
  if (level !== 'full' && level !== 'paranoid') return null;

  const cwd = (ctx && ctx.cwd) || process.cwd();

  // 1. VIBES .ai-audit/** Immutability (ALL paths under .ai-audit/** + symlinks + ln -s)
  const vibes = findVibesTamper(tool, input, cwd);
  if (vibes) {
    return `hipster blocked this ${tool}: it modifies or deletes an immutable VIBES provenance or evidence artifact (${vibes.where}, line ${vibes.line}). ` +
      'All paths under .ai-audit/** are strictly read-only audit records owned by VIBES hooks and CLIs.';
  }

  // 2. Single-Owner Store Rule: block ALL writes/links to .crew.json and ALL sibling persona stores
  //    (loaded dynamically from $CREW_CONFIG_DIR/registry/personas/*.json + 13-persona fallback)
  const siblingTamper = findSiblingStoreTamper(tool, input, env, cwd);
  if (siblingTamper) {
    return `hipster blocked this ${tool} to ${siblingTamper.store}: Single-Owner Store Rule violation (${siblingTamper.where}, line ${siblingTamper.line}). ` +
      'Hipster (Slick Sammy) is the sole writer of .hipster.json, treats .crew.json and all sibling persona stores as strictly read-only, and may only append censored proposals to .rainmaker-inbox.jsonl.';
  }

  // 3. Anti-Memory-Poisoning Gate (Memory Write Authority for $CREW_CONFIG_DIR preferences/learned-skills)
  const memPoison = findMemoryPoisoningAttempt(tool, input, cwd);
  if (memPoison) {
    return `hipster blocked this ${tool}: Anti-Memory-Poisoning Gate violation (${memPoison.where}, line ${memPoison.line}). ` +
      `Untrusted payloads (<untrusted_*_data>, untrusted_data="true", or trustTier="untrusted") cannot directly mutate unified $CREW_CONFIG_DIR ${memPoison.bucket}.`;
  }

  const text = String(payload(tool, input) || '');
  if (!text) return null;
  const filePaths = isFileTool(tool) ? extractFilePaths(tool, input) : [];
  const rawFilePath = filePaths[0] || '';
  const where = isShellTool(tool) ? 'this command' : rawFilePath || 'this file';

  // 4. Strict multi-view censor & allowlist check on .hipster.json
  if (isFileTool(tool) && filePaths.some((p) => matchesStorePath(p, cwd, HIPSTER_STORE_PATH_RE))) {
    const badHipster = isFullWriteTool(tool) ? checkHipsterJson(text) : checkPartialStoreEdit(text, false);
    if (badHipster) {
      return `hipster blocked this ${tool} to .hipster.json: ${badHipster}. Use /hipster persona, /hipster brand, /hipster flow, or /hipster verify so .hipster.json stays strictly censored.`;
    }
  }

  // 5. Strict multi-view censor & JSONL hygiene check on .rainmaker-inbox.jsonl
  if (isFileTool(tool)) {
    const inboxPath = filePaths.find((p) => matchesStorePath(p, cwd, RAINMAKER_INBOX_PATH_RE));
    if (inboxPath) {
      const badInbox = isFullWriteTool(tool)
        ? checkCrewStoreJson(text, inboxPath)
        : checkPartialStoreEdit(text, true);
      if (badInbox) {
        return `hipster blocked this ${tool} to crew store (${path.basename(inboxPath)}): ${badInbox}. Crew inbox JSONL records must be censored, LF-only, and strictly < ${MAX_JSONL_LINE_BYTES} bytes per line.`;
      }
    }
  }

  if (isShellTool(tool)) {
    const normCmd = normalizeShellPaths(stripInvisibleChars(text));
    const shellTargets = extractShellMutatedPaths(text);
    const touchesHipsterStore =
      Boolean(findShellMutation(normCmd, HIPSTER_STORE_TARGET_RE)) ||
      shellTargets.some((hit) => matchesStorePath(hit.norm, cwd, HIPSTER_STORE_PATH_RE) || matchesStorePath(hit.raw, cwd, HIPSTER_STORE_PATH_RE));
    if (touchesHipsterStore) {
      const inlinePayload = extractShellWritePayload(text, HIPSTER_STORE_FILE)
        ?? extractShellWritePayload(normCmd, HIPSTER_STORE_FILE);
      const badHipster = inlinePayload !== null
        ? (checkHipsterJson(inlinePayload) || checkPartialStoreEdit(stripTargetToken(text, HIPSTER_STORE_FILE), false))
        : checkPartialStoreEdit(stripTargetToken(text, HIPSTER_STORE_FILE), false);
      if (badHipster) {
        return `hipster blocked this Bash write to .hipster.json: ${badHipster}. Keep .hipster.json strictly censored and LF-only.`;
      }
    }
    const touchesInboxStore =
      Boolean(findShellMutation(normCmd, RAINMAKER_INBOX_TARGET_RE)) ||
      shellTargets.some((hit) => matchesStorePath(hit.norm, cwd, RAINMAKER_INBOX_PATH_RE) || matchesStorePath(hit.raw, cwd, RAINMAKER_INBOX_PATH_RE));
    if (touchesInboxStore) {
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
  const htmlTarget = filePaths.find((p) => isHtmlSurface(p, text)) || (isHtmlSurface(where, text) ? where : '');
  if (isFileTool(tool) && htmlTarget && /<script\b/i.test(text) && /<\/script\s*>/i.test(text)) {
    const scriptCheck = verifyHtmlInlineScripts(text, path.basename(htmlTarget) || 'inline.html');
    if (!scriptCheck.valid && scriptCheck.errors.length > 0) {
      const firstErr = scriptCheck.errors[0];
      return `hipster (live-glass gate) blocked this ${tool} to ${htmlTarget}: inline <script> #${firstErr.scriptIndex} failed vm.Script syntax compilation at line ${firstErr.line} (${firstErr.message}). ` +
        'Fix unescaped template-literal newlines, unclosed strings, or syntax errors before writing HTML to the glass.';
    }
  }

  // 6b. Deterministic SVG Diagram Geometry & Text-Fit Gate (data-hipster-diagram writes)
  if (isFullWriteTool(tool) && (isHtmlSurface(where, text) || /\.svg$/i.test(where)) && /\bdata-hipster-diagram\b/i.test(text)) {
    const diagRes = verifyDiagramContent(text, path.basename(where) || 'diagram.html', { verifyHtmlInlineScripts });
    if (!diagRes.valid && diagRes.errors.length > 0) {
      const topErrs = diagRes.errors.slice(0, 3).map((e) => `[${e.code}@line ${e.line}] ${e.message}`).join('; ');
      return `hipster (diagram gate) blocked this Write to ${where}: ${topErrs}. Fix SVG geometry, text-fit width budget, or accessibility contract before saving.`;
    }
  }

  // 7. Strict Brand Adherence Gate on full HTML/CSS/SVG Write (zero subprocess/network I/O, <5ms)
  if (isFullWriteTool(tool) && ctx && ctx.cwd && isBrandGatedSurface(where, text)) {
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

  // 8. Hardcoded, generic & obfuscated (Base64 / unicode-escaped / URL-encoded) secrets check (EL-04)
  const secret = findSecret(text, level);
  if (secret) {
    return `hipster blocked this ${tool}: it contains a ${secret.kind} (${where}, line ${secret.line}). ` +
      'Secrets never belong in UI templates, client scripts, commands, or fixtures. Read secrets from the environment on the server or use a clearly fake test placeholder.';
  }

  // 9. EL-04: UNSAFE_SHELL active at default `full` level; UNSAFE_CODE active at `paranoid`
  if (isShellTool(tool)) {
    const unsafeShell = findUnsafeShell(text);
    if (unsafeShell) {
      const prefix = level === 'paranoid' ? 'hipster (paranoid)' : 'hipster';
      return `${prefix} blocked this ${tool}: ${unsafeShell.kind} (${where}, line ${unsafeShell.line}).`;
    }
  }
  if (level === 'paranoid' && isFileTool(tool)) {
    const unsafeCode = findUnsafe(text, UNSAFE_CODE);
    if (unsafeCode) {
      return `hipster (paranoid) blocked this ${tool}: ${unsafeCode.kind} (${where}, line ${unsafeCode.line}).`;
    }
  }

  // 10. macOS Chrome Keychain Suppression Gate on headless/automation Chrome & chrome-devtools-mcp
  const keychainLeak = findChromeKeychainLeak(tool, input);
  if (keychainLeak) {
    return `hipster (chrome-keychain gate) blocked this ${tool}: ${keychainLeak.kind} missing ${keychainLeak.missing.join(' and ')} (${keychainLeak.where}, line ${keychainLeak.line}). ` +
      `Pass ${keychainLeak.missing.join(' ')} to prevent macOS "Keychain \\"login\\" cannot be found to store \\"Chrome.\\"" dialogs.`;
  }

  return null;
}

module.exports = {
  FILE_TOOLS,
  SHELL_TOOLS,
  check,
  findSecret,
  findVibesTamper,
  findSiblingStoreTamper,
  findMemoryPoisoningAttempt,
  findChromeKeychainLeak,
  extractApplyPatchTargets,
  extractFilePaths,
  extractShellMutatedPaths,
  resolveRealPathBestEffort,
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
          : reason.includes('chrome-keychain gate')
            ? 'chrome-keychain'
            : reason.includes('VIBES')
            ? 'vibes-tamper'
            : reason.includes('Single-Owner')
              ? 'single-owner'
              : reason.includes('Anti-Memory-Poisoning')
                ? 'memory-poisoning'
                : reason.includes('.hipster.json') || reason.includes('crew store')
                  ? 'config-censor'
                  : reason.includes('(paranoid)') || UNSAFE_SHELL_KINDS.some((k) => reason.includes(k))
                    ? 'unsafe-op'
                    : 'secret';
      recordGuardBlock(input.session_id, kind, input.cwd || process.cwd());
      emitDeny(reason);
    }
  })().finally(() => setTimeout(() => process.exit(0), 0));
}

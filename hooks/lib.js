'use strict';
// Shared by every hipster hook: levels, persona (samuel|samantha), unified $CREW_CONFIG_DIR
// paths, multi-view RT-GATE-01 de-obfuscation & censorship, per-session state, atomic writes,
// token budgeting, guard telemetry counters, and hook I/O. Zero dependencies, zero network calls.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const {
  CREW_PIPELINE_ORDER,
  CREW_STORE_FILES,
  getHomeDir,
  getCrewConfigDir,
  detectCrewEnsemble,
  formatEnsembleRules,
} = require('./ensemble');
const {
  assertNoAncestorSymlinks,
  readRegularFileBounded,
  writeAtomicNoFollow,
  isPlainObject,
} = require('../lib/fs-safe');

const LEVELS = ['lite', 'full', 'paranoid'];
const DEFAULT_LEVEL = 'full';
const PERSONAS = ['samuel', 'samantha'];
const DEFAULT_PERSONA = 'samuel';

const MAX_GUARD_INPUT_BYTES = 512 * 1024;
const MAX_DECODE_DEPTH = 3;
const MAX_BASE64_CANDIDATES = 128;
const MAX_BASE64_DECODED_BYTES = 4096;
const MAX_HOOK_CONFIG_BYTES = 256 * 1024;

// Patterns that must always be censored from .hipster.json, taste profiles, memory, and .rainmaker-inbox.jsonl.
const SENSITIVE_TEXT = /(?:-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----|(?:\b(?:https?|wss?|ftps?|sftp|ssh|file|ldaps?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?|grpc|smb|nfs):\/\/\S+)|\[(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F:.]{0,15}\]|(?<![A-Za-z0-9_:])(?:[0-9a-fA-F]{1,4}:){1,7}:[0-9a-fA-F:.]{0,24}|(?<![A-Za-z0-9_:])::(?:[0-9a-fA-F]{1,4}:){0,6}(?:[0-9a-fA-F]{1,4}(?:\.\d{1,3}){0,3}|[0-9a-fA-F]{1,4}:?|1)\b|\b(?:fe80|2001:0?db8|fc00|fd[0-9a-fA-F]{2}):[0-9a-fA-F:.]{0,64}|\b(?:[0-9a-fA-F]{1,4}:){4,7}[0-9a-fA-F]{1,4}\b|\\\\(?:\\\\)?[A-Za-z0-9_.-]+(?:\\+[A-Za-z0-9_.$+-]+)+|\\\\[.?]\\[^\s"'<>]+|\b(?:\d{1,3}\.){3}\d{1,3}\b|(?<![A-Za-z0-9_.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b|(?<![A-Za-z0-9_.-])[\w-]+(?:\.[\w-]+){0,16}\.(?:internal|corp|local|lan|amazonaws\.com|rds\.amazonaws\.com|svc\.cluster\.local)\b|(?<![A-Za-z0-9_./-])\/{1,3}(?:Users|home|private|var\/folders|root|Volumes|etc|tmp)\/[^\s"'<>]+|(?<![A-Za-z0-9_.-])~(?:[A-Za-z0-9._-]+)?\/[^\s"'<>]+|(?<![A-Za-z0-9_])[A-Za-z]:(?:\\|\/)[^\s"'<>]+|\b(?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AIPA|ANPA|ANVA|APKA|AROA|ASCA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:sk|rk)_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{20,}|sk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{16,}|sk-(?:(?:proj|svcacct|admin)-)?[A-Za-z0-9_-]{20,}|xox[abpors]-[A-Za-z0-9-]{10,}|xapp-\d-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|ya29\.[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b)/gi;

const SENSITIVE_CHECKS = [
  {
    kind: 'secret',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----|\b(?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AIPA|ANPA|ANVA|APKA|AROA|ASCA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:sk|rk)_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{20,}|sk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{16,}|sk-(?:(?:proj|svcacct|admin)-)?[A-Za-z0-9_-]{20,}|xox[abpors]-[A-Za-z0-9-]{10,}|xapp-\d-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|ya29\.[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
  },
  {
    kind: 'URL/URI',
    regex: /\b(?:https?|wss?|ftps?|sftp|ssh|file|ldaps?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?|grpc|smb|nfs):\/\/\S+/gi,
  },
  {
    kind: 'UNC path',
    regex: /\\\\(?:\\\\)?[A-Za-z0-9_.-]+(?:\\+[A-Za-z0-9_.$+-]+)+|\\\\[.?]\\[^\s"'<>]+/gi,
  },
  {
    kind: 'IPv4 address',
    regex: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g,
  },
  {
    kind: 'IPv6 address',
    regex: /\[(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F:.]{0,15}\]|(?<![A-Za-z0-9_:])(?:[0-9a-fA-F]{1,4}:){1,7}:[0-9a-fA-F:.]{0,24}|(?<![A-Za-z0-9_:])::(?:[0-9a-fA-F]{1,4}:){0,6}(?:[0-9a-fA-F]{1,4}(?:\.\d{1,3}){0,3}|[0-9a-fA-F]{1,4}:?|1)\b|\b(?:fe80|2001:0?db8|fc00|fd[0-9a-fA-F]{2}):[0-9a-fA-F:.]{0,64}|\b(?:[0-9a-fA-F]{1,4}:){4,7}[0-9a-fA-F]{1,4}\b/gi,
  },
  {
    kind: 'email address',
    regex: /(?<![A-Za-z0-9_.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g,
  },
  {
    kind: 'internal hostname',
    regex: /(?<![A-Za-z0-9_.-])[\w-]+(?:\.[\w-]+){0,16}\.(?:internal|corp|local|lan|amazonaws\.com|rds\.amazonaws\.com|svc\.cluster\.local)\b/gi,
  },
  {
    kind: 'absolute local path',
    regex: /(?<![A-Za-z0-9_./-])\/{1,3}(?:Users|home|private|var\/folders|root|Volumes|etc|tmp)\/[^\s"'<>]+|(?<![A-Za-z0-9_.-])~(?:[A-Za-z0-9._-]+)?\/[^\s"'<>]+|(?<![A-Za-z0-9_])[A-Za-z]:(?:\\|\/)[^\s"'<>]+/gi,
  },
];

// Multi-view RT-GATE-01 de-obfuscation primitives (parity with Crew guard.rs):
// zero-width/bidi/tag stripping, NFKC + confusable separators, JSON \uXXXX/\xXX/\/ escapes,
// URL percent-decoding, and RFC 4648 standard/URL-safe Base64 token decoding.
const INVISIBLE_OBFUSCATION_RE =
  /[\u0000\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\uFEFF\uFFA0\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

const BASE64_SPAN_RE = /[A-Za-z0-9+/_-]{12,}={0,2}/g;
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

function stripInvisibleChars(input) {
  return String(input || '').replace(INVISIBLE_OBFUSCATION_RE, '');
}

function normalizeConfusableChars(input) {
  return String(input || '')
    .replace(/[\u2215\u2044\u29F8\uFF0F]/g, '/')
    .replace(/[\u29F5\u29F9\uFE68\uFF3C]/g, '\\')
    .replace(/[\u2024\u3002\uFF0E\uFF61]/g, '.');
}

function normalizeUnicode(input) {
  return normalizeConfusableChars(stripInvisibleChars(input).normalize('NFKC'));
}

function parseHexChunk(str, start, len) {
  if (start + len > str.length) return -1;
  let val = 0;
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(start + i);
    let nib;
    if (code >= 48 && code <= 57) nib = code - 48;
    else if (code >= 97 && code <= 102) nib = code - 87;
    else if (code >= 65 && code <= 70) nib = code - 55;
    else return -1;
    val = (val << 4) | nib;
  }
  return val;
}

function decodeEscapesOnce(input, decodeControlAndSlashes) {
  const s = String(input || '');
  const len = s.length;
  let out = '';
  let i = 0;

  while (i < len) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < len) {
      const next = s[i + 1];

      // \uXXXX (including UTF-16 surrogate pairs)
      if ((next === 'u' || next === 'U') && i + 6 <= len) {
        const hi = parseHexChunk(s, i + 2, 4);
        if (hi >= 0) {
          if (
            hi >= 0xd800 &&
            hi <= 0xdbff &&
            i + 12 <= len &&
            s[i + 6] === '\\' &&
            (s[i + 7] === 'u' || s[i + 7] === 'U')
          ) {
            const lo = parseHexChunk(s, i + 8, 4);
            if (lo >= 0xdc00 && lo <= 0xdfff) {
              const cp = 0x10000 + (((hi - 0xd800) << 10) | (lo - 0xdc00));
              out += String.fromCodePoint(cp);
              i += 12;
              continue;
            }
          }
          out += String.fromCharCode(hi);
          i += 6;
          continue;
        }
      }

      // \xXX hex escape
      if ((next === 'x' || next === 'X') && i + 4 <= len) {
        const byteVal = parseHexChunk(s, i + 2, 2);
        if (byteVal >= 0) {
          out += String.fromCharCode(byteVal);
          i += 4;
          continue;
        }
      }

      // JSON escaped forward slash \/
      if (next === '/') {
        out += '/';
        i += 2;
        continue;
      }

      if (decodeControlAndSlashes) {
        if (next === '\\') { out += '\\'; i += 2; continue; }
        if (next === '"') { out += '"'; i += 2; continue; }
        if (next === 'n') { out += '\n'; i += 2; continue; }
        if (next === 'r') { out += '\r'; i += 2; continue; }
        if (next === 't') { out += '\t'; i += 2; continue; }
      } else if (next === '\\' && i + 2 < len) {
        const third = s[i + 2];
        if (
          ((third === 'u' || third === 'U') && parseHexChunk(s, i + 3, 4) >= 0) ||
          ((third === 'x' || third === 'X') && parseHexChunk(s, i + 3, 2) >= 0)
        ) {
          out += '\\';
          i += 2;
          continue;
        }
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

function decodeJsonEscapes(input, decodeControlAndSlashes = true) {
  let current = String(input || '');
  for (let pass = 0; pass < MAX_DECODE_DEPTH; pass++) {
    const next = decodeEscapesOnce(current, decodeControlAndSlashes);
    if (next === current) break;
    current = next;
  }
  return current;
}

function decodeUrlPercentOnce(input) {
  const s = String(input || '');
  if (!s.includes('%')) return { text: s, changed: false };
  const rawBytes = Buffer.from(s, 'utf8');
  const out = [];
  let changed = false;

  for (let i = 0; i < rawBytes.length; i++) {
    if (rawBytes[i] === 0x25 && i + 2 < rawBytes.length) {
      const hexStr = rawBytes.subarray(i + 1, i + 3).toString('ascii');
      const val = parseHexChunk(hexStr, 0, 2);
      if (val >= 0) {
        out.push(val);
        changed = true;
        i += 2;
        continue;
      }
    }
    out.push(rawBytes[i]);
  }

  if (!changed) return { text: s, changed: false };
  return { text: Buffer.from(out).toString('utf8'), changed: true };
}

function decodeUrlPercent(input) {
  let current = String(input || '');
  for (let pass = 0; pass < MAX_DECODE_DEPTH; pass++) {
    const { text, changed } = decodeUrlPercentOnce(current);
    if (!changed || text === current) break;
    current = text;
  }
  return current;
}

function decodeBase64Text(token) {
  const trimmed = String(token || '').trim();
  if (trimmed.length < 12) return null;

  const hasStd = trimmed.includes('+') || trimmed.includes('/');
  const hasUrl = trimmed.includes('-') || trimmed.includes('_');
  if (hasStd && hasUrl) return null;

  const unpadded = trimmed.replace(/(?<!=)=+$/, '');
  const padCount = trimmed.length - unpadded.length;
  if (padCount > 2 || unpadded.includes('=')) return null;
  if (padCount > 0 && trimmed.length % 4 !== 0) return null;
  if (unpadded.length % 4 === 1) return null;

  const estimated = Math.floor((unpadded.length * 3) / 4);
  if (estimated === 0 || estimated > MAX_BASE64_DECODED_BYTES) return null;

  const stdUnpadded = hasUrl ? unpadded.replace(/-/g, '+').replace(/_/g, '/') : unpadded;
  if (!/^[A-Za-z0-9+/]+$/.test(stdUnpadded)) return null;
  const padNeeded = (4 - (stdUnpadded.length % 4)) % 4;
  const buf = Buffer.from(stdUnpadded + '='.repeat(padNeeded), 'base64');
  if (buf.length === 0 || buf.length > MAX_BASE64_DECODED_BYTES) return null;

  let text;
  try {
    text = UTF8_FATAL_DECODER.decode(buf);
  } catch {
    return null;
  }

  let total = 0;
  let printable = 0;
  let cleaned = '';
  for (const ch of text) {
    total += 1;
    const cp = ch.codePointAt(0);
    if (ch === '\t' || ch === '\n' || ch === '\r' || (cp >= 0x20 && cp !== 0x7f && !(cp >= 0x80 && cp <= 0x9f))) {
      printable += 1;
      cleaned += ch;
    } else if (cp === 0) {
      cleaned += ch;
    } else {
      cleaned += ' ';
    }
  }

  if (total < 7 || printable * 100 < total * 85) return null;
  return cleaned;
}

function collectBase64Subtokens(span) {
  const out = [span];
  if (!/[_\-/+]/.test(span)) return out;
  for (const delim of ['_', '-', '/']) {
    const pos = span.indexOf(delim);
    if (pos >= 0) {
      const suffix = span.slice(pos + 1);
      if (suffix.length >= 12 && !out.includes(suffix)) out.push(suffix);
    }
    for (const part of span.split(delim)) {
      if (part.length >= 12 && !out.includes(part)) out.push(part);
    }
  }
  return out;
}

function isPureBase64Line(line) {
  const trimmed = String(line || '').trim();
  if (trimmed.length < 8) return false;
  const unpadded = trimmed.replace(/(?<!=)=+$/, '');
  const pad = trimmed.length - unpadded.length;
  if (pad > 2 || !unpadded) return false;
  return /^[A-Za-z0-9+/_-]+$/.test(unpadded);
}

function extractMultilineBase64Blocks(input) {
  if (!input.includes('\n')) return [];
  const blocks = [];
  let current = '';
  let runLines = 0;
  const maxChars = MAX_BASE64_DECODED_BYTES * 2;

  for (const line of input.split('\n')) {
    const trimmed = line.trim();
    if (isPureBase64Line(trimmed) && current.length + trimmed.length <= maxChars) {
      current += trimmed;
      runLines += 1;
    } else {
      if (runLines >= 2 && current.length >= 12) blocks.push(current);
      current = '';
      runLines = 0;
    }
  }
  if (runLines >= 2 && current.length >= 12) blocks.push(current);
  return blocks;
}

function extractBase64DecodedViews(input) {
  const s = String(input || '');
  const decodedViews = [];
  const seenTokens = new Set();
  const seenDecoded = new Set();

  const pushDecoded = (cand) => {
    const decoded = decodeBase64Text(cand);
    if (!decoded) return;
    const normalized = normalizeUnicode(decodeUrlPercent(decodeJsonEscapes(stripInvisibleChars(decoded))));
    if (!normalized || seenDecoded.has(normalized)) return;
    seenDecoded.add(normalized);
    decodedViews.push(normalized);

    // One nested Base64 pass (e.g., double-encoded PAT)
    if (decodedViews.length < MAX_BASE64_CANDIDATES) {
      const nestedRe = new RegExp(BASE64_SPAN_RE.source, 'g');
      let nm;
      while ((nm = nestedRe.exec(normalized)) !== null) {
        let addedNested = false;
        for (const nestedCand of collectBase64Subtokens(nm[0])) {
          const nested = decodeBase64Text(nestedCand);
          if (!nested) continue;
          const nestedNorm = normalizeUnicode(decodeUrlPercent(decodeJsonEscapes(stripInvisibleChars(nested))));
          if (nestedNorm && !seenDecoded.has(nestedNorm)) {
            seenDecoded.add(nestedNorm);
            decodedViews.push(nestedNorm);
            addedNested = true;
            break;
          }
        }
        if (addedNested || decodedViews.length >= MAX_BASE64_CANDIDATES) break;
      }
    }
  };

  const re = new RegExp(BASE64_SPAN_RE.source, 'g');
  let m;
  while ((m = re.exec(s)) !== null) {
    if (seenTokens.size >= MAX_BASE64_CANDIDATES) break;
    for (const cand of collectBase64Subtokens(m[0])) {
      if (seenTokens.size >= MAX_BASE64_CANDIDATES) break;
      if (seenTokens.has(cand)) continue;
      seenTokens.add(cand);
      pushDecoded(cand);
    }
  }

  for (const block of extractMultilineBase64Blocks(s)) {
    if (seenTokens.size >= MAX_BASE64_CANDIDATES) break;
    if (seenTokens.has(block)) continue;
    seenTokens.add(block);
    pushDecoded(block);
  }

  return decodedViews;
}

function buildInspectionViews(raw) {
  const input = String(raw || '').slice(0, MAX_GUARD_INPUT_BYTES);
  const views = [];
  const seen = new Set();

  const pushView = (view, text) => {
    if (!text || seen.has(text)) return;
    seen.add(text);
    views.push({ view, text });
  };

  pushView('raw', input);

  const stripped = stripInvisibleChars(input);
  const normalized = normalizeUnicode(stripped);
  pushView('normalized', normalized);

  const jsonUnescaped = normalizeUnicode(decodeJsonEscapes(stripped, true));
  pushView('json_unescaped', jsonUnescaped);

  const pathUnescaped = normalizeUnicode(decodeJsonEscapes(stripped, false));
  pushView('json_unescaped', pathUnescaped);

  const urlFromJson = normalizeUnicode(decodeJsonEscapes(decodeUrlPercent(jsonUnescaped), true));
  pushView('url_decoded', urlFromJson);

  const urlFromNorm = normalizeUnicode(decodeUrlPercent(normalized));
  pushView('url_decoded', urlFromNorm);

  let b64Count = 0;
  for (const src of [normalized, jsonUnescaped, urlFromJson, urlFromNorm]) {
    if (!src || b64Count >= MAX_BASE64_CANDIDATES) break;
    for (const decoded of extractBase64DecodedViews(src)) {
      if (b64Count >= MAX_BASE64_CANDIDATES) break;
      if (!seen.has(decoded)) {
        seen.add(decoded);
        views.push({ view: 'base64_decoded', text: decoded });
        b64Count += 1;
      }
    }
  }

  return views;
}

function scanSingleViewForSensitive(text) {
  for (const chk of SENSITIVE_CHECKS) {
    chk.regex.lastIndex = 0;
    const m = chk.regex.exec(text);
    chk.regex.lastIndex = 0;
    if (m) return { kind: chk.kind, match: m[0] };
  }
  return null;
}

function findSensitiveMatch(text) {
  const s = String(text || '');
  if (!s) return null;
  for (const { view, text: viewText } of buildInspectionViews(s)) {
    const hit = scanSingleViewForSensitive(viewText);
    if (hit) return { kind: hit.kind, view, match: hit.match };
  }
  return null;
}

function sanitizeText(value, maxLen = 180) {
  if (typeof value !== 'string') return '';
  SENSITIVE_TEXT.lastIndex = 0;
  const cleaned = value
    .replace(SENSITIVE_TEXT, '[redacted]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, maxLen);
  SENSITIVE_TEXT.lastIndex = 0;
  return cleaned;
}

function sanitizeStringList(list, maxItems = 16, maxLen = 180) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    const clean = sanitizeText(String(item || ''), maxLen);
    if (clean && !out.includes(clean) && out.length < maxItems) out.push(clean);
  }
  return out;
}

function atomicWriteFile(filePath, content, mode = 0o600) {
  assertNoAncestorSymlinks(filePath, 'file');
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  writeAtomicNoFollow(filePath, content, path.basename(filePath), mode);
}

function atomicWriteJson(filePath, obj, mode = 0o600) {
  atomicWriteFile(filePath, JSON.stringify(obj, null, 2) + '\n', mode);
}

function normalizeLevel(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'ultra') return 'paranoid';
  return v === 'off' || LEVELS.includes(v) ? v : null;
}

function normalizePersona(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'samuel' || v === 'sammy' || v === 'sam') return 'samuel';
  if (v === 'samantha') return 'samantha';
  return null;
}

function personaDisplayName(persona) {
  return normalizePersona(persona) === 'samantha' ? 'Slick Sammy (Samantha)' : 'Slick Sammy (Samuel)';
}

function configBase(env = process.env) {
  const safeEnv = env || process.env;
  return safeEnv.XDG_CONFIG_HOME || path.join(getHomeDir(safeEnv), '.config');
}

function crewConfigDir(env = process.env) {
  return getCrewConfigDir(env);
}

function claudeDir(env = process.env) {
  const safeEnv = env || process.env;
  const explicit = typeof safeEnv.CLAUDE_CONFIG_DIR === 'string' ? safeEnv.CLAUDE_CONFIG_DIR.trim() : '';
  return explicit ? path.resolve(explicit) : path.join(getHomeDir(safeEnv), '.claude');
}

function isSafeNonSymlinkDir(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function claudeReadDirs(env = process.env) {
  const safeEnv = env || process.env;
  const primary = path.resolve(claudeDir(safeEnv));
  const fallback = path.resolve(path.join(getHomeDir(safeEnv), '.claude'));
  const dirs = [];
  if (isSafeNonSymlinkDir(primary)) {
    dirs.push(primary);
  }
  if (fallback !== primary && isSafeNonSymlinkDir(fallback)) {
    dirs.push(fallback);
  }
  return dirs;
}

function telemetryDir(env = process.env) {
  return path.join(configBase(env), 'hipster', 'telemetry');
}

// HIPSTER_LEVEL beats the config file; anything unreadable falls back to full.
function defaultLevel(env = process.env) {
  const safeEnv = env || process.env;
  const fromEnv = normalizeLevel(safeEnv.HIPSTER_LEVEL);
  if (fromEnv) return fromEnv;
  try {
    const raw = readRegularFileBounded(path.join(configBase(safeEnv), 'hipster', 'config.json'), MAX_HOOK_CONFIG_BYTES, 'config.json');
    const cfg = JSON.parse(raw);
    return (isPlainObject(cfg) && normalizeLevel(cfg.defaultLevel)) || DEFAULT_LEVEL;
  } catch {
    return DEFAULT_LEVEL;
  }
}

function defaultPersona(env = process.env) {
  const safeEnv = env || process.env;
  const fromEnv = normalizePersona(safeEnv.HIPSTER_PERSONA);
  if (fromEnv) return fromEnv;
  try {
    const raw = readRegularFileBounded(path.join(configBase(safeEnv), 'hipster', 'config.json'), MAX_HOOK_CONFIG_BYTES, 'config.json');
    const cfg = JSON.parse(raw);
    return (isPlainObject(cfg) && normalizePersona(cfg.defaultPersona)) || DEFAULT_PERSONA;
  } catch {
    return DEFAULT_PERSONA;
  }
}

// One file per session so parallel agents in the same project (Maestro, worktrees)
// never flip each other's level. Session IDs are hashed, never used raw in paths.
function stateDir(env = process.env) {
  const safeEnv = env || process.env;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  return safeEnv.HIPSTER_STATE_DIR || path.join(os.tmpdir(), `hipster-${uid}`);
}

function statePath(sessionId, env = process.env) {
  if (!sessionId) return null;
  const key = createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 32);
  return path.join(stateDir(env), key);
}

function readLevel(sessionId, env = process.env) {
  const file = statePath(sessionId, env);
  if (file) {
    try {
      const v = normalizeLevel(readRegularFileBounded(file, 4096, 'state level'));
      if (v) return v;
    } catch { /* no state yet */ }
  }
  return defaultLevel(env);
}

function writeLevel(sessionId, level, env = process.env) {
  const file = statePath(sessionId, env);
  if (file) {
    atomicWriteFile(file, level, 0o600);
  }
  try {
    const dir = stateDir(env);
    atomicWriteFile(path.join(dir, '.hipster-active'), level, 0o600);
  } catch { /* best-effort */ }
}

// Local-only telemetry counter for PreToolUse guard blocks (broken inline <script>, censorship, secrets).
function guardStatsPath(env = process.env) {
  return path.join(stateDir(env), 'guard-stats.json');
}

function recordGuardBlock(sessionId, kind, cwd = process.cwd(), env = process.env) {
  try {
    const file = guardStatsPath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    let data = { total: 0, sessions: {}, projects: {} };
    try {
      const parsed = JSON.parse(readRegularFileBounded(file, MAX_HOOK_CONFIG_BYTES, 'guard-stats.json'));
      if (isPlainObject(parsed)) data = parsed;
    } catch { /* fresh */ }
    data.total = (Number(data.total) || 0) + 1;
    const sid = String(sessionId || 'default');
    const proj = path.basename(path.resolve(cwd || process.cwd())) || 'default';
    data.sessions = isPlainObject(data.sessions) ? data.sessions : {};
    data.projects = isPlainObject(data.projects) ? data.projects : {};
    data.sessions[sid] = (Number(data.sessions[sid]) || 0) + 1;
    if (!isPlainObject(data.projects[proj])) data.projects[proj] = { blocks: 0, byKind: {} };
    data.projects[proj].blocks = (Number(data.projects[proj].blocks) || 0) + 1;
    data.projects[proj].byKind = isPlainObject(data.projects[proj].byKind) ? data.projects[proj].byKind : {};
    data.projects[proj].byKind[kind] = (Number(data.projects[proj].byKind[kind]) || 0) + 1;
    atomicWriteFile(file, JSON.stringify(data), 0o600);
  } catch { /* best-effort */ }
}

function readGuardStats(env = process.env) {
  try {
    const parsed = JSON.parse(readRegularFileBounded(guardStatsPath(env), MAX_HOOK_CONFIG_BYTES, 'guard-stats.json'));
    if (isPlainObject(parsed)) return parsed;
  } catch { /* fallback */ }
  return { total: 0, sessions: {}, projects: {} };
}

function estimateTokens(text) {
  return Math.ceil(Buffer.byteLength(String(text || ''), 'utf8') / 4);
}

function truncateToTokenBudget(text, maxTokens) {
  const s = String(text || '');
  const limit = Number(maxTokens);
  if (!s || !Number.isFinite(limit) || limit <= 0) return '';
  if (estimateTokens(s) <= limit) return s;

  const maxBytes = Math.floor(limit * 4);
  const ellipsis = maxBytes >= 16 ? '...' : '';
  const targetBytes = Math.max(0, maxBytes - Buffer.byteLength(ellipsis, 'utf8'));

  let end = 0;
  let bytes = 0;
  while (end < s.length) {
    const cp = s.codePointAt(end);
    const ch = String.fromCodePoint(cp);
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > targetBytes) break;
    bytes += chBytes;
    end += ch.length;
  }

  let out = s.slice(0, end).trimEnd();
  if (ellipsis) out += ellipsis;
  while (out.length > 0 && estimateTokens(out) > limit) {
    out = out.slice(0, -1);
  }
  return out;
}

const MAX_INPUT = 4 * 1024 * 1024;

function readInput(timeoutMs = 1000) {
  return new Promise((resolve) => {
    let raw = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { resolve(JSON.parse(raw.replace(/^\uFEFF/, '') || '{}')); } catch { resolve({}); }
    };
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => {
      if (raw.length < MAX_INPUT) raw += c.slice(0, MAX_INPUT - raw.length);
      if (raw.length >= MAX_INPUT) finish();
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    setTimeout(finish, timeoutMs).unref();
  });
}

function emitContext(event, text) {
  if (!text) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }));
}

function emitDeny(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  }));
}

const SKILL = path.join(__dirname, '..', 'skills', 'hipster', 'SKILL.md');

// The ruleset is the hipster skill body, so /hipster and the hooks never drift apart.
function rules(level, persona = DEFAULT_PERSONA) {
  let body;
  try {
    body = readRegularFileBounded(SKILL, MAX_HOOK_CONFIG_BYTES, 'SKILL.md').replace(/^---[\s\S]{0,16384}?---\s*/, '');
  } catch {
    body = 'Five-second human comprehension, zero-configuration DX ergonomics, finished interaction states, and live-glass browser/terminal verification before any feature ships.';
  }
  const label = personaDisplayName(persona);
  return `HIPSTER MODE ACTIVE (${label}), level: ${level}. Switch with /hipster, /sammy, $hipster, or @hipster, then lite, full, paranoid, or off.\n\n${body.trim()}`;
}

module.exports = {
  LEVELS,
  DEFAULT_LEVEL,
  PERSONAS,
  DEFAULT_PERSONA,
  SENSITIVE_TEXT,
  SENSITIVE_CHECKS,
  stripInvisibleChars,
  normalizeUnicode,
  decodeJsonEscapes,
  decodeUrlPercent,
  extractBase64DecodedViews,
  buildInspectionViews,
  findSensitiveMatch,
  sanitizeText,
  sanitizeStringList,
  atomicWriteFile,
  atomicWriteJson,
  normalizeLevel,
  normalizePersona,
  personaDisplayName,
  getHomeDir,
  defaultLevel,
  defaultPersona,
  stateDir,
  statePath,
  readLevel,
  writeLevel,
  configBase,
  crewConfigDir,
  claudeDir,
  claudeReadDirs,
  telemetryDir,
  recordGuardBlock,
  readGuardStats,
  estimateTokens,
  truncateToTokenBudget,
  readInput,
  emitContext,
  emitDeny,
  rules,
  CREW_PIPELINE_ORDER,
  CREW_STORE_FILES,
  detectCrewEnsemble,
  formatEnsembleRules,
};

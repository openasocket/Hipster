#!/usr/bin/env node
'use strict';
// Deterministic Contrast, SVG/Icon Linter & CLI Proof Capture Engine (`engine/contrast-svg-cli.js`).
// Provides 3 on-demand capabilities returning compact <= 8192 UTF-8 byte JSON:
//   1. Foundry `apca_wcag_contrast` evaluator (`--contrast <fg> <bg>`) with deterministic pure-JS
//      WCAG 2.2 AA/AAA + APCA W3 0.0.98G-4g Lc fallback reusing `hooks/glass.js`.
//   2. Strict XML + security SVG/Icon linter (`--lint-svg <path-or-dir> [--fix]`) with optional
//      local `svgo` check/optimization (`shell: false`, scrubbed env, atomic no-follow writes).
//   3. CLI UX proof capture (`--cli-proof --cmd <bin> --args-json '[...]'` or `--tape <file.tape>`)
//      wrapping `vhs`/`asciinema` or direct `spawnSync` fallback, persisting verbatim outputs under
//      `.local/live-glass/cli-proofs/<run-id>/` with Doherty <= 400ms latency proof.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  parseCssColor,
  compositeRgbaOver,
  computeContrastRatio,
} = require('../hooks/glass');
const {
  isPlainObject,
  makeSymlinkError,
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  readRegularFileBounded,
  writeAtomicNoFollow,
} = require('../lib/fs-safe');
const { fitArrayFieldByBinarySearch } = require('../lib/safe-scan');
const {
  MAX_STDOUT_BYTES,
  isEnclaveMode,
  scrubString,
  scrubValue,
} = require('./datasets');
const {
  scrubChildEnv,
  findExecutable,
} = require('../scripts/install-tools');
const {
  capToonPayload,
  resolveCliOutputFormat,
} = require('./toon-format');

const SCHEMA_VERSION = 1;
const DEFAULT_CLI_PROOF_DIR = '.local/live-glass/cli-proofs';
const DEFAULT_DOHERTY_THRESHOLD_MS = 400;
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_SVG_BYTES = 4 * 1024 * 1024;
const MAX_TAPE_BYTES = 512 * 1024;
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const MAX_PREVIEW_CHARS = 512;
const RUN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const VALID_RECORDERS = Object.freeze(['auto', 'vhs', 'asciinema', 'direct']);
const VALID_ENTITY_RE = /&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g;
const FORBIDDEN_SVG_ELEMENTS = new Set([
  'foreignobject',
  'iframe',
  'embed',
  'object',
  'applet',
  'handler',
  'listener',
]);
const SMIL_ELEMENTS = new Set([
  'set',
  'animate',
  'animatemotion',
  'animatetransform',
]);

// Official APCA W3 0.0.98G-4g constants (sRGB luminance + power curves)
const APCA_CONSTANTS = Object.freeze({
  mainTRC: 2.4,
  sRco: 0.2126729,
  sGco: 0.7151522,
  sBco: 0.0721750,
  normBG: 0.56,
  normTXT: 0.57,
  revTXT: 0.62,
  revBG: 0.65,
  blkThrs: 0.022,
  blkClmp: 1.414,
  scaleBoW: 1.14,
  scaleWoB: 1.14,
  loBoWoffset: 0.027,
  loWoBoffset: 0.027,
  loClip: 0.1,
  deltaYmin: 0.0005,
});

function makeError(code, message, extras = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extras);
  return err;
}

function round(n, digits = 2) {
  if (!Number.isFinite(n)) return 0;
  const factor = Math.pow(10, digits);
  return Math.round(n * factor) / factor;
}

function isContainedInside(parentDir, candidatePath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidatePath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function assertContainedPath(parentDir, candidatePath, context = 'artifact') {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (!isContainedInside(resolvedParent, resolvedCandidate)) {
    throw makeError(
      'PATH_ESCAPE',
      `Refusing ${context}: path escapes containment directory`,
      { isSecurityError: true }
    );
  }
  return resolvedCandidate;
}

function generateRunId() {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const rand = crypto.randomBytes(3).toString('hex');
  return `cli-${ts}-${rand}`;
}

function sanitizeRunId(rawRunId) {
  if (rawRunId === undefined || rawRunId === null || String(rawRunId).trim() === '') {
    return generateRunId();
  }
  const trimmed = String(rawRunId).trim();
  if (
    trimmed.includes('\0') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    !RUN_ID_RE.test(trimmed)
  ) {
    throw makeError(
      'INVALID_RUN_ID',
      `Invalid runId "${scrubString(trimmed, 48)}": use 1-64 alphanumeric, dot, underscore, or hyphen characters`
    );
  }
  return trimmed;
}

// ---------------------------------------------------------------------------
// Capability 1: Foundry apca_wcag_contrast + Deterministic Pure-JS Fallback
// ---------------------------------------------------------------------------

function parseColorWithFallback(input) {
  const direct = parseCssColor(input);
  if (direct) return direct;
  const s = String(input || '').trim();
  if (/^#[0-9a-f]{4}$/i.test(s)) {
    const hex = s.slice(1);
    return {
      r: parseInt(hex[0] + hex[0], 16),
      g: parseInt(hex[1] + hex[1], 16),
      b: parseInt(hex[2] + hex[2], 16),
      a: parseInt(hex[3] + hex[3], 16) / 255,
    };
  }
  const lower = s.toLowerCase();
  if (lower === 'black') return { r: 0, g: 0, b: 0, a: 1 };
  if (lower === 'white') return { r: 255, g: 255, b: 255, a: 1 };
  return null;
}

function rgbaToHex(rgba) {
  const clampByte = (v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0)));
  const hex2 = (v) => clampByte(v).toString(16).padStart(2, '0');
  return `#${hex2(rgba.r)}${hex2(rgba.g)}${hex2(rgba.b)}`;
}

function apcaRelativeLuminance(rgba) {
  const c = APCA_CONSTANTS;
  const chan = (v) => Math.pow(Math.max(0, Math.min(255, Number(v) || 0)) / 255, c.mainTRC);
  let y = c.sRco * chan(rgba.r) + c.sGco * chan(rgba.g) + c.sBco * chan(rgba.b);
  if (y < 0) y = 0;
  return y > c.blkThrs ? y : y + Math.pow(c.blkThrs - y, c.blkClmp);
}

function computeApcaLc(fgInput, bgInput) {
  const fg = typeof fgInput === 'string' ? parseColorWithFallback(fgInput) : fgInput;
  const bg = typeof bgInput === 'string' ? parseColorWithFallback(bgInput) : bgInput;
  if (!fg || !bg) return 0;

  const c = APCA_CONSTANTS;
  const effFg = fg.a < 1 ? compositeRgbaOver(fg, bg) : fg;
  const yTxt = apcaRelativeLuminance(effFg);
  const yBg = apcaRelativeLuminance(bg);

  if (Math.abs(yBg - yTxt) < c.deltaYmin) return 0;

  if (yBg > yTxt) {
    const sapc = (Math.pow(yBg, c.normBG) - Math.pow(yTxt, c.normTXT)) * c.scaleBoW;
    return sapc < c.loClip ? 0 : (sapc - c.loBoWoffset) * 100;
  }

  const sapc = (Math.pow(yBg, c.revBG) - Math.pow(yTxt, c.revTXT)) * c.scaleWoB;
  return sapc > -c.loClip ? 0 : (sapc + c.loWoBoffset) * 100;
}

function getApcaRequirement(fontSize = 16, fontWeight = 400) {
  if (fontSize >= 24 || (fontSize >= 18 && fontWeight >= 700)) {
    return { minLc: 45, tier: 'large-headline' };
  }
  if (fontSize >= 16 || (fontSize >= 14 && fontWeight >= 600)) {
    return { minLc: 60, tier: 'content-label' };
  }
  return { minLc: 75, tier: 'body-copy' };
}

function evaluateContrastLocal({
  foreground,
  background,
  fontSize = 16,
  fontWeight = 400,
  canvasBg = '#ffffff',
} = {}) {
  const fgRaw = parseColorWithFallback(foreground);
  if (!fgRaw) {
    throw makeError('INVALID_COLOR', `Invalid foreground color: "${scrubString(String(foreground || ''), 48)}"`);
  }
  const bgRaw = parseColorWithFallback(background);
  if (!bgRaw) {
    throw makeError('INVALID_COLOR', `Invalid background color: "${scrubString(String(background || ''), 48)}"`);
  }
  const canvasRaw = parseColorWithFallback(canvasBg);
  if (!canvasRaw) {
    throw makeError('INVALID_COLOR', `Invalid canvas background color: "${scrubString(String(canvasBg || ''), 48)}"`);
  }

  const size = Number(fontSize);
  const weight = Number(fontWeight);
  if (!Number.isFinite(size) || size <= 0 || size > 500) {
    throw makeError('INVALID_ARGS', 'fontSize must be a finite number between 1 and 500');
  }
  if (!Number.isFinite(weight) || weight < 100 || weight > 900) {
    throw makeError('INVALID_ARGS', 'fontWeight must be a finite number between 100 and 900');
  }

  const effBg = bgRaw.a < 1 ? compositeRgbaOver(bgRaw, canvasRaw) : bgRaw;
  const effFg = fgRaw.a < 1 ? compositeRgbaOver(fgRaw, effBg) : fgRaw;
  const alphaComposited = fgRaw.a < 1 || bgRaw.a < 1;

  const wcagRatio = computeContrastRatio(effFg, effBg);
  const lc = computeApcaLc(effFg, effBg);
  const absLc = Math.abs(lc);

  const isLargeText = size >= 24 || (size >= 18.66 && weight >= 700);
  const minRatioRequired = isLargeText ? 3.0 : 4.5;
  const aaNormal = wcagRatio >= 4.5;
  const aaLarge = wcagRatio >= 3.0;
  const aaaNormal = wcagRatio >= 7.0;
  const aaaLarge = wcagRatio >= 4.5;
  const uiNonText = wcagRatio >= 3.0;
  const wcagAa = isLargeText ? aaLarge : aaNormal;
  const wcagAaa = isLargeText ? aaaLarge : aaaNormal;

  const apcaReq = getApcaRequirement(size, weight);
  const apcaPass = absLc >= apcaReq.minLc;
  const polarity = lc > 0 ? 'dark-on-light' : (lc < 0 ? 'light-on-dark' : 'none');

  return {
    schemaVersion: SCHEMA_VERSION,
    capability: 'contrast',
    ok: true,
    pass: wcagAa && apcaPass,
    source: 'local-fallback',
    foundryTool: 'apca_wcag_contrast',
    fallbackReason: null,
    input: {
      foreground: String(foreground).trim(),
      background: String(background).trim(),
      fontSize: size,
      fontWeight: weight,
      canvasBg: String(canvasBg).trim(),
      isLargeText,
    },
    resolved: {
      foregroundHex: rgbaToHex(effFg),
      backgroundHex: rgbaToHex(effBg),
      alphaComposited,
    },
    wcag: {
      ratio: round(wcagRatio, 2),
      minRatioRequired,
      aa: wcagAa,
      aaa: wcagAaa,
      aaNormal,
      aaLarge,
      aaaNormal,
      aaaLarge,
      uiNonText,
    },
    apca: {
      version: 'W3-0.0.98G-4g',
      lc: round(lc, 2),
      absLc: round(absLc, 2),
      polarity,
      tier: apcaReq.tier,
      minLcRequired: apcaReq.minLc,
      pass: apcaPass,
      bodyLc75: absLc >= 75,
      contentLc60: absLc >= 60,
      largeLc45: absLc >= 45,
      spotLc30: absLc >= 30,
    },
  };
}

function mergeFoundryContrastResult(localResult, foundryPayload) {
  if (!isPlainObject(foundryPayload)) return null;
  const ratioRaw = isPlainObject(foundryPayload.wcag)
    ? foundryPayload.wcag.ratio
    : (foundryPayload.wcagRatio ?? foundryPayload.contrastRatio ?? foundryPayload.ratio);
  const lcRaw = isPlainObject(foundryPayload.apca)
    ? foundryPayload.apca.lc
    : (foundryPayload.apcaLc ?? foundryPayload.lc);

  if (ratioRaw === undefined && lcRaw === undefined && typeof foundryPayload.pass !== 'boolean') {
    return null;
  }

  const hasRatio = ratioRaw !== undefined && ratioRaw !== null && ratioRaw !== '' && Number.isFinite(Number(ratioRaw));
  const hasLc = lcRaw !== undefined && lcRaw !== null && lcRaw !== '' && Number.isFinite(Number(lcRaw));
  const nextRatio = hasRatio ? round(Number(ratioRaw), 2) : localResult.wcag.ratio;
  const nextLc = hasLc ? round(Number(lcRaw), 2) : localResult.apca.lc;
  const nextAbsLc = round(Math.abs(nextLc), 2);
  const isLarge = localResult.input.isLargeText;
  const aaNormal = nextRatio >= 4.5;
  const aaLarge = nextRatio >= 3.0;
  const aaaNormal = nextRatio >= 7.0;
  const aaaLarge = nextRatio >= 4.5;
  const wcagAa = isLarge ? aaLarge : aaNormal;
  const wcagAaa = isLarge ? aaaLarge : aaaNormal;
  const apcaPass = nextAbsLc >= localResult.apca.minLcRequired;
  const combinedPass = typeof foundryPayload.pass === 'boolean'
    ? foundryPayload.pass
    : (wcagAa && apcaPass);

  return {
    ...localResult,
    pass: combinedPass,
    source: 'crew-foundry',
    fallbackReason: null,
    wcag: {
      ...localResult.wcag,
      ratio: nextRatio,
      aa: isPlainObject(foundryPayload.wcag) && typeof foundryPayload.wcag.aa === 'boolean'
        ? foundryPayload.wcag.aa
        : wcagAa,
      aaa: isPlainObject(foundryPayload.wcag) && typeof foundryPayload.wcag.aaa === 'boolean'
        ? foundryPayload.wcag.aaa
        : wcagAaa,
      aaNormal,
      aaLarge,
      aaaNormal,
      aaaLarge,
      uiNonText: nextRatio >= 3.0,
    },
    apca: {
      ...localResult.apca,
      lc: nextLc,
      absLc: nextAbsLc,
      polarity: nextLc > 0 ? 'dark-on-light' : (nextLc < 0 ? 'light-on-dark' : 'none'),
      pass: isPlainObject(foundryPayload.apca) && typeof foundryPayload.apca.pass === 'boolean'
        ? foundryPayload.apca.pass
        : apcaPass,
      bodyLc75: nextAbsLc >= 75,
      contentLc60: nextAbsLc >= 60,
      largeLc45: nextAbsLc >= 45,
      spotLc30: nextAbsLc >= 30,
    },
  };
}

function evaluateContrast(options = {}) {
  const {
    foreground,
    background,
    fontSize = 16,
    fontWeight = 400,
    canvasBg = '#ffffff',
    enclave = false,
    disableCrew = false,
    env = process.env,
    includeDefaultDirs = true,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = options;

  const localResult = evaluateContrastLocal({
    foreground,
    background,
    fontSize,
    fontWeight,
    canvasBg,
  });

  if (disableCrew) {
    return { ...localResult, fallbackReason: 'crew-disabled' };
  }
  if (Boolean(enclave) || isEnclaveMode(env)) {
    return { ...localResult, fallbackReason: 'enclave-mode' };
  }

  const crewBin = options.crewBin || findExecutable('crew', env, { includeDefaultDirs });
  if (!crewBin) {
    return { ...localResult, fallbackReason: 'crew-binary-absent' };
  }

  const spawnFn = typeof options.spawnSync === 'function' ? options.spawnSync : spawnSync;
  const foundryInput = {
    foreground: localResult.resolved.foregroundHex,
    background: localResult.resolved.backgroundHex,
    rawForeground: localResult.input.foreground,
    rawBackground: localResult.input.background,
    fontSize: localResult.input.fontSize,
    fontWeight: localResult.input.fontWeight,
  };

  const res = spawnFn(
    crewBin,
    ['tool', 'run', 'apca_wcag_contrast', '--input-json', JSON.stringify(foundryInput)],
    {
      shell: false,
      encoding: 'utf8',
      env: scrubChildEnv(env),
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
    }
  );

  if (!res || res.error || res.status !== 0) {
    return { ...localResult, fallbackReason: 'crew-tool-failed' };
  }

  try {
    const parsed = JSON.parse(String(res.stdout || '').trim());
    const merged = mergeFoundryContrastResult(localResult, parsed);
    if (!merged) {
      return { ...localResult, fallbackReason: 'crew-invalid-json' };
    }
    return merged;
  } catch {
    return { ...localResult, fallbackReason: 'crew-invalid-json' };
  }
}

// ---------------------------------------------------------------------------
// Capability 2: Strict XML & Security SVG/Icon Linter + Optional Local svgo
// ---------------------------------------------------------------------------

function decodeXmlEntities(str) {
  return String(str || '').replace(
    /&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g,
    (match, body) => {
      if (body === 'amp') return '&';
      if (body === 'lt') return '<';
      if (body === 'gt') return '>';
      if (body === 'quot') return '"';
      if (body === 'apos') return "'";
      const code = body.startsWith('#x')
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return '';
      try {
        return String.fromCodePoint(code);
      } catch {
        return '';
      }
    }
  );
}

function isForbiddenUri(rawVal) {
  const decoded = decodeXmlEntities(rawVal);
  // eslint-disable-next-line no-control-regex
  const normalized = decoded.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
  if (/(?:^|[;,'"(])(?:javascript|vbscript):/.test(normalized)) return true;
  if (/data:text\/html/.test(normalized)) return true;
  if (/data:application\/xhtml\+xml/.test(normalized)) return true;
  return false;
}

function hasUnescapedXmlChars(str) {
  if (String(str).includes('<')) return true;
  const stripped = String(str).replace(VALID_ENTITY_RE, '');
  return stripped.includes('&');
}

function localXmlName(name) {
  const idx = String(name).indexOf(':');
  return idx === -1 ? String(name) : String(name).slice(idx + 1);
}

function lintSvgContent(xml, fileLabel = 'input.svg') {
  const findings = [];
  const seenKeys = new Set();
  const addFinding = (rule, category, message, offset = null) => {
    if (findings.length >= 500) return;
    const key = `${rule}:${offset === null ? 'global' : offset}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    const entry = { rule, category, severity: 'error', message };
    if (Number.isInteger(offset)) entry.offset = offset;
    findings.push(entry);
  };

  if (typeof xml !== 'string' || !xml.trim()) {
    addFinding('svg-empty', 'xml', `${fileLabel}: SVG content is empty`, 0);
    return {
      file: fileLabel,
      pass: false,
      validXml: false,
      securityPass: true,
      bytes: Buffer.byteLength(String(xml || ''), 'utf8'),
      findings,
      summary: { totalFindings: findings.length, xmlErrors: 1, securityErrors: 0 },
    };
  }

  const bytes = Buffer.byteLength(xml, 'utf8');

  // Raw security pre-scan catches <script> / XXE even when XML is intentionally malformed.
  const scriptRe = /<\s*(?:[A-Za-z_][\w.-]*:)?script\b/gi;
  let scriptMatch;
  while ((scriptMatch = scriptRe.exec(xml)) !== null) {
    addFinding('svg-forbidden-script', 'security', `${fileLabel}: forbidden <script> tag`, scriptMatch.index);
  }

  const entityRe = /<!(?:ENTITY|DOCTYPE)\b/gi;
  let entityMatch;
  while ((entityMatch = entityRe.exec(xml)) !== null) {
    addFinding(
      'svg-forbidden-doctype-entity',
      'security',
      `${fileLabel}: forbidden <!DOCTYPE>/<!ENTITY> declaration`,
      entityMatch.index
    );
  }

  let i = 0;
  const n = xml.length;
  const stack = [];
  let rootCount = 0;
  let rootTag = null;

  if (xml.charCodeAt(0) === 0xfeff) i = 1;
  while (i < n && /\s/.test(xml[i])) i += 1;

  if (xml.startsWith('<?xml', i)) {
    const declEnd = xml.indexOf('?>', i + 5);
    if (declEnd === -1) {
      addFinding('svg-xml-unterminated-decl', 'xml', `${fileLabel}: unterminated XML declaration`, i);
      i = n;
    } else {
      i = declEnd + 2;
    }
  }

  while (i < n) {
    if (xml[i] === '<') {
      if (xml.startsWith('<!--', i)) {
        const end = xml.indexOf('-->', i + 4);
        if (end === -1) {
          addFinding('svg-xml-comment', 'xml', `${fileLabel}: unterminated XML comment`, i);
          break;
        }
        const body = xml.slice(i + 4, end);
        if (body.includes('--') || body.endsWith('-')) {
          addFinding('svg-xml-comment', 'xml', `${fileLabel}: invalid '--' or trailing '-' in XML comment`, i);
        }
        i = end + 3;
        continue;
      }

      if (xml.startsWith('<![CDATA[', i)) {
        const end = xml.indexOf(']]>', i + 9);
        if (end === -1) {
          addFinding('svg-xml-cdata', 'xml', `${fileLabel}: unterminated CDATA section`, i);
          break;
        }
        if (stack.length === 0) {
          addFinding('svg-xml-cdata', 'xml', `${fileLabel}: CDATA outside root element`, i);
        } else {
          const cdata = xml.slice(i + 9, end);
          const parentTag = localXmlName(stack[stack.length - 1]).toLowerCase();
          if (parentTag === 'style' && isForbiddenUri(cdata)) {
            addFinding('svg-forbidden-uri', 'security', `${fileLabel}: forbidden URI inside <style> CDATA`, i);
          }
        }
        i = end + 3;
        continue;
      }

      if (xml.startsWith('<?', i)) {
        const piEnd = xml.indexOf('?>', i + 2);
        if (piEnd === -1) {
          addFinding('svg-xml-unterminated-pi', 'xml', `${fileLabel}: unterminated processing instruction`, i);
          break;
        }
        i = piEnd + 2;
        continue;
      }

      if (xml.startsWith('<!', i)) {
        const nextGt = xml.indexOf('>', i + 2);
        const bracketIdx = xml.indexOf('[', i + 2);
        let declClose = nextGt;
        if (bracketIdx !== -1 && (nextGt === -1 || bracketIdx < nextGt)) {
          const subsetEnd = xml.indexOf(']>', bracketIdx + 1);
          declClose = subsetEnd !== -1 ? subsetEnd + 1 : -1;
        }
        if (/^<!(?:DOCTYPE|ENTITY)\b/i.test(xml.slice(i))) {
          addFinding(
            'svg-forbidden-doctype-entity',
            'security',
            `${fileLabel}: forbidden <!DOCTYPE>/<!ENTITY> declaration`,
            i
          );
        } else {
          addFinding(
            'svg-xml-malformed-decl',
            'xml',
            `${fileLabel}: forbidden or malformed XML declaration`,
            i
          );
        }
        if (declClose === -1) {
          addFinding('svg-xml-malformed-decl', 'xml', `${fileLabel}: unterminated declaration`, i);
          break;
        }
        i = declClose + 1;
        continue;
      }

      if (xml.startsWith('</', i)) {
        const closeEnd = xml.indexOf('>', i + 2);
        if (closeEnd === -1) {
          addFinding('svg-xml-unterminated-close', 'xml', `${fileLabel}: unterminated closing tag`, i);
          break;
        }
        const tagName = xml.slice(i + 2, closeEnd).trim();
        if (!/^[A-Za-z_][\w:.-]*$/.test(tagName)) {
          addFinding('svg-xml-invalid-tag', 'xml', `${fileLabel}: invalid closing tag name "${tagName}"`, i);
        } else if (stack.length === 0) {
          addFinding('svg-xml-unmatched-close', 'xml', `${fileLabel}: unexpected closing tag </${tagName}>`, i);
        } else {
          const expected = stack.pop();
          if (tagName !== expected) {
            addFinding(
              'svg-xml-tag-mismatch',
              'xml',
              `${fileLabel}: mismatched closing tag </${tagName}> (expected </${expected}>)`,
              i
            );
          }
        }
        i = closeEnd + 1;
        continue;
      }

      let j = i + 1;
      const nameMatch = /^[A-Za-z_][\w:.-]*/.exec(xml.slice(j));
      if (!nameMatch) {
        addFinding('svg-xml-invalid-tag', 'xml', `${fileLabel}: invalid opening tag near offset ${i}`, i);
        const nextGt = xml.indexOf('>', j);
        if (nextGt === -1) break;
        i = nextGt + 1;
        continue;
      }

      const tagName = nameMatch[0];
      j += tagName.length;

      const lowerLocalTag = localXmlName(tagName).toLowerCase();
      if (lowerLocalTag === 'script') {
        addFinding('svg-forbidden-script', 'security', `${fileLabel}: forbidden <${tagName}> tag`, i);
      } else if (FORBIDDEN_SVG_ELEMENTS.has(lowerLocalTag)) {
        addFinding('svg-forbidden-element', 'security', `${fileLabel}: forbidden <${tagName}> element`, i);
      }

      if (stack.length === 0) {
        rootCount += 1;
        if (rootCount === 1) rootTag = tagName;
        if (rootCount > 1) {
          addFinding('svg-xml-multiple-roots', 'xml', `${fileLabel}: multiple root elements`, i);
        }
      }

      let selfClosing = false;
      let tagAborted = false;
      const seenAttrs = new Set();

      while (j < n) {
        while (j < n && /\s/.test(xml[j])) j += 1;
        if (j >= n) {
          addFinding('svg-xml-unterminated-tag', 'xml', `${fileLabel}: unterminated start tag <${tagName}>`, i);
          tagAborted = true;
          break;
        }
        if (xml.startsWith('/>', j)) {
          selfClosing = true;
          j += 2;
          break;
        }
        if (xml[j] === '>') {
          j += 1;
          break;
        }

        const attrMatch = /^([A-Za-z_][\w:.-]*)\s*=\s*(["'])/.exec(xml.slice(j));
        if (!attrMatch) {
          addFinding('svg-xml-malformed-attr', 'xml', `${fileLabel}: malformed attribute in <${tagName}>`, j);
          const recoverGt = xml.indexOf('>', j);
          if (recoverGt === -1) {
            tagAborted = true;
            j = n;
          } else {
            if (recoverGt > 0 && xml[recoverGt - 1] === '/') selfClosing = true;
            j = recoverGt + 1;
          }
          break;
        }

        const attrName = attrMatch[1];
        const quote = attrMatch[2];
        const attrOffset = j;
        j += attrMatch[0].length;

        if (seenAttrs.has(attrName)) {
          addFinding(
            'svg-xml-duplicate-attr',
            'xml',
            `${fileLabel}: duplicate attribute "${attrName}" on <${tagName}>`,
            attrOffset
          );
        }
        seenAttrs.add(attrName);

        const valEnd = xml.indexOf(quote, j);
        if (valEnd === -1) {
          addFinding(
            'svg-xml-unterminated-attr',
            'xml',
            `${fileLabel}: unterminated attribute "${attrName}" in <${tagName}>`,
            attrOffset
          );
          tagAborted = true;
          j = n;
          break;
        }

        const attrVal = xml.slice(j, valEnd);
        if (hasUnescapedXmlChars(attrVal)) {
          addFinding(
            'svg-xml-unescaped-char',
            'xml',
            `${fileLabel}: unescaped '<' or '&' in attribute "${attrName}" on <${tagName}>`,
            attrOffset
          );
        }

        const localAttr = localXmlName(attrName);
        const lowerAttr = localAttr.toLowerCase();
        if (/^on[a-z]/i.test(localAttr)) {
          addFinding(
            'svg-forbidden-event-handler',
            'security',
            `${fileLabel}: forbidden event handler attribute "${attrName}" on <${tagName}>`,
            attrOffset
          );
        }

        if (lowerAttr === 'srcdoc') {
          addFinding(
            'svg-forbidden-srcdoc',
            'security',
            `${fileLabel}: forbidden srcdoc attribute on <${tagName}>`,
            attrOffset
          );
        }

        if (
          SMIL_ELEMENTS.has(lowerLocalTag) &&
          lowerAttr === 'attributename' &&
          // eslint-disable-next-line no-control-regex
          /^on[a-z]/i.test(decodeXmlEntities(attrVal).replace(/[\u0000-\u0020]+/g, ''))
        ) {
          addFinding(
            'svg-forbidden-event-handler',
            'security',
            `${fileLabel}: forbidden SMIL event target attributeName="${attrVal.trim()}" on <${tagName}>`,
            attrOffset
          );
        }

        if (isForbiddenUri(attrVal)) {
          addFinding(
            'svg-forbidden-uri',
            'security',
            `${fileLabel}: forbidden URI in attribute "${attrName}" on <${tagName}>`,
            attrOffset
          );
        }

        j = valEnd + 1;
      }

      if (!selfClosing && !tagAborted) {
        stack.push(tagName);
      }
      i = j;
    } else {
      const nextTag = xml.indexOf('<', i);
      const text = nextTag === -1 ? xml.slice(i) : xml.slice(i, nextTag);
      if (stack.length === 0) {
        if (text.trim() !== '') {
          addFinding('svg-xml-text-outside-root', 'xml', `${fileLabel}: non-whitespace text outside root element`, i);
        }
      } else {
        if (hasUnescapedXmlChars(text)) {
          addFinding(
            'svg-xml-unescaped-char',
            'xml',
            `${fileLabel}: unescaped '&' or '<' inside <${stack[stack.length - 1]}>`,
            i
          );
        }
        const parentTag = localXmlName(stack[stack.length - 1]).toLowerCase();
        if (parentTag === 'style' && isForbiddenUri(text)) {
          addFinding('svg-forbidden-uri', 'security', `${fileLabel}: forbidden URI inside <style> text`, i);
        }
      }
      i = nextTag === -1 ? n : nextTag;
    }
  }

  if (rootCount === 0) {
    addFinding('svg-xml-no-root', 'xml', `${fileLabel}: missing root <svg> element`, 0);
  } else if (localXmlName(rootTag).toLowerCase() !== 'svg') {
    addFinding('svg-xml-root-not-svg', 'xml', `${fileLabel}: root element must be <svg>, got <${rootTag}>`, 0);
  }
  if (stack.length > 0) {
    addFinding(
      'svg-xml-unclosed-tag',
      'xml',
      `${fileLabel}: unclosed tag(s): ${stack.join(', ')}`,
      xml.length
    );
  }

  const xmlErrors = findings.filter((f) => f.category === 'xml').length;
  const securityErrors = findings.filter((f) => f.category === 'security').length;

  return {
    file: fileLabel,
    pass: findings.length === 0,
    validXml: xmlErrors === 0,
    securityPass: securityErrors === 0,
    bytes,
    findings,
    summary: {
      totalFindings: findings.length,
      xmlErrors,
      securityErrors,
    },
  };
}

function collectSvgTargets(targetPath, { root = process.cwd() } = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw makeError('INVALID_ARGS', 'Expected non-empty SVG file or directory path');
  }
  if (targetPath.includes('\0')) {
    throw makeError('INVALID_ARGS', 'SVG target path must not contain NUL bytes');
  }

  const resolvedRoot = path.resolve(root);
  const targetAbs = path.resolve(resolvedRoot, targetPath.trim());
  const stopDir = isContainedInside(resolvedRoot, targetAbs) ? resolvedRoot : null;

  assertNoAncestorSymlinks(targetAbs, 'svg target', stopDir);
  const st = assertNotSymlinkIfExists(targetAbs, 'svg target');
  if (!st) {
    throw makeError('TARGET_NOT_FOUND', `SVG target not found: ${scrubString(targetPath, 80)}`);
  }

  if (st.isFile()) {
    return { targetAbs, files: [targetAbs], isDirectory: false, stopDir, resolvedRoot };
  }

  if (!st.isDirectory()) {
    throw makeError('INVALID_TARGET', `Expected regular SVG file or directory: ${scrubString(targetPath, 80)}`);
  }

  assertNoSymlinksInTree(targetAbs, 'svg directory');

  const files = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const entryStat = fs.lstatSync(full);
      if (entryStat.isSymbolicLink()) {
        throw makeSymlinkError(`Refused symlink inside svg directory: ${full}`);
      }
      if (entryStat.isDirectory()) {
        walk(full);
      } else if (entryStat.isFile() && entry.name.toLowerCase().endsWith('.svg')) {
        files.push(full);
      }
    }
  };
  walk(targetAbs);

  return { targetAbs, files, isDirectory: true, stopDir, resolvedRoot };
}

function lintSvgPath(targetPath, options = {}) {
  const {
    root = process.cwd(),
    fix = false,
    disableSvgo = false,
    svgoBin: explicitSvgoBin = null,
    env = process.env,
    includeDefaultDirs = true,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = options;

  const { targetAbs, files, isDirectory, stopDir, resolvedRoot } = collectSvgTargets(targetPath, { root });
  if (files.length === 0) {
    throw makeError('NO_SVG_FILES', `No .svg files found in directory: ${scrubString(targetPath, 80)}`);
  }

  const svgoBin = disableSvgo
    ? null
    : (explicitSvgoBin || findExecutable('svgo', env, { includeDefaultDirs }));
  const spawnFn = typeof options.spawnSync === 'function' ? options.spawnSync : spawnSync;
  const cleanEnv = svgoBin ? scrubChildEnv(env) : null;

  const fileResults = [];
  let filesPassed = 0;
  let filesFailed = 0;
  let totalFindings = 0;
  let xmlErrors = 0;
  let securityErrors = 0;
  let filesOptimized = 0;
  let svgoErrors = 0;

  for (const fileAbs of files) {
    const fileStop = isContainedInside(resolvedRoot, fileAbs) ? resolvedRoot : stopDir;
    const raw = readRegularFileBounded(fileAbs, MAX_SVG_BYTES, 'svg file', fileStop);
    const displayPath = isContainedInside(resolvedRoot, fileAbs)
      ? path.relative(resolvedRoot, fileAbs).replace(/\\/g, '/')
      : path.basename(fileAbs);

    const lint = lintSvgContent(raw, displayPath);
    let svgoResult = {
      status: svgoBin ? 'pending' : 'skipped-no-tool',
      bytesOriginal: lint.bytes,
      bytesOptimized: null,
      bytesSaved: 0,
      optimizable: false,
      fixed: false,
    };

    if (svgoBin && lint.pass) {
      const res = spawnFn(svgoBin, ['-i', fileAbs, '-o', '-'], {
        shell: false,
        encoding: 'utf8',
        env: cleanEnv,
        timeout: timeoutMs,
        maxBuffer: MAX_SVG_BYTES,
      });

      if (!res || res.error || res.status !== 0 || !String(res.stdout || '').trim()) {
        svgoErrors += 1;
        svgoResult = {
          status: 'svgo-error',
          bytesOriginal: lint.bytes,
          bytesOptimized: null,
          bytesSaved: 0,
          optimizable: false,
          fixed: false,
          error: scrubString((res && (res.stderr || (res.error && res.error.message))) || 'svgo failed', 120),
        };
      } else {
        const optimizedSvg = String(res.stdout);
        const bytesOptimized = Buffer.byteLength(optimizedSvg, 'utf8');
        const bytesSaved = Math.max(0, lint.bytes - bytesOptimized);
        const optimizable = optimizedSvg !== raw && bytesSaved > 0;
        let fixed = false;

        if (fix && optimizedSvg !== raw) {
          const postFixLint = lintSvgContent(optimizedSvg, displayPath);
          if (postFixLint.pass) {
            writeAtomicNoFollow(fileAbs, optimizedSvg, 'svg file', 0o644, fileStop);
            fixed = true;
            filesOptimized += 1;
          } else {
            svgoErrors += 1;
            svgoResult = {
              status: 'svgo-postcheck-failed',
              bytesOriginal: lint.bytes,
              bytesOptimized,
              bytesSaved,
              optimizable,
              fixed: false,
            };
          }
        }

        if (svgoResult.status !== 'svgo-postcheck-failed') {
          svgoResult = {
            status: fixed ? 'fixed' : (optimizable ? 'optimizable' : 'clean'),
            bytesOriginal: lint.bytes,
            bytesOptimized,
            bytesSaved,
            optimizable,
            fixed,
          };
        }
      }
    } else if (svgoBin && !lint.pass) {
      svgoResult = {
        status: 'skipped-lint-failed',
        bytesOriginal: lint.bytes,
        bytesOptimized: null,
        bytesSaved: 0,
        optimizable: false,
        fixed: false,
      };
    }

    if (lint.pass) {
      filesPassed += 1;
    } else {
      filesFailed += 1;
    }
    totalFindings += lint.summary.totalFindings;
    xmlErrors += lint.summary.xmlErrors;
    securityErrors += lint.summary.securityErrors;

    fileResults.push({
      ...lint,
      svgo: svgoResult,
    });
  }

  const displayTarget = isContainedInside(resolvedRoot, targetAbs)
    ? path.relative(resolvedRoot, targetAbs).replace(/\\/g, '/') || '.'
    : path.basename(targetAbs);

  const svgoSummary = svgoBin
    ? {
        available: true,
        status: svgoErrors > 0 ? 'error' : (fix ? (filesOptimized > 0 ? 'fixed' : 'clean') : 'checked'),
        mode: fix ? 'fix' : 'dry-check',
        filesOptimized,
        errors: svgoErrors,
      }
    : {
        available: false,
        status: 'skipped-no-tool',
        mode: fix ? 'fix' : 'dry-check',
        filesOptimized: 0,
        errors: 0,
        installHint: 'node scripts/install-tools.js --tools svgo',
      };

  return {
    schemaVersion: SCHEMA_VERSION,
    capability: 'lint-svg',
    ok: true,
    pass: filesFailed === 0 && svgoErrors === 0,
    target: displayTarget,
    isDirectory,
    fix: Boolean(fix),
    svgo: svgoSummary,
    counts: {
      filesChecked: fileResults.length,
      filesPassed,
      filesFailed,
      totalFindings,
      xmlErrors,
      securityErrors,
      filesOptimized,
    },
    files: fileResults,
  };
}

// ---------------------------------------------------------------------------
// Capability 3: CLI UX Proof Capture (vhs / asciinema + direct spawnSync)
// ---------------------------------------------------------------------------

function resolveCliProofRunDir({
  root = process.cwd(),
  artifactDir = DEFAULT_CLI_PROOF_DIR,
  runId,
} = {}) {
  const safeRunId = sanitizeRunId(runId);
  const resolvedRoot = path.resolve(root);
  const rawArt = typeof artifactDir === 'string' && artifactDir.trim()
    ? artifactDir.trim()
    : DEFAULT_CLI_PROOF_DIR;
  if (rawArt.includes('\0')) {
    throw makeError('INVALID_ARGS', 'Artifact directory path must not contain NUL bytes');
  }

  const artifactRoot = assertContainedPath(
    resolvedRoot,
    path.resolve(resolvedRoot, rawArt),
    'cli-proofs artifact dir'
  );

  assertNoAncestorSymlinks(artifactRoot, 'cli-proofs artifact dir', resolvedRoot);
  const artStat = assertNotSymlinkIfExists(artifactRoot, 'cli-proofs artifact dir');
  if (artStat && !artStat.isDirectory()) {
    throw makeError('INVALID_ARTIFACT_DIR', 'cli-proofs artifact path exists and is not a directory');
  }

  const runDir = path.join(artifactRoot, safeRunId);
  assertNoAncestorSymlinks(runDir, 'cli-proof run dir', resolvedRoot);
  const runStat = assertNotSymlinkIfExists(runDir, 'cli-proof run dir');
  if (runStat && !runStat.isDirectory()) {
    throw makeError('INVALID_ARTIFACT_DIR', 'cli-proof run path exists and is not a directory');
  }

  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  assertNoAncestorSymlinks(runDir, 'cli-proof run dir', resolvedRoot);
  assertNoSymlinksInTree(runDir, 'cli-proof run dir');

  const relRoot = path.relative(resolvedRoot, artifactRoot).replace(/\\/g, '/') || DEFAULT_CLI_PROOF_DIR;
  const runRelDir = `${relRoot}/${safeRunId}`;

  return {
    runId: safeRunId,
    rootDir: resolvedRoot,
    artifactRoot,
    runDir,
    runRelDir,
  };
}

function posixShellQuote(token) {
  const s = String(token);
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function formatTapeString(token) {
  const s = String(token);
  if (/[\r\n\0]/.test(s)) {
    throw makeError('INVALID_ARGS', 'VHS tape string must not contain CR, LF, or NUL characters');
  }
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function buildGeneratedVhsTape(cmd, args, gifPath) {
  const fullCmd = [cmd, ...args].map(posixShellQuote).join(' ');
  return [
    `Output ${formatTapeString(gifPath)}`,
    'Set Shell "bash"',
    'Set FontSize 14',
    'Set Width 1200',
    'Set Height 640',
    `Type ${formatTapeString(fullCmd)}`,
    'Enter',
    'Sleep 500ms',
    '',
  ].join('\n');
}

function toBoundedPreview(text, maxChars = MAX_PREVIEW_CHARS) {
  const raw = String(text || '');
  const scrubbed = scrubString(raw, maxChars);
  return {
    bytes: Buffer.byteLength(raw, 'utf8'),
    preview: scrubbed,
    truncated: raw.length > maxChars,
  };
}

function captureCliProof(options = {}) {
  const {
    cmd = '',
    args = [],
    tape = '',
    cwd = '',
    root = process.cwd(),
    artifactDir = DEFAULT_CLI_PROOF_DIR,
    runId,
    recorder = 'auto',
    disableRecorder = false,
    vhsBin: explicitVhsBin = null,
    asciinemaBin: explicitAsciinemaBin = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    dohertyThresholdMs = DEFAULT_DOHERTY_THRESHOLD_MS,
    strictDoherty = false,
    env = process.env,
    includeDefaultDirs = true,
  } = options;

  const safeRecorder = String(recorder || 'auto').trim().toLowerCase();
  if (!VALID_RECORDERS.includes(safeRecorder)) {
    throw makeError('INVALID_ARGS', `Invalid recorder "${safeRecorder}". Expected auto, vhs, asciinema, or direct.`);
  }

  const hasCmd = typeof cmd === 'string' && cmd.trim().length > 0;
  const hasTape = typeof tape === 'string' && tape.trim().length > 0;
  if (!hasCmd && !hasTape) {
    throw makeError('INVALID_ARGS', 'CLI proof capture requires --cmd "<bin>" or --tape <file.tape>');
  }
  if (hasCmd && cmd.includes('\0')) {
    throw makeError('INVALID_ARGS', 'Command binary must not contain NUL bytes');
  }
  if (hasTape && tape.includes('\0')) {
    throw makeError('INVALID_ARGS', 'Tape file path must not contain NUL bytes');
  }

  if (!Array.isArray(args)) {
    throw makeError('INVALID_ARGS', '--args-json must be a JSON array of strings');
  }
  const normalizedArgs = args.map((item) => {
    if (typeof item !== 'string' && typeof item !== 'number' && typeof item !== 'boolean') {
      throw makeError('INVALID_ARGS', '--args-json entries must be primitive strings, numbers, or booleans');
    }
    const str = String(item);
    if (str.includes('\0')) {
      throw makeError('INVALID_ARGS', 'CLI argument must not contain NUL bytes');
    }
    return str;
  });

  const safeTimeout = Number(timeoutMs);
  if (!Number.isFinite(safeTimeout) || safeTimeout < 100 || safeTimeout > 300000) {
    throw makeError('INVALID_ARGS', '--timeout-ms must be between 100 and 300000');
  }

  const safeDoherty = Number(dohertyThresholdMs);
  if (!Number.isFinite(safeDoherty) || safeDoherty <= 0 || safeDoherty > 60000) {
    throw makeError('INVALID_ARGS', '--doherty-ms must be between 1 and 60000');
  }

  const resolvedRoot = path.resolve(root);
  let execCwd = resolvedRoot;
  if (typeof cwd === 'string' && cwd.trim()) {
    if (cwd.includes('\0')) {
      throw makeError('INVALID_ARGS', '--cwd must not contain NUL bytes');
    }
    execCwd = path.resolve(resolvedRoot, cwd.trim());
    const cwdStop = isContainedInside(resolvedRoot, execCwd) ? resolvedRoot : null;
    assertNoAncestorSymlinks(execCwd, 'cli-proof cwd', cwdStop);
    const cwdStat = assertNotSymlinkIfExists(execCwd, 'cli-proof cwd');
    if (!cwdStat || !cwdStat.isDirectory()) {
      throw makeError('INVALID_CWD', `Working directory does not exist: ${scrubString(cwd, 80)}`);
    }
  }

  let tapeAbs = null;
  if (hasTape) {
    tapeAbs = path.resolve(resolvedRoot, tape.trim());
    const tapeStop = isContainedInside(resolvedRoot, tapeAbs) ? resolvedRoot : null;
    assertNoAncestorSymlinks(tapeAbs, 'vhs tape', tapeStop);
    const tapeStat = assertNotSymlinkIfExists(tapeAbs, 'vhs tape');
    if (!tapeStat) {
      throw makeError('TARGET_NOT_FOUND', `Tape file not found: ${scrubString(tape, 80)}`);
    }
    readRegularFileBounded(tapeAbs, MAX_TAPE_BYTES, 'vhs tape', tapeStop);
  }

  const dirInfo = resolveCliProofRunDir({
    root: resolvedRoot,
    artifactDir,
    runId,
  });

  const cleanEnv = scrubChildEnv(env);
  const spawnFn = typeof options.spawnSync === 'function' ? options.spawnSync : spawnSync;

  const useRecorders = !disableRecorder && safeRecorder !== 'direct';
  const vhsBin = useRecorders
    ? (explicitVhsBin || findExecutable('vhs', env, { includeDefaultDirs }))
    : null;
  const asciinemaBin = useRecorders
    ? (explicitAsciinemaBin || findExecutable('asciinema', env, { includeDefaultDirs }))
    : null;

  let activeRecorder = 'direct-spawnSync';
  let fallbackReason = null;
  let installHint = null;
  let recordingRelPath = null;
  let spawnRes = null;
  let latencyMs = 0;

  const runDirect = (reason = null) => {
    activeRecorder = 'direct-spawnSync';
    fallbackReason = reason;
    const t0 = process.hrtime.bigint();
    spawnRes = spawnFn(cmd.trim(), normalizedArgs, {
      shell: false,
      encoding: 'utf8',
      env: cleanEnv,
      cwd: execCwd,
      timeout: safeTimeout,
      maxBuffer: MAX_CAPTURE_BYTES,
    });
    latencyMs = round(Number(process.hrtime.bigint() - t0) / 1e6, 2);
  };

  if (hasTape) {
    if ((safeRecorder === 'auto' || safeRecorder === 'vhs') && vhsBin) {
      const gifAbs = path.join(dirInfo.runDir, 'session.gif');
      assertNotSymlinkIfExists(gifAbs, 'vhs recording output');
      const t0 = process.hrtime.bigint();
      spawnRes = spawnFn(vhsBin, [tapeAbs, '-o', gifAbs], {
        shell: false,
        encoding: 'utf8',
        env: cleanEnv,
        cwd: execCwd,
        timeout: safeTimeout,
        maxBuffer: MAX_CAPTURE_BYTES,
      });
      latencyMs = round(Number(process.hrtime.bigint() - t0) / 1e6, 2);
      activeRecorder = 'vhs';
      assertNoSymlinksInTree(dirInfo.runDir, 'cli-proof run dir');
      const gifStat = assertNotSymlinkIfExists(gifAbs, 'vhs recording output');
      if (gifStat && gifStat.isFile()) {
        recordingRelPath = `${dirInfo.runRelDir}/session.gif`;
      }
    } else if (hasCmd) {
      runDirect(vhsBin ? 'recorder-direct-requested' : 'vhs-binary-absent');
    } else {
      activeRecorder = 'unavailable';
      fallbackReason = 'vhs-binary-absent';
      installHint = 'node scripts/install-tools.js --tools vhs';
    }
  } else if (safeRecorder === 'vhs' && vhsBin) {
    const gifAbs = path.join(dirInfo.runDir, 'session.gif');
    assertNotSymlinkIfExists(gifAbs, 'vhs recording output');
    const genTapeAbs = path.join(dirInfo.runDir, 'capture.tape');
    writeAtomicNoFollow(
      genTapeAbs,
      buildGeneratedVhsTape(cmd.trim(), normalizedArgs, gifAbs),
      'generated vhs tape',
      0o600,
      dirInfo.rootDir
    );
    const t0 = process.hrtime.bigint();
    spawnRes = spawnFn(vhsBin, [genTapeAbs], {
      shell: false,
      encoding: 'utf8',
      env: cleanEnv,
      cwd: execCwd,
      timeout: safeTimeout,
      maxBuffer: MAX_CAPTURE_BYTES,
    });
    latencyMs = round(Number(process.hrtime.bigint() - t0) / 1e6, 2);
    activeRecorder = 'vhs';
    assertNoSymlinksInTree(dirInfo.runDir, 'cli-proof run dir');
    const gifStat = assertNotSymlinkIfExists(gifAbs, 'vhs recording output');
    if (gifStat && gifStat.isFile()) {
      recordingRelPath = `${dirInfo.runRelDir}/session.gif`;
    }
  } else if ((safeRecorder === 'asciinema' || safeRecorder === 'auto') && asciinemaBin) {
    const castAbs = path.join(dirInfo.runDir, 'session.cast');
    assertNotSymlinkIfExists(castAbs, 'asciinema recording output');
    const quotedCmd = [cmd.trim(), ...normalizedArgs].map(posixShellQuote).join(' ');
    const t0 = process.hrtime.bigint();
    const ascRes = spawnFn(
      asciinemaBin,
      ['rec', '--overwrite', '--return', '--quiet', '-c', quotedCmd, castAbs],
      {
        shell: false,
        encoding: 'utf8',
        env: cleanEnv,
        cwd: execCwd,
        timeout: safeTimeout,
        maxBuffer: MAX_CAPTURE_BYTES,
      }
    );
    const ascLatency = round(Number(process.hrtime.bigint() - t0) / 1e6, 2);
    assertNoSymlinksInTree(dirInfo.runDir, 'cli-proof run dir');
    const castStat = assertNotSymlinkIfExists(castAbs, 'asciinema recording output');
    if (ascRes && !ascRes.error && ((castStat && castStat.isFile()) || ascRes.status === 0)) {
      activeRecorder = 'asciinema';
      spawnRes = ascRes;
      latencyMs = ascLatency;
      if (castStat && castStat.isFile()) {
        recordingRelPath = `${dirInfo.runRelDir}/session.cast`;
      }
    } else {
      runDirect('asciinema-fallback-direct');
    }
  } else {
    let reason = 'vhs-asciinema-absent';
    if (disableRecorder) reason = 'recorder-disabled';
    else if (safeRecorder === 'direct') reason = 'recorder-direct-requested';
    else if (safeRecorder === 'vhs' && !vhsBin) reason = 'vhs-binary-absent';
    runDirect(reason);
  }

  const rawStdout = spawnRes && spawnRes.stdout !== undefined && spawnRes.stdout !== null
    ? String(spawnRes.stdout)
    : '';
  const rawStderr = spawnRes && spawnRes.stderr !== undefined && spawnRes.stderr !== null
    ? String(spawnRes.stderr)
    : '';
  const spawnErrMsg = spawnRes && spawnRes.error ? String(spawnRes.error.message || spawnRes.error) : null;
  const timedOut = Boolean(spawnRes && spawnRes.error && spawnRes.error.code === 'ETIMEDOUT');
  const exitCode = activeRecorder === 'unavailable'
    ? null
    : (Number.isInteger(spawnRes && spawnRes.status) ? spawnRes.status : (spawnErrMsg ? 1 : 1));

  const stdoutRel = `${dirInfo.runRelDir}/stdout.log`;
  const stderrRel = `${dirInfo.runRelDir}/stderr.log`;
  const proofRel = `${dirInfo.runRelDir}/proof.json`;

  writeAtomicNoFollow(
    path.join(dirInfo.runDir, 'stdout.log'),
    rawStdout,
    'cli-proof stdout.log',
    0o600,
    dirInfo.rootDir
  );
  writeAtomicNoFollow(
    path.join(dirInfo.runDir, 'stderr.log'),
    rawStderr,
    'cli-proof stderr.log',
    0o600,
    dirInfo.rootDir
  );

  const withinDoherty = activeRecorder !== 'unavailable' && latencyMs <= safeDoherty;
  const commandSucceeded = activeRecorder !== 'unavailable' && !spawnErrMsg && !timedOut && exitCode === 0;
  const pass = commandSucceeded && (!strictDoherty || withinDoherty);

  const stdoutInfo = toBoundedPreview(rawStdout);
  const stderrInfo = toBoundedPreview(rawStderr);

  const proofPayload = {
    schemaVersion: SCHEMA_VERSION,
    capability: 'cli-proof',
    ok: activeRecorder !== 'unavailable',
    pass,
    status: activeRecorder === 'unavailable' ? 'skipped-no-tool' : (pass ? 'passed' : 'failed'),
    runId: dirInfo.runId,
    recorder: activeRecorder,
    fallbackReason,
    ...(installHint ? { installHint } : {}),
    command: hasCmd ? { bin: path.basename(cmd.trim()), args: normalizedArgs.map((a) => scrubString(a, 120)) } : null,
    tape: hasTape ? path.basename(tape.trim()) : null,
    exitCode,
    timedOut,
    spawnError: spawnErrMsg ? scrubString(spawnErrMsg, 160) : null,
    latencyMs,
    doherty: {
      thresholdMs: safeDoherty,
      withinThreshold: withinDoherty,
      strict: Boolean(strictDoherty),
    },
    stdoutBytes: stdoutInfo.bytes,
    stderrBytes: stderrInfo.bytes,
    stdoutPreview: stdoutInfo.preview,
    stderrPreview: stderrInfo.preview,
    artifacts: {
      runDir: dirInfo.runRelDir,
      proofJson: proofRel,
      stdoutLog: stdoutRel,
      stderrLog: stderrRel,
      ...(recordingRelPath ? { recording: recordingRelPath } : {}),
    },
  };

  writeAtomicNoFollow(
    path.join(dirInfo.runDir, 'proof.json'),
    JSON.stringify(scrubValue(proofPayload), null, 2) + '\n',
    'cli-proof proof.json',
    0o600,
    dirInfo.rootDir
  );

  return proofPayload;
}

// ---------------------------------------------------------------------------
// Budget Enforcement (<= 8192 UTF-8 bytes including trailing newline) & CLI
// ---------------------------------------------------------------------------

function fitResultWithinBudget(payload, maxBytes = MAX_STDOUT_BYTES - 1) {
  const safe = scrubValue(payload);
  const pretty = JSON.stringify(safe, null, 2);
  const prettyBytes = Buffer.byteLength(pretty, 'utf8');
  if (prettyBytes <= maxBytes) {
    return { json: pretty, bytes: prettyBytes, payload: safe };
  }

  const compact = JSON.stringify(safe);
  const compactBytes = Buffer.byteLength(compact, 'utf8');
  if (compactBytes <= maxBytes) {
    return { json: compact, bytes: compactBytes, payload: safe };
  }

  const clone = isPlainObject(safe) ? { ...safe, truncated: true } : { ok: false, truncated: true };

  if (typeof clone.stdoutPreview === 'string' && clone.stdoutPreview.length > 128) {
    clone.stdoutPreview = clone.stdoutPreview.slice(0, 128);
  }
  if (typeof clone.stderrPreview === 'string' && clone.stderrPreview.length > 128) {
    clone.stderrPreview = clone.stderrPreview.slice(0, 128);
  }

  let candidate = JSON.stringify(clone);
  if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
    return { json: candidate, bytes: Buffer.byteLength(candidate, 'utf8'), payload: clone };
  }

  if (Array.isArray(clone.files)) {
    const trimmedFiles = clone.files.map((fileEntry) => {
      if (!isPlainObject(fileEntry)) return fileEntry;
      const findings = Array.isArray(fileEntry.findings) ? fileEntry.findings : [];
      return {
        ...fileEntry,
        findings: findings.slice(0, 3).map((f) => ({
          rule: f.rule,
          category: f.category,
          message: scrubString(String(f.message || ''), 96),
        })),
      };
    });

    clone.files = trimmedFiles;
    candidate = JSON.stringify(clone);
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      return { json: candidate, bytes: Buffer.byteLength(candidate, 'utf8'), payload: clone };
    }

    const fittedFiles = fitArrayFieldByBinarySearch(
      clone,
      (obj) => obj.files,
      (obj, arr) => { obj.files = arr; },
      maxBytes
    );
    if (fittedFiles) return fittedFiles;
  }

  if (typeof clone.stdoutPreview === 'string') clone.stdoutPreview = '';
  if (typeof clone.stderrPreview === 'string') clone.stderrPreview = '';
  candidate = JSON.stringify(clone);
  if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
    return { json: candidate, bytes: Buffer.byteLength(candidate, 'utf8'), payload: clone };
  }

  const minimal = {
    schemaVersion: SCHEMA_VERSION,
    capability: String(safe && safe.capability ? safe.capability : 'unknown'),
    ok: Boolean(safe && safe.ok),
    pass: Boolean(safe && safe.pass),
    ...(safe && safe.code ? { code: String(safe.code) } : {}),
    ...(safe && safe.counts ? { counts: safe.counts } : {}),
    ...(safe && safe.exitCode !== undefined ? { exitCode: safe.exitCode } : {}),
    ...(safe && safe.latencyMs !== undefined ? { latencyMs: safe.latencyMs } : {}),
    ...(safe && safe.artifacts ? { artifacts: safe.artifacts } : {}),
    truncated: true,
  };
  let minimalJson = JSON.stringify(minimal);
  if (Buffer.byteLength(minimalJson, 'utf8') > maxBytes) {
    minimalJson = JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      ok: Boolean(safe && safe.ok),
      pass: Boolean(safe && safe.pass),
      truncated: true,
    });
  }
  return {
    json: minimalJson,
    bytes: Buffer.byteLength(minimalJson, 'utf8'),
    payload: JSON.parse(minimalJson),
  };
}

function fitResultToonWithinBudget(payload, maxBytes = MAX_STDOUT_BYTES - 1) {
  const safe = scrubValue(payload);
  const toon = capToonPayload(safe, maxBytes);
  return {
    toon,
    bytes: Buffer.byteLength(toon, 'utf8'),
    payload: safe,
  };
}

function printUsage() {
  console.log([
    'Usage: node engine/contrast-svg-cli.js <capability> [options]',
    '',
    'Capabilities (choose one):',
    '  --contrast <fg> <bg>          Evaluate WCAG 2.2 AA/AAA + APCA W3 Lc contrast',
    '                                (invokes crew apca_wcag_contrast with pure-JS fallback)',
    '  --lint-svg <path-or-dir>      Strict XML & security linter + optional local svgo',
    '  --cli-proof                   Capture CLI UX proof via vhs/asciinema or spawnSync',
    '',
    'Contrast Options:',
    '  --fg <color>                  Foreground CSS color (#hex, rgb(), rgba())',
    '  --bg <color>                  Background CSS color (#hex, rgb(), rgba())',
    '  --font-size <px>              Font size in px (default: 16)',
    '  --font-weight <n>             Font weight 100..900 (default: 400)',
    '  --canvas-bg <color>           Canvas color under translucent bg (default: #ffffff)',
    '  --no-crew                     Skip `crew tool run` and use local evaluator directly',
    '  --enclave                     Disable external crew invocation',
    '',
    'SVG Linter Options:',
    '  --fix                         Apply local svgo optimizations atomically (opt-in)',
    '  --no-svgo                     Skip local svgo binary even when installed',
    '',
    'CLI Proof Options:',
    '  --cmd <bin>                   Command binary to execute (shell: false)',
    '  --args-json <json-array>      JSON array of CLI arguments (default: [])',
    '  --tape <file.tape>            VHS tape file to record',
    '  --cwd <dir>                   Working directory for child command',
    '  --artifact-dir <dir>          Proof output root (default: .local/live-glass/cli-proofs)',
    '  --run-id <id>                 Deterministic proof run ID',
    '  --recorder <mode>             auto | vhs | asciinema | direct (default: auto)',
    '  --doherty-ms <ms>             Doherty latency threshold in ms (default: 400)',
    '  --strict-doherty              Fail proof if latency exceeds Doherty threshold',
    '  --timeout-ms <ms>             Subprocess timeout in ms (default: 15000)',
    '  --no-recorder                 Force direct spawnSync fallback',
    '',
    'General Options:',
    '  --root <dir>                  Workspace root containment boundary (default: cwd)',
    '  --json                        Emit compact <= 8192 byte JSON output',
    '  --format <json|toon>          Output format: json or toon (<= 8192 bytes)',
    '  --toon                        Shorthand for --format toon',
    '  -h, --help                    Show this help message',
  ].join('\n'));
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    mode: null,
    foreground: '',
    background: '',
    fontSize: 16,
    fontWeight: 400,
    canvasBg: '#ffffff',
    disableCrew: false,
    enclave: false,
    svgTarget: '',
    fix: false,
    disableSvgo: false,
    cmd: '',
    args: [],
    tape: '',
    cwd: '',
    root: process.cwd(),
    artifactDir: DEFAULT_CLI_PROOF_DIR,
    runId: '',
    recorder: 'auto',
    dohertyThresholdMs: DEFAULT_DOHERTY_THRESHOLD_MS,
    strictDoherty: false,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    disableRecorder: false,
    json: false,
    toon: false,
    format: undefined,
    outputFormat: 'text',
    help: false,
  };

  const requireValue = (i, flag) => {
    if (i + 1 >= argv.length || String(argv[i + 1]).startsWith('--')) {
      throw makeError('INVALID_ARGS', `Missing value for ${flag}`);
    }
    return argv[i + 1];
  };

  const setMode = (nextMode) => {
    if (opts.mode && opts.mode !== nextMode) {
      throw makeError('INVALID_ARGS', `Choose only one capability (--${opts.mode} conflicts with --${nextMode})`);
    }
    opts.mode = nextMode;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      return opts;
    }
    if (arg === '--json') {
      opts.json = true;
      continue;
    }
    if (arg === '--toon') {
      opts.toon = true;
      continue;
    }
    if (arg === '--format') {
      opts.format = requireValue(i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith('--format=')) {
      opts.format = arg.slice('--format='.length);
      continue;
    }
    if (arg === '--contrast') {
      setMode('contrast');
      if (i + 2 < argv.length && !String(argv[i + 1]).startsWith('--') && !String(argv[i + 2]).startsWith('--')) {
        opts.foreground = argv[i + 1];
        opts.background = argv[i + 2];
        i += 2;
      }
      continue;
    }
    if (arg === '--fg') {
      setMode('contrast');
      opts.foreground = requireValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--bg') {
      setMode('contrast');
      opts.background = requireValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--font-size') {
      opts.fontSize = Number(requireValue(i, arg));
      i += 1;
      continue;
    }
    if (arg === '--font-weight') {
      opts.fontWeight = Number(requireValue(i, arg));
      i += 1;
      continue;
    }
    if (arg === '--canvas-bg') {
      opts.canvasBg = requireValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--no-crew') {
      opts.disableCrew = true;
      continue;
    }
    if (arg === '--enclave') {
      opts.enclave = true;
      continue;
    }
    if (arg === '--lint-svg') {
      setMode('lint-svg');
      opts.svgTarget = requireValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--fix') {
      opts.fix = true;
      continue;
    }
    if (arg === '--no-svgo') {
      opts.disableSvgo = true;
      continue;
    }
    if (arg === '--cli-proof') {
      setMode('cli-proof');
      continue;
    }
    if (arg === '--cmd') {
      setMode('cli-proof');
      opts.cmd = requireValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--args-json') {
      const rawJson = requireValue(i, arg);
      i += 1;
      try {
        opts.args = JSON.parse(rawJson);
      } catch {
        throw makeError('INVALID_ARGS', 'Invalid JSON passed to --args-json');
      }
      if (!Array.isArray(opts.args)) {
        throw makeError('INVALID_ARGS', '--args-json must decode to a JSON array');
      }
      continue;
    }
    if (arg === '--tape') {
      setMode('cli-proof');
      opts.tape = requireValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--cwd') {
      opts.cwd = requireValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--root') {
      opts.root = requireValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--artifact-dir') {
      opts.artifactDir = requireValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--run-id') {
      opts.runId = requireValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--recorder') {
      opts.recorder = requireValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--doherty-ms') {
      opts.dohertyThresholdMs = Number(requireValue(i, arg));
      i += 1;
      continue;
    }
    if (arg === '--strict-doherty') {
      opts.strictDoherty = true;
      continue;
    }
    if (arg === '--timeout-ms') {
      opts.timeoutMs = Number(requireValue(i, arg));
      i += 1;
      continue;
    }
    if (arg === '--no-recorder') {
      opts.disableRecorder = true;
      continue;
    }

    throw makeError('INVALID_ARGS', `Unknown option: ${scrubString(arg, 48)}`);
  }

  const resolvedFmt = resolveCliOutputFormat({ format: opts.format, toon: opts.toon, json: opts.json });
  opts.outputFormat = resolvedFmt.mode;
  opts.json = resolvedFmt.mode === 'json';

  if (!opts.mode) {
    throw makeError('INVALID_ARGS', 'Specify one capability: --contrast, --lint-svg, or --cli-proof');
  }
  if (opts.mode === 'contrast' && (!opts.foreground || !opts.background)) {
    throw makeError('INVALID_ARGS', '--contrast requires both foreground and background colors');
  }

  return opts;
}

function formatTextSummary(result) {
  if (result.capability === 'contrast') {
    return [
      `Contrast (${result.source}): ${result.pass ? 'PASS' : 'FAIL'}`,
      `Colors: ${result.resolved.foregroundHex} on ${result.resolved.backgroundHex} (${result.input.fontSize}px / w${result.input.fontWeight})`,
      `WCAG 2.2: ${result.wcag.ratio}:1 (min ${result.wcag.minRatioRequired}:1, AA=${result.wcag.aa}, AAA=${result.wcag.aaa})`,
      `APCA Lc: ${result.apca.lc} (|Lc|=${result.apca.absLc}, min=${result.apca.minLcRequired}, tier=${result.apca.tier}, pass=${result.apca.pass})`,
    ].join('\n');
  }
  if (result.capability === 'lint-svg') {
    const lines = [
      `SVG Lint (${result.target}): ${result.pass ? 'PASS' : 'FAIL'} (${result.counts.filesPassed}/${result.counts.filesChecked} passed, svgo=${result.svgo.status})`,
      `Findings: ${result.counts.totalFindings} total (${result.counts.xmlErrors} xml, ${result.counts.securityErrors} security)`,
    ];
    for (const file of result.files.filter((f) => !f.pass).slice(0, 5)) {
      for (const finding of file.findings.slice(0, 3)) {
        lines.push(`- [${finding.rule}] ${finding.message}`);
      }
    }
    return lines.join('\n');
  }
  return [
    `CLI Proof ${result.runId}: ${result.pass ? 'PASS' : 'FAIL'} (recorder=${result.recorder}, exitCode=${result.exitCode})`,
    `Latency: ${result.latencyMs}ms (Doherty <= ${result.doherty.thresholdMs}ms: ${result.doherty.withinThreshold})`,
    `Artifacts: ${result.artifacts.proofJson}`,
  ].join('\n');
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    const msg = scrubString((err && err.message) || String(err), 200);
    const isFormatErr =
      err && (err.code === 'INVALID_OUTPUT_FORMAT' || err.code === 'CONFLICTING_OUTPUT_FORMAT');
    if (!isFormatErr && argv.includes('--json')) {
      const { json } = fitResultWithinBudget(
        { schemaVersion: SCHEMA_VERSION, ok: false, pass: false, code: err.code || 'INVALID_ARGS', error: msg },
        MAX_STDOUT_BYTES - 1
      );
      process.stdout.write(json + '\n');
    } else {
      console.error(`[hipster-contrast-svg-cli] ${msg}`);
    }
    process.exit(2);
    return;
  }

  if (opts.help) {
    printUsage();
    process.exit(0);
    return;
  }

  let result;
  try {
    if (opts.mode === 'contrast') {
      result = evaluateContrast(opts);
    } else if (opts.mode === 'lint-svg') {
      result = lintSvgPath(opts.svgTarget, opts);
    } else {
      result = captureCliProof(opts);
    }
  } catch (err) {
    const code = (err && err.code) ? err.code : 'ENGINE_ERROR';
    const isUsage = code === 'INVALID_ARGS' || code === 'INVALID_RUN_ID' || code === 'INVALID_COLOR';
    const msg = scrubString((err && err.message) || String(err), 220);
    if (opts.outputFormat === 'json') {
      const { json } = fitResultWithinBudget(
        { schemaVersion: SCHEMA_VERSION, ok: false, pass: false, code, error: msg },
        MAX_STDOUT_BYTES - 1
      );
      process.stdout.write(json + '\n');
    } else if (opts.outputFormat === 'toon') {
      const { toon } = fitResultToonWithinBudget(
        { schemaVersion: SCHEMA_VERSION, ok: false, pass: false, code, error: msg },
        MAX_STDOUT_BYTES - 1
      );
      process.stdout.write(toon + '\n');
    } else {
      console.error(`[hipster-contrast-svg-cli:${code}] ${msg}`);
    }
    process.exit(isUsage ? 2 : 1);
    return;
  }

  if (opts.outputFormat === 'json') {
    const { json } = fitResultWithinBudget(result, MAX_STDOUT_BYTES - 1);
    process.stdout.write(json + '\n');
  } else if (opts.outputFormat === 'toon') {
    const { toon } = fitResultToonWithinBudget(result, MAX_STDOUT_BYTES - 1);
    process.stdout.write(toon + '\n');
  } else {
    console.log(formatTextSummary(result));
  }
  process.exit(result.pass ? 0 : 1);
}

if (require.main === module) {
  main();
}

module.exports = {
  SCHEMA_VERSION,
  DEFAULT_CLI_PROOF_DIR,
  DEFAULT_DOHERTY_THRESHOLD_MS,
  DEFAULT_TIMEOUT_MS,
  MAX_SVG_BYTES,
  MAX_TAPE_BYTES,
  MAX_CAPTURE_BYTES,
  VALID_RECORDERS,
  APCA_CONSTANTS,
  parseColorWithFallback,
  rgbaToHex,
  computeApcaLc,
  getApcaRequirement,
  evaluateContrastLocal,
  evaluateContrast,
  decodeXmlEntities,
  isForbiddenUri,
  lintSvgContent,
  collectSvgTargets,
  lintSvgPath,
  resolveCliProofRunDir,
  posixShellQuote,
  buildGeneratedVhsTape,
  captureCliProof,
  fitResultWithinBudget,
  fitResultToonWithinBudget,
  parseCliArgs,
  main,
};

#!/usr/bin/env node
'use strict';
// Zero-dependency AI-Slop, Visual-Density & Truncation Escape-Hatch Gate (`engine/slop-density-audit.js`).
// Deterministically audits HTML/CSS for:
//   1. Dead-end truncations (`text-overflow: ellipsis` / `-webkit-line-clamp` without hover tooltip or ▸/▾ expander)
//   2. AI-slop fingerprints (`#09090b` + neon glow heroes, sparkle pill badges, stacked/gratuitous backdrop-filter blur,
//      identical 3-card feature grids, banned Calibri/Aptos Office defaults)
//   3. Hick's & Miller's Law choice overload (`> 7` top-level nav items or `> 1` primary CTA per focal region)
// Outputs compact structured JSON strictly <= 8192 UTF-8 bytes (including trailing newline).

const path = require('path');

const {
  isPlainObject,
  readRegularFileBounded,
  writeAtomicNoFollow,
} = require('../lib/fs-safe');
const {
  fitArrayFieldByBinarySearch,
  fitLinesByBinarySearch,
} = require('../lib/safe-scan');
const {
  MAX_STDOUT_BYTES,
  getCollection,
  scrubString,
  scrubValue,
} = require('./datasets');
const {
  capToonPayload,
  resolveCliOutputFormat,
} = require('./toon-format');

const SCHEMA_VERSION = 1;
const MAX_HTML_INPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_NAV_ITEMS = 7;
const DEFAULT_MAX_PRIMARY_CTAS_PER_REGION = 1;
const DEFAULT_MAX_BLUR_LAYERS = 2;
const DEFAULT_MAX_FINDINGS = 16;

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

const NEON_HEX_OR_COLOR_RE = /(?:#a855f7|#9333ea|#8b5cf6|#7c3aed|#c084fc|#d946ef|#ec4899|#6366f1|#06b6d4|#22d3ee|#00ffff|#38bdf8|#10b981|#34d399|#00ff88|#4ade80|rgba?\(\s*(?:168\s*,\s*85\s*,\s*247|147\s*,\s*51\s*,\s*234|139\s*,\s*92\s*,\s*246|124\s*,\s*58\s*,\s*237|217\s*,\s*70\s*,\s*239|236\s*,\s*72\s*,\s*153|34\s*,\s*211\s*,\s*238|6\s*,\s*182\s*,\s*212|56\s*,\s*189\s*,\s*248|16\s*,\s*185\s*,\s*129|52\s*,\s*211\s*,\s*153)\b|(?:from|via|to|bg|shadow|ring|text)-(?:purple|violet|fuchsia|cyan|pink|indigo|emerald|neon)-(?:400|500|600)(?:\/\d+)?)\b/gi;
const DARK_CANVAS_RE = /(?:#09090b\b|rgb\(\s*9\s*,\s*9\s*,\s*11\s*\)|bg-zinc-950\b|#020617\b|rgb\(\s*2\s*,\s*6\s*,\s*23\s*\)|bg-slate-950\b|#030712\b|rgb\(\s*3\s*,\s*7\s*,\s*18\s*\)|bg-gray-950\b|#0a0a0a\b|rgb\(\s*10\s*,\s*10\s*,\s*10\s*\)|bg-neutral-950\b|#0b0f19\b|#0f172a\b|rgb\(\s*15\s*,\s*23\s*,\s*42\s*\)|bg-slate-900\b)/i;
const TW_NEON_SHADOW_RE = /^shadow-(?:purple|violet|fuchsia|cyan|pink|indigo|emerald|neon)(?:-\d+)?(?:\/\d+)?$/i;
const TW_NEON_STOP_RE = /^(?:from|via|to)-(?:purple|violet|fuchsia|cyan|pink|indigo|emerald|neon)-(?:400|500|600)(?:\/\d+)?$/i;
const TW_NEON_BG_RE = /^bg-(?:purple|violet|fuchsia|cyan|pink|indigo|emerald|neon)-(?:400|500|600)(?:\/\d+)?$/i;
const BOILERPLATE_SLOP_COPY_RE = /(?:\blorem\s+ipsum\b|\bdolor\s+sit\s+amet\b|\[\s*your\s+(?:company|brand|product|tagline|name)\b[^\[\]\n]{0,128}\]|\b(?:elevate|revolutionize|supercharge|transform)\s+your\s+(?:workflow|business|productivity)\b|\bunleash\s+the\s+power\s+of\s+ai\b|\binsert\s+tagline\s+here\b)/i;

const SPARKLE_SYMBOL_RE = /(?:✨|✦|✧|&#10024;|&#x2728;|&#10022;|&#x2726;|&#10023;|&#x2727;)/i;
const SPARKLE_HYPE_RE = /\b(?:ai-powered|next-gen|introducing|powered by ai|supercharge|now with ai|magic)\b/i;
const PILL_CLASS_RE = /\b(?:pill|badge|chip|eyebrow|tag|rounded-full)\b/i;

const BANNED_FONT_DECL_RE = /(?:font-family|font|--font[a-z0-9_-]*)\s*:\s*[^;{}\n:]{0,512}\b(calibri|aptos)\b/i;
const BANNED_FONT_URL_RE = /(?:family=|[?&]font=)(?:[^"'&\s>]{0,256}\b(calibri|aptos)\b)/i;

const PRIMARY_CTA_CLASS_RE = /^(?:btn-primary|button-primary|cta-primary|primary-btn|primary-cta|primary|is-primary|ant-btn-primary|MuiButton-containedPrimary)$/i;
const EXPANDER_GLYPH_RE = /(?:▸|▾|&#9656;|&#x25b8;|&rtrif;|&#9662;|&#x25be;|&dtrif;)/i;
const TRUNCATION_DECL_RE = /(?:text-overflow\s*:\s*ellipsis|(?:-webkit-)?line-clamp\s*:\s*\d+)/i;
const BACKDROP_BLUR_DECL_RE = /(?:-webkit-)?backdrop-filter\s*:\s*[^;{}:]{0,256}\bblur\s*\(/i;

function makeError(code, message, extras = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extras);
  return err;
}

function isContainedInside(parentDir, candidatePath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidatePath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function lineAt(text, index) {
  let line = 1;
  const limit = Math.min(Math.max(0, index), text.length);
  for (let i = 0; i < limit; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function preserveNewlines(slice) {
  let out = '';
  for (let i = 0; i < slice.length; i += 1) {
    out += slice.charCodeAt(i) === 10 ? '\n' : ' ';
  }
  return out;
}

function maskNonMarkup(html) {
  const src = String(html || '');
  const len = src.length;
  const out = [];
  let i = 0;

  while (i < len) {
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      const stop = end === -1 ? len : end + 3;
      out.push(preserveNewlines(src.slice(i, stop)));
      i = stop;
      continue;
    }

    if (src.charCodeAt(i) === 60) {
      const rest = src.slice(i, i + 10).toLowerCase();
      const isScript = rest.startsWith('<script') && (rest.length === 7 || /[\s>/]/.test(rest[7]));
      const isStyle = rest.startsWith('<style') && (rest.length === 6 || /[\s>/]/.test(rest[6]));
      if (isScript || isStyle) {
        const openEnd = src.indexOf('>', i);
        if (openEnd === -1) {
          out.push(src.slice(i));
          break;
        }
        out.push(src.slice(i, openEnd + 1));
        const closeTag = isScript ? '</script' : '</style';
        let searchFrom = openEnd + 1;
        let closeIdx = -1;
        while (searchFrom < len) {
          const idx = src.toLowerCase().indexOf(closeTag, searchFrom);
          if (idx === -1) break;
          const after = src[idx + closeTag.length] || '';
          if (after === '>' || /\s/.test(after)) {
            closeIdx = idx;
            break;
          }
          searchFrom = idx + closeTag.length;
        }
        if (closeIdx === -1) {
          out.push(preserveNewlines(src.slice(openEnd + 1)));
          break;
        }
        out.push(preserveNewlines(src.slice(openEnd + 1, closeIdx)));
        i = closeIdx;
        continue;
      }
    }

    const nextLt = src.indexOf('<', i + 1);
    if (nextLt === -1) {
      out.push(src.slice(i));
      break;
    }
    out.push(src.slice(i, nextLt));
    i = nextLt;
  }

  return out.join('');
}

function extractStyleBlocks(html) {
  const src = String(html || '');
  const lower = src.toLowerCase();
  const blocks = [];
  let pos = 0;

  while (pos < src.length) {
    const start = lower.indexOf('<style', pos);
    if (start === -1) break;
    const nextChar = src[start + 6] || '';
    if (nextChar && !/[\s>]/.test(nextChar)) {
      pos = start + 6;
      continue;
    }
    const openEnd = src.indexOf('>', start);
    if (openEnd === -1) break;
    const closeIdx = lower.indexOf('</style>', openEnd + 1);
    const bodyEnd = closeIdx === -1 ? src.length : closeIdx;
    blocks.push({
      css: src.slice(openEnd + 1, bodyEnd),
      startLine: lineAt(src, openEnd + 1),
    });
    pos = closeIdx === -1 ? src.length : closeIdx + 8;
  }

  return blocks;
}

function stripCssComments(cssText) {
  const src = String(cssText || '');
  let out = '';
  let i = 0;
  while (i < src.length) {
    if (src[i] === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += preserveNewlines(src.slice(i, stop));
      i = stop;
    } else {
      out += src[i];
      i += 1;
    }
  }
  return out;
}

function parseCssRules(cssText, baseLine = 1) {
  const clean = stripCssComments(cssText);
  const rules = [];
  const MAX_CSS_NEST_DEPTH = 32;
  const MAX_CSS_RULES = 20000;

  function walk(text, lineOffset, nestDepth = 0) {
    if (nestDepth > MAX_CSS_NEST_DEPTH || rules.length >= MAX_CSS_RULES) return;
    let i = 0;
    const n = text.length;
    let curPos = 0;
    let curLine = lineOffset;
    const advanceLines = (target) => {
      for (let k = curPos; k < target && k < n; k += 1) {
        if (text.charCodeAt(k) === 10) curLine += 1;
      }
      curPos = Math.max(curPos, target);
      return curLine;
    };

    while (i < n && rules.length < MAX_CSS_RULES) {
      while (i < n && /[\s;]/.test(text[i])) i += 1;
      if (i >= n) break;

      const braceOpen = text.indexOf('{', i);
      if (braceOpen === -1) break;

      const header = text.slice(i, braceOpen).trim();
      const headerLine = advanceLines(i);

      let depth = 1;
      let j = braceOpen + 1;
      let quote = '';
      while (j < n && depth > 0) {
        const ch = text[j];
        if (quote) {
          if (ch === '\\') {
            j += 2;
            continue;
          }
          if (ch === quote) quote = '';
        } else {
          if (ch === '"' || ch === "'") quote = ch;
          else if (ch === '{') depth += 1;
          else if (ch === '}') depth -= 1;
        }
        j += 1;
      }

      const bodyEnd = depth === 0 ? j - 1 : n;
      const body = text.slice(braceOpen + 1, bodyEnd);
      const bodyLine = advanceLines(braceOpen + 1);

      if (header.startsWith('@')) {
        const lowerHeader = header.toLowerCase();
        if (/^@(?:media|supports|layer|container|document)\b/.test(lowerHeader)) {
          walk(body, bodyLine, nestDepth + 1);
        } else if (/^@font-face\b/.test(lowerHeader)) {
          rules.push({ selector: '@font-face', body: body.trim(), line: headerLine });
        }
      } else if (header) {
        rules.push({ selector: header, body: body.trim(), line: headerLine });
      }

      i = j;
    }
  }

  walk(clean, baseLine, 0);
  return rules;
}

function parseAttributes(attrStr) {
  const attrMap = Object.create(null);
  const src = String(attrStr || '');
  let i = 0;
  const n = src.length;

  while (i < n) {
    while (i < n && /[\s/]/.test(src[i])) i += 1;
    if (i >= n) break;

    const nameStart = i;
    while (i < n && !/[\s=/>]/.test(src[i])) i += 1;
    const rawName = src.slice(nameStart, i).toLowerCase();
    if (!rawName) {
      i += 1;
      continue;
    }

    while (i < n && /\s/.test(src[i])) i += 1;
    if (src[i] !== '=') {
      attrMap[rawName] = '';
      continue;
    }
    i += 1;
    while (i < n && /\s/.test(src[i])) i += 1;

    let value = '';
    if (src[i] === '"' || src[i] === "'") {
      const q = src[i];
      i += 1;
      const valStart = i;
      while (i < n && src[i] !== q) i += 1;
      value = src.slice(valStart, i);
      if (src[i] === q) i += 1;
    } else {
      const valStart = i;
      while (i < n && !/[\s>]/.test(src[i])) i += 1;
      value = src.slice(valStart, i);
    }
    attrMap[rawName] = value;
  }

  return attrMap;
}

function findTagEnd(src, startIdx) {
  let i = startIdx;
  let quote = '';
  while (i < src.length) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
    i += 1;
  }
  return -1;
}

function parseDomTree(html) {
  const masked = maskNonMarkup(html);
  const root = {
    tag: '#root',
    attrs: '',
    attrMap: Object.create(null),
    classes: [],
    id: '',
    style: '',
    startIndex: 0,
    openEndIndex: 0,
    closeStartIndex: masked.length,
    endIndex: masked.length,
    line: 1,
    parent: null,
    children: [],
  };

  const MAX_DOM_DEPTH = 256;
  const MAX_DOM_NODES = 100000;
  const stack = [root];
  const nodes = [];
  let pos = 0;
  let lineCursor = 0;
  let lineCount = 1;
  const lineAtFast = (idx) => {
    for (let k = lineCursor; k < idx && k < masked.length; k += 1) {
      if (masked.charCodeAt(k) === 10) lineCount += 1;
    }
    lineCursor = Math.max(lineCursor, idx);
    return lineCount;
  };

  while (pos < masked.length && nodes.length < MAX_DOM_NODES) {
    const lt = masked.indexOf('<', pos);
    if (lt === -1) break;
    const gt = findTagEnd(masked, lt + 1);
    if (gt === -1) break;

    const rawInside = masked.slice(lt + 1, gt).trim();
    pos = gt + 1;

    if (!rawInside || rawInside.startsWith('!') || rawInside.startsWith('?')) {
      continue;
    }

    if (rawInside.startsWith('/')) {
      const closeTag = rawInside.slice(1).trim().split(/\s+/)[0].toLowerCase();
      if (!closeTag) continue;
      for (let k = stack.length - 1; k >= 1; k -= 1) {
        if (stack[k].tag === closeTag) {
          while (stack.length - 1 >= k) {
            const popped = stack.pop();
            popped.closeStartIndex = lt;
            popped.endIndex = gt + 1;
          }
          break;
        }
      }
      continue;
    }

    const selfClosing = rawInside.endsWith('/');
    const cleaned = selfClosing ? rawInside.slice(0, -1).trim() : rawInside;
    const spaceIdx = cleaned.search(/\s/);
    const tag = (spaceIdx === -1 ? cleaned : cleaned.slice(0, spaceIdx)).toLowerCase();
    if (!/^[a-z][a-z0-9:-]*$/.test(tag)) continue;

    const attrs = spaceIdx === -1 ? '' : cleaned.slice(spaceIdx + 1);
    const attrMap = parseAttributes(attrs);
    const classStr = String(attrMap.class || '').trim();
    const classes = classStr ? classStr.split(/\s+/).filter(Boolean) : [];
    const parent = stack[stack.length - 1];

    const node = {
      tag,
      attrs,
      attrMap,
      classes,
      id: String(attrMap.id || '').trim(),
      style: String(attrMap.style || ''),
      startIndex: lt,
      openEndIndex: gt + 1,
      closeStartIndex: gt + 1,
      endIndex: gt + 1,
      line: lineAtFast(lt),
      parent,
      children: [],
    };
    parent.children.push(node);
    nodes.push(node);

    if (!selfClosing && !VOID_TAGS.has(tag) && stack.length < MAX_DOM_DEPTH) {
      stack.push(node);
    }
  }

  while (stack.length > 1) {
    const popped = stack.pop();
    popped.closeStartIndex = masked.length;
    popped.endIndex = masked.length;
  }

  return { root, nodes };
}

function decodeBasicEntities(text) {
  return String(text || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#9656;|&#x25b8;|&rtrif;/gi, '▸')
    .replace(/&#9662;|&#x25be;|&dtrif;/gi, '▾')
    .replace(/&#10024;|&#x2728;/gi, '✨')
    .replace(/&#10022;|&#x2726;/gi, '✦')
    .replace(/&#10023;|&#x2727;/gi, '✧');
}

function stripTagsToText(rawHtml) {
  const withoutNonText = maskNonMarkup(String(rawHtml || '')).replace(/<[^<>]+>/g, ' ');
  return decodeBasicEntities(withoutNonText).replace(/\s+/g, ' ').trim();
}

function nodeInnerHtml(node, html) {
  if (!node || node.closeStartIndex <= node.openEndIndex) return '';
  return String(html || '').slice(node.openEndIndex, node.closeStartIndex);
}

function nodeOuterHtml(node, html) {
  if (!node) return '';
  return String(html || '').slice(node.startIndex, node.endIndex);
}

function nodeText(node, html) {
  return stripTagsToText(nodeInnerHtml(node, html));
}

function describeElement(node) {
  if (!node || !node.tag || node.tag === '#root') return 'document';
  const idPart = node.id ? `#${node.id}` : '';
  const clsPart = node.classes && node.classes[0] ? `.${node.classes[0]}` : '';
  return scrubString(`${node.tag}${idPart}${clsPart}`, 64) || node.tag;
}

function isElementHidden(node) {
  if (!node || !node.attrMap) return false;
  if (Object.prototype.hasOwnProperty.call(node.attrMap, 'hidden')) return true;
  if (String(node.attrMap['aria-hidden'] || '').toLowerCase() === 'true') return true;
  if (/\bdisplay\s*:\s*none\b/i.test(node.style || '')) return true;
  if (/\bvisibility\s*:\s*hidden\b/i.test(node.style || '')) return true;
  return node.classes.some((c) => /^(?:hidden|is-hidden|d-none|sr-only)$/i.test(c));
}

function hasHiddenAncestor(node) {
  let cur = node;
  while (cur && cur.tag !== '#root') {
    if (isElementHidden(cur)) return true;
    cur = cur.parent;
  }
  return false;
}

function walkDescendants(node, fn) {
  if (!node || !Array.isArray(node.children)) return;
  const stack = [];
  const seen = new WeakSet();
  for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i]);
  let visited = 0;
  while (stack.length > 0 && visited < 100000) {
    const cur = stack.pop();
    if (!cur || seen.has(cur)) continue;
    seen.add(cur);
    visited += 1;
    fn(cur);
    if (Array.isArray(cur.children)) {
      for (let i = cur.children.length - 1; i >= 0; i -= 1) stack.push(cur.children[i]);
    }
  }
}

function someDescendant(node, pred) {
  if (!node || !Array.isArray(node.children)) return false;
  const stack = [];
  const seen = new WeakSet();
  for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i]);
  let visited = 0;
  while (stack.length > 0 && visited < 100000) {
    const cur = stack.pop();
    if (!cur || seen.has(cur)) continue;
    seen.add(cur);
    visited += 1;
    if (pred(cur)) return true;
    if (Array.isArray(cur.children)) {
      for (let i = cur.children.length - 1; i >= 0; i -= 1) stack.push(cur.children[i]);
    }
  }
  return false;
}

function hasAncestorTag(node, tagName) {
  let cur = node ? node.parent : null;
  while (cur && cur.tag !== '#root') {
    if (cur.tag === tagName) return true;
    cur = cur.parent;
  }
  return false;
}

function simpleCompoundMatches(compound, node) {
  if (!compound || !node || node.tag === '#root') return false;
  const clean = compound.replace(/::?[a-zA-Z0-9_-]+(?:\([^)]*\))?/g, '').trim();
  if (!clean) return false;

  const tagMatch = /^([a-zA-Z][a-zA-Z0-9-]*)/.exec(clean);
  if (tagMatch && tagMatch[1].toLowerCase() !== node.tag) {
    return false;
  }

  const idMatches = clean.match(/#[a-zA-Z0-9_-]+/g) || [];
  for (const rawId of idMatches) {
    if (node.id !== rawId.slice(1)) return false;
  }

  const clsMatches = clean.match(/\.[a-zA-Z0-9_-]+/g) || [];
  for (const rawCls of clsMatches) {
    if (!node.classes.includes(rawCls.slice(1))) return false;
  }

  return Boolean(tagMatch || idMatches.length > 0 || clsMatches.length > 0);
}

function selectorMatchesNode(selectorList, node) {
  if (!selectorList || !node || node.tag === '#root') return false;
  const parts = String(selectorList).split(',');
  for (const rawSel of parts) {
    const sel = rawSel.trim();
    if (!sel) continue;
    const tokens = sel.split(/[\s>+~]+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const rightmost = tokens[tokens.length - 1];
    if (simpleCompoundMatches(rightmost, node)) {
      return true;
    }
  }
  return false;
}

function resolveDensityHeuristics(options = {}, env = process.env) {
  const heuristics = getCollection('heuristics', env);
  const hicks = Array.isArray(heuristics)
    ? heuristics.find((h) => h && h.id === 'hid-hicks-miller')
    : null;

  const dsMaxNav = hicks && Number.isFinite(Number(hicks.maxNavChoices))
    ? Number(hicks.maxNavChoices)
    : DEFAULT_MAX_NAV_ITEMS;
  const dsMaxPrimary = hicks && Number.isFinite(Number(hicks.maxPrimaryCtasPerRegion))
    ? Number(hicks.maxPrimaryCtasPerRegion)
    : DEFAULT_MAX_PRIMARY_CTAS_PER_REGION;

  const maxNavItems = options.maxNavItems !== undefined && Number.isFinite(Number(options.maxNavItems))
    ? Math.max(1, Number(options.maxNavItems))
    : dsMaxNav;
  const maxPrimaryCtasPerRegion = options.maxPrimaryCtasPerRegion !== undefined && Number.isFinite(Number(options.maxPrimaryCtasPerRegion))
    ? Math.max(1, Number(options.maxPrimaryCtasPerRegion))
    : dsMaxPrimary;

  return { maxNavItems, maxPrimaryCtasPerRegion };
}

// ---------------------------------------------------------------------------
// Gate 1: Dead-End Truncations (Zero Dead-End Ellipsis Without Escape Hatch)
// ---------------------------------------------------------------------------

function hasHoverEscapeHatch(node) {
  const checkAttrs = (el) => {
    if (!el || !el.attrMap) return false;
    if (String(el.attrMap.title || '').trim()) return true;
    if (String(el.attrMap['data-tooltip'] || '').trim()) return true;
    if (String(el.attrMap['data-title'] || '').trim()) return true;
    if (String(el.attrMap['data-full-text'] || '').trim()) return true;
    if (String(el.attrMap['aria-describedby'] || '').trim()) return true;
    if (String(el.attrMap.role || '').toLowerCase() === 'tooltip') return true;
    if (el.classes.some((c) => /\btooltip\b/i.test(c))) return true;
    return false;
  };

  if (checkAttrs(node)) return true;
  if (node.parent && node.parent.tag !== '#root' && checkAttrs(node.parent)) return true;
  if (someDescendant(node, checkAttrs)) return true;

  if (node.parent && Array.isArray(node.parent.children)) {
    for (const sib of node.parent.children) {
      if (sib === node) continue;
      if (String(sib.attrMap.role || '').toLowerCase() === 'tooltip' || sib.classes.some((c) => /\btooltip\b/i.test(c))) {
        return true;
      }
    }
  }
  return false;
}

function isExpanderElement(el, html) {
  if (!el || !el.attrMap) return false;
  if (Object.prototype.hasOwnProperty.call(el.attrMap, 'aria-expanded')) return true;
  if (Object.prototype.hasOwnProperty.call(el.attrMap, 'data-expander')) return true;
  if (el.tag === 'details' || el.tag === 'summary') return true;
  const isBtn = el.tag === 'button' || String(el.attrMap.role || '').toLowerCase() === 'button';
  if (isBtn) {
    const inner = nodeInnerHtml(el, html);
    if (EXPANDER_GLYPH_RE.test(inner)) return true;
  }
  return false;
}

function hasInlineExpander(node, html) {
  if (isExpanderElement(node, html)) return true;
  if (hasAncestorTag(node, 'details')) return true;
  if (node.parent && node.parent.tag !== '#root' && isExpanderElement(node.parent, html)) return true;
  if (someDescendant(node, (d) => isExpanderElement(d, html))) return true;

  if (node.parent && Array.isArray(node.parent.children)) {
    for (const sib of node.parent.children) {
      if (sib !== node && (isExpanderElement(sib, html) || someDescendant(sib, (d) => isExpanderElement(d, html)))) {
        return true;
      }
    }
  }
  return false;
}

function hasTailwindTruncateClass(node) {
  return node.classes.some((c) => c === 'truncate' || c === 'text-ellipsis' || /^line-clamp-\d+$/.test(c));
}

function auditDeadEndTruncations({ html, dom, cssRules }) {
  const issues = [];
  const truncationRules = cssRules.filter((r) => TRUNCATION_DECL_RE.test(r.body));
  const seenNodes = new Set();
  let matchedRuleCount = 0;

  for (const node of dom.nodes) {
    if (hasHiddenAncestor(node)) continue;
    const inlineTrunc = TRUNCATION_DECL_RE.test(node.style || '');
    const twTrunc = hasTailwindTruncateClass(node);
    const matchingRule = truncationRules.find((r) => selectorMatchesNode(r.selector, node));
    if (matchingRule) matchedRuleCount += 1;

    let literalCellEllipsis = false;
    if ((node.tag === 'td' || node.tag === 'th') && !inlineTrunc && !twTrunc && !matchingRule) {
      const txt = nodeText(node, html);
      if (txt.length >= 12 && (txt.endsWith('...') || txt.endsWith('…'))) {
        literalCellEllipsis = true;
      }
    }

    if (!inlineTrunc && !twTrunc && !matchingRule && !literalCellEllipsis) continue;

    // Avoid duplicate reporting when parent and child share truncation cues; prefer innermost or exact target.
    if (seenNodes.has(node)) continue;
    seenNodes.add(node);

    const hasHover = hasHoverEscapeHatch(node);
    const hasExpander = hasInlineExpander(node, html);
    if (!hasHover && !hasExpander) {
      const elDesc = describeElement(node);
      issues.push({
        category: 'truncation',
        severity: 'error',
        kind: 'dead-end-truncation',
        line: node.line,
        offset: node.startIndex,
        element: elDesc,
        message: `Truncated element "${elDesc}" lacks a hover tooltip (title/aria-describedby) and 1-click inline expander (▸/▾ or aria-expanded)`,
      });
    }
  }

  if (truncationRules.length > 0 && matchedRuleCount === 0 && issues.length === 0) {
    const docHasAnyEscape = dom.nodes.some((n) => hasHoverEscapeHatch(n) || isExpanderElement(n, html));
    if (!docHasAnyEscape) {
      const firstRule = truncationRules[0];
      issues.push({
        category: 'truncation',
        severity: 'error',
        kind: 'dead-end-truncation',
        line: firstRule.line,
        element: scrubString(firstRule.selector, 64),
        message: `CSS truncation rule "${scrubString(firstRule.selector, 48)}" has no hover tooltip or inline ▸/▾ expander in document`,
      });
    }
  }

  return issues;
}

// ---------------------------------------------------------------------------
// Gate 2: AI-Slop Fingerprints
// ---------------------------------------------------------------------------

function collectNeonMatches(text) {
  const matches = new Set();
  const re = new RegExp(NEON_HEX_OR_COLOR_RE.source, 'gi');
  let m;
  while ((m = re.exec(text)) !== null) {
    matches.add(m[0].toLowerCase());
  }
  return matches;
}

function isSparklePillElement(node, html, cssRules) {
  if (!node || node.tag === '#root') return false;
  const tag = node.tag;
  if (!['span', 'div', 'a', 'p', 'button', 'label', 'strong', 'em'].includes(tag)) return false;

  const txt = nodeText(node, html);
  const rawInner = nodeInnerHtml(node, html);
  const hasSparkleText = SPARKLE_SYMBOL_RE.test(rawInner) || SPARKLE_SYMBOL_RE.test(txt);
  const hasSparkleAttr = /sparkle/i.test(String(node.attrMap['data-icon'] || '')) || node.classes.some((c) => /sparkle/i.test(c));
  const hasSparkleSvg = someDescendant(
    node,
    (d) =>
      (d.tag === 'svg' || d.tag === 'i' || d.tag === 'span') &&
      (d.classes.some((c) => /sparkle/i.test(c)) ||
        /sparkle/i.test(d.id || '') ||
        /sparkle/i.test(String(d.attrMap['data-icon'] || '')) ||
        /sparkle/i.test(String(d.attrMap['aria-label'] || '')))
  );
  if (!hasSparkleText && !hasSparkleAttr && !hasSparkleSvg) return false;
  if (txt.length > 90) return false;

  const hasPillClass = node.classes.some((c) => PILL_CLASS_RE.test(c));
  const hasInlineRadius = /border-radius\s*:\s*(?:99\d*px|50%)/i.test(node.style || '');
  const hasCssRadius = cssRules.some(
    (r) => selectorMatchesNode(r.selector, node) && /border-radius\s*:\s*(?:99\d*px|50%)/i.test(r.body)
  );
  const hasHype = SPARKLE_HYPE_RE.test(txt);

  return hasPillClass || hasInlineRadius || hasCssRadius || hasHype;
}

function nodeHasBackdropBlur(node, cssRules) {
  if (!node || node.tag === '#root') return false;
  if (BACKDROP_BLUR_DECL_RE.test(node.style || '')) return true;
  if (node.classes.some((c) => /^backdrop-blur(?:-.+)?$/.test(c))) return true;
  return cssRules.some((r) => BACKDROP_BLUR_DECL_RE.test(r.body) && selectorMatchesNode(r.selector, node));
}

function childSignature(node) {
  const childTags = node.children.map((c) => c.tag).slice(0, 6).join(',');
  const hasHeading = someDescendant(node, (d) => /^h[2-4]$/.test(d.tag));
  const hasPara = someDescendant(node, (d) => d.tag === 'p');
  const firstClass = node.classes[0] || '';
  return {
    tag: node.tag,
    firstClass,
    hasHeading,
    hasPara,
    shape: `${node.tag}:${firstClass}:${hasHeading ? 'H' : ''}${hasPara ? 'P' : ''}:${childTags}`,
  };
}

function isThreeCardGrid(container, cssRules) {
  if (!container || !['div', 'section', 'ul'].includes(container.tag)) return false;
  if (hasAncestorTag(container, 'nav') || container.tag === 'nav') return false;
  if (hasHiddenAncestor(container)) return false;

  const directItems = container.children.filter((c) => !isElementHidden(c) && ['div', 'article', 'li', 'section'].includes(c.tag));
  if (directItems.length !== 3 || directItems.length !== container.children.filter((c) => !isElementHidden(c)).length) {
    return false;
  }

  const sigs = directItems.map(childSignature);
  const allSameTag = sigs.every((s) => s.tag === sigs[0].tag);
  if (!allSameTag) return false;

  const allSameClass = Boolean(sigs[0].firstClass) && sigs.every((s) => s.firstClass === sigs[0].firstClass);
  const allHaveHeadingAndPara = sigs.every((s) => s.hasHeading && s.hasPara);
  const sameShape = sigs.every((s) => s.shape === sigs[0].shape);

  if (!allSameClass && !allHaveHeadingAndPara && !sameShape) return false;

  const containerStyle = container.style || '';
  const hasGridCss =
    /(?:grid-template-columns\s*:\s*(?:repeat\(\s*3\b|1fr\s+1fr\s+1fr)|grid-cols-3)/i.test(containerStyle) ||
    container.classes.some((c) => /(?:^|:)grid-cols-3$|\b(?:features?-grid|cards?-grid|three-col)\b/i.test(c)) ||
    cssRules.some(
      (r) =>
        selectorMatchesNode(r.selector, container) &&
        /grid-template-columns\s*:\s*(?:repeat\(\s*3\b|1fr\s+1fr\s+1fr)/i.test(r.body)
    );

  const allCardClass = sigs.every((s) => /(?:card|feature|bento|pillar|tier)/i.test(s.firstClass));
  if (allHaveHeadingAndPara && (hasGridCss || allCardClass || sameShape)) return true;
  return hasGridCss && allCardClass && sameShape;
}

function hasColocalizedNeonGlowInCssBody(cssBody) {
  const body = String(cssBody || '');
  if (!body) return false;
  const neons = collectNeonMatches(body);
  if (neons.size === 0) return false;

  const decls = body.split(';');
  let hasFilterBlur = false;
  let hasColorBg = false;
  for (const decl of decls) {
    const colonIdx = decl.indexOf(':');
    if (colonIdx === -1) continue;
    const prop = decl.slice(0, colonIdx).trim().toLowerCase();
    const val = decl.slice(colonIdx + 1).trim();
    if (!val) continue;
    if (prop === 'filter' && /\bblur\s*\(/i.test(val)) hasFilterBlur = true;
    if ((prop === 'background' || prop === 'background-color') && /(?:#|rgb)/i.test(val)) hasColorBg = true;
    const isShadowOrGlowProp =
      prop === 'box-shadow' ||
      prop === 'text-shadow' ||
      (prop === 'filter' && /(?:blur|drop-shadow)\s*\(/i.test(val)) ||
      ((prop === 'background' || prop === 'background-image') && /(?:radial|linear|conic)-gradient\s*\(/i.test(val));
    if (isShadowOrGlowProp && collectNeonMatches(val).size > 0) {
      return true;
    }
  }

  // Also detect ambient neon blur orbs where a single rule/style combines filter: blur(...) with a neon background color
  if (hasFilterBlur && hasColorBg) {
    return true;
  }
  return false;
}

function findColocalizedNeonGlow(dom, cssRules) {
  const matchedNeons = new Set();
  for (const rule of cssRules) {
    if (hasColocalizedNeonGlowInCssBody(rule.body)) {
      for (const n of collectNeonMatches(rule.body)) matchedNeons.add(n);
    }
  }
  for (const node of dom.nodes) {
    if (hasHiddenAncestor(node)) continue;
    if (node.style && hasColocalizedNeonGlowInCssBody(node.style)) {
      for (const n of collectNeonMatches(node.style)) matchedNeons.add(n);
    }
    const classes = node.classes || [];
    const hasNeonShadowCls = classes.some((c) => TW_NEON_SHADOW_RE.test(c));
    const hasGradDir = classes.some((c) => /^bg-gradient-to-/.test(c));
    const hasNeonStop = classes.some((c) => TW_NEON_STOP_RE.test(c));
    const hasBlurOrb = classes.some((c) => /^blur-(?:xl|2xl|3xl)$/.test(c)) && classes.some((c) => TW_NEON_BG_RE.test(c));
    if (hasNeonShadowCls || (hasGradDir && hasNeonStop) || hasBlurOrb) {
      for (const c of classes) {
        if (TW_NEON_SHADOW_RE.test(c) || TW_NEON_STOP_RE.test(c) || TW_NEON_BG_RE.test(c)) {
          matchedNeons.add(c.toLowerCase());
        }
      }
    }
  }
  return matchedNeons;
}

function auditAiSlopFingerprints({ html, dom, cssRules }) {
  const issues = [];
  const src = String(html || '');

  // 2a. Dark canvas (#09090b / bg-zinc-950 / #020617 / #0f172a) + co-localized neon glow/gradient combo
  const hasDarkCanvas = DARK_CANVAS_RE.test(src);
  if (hasDarkCanvas) {
    const colocalizedNeons = findColocalizedNeonGlow(dom, cssRules);
    if (colocalizedNeons.size > 0) {
      const hitLine = Math.max(1, lineAt(src, src.search(DARK_CANVAS_RE)));
      issues.push({
        category: 'aiSlop',
        severity: 'error',
        kind: 'slop-dark-neon-glow',
        line: hitLine,
        element: 'theme',
        message: `Generic AI-slop dark canvas + neon (${Array.from(colocalizedNeons).slice(0, 3).join(', ')}) glow template detected`,
      });
    }
  }

  // 2b. Sparkle pill badges
  const flaggedSparkleNodes = new Set();
  for (const node of dom.nodes) {
    if (hasHiddenAncestor(node)) continue;
    if (!isSparklePillElement(node, src, cssRules)) continue;
    // Skip if a descendant was already a tighter sparkle pill
    const childIsPill = someDescendant(node, (d) => isSparklePillElement(d, src, cssRules));
    if (childIsPill) continue;
    if (flaggedSparkleNodes.has(node)) continue;
    flaggedSparkleNodes.add(node);
    const elDesc = describeElement(node);
    issues.push({
      category: 'aiSlop',
      severity: 'error',
      kind: 'slop-sparkle-pill',
      line: node.line,
      offset: node.startIndex,
      element: elDesc,
      message: `Gratuitous sparkle pill/eyebrow badge detected on "${elDesc}"`,
    });
  }

  // 2c. Gratuitous stacked or excessive backdrop-filter: blur()
  const blurredNodes = [];
  for (const node of dom.nodes) {
    if (hasHiddenAncestor(node)) continue;
    if (nodeHasBackdropBlur(node, cssRules)) {
      blurredNodes.push(node);
    }
  }
  const blurredSet = new Set(blurredNodes);
  let stackedBlurNode = null;
  for (const node of blurredNodes) {
    let cur = node.parent;
    while (cur && cur.tag !== '#root') {
      if (blurredSet.has(cur)) {
        stackedBlurNode = node;
        break;
      }
      cur = cur.parent;
    }
    if (stackedBlurNode) break;
  }
  const distinctBlurredRules = cssRules.filter((r) => BACKDROP_BLUR_DECL_RE.test(r.body));

  if (stackedBlurNode) {
    const elDesc = describeElement(stackedBlurNode);
    issues.push({
      category: 'aiSlop',
      severity: 'error',
      kind: 'slop-gratuitous-blur',
      line: stackedBlurNode.line,
      element: elDesc,
      message: `Stacked nested backdrop-filter blur detected inside "${elDesc}"`,
    });
  } else if (blurredNodes.length > DEFAULT_MAX_BLUR_LAYERS || distinctBlurredRules.length > DEFAULT_MAX_BLUR_LAYERS) {
    const firstNode = blurredNodes[0];
    const firstRule = distinctBlurredRules[0];
    const count = Math.max(blurredNodes.length, distinctBlurredRules.length);
    issues.push({
      category: 'aiSlop',
      severity: 'error',
      kind: 'slop-gratuitous-blur',
      line: (firstNode && firstNode.line) || (firstRule && firstRule.line) || 1,
      element: firstNode ? describeElement(firstNode) : scrubString(firstRule && firstRule.selector, 64),
      message: `Gratuitous backdrop-filter blur (${count} blurred layers/rules > max ${DEFAULT_MAX_BLUR_LAYERS})`,
    });
  }

  // 2d. Identical 3-card feature grid
  for (const node of dom.nodes) {
    if (isThreeCardGrid(node, cssRules)) {
      const elDesc = describeElement(node);
      issues.push({
        category: 'aiSlop',
        severity: 'error',
        kind: 'slop-three-card-grid',
        line: node.line,
        offset: node.startIndex,
        element: elDesc,
        message: `Boilerplate 3-card feature grid detected on "${elDesc}"`,
      });
    }
  }

  // 2e. Banned Office default fonts (Calibri / Aptos)
  for (const rule of cssRules) {
    const m = BANNED_FONT_DECL_RE.exec(rule.body);
    if (m) {
      issues.push({
        category: 'aiSlop',
        severity: 'error',
        kind: 'slop-banned-font',
        line: rule.line,
        element: scrubString(rule.selector, 64),
        message: `Banned default Office font "${m[1]}" declared in CSS rule "${scrubString(rule.selector, 48)}"`,
      });
    }
  }
  for (const node of dom.nodes) {
    if (node.style) {
      const m = BANNED_FONT_DECL_RE.exec(node.style);
      if (m) {
        const elDesc = describeElement(node);
        issues.push({
          category: 'aiSlop',
          severity: 'error',
          kind: 'slop-banned-font',
          line: node.line,
          offset: node.startIndex,
          element: elDesc,
          message: `Banned default Office font "${m[1]}" in inline style on "${elDesc}"`,
        });
      }
    }
    if (node.tag === 'link' && node.attrMap.href) {
      const m = BANNED_FONT_URL_RE.exec(node.attrMap.href);
      if (m) {
        issues.push({
          category: 'aiSlop',
          severity: 'error',
          kind: 'slop-banned-font',
          line: node.line,
          element: 'link',
          message: `Banned default Office font "${m[1]}" referenced in stylesheet link`,
        });
      }
    }
  }

  // 2f. Unfilled template / boilerplate AI-slop copy
  const visibleText = stripTagsToText(src);
  if (BOILERPLATE_SLOP_COPY_RE.test(visibleText)) {
    issues.push({
      category: 'aiSlop',
      severity: 'error',
      kind: 'slop-boilerplate-copy',
      line: 1,
      element: 'copy',
      message: 'Generic AI-slop cliché or unfilled placeholder copy detected in visible text',
    });
  }

  return issues;
}

// ---------------------------------------------------------------------------
// Gate 3: Hick's & Miller's Law Choice Overload
// ---------------------------------------------------------------------------

function isNavContainer(node) {
  if (!node || node.tag === '#root') return false;
  if (node.tag === 'nav') return true;
  return String(node.attrMap.role || '').toLowerCase() === 'navigation';
}

function isBreadcrumbOrPaginationNav(navNode) {
  const label = String(navNode.attrMap['aria-label'] || navNode.attrMap['aria-labelledby'] || '').toLowerCase();
  if (label.includes('breadcrumb') || label.includes('pagination') || label.includes('pager')) return true;
  return navNode.classes.some((c) => /^(?:breadcrumb|breadcrumbs|pagination|pager)$/i.test(c));
}

function isSubmenuContainer(node) {
  if (!node || node.tag === '#root') return false;
  if (isElementHidden(node)) return true;
  if (node.classes.some((c) => /\b(?:submenu|sub-menu|dropdown-menu|popover|flyout)\b/i.test(c))) return true;
  return false;
}

function countTopLevelNavItems(navNode) {
  let count = 0;

  function countListItems(listNode) {
    let liCount = 0;
    for (const child of listNode.children) {
      if (isElementHidden(child) || isSubmenuContainer(child)) continue;
      if (child.tag === 'li') {
        liCount += 1;
      }
    }
    return liCount;
  }

  function scanNavChildren(container, depth) {
    if (depth > 3) return;
    for (const child of container.children) {
      if (isElementHidden(child) || isSubmenuContainer(child)) continue;
      if (isNavContainer(child)) continue;
      if (child.tag === 'ul' || child.tag === 'ol' || String(child.attrMap.role || '').toLowerCase() === 'menubar') {
        count += countListItems(child);
        if (child.tag !== 'ul' && child.tag !== 'ol') {
          for (const item of child.children) {
            if (isElementHidden(item)) continue;
            if (['a', 'button'].includes(item.tag) || ['menuitem', 'tab'].includes(String(item.attrMap.role || '').toLowerCase())) {
              count += 1;
            }
          }
        }
        continue;
      }
      const role = String(child.attrMap.role || '').toLowerCase();
      if (['a', 'button'].includes(child.tag) || role === 'menuitem' || role === 'tab') {
        if (child.classes.some((c) => /^(?:skip-link|sr-only|brand|logo|navbar-brand)$/i.test(c))) continue;
        count += 1;
        continue;
      }
      if (['div', 'span'].includes(child.tag)) {
        scanNavChildren(child, depth + 1);
      }
    }
  }

  scanNavChildren(navNode, 0);
  return count;
}

function isPrimaryCtaElement(node) {
  if (!node || node.tag === '#root' || hasHiddenAncestor(node)) return false;
  const role = String(node.attrMap.role || '').toLowerCase();
  const isInteractive =
    node.tag === 'button' ||
    node.tag === 'a' ||
    role === 'button' ||
    (node.tag === 'input' && String(node.attrMap.type || '').toLowerCase() === 'submit');
  if (!isInteractive) return false;

  if (node.classes.some((c) => PRIMARY_CTA_CLASS_RE.test(c))) return true;
  if (String(node.attrMap['data-variant'] || '').toLowerCase() === 'primary') return true;
  if (String(node.attrMap['data-cta'] || '').toLowerCase() === 'primary') return true;
  if (String(node.attrMap['data-primary'] || '').toLowerCase() === 'true') return true;
  return false;
}

function resolveFocalRegion(node) {
  let cur = node ? node.parent : null;
  let fallback = null;

  while (cur && cur.tag !== '#root') {
    const role = String(cur.attrMap.role || '').toLowerCase();
    if (
      ['section', 'header', 'article', 'aside', 'form', 'footer', 'dialog'].includes(cur.tag) ||
      role === 'region' ||
      (cur.tag === 'div' && cur.classes.some((c) => /\b(?:hero|fold|cta-group|banner|card|panel)\b/i.test(c)))
    ) {
      return cur;
    }
    if (!fallback && (cur.tag === 'main' || cur.tag === 'body')) {
      fallback = cur;
    }
    cur = cur.parent;
  }
  return fallback;
}

function auditChoiceOverload({ dom, maxNavItems, maxPrimaryCtasPerRegion }) {
  const issues = [];

  // 3a. Hick's Law top-level navigation choices
  for (const node of dom.nodes) {
    if (hasHiddenAncestor(node)) continue;
    const role = String(node.attrMap.role || '').toLowerCase();
    const isStandaloneMenubar = role === 'menubar' && !hasAncestorTag(node, 'nav');
    const isTopNav = isNavContainer(node) && !hasAncestorTag(node, 'nav') && !isBreadcrumbOrPaginationNav(node);

    if (!isTopNav && !isStandaloneMenubar) continue;

    const itemCount = isStandaloneMenubar
      ? node.children.filter(
          (c) =>
            !isElementHidden(c) &&
            (['li', 'a', 'button'].includes(c.tag) ||
              ['menuitem', 'tab'].includes(String(c.attrMap.role || '').toLowerCase()))
        ).length
      : countTopLevelNavItems(node);

    if (itemCount > maxNavItems) {
      const elDesc = describeElement(node);
      issues.push({
        category: 'choiceOverload',
        severity: 'error',
        kind: 'hicks-nav-overload',
        line: node.line,
        element: elDesc,
        message: `Navigation "${elDesc}" presents ${itemCount} top-level choices (exceeds Hick's Law cap of ${maxNavItems})`,
      });
    }
  }

  // 3b. Miller's Law competing primary CTAs per focal region
  const regionMap = new Map();
  for (const node of dom.nodes) {
    if (!isPrimaryCtaElement(node)) continue;
    const region = resolveFocalRegion(node);
    const key = region || 'document';
    if (!regionMap.has(key)) {
      regionMap.set(key, { region, ctas: [] });
    }
    regionMap.get(key).ctas.push(node);
  }

  for (const entry of regionMap.values()) {
    if (entry.ctas.length > maxPrimaryCtasPerRegion) {
      const regionDesc = entry.region ? describeElement(entry.region) : 'document';
      const firstCta = entry.ctas[0];
      issues.push({
        category: 'choiceOverload',
        severity: 'error',
        kind: 'miller-competing-primary-cta',
        line: firstCta.line,
        element: regionDesc,
        message: `Focal region "${regionDesc}" has ${entry.ctas.length} competing primary CTAs (max ${maxPrimaryCtasPerRegion} per focal region)`,
      });
    }
  }

  return issues;
}

// ---------------------------------------------------------------------------
// Orchestration, Budget Enforcement & Live-Glass Integration
// ---------------------------------------------------------------------------

function buildSafeFinding(raw) {
  return {
    category: scrubString(raw.category || 'audit', 32),
    severity: raw.severity === 'warning' ? 'warning' : 'error',
    kind: scrubString(raw.kind || 'slop-density-issue', 48),
    line: Number.isInteger(raw.line) && raw.line > 0 ? raw.line : 1,
    element: scrubString(raw.element || 'document', 64),
    message: scrubString(raw.message || '', 160),
    ...(raw.cell ? { cell: scrubString(raw.cell, 48) } : {}),
  };
}

function runSlopDensityAudit(options = {}) {
  const {
    html = '',
    target = 'inline.html',
    maxNavItems: optMaxNav,
    maxPrimaryCtasPerRegion: optMaxPrimary,
    maxFindings = DEFAULT_MAX_FINDINGS,
    env = process.env,
  } = options || {};

  const htmlStr = String(html || '');
  const { maxNavItems, maxPrimaryCtasPerRegion } = resolveDensityHeuristics(
    { maxNavItems: optMaxNav, maxPrimaryCtasPerRegion: optMaxPrimary },
    env
  );

  const styleBlocks = extractStyleBlocks(htmlStr);
  const cssRules = [];
  for (const blk of styleBlocks) {
    for (const rule of parseCssRules(blk.css, blk.startLine)) {
      cssRules.push(rule);
    }
  }
  const dom = parseDomTree(htmlStr);

  const truncationIssues = auditDeadEndTruncations({ html: htmlStr, dom, cssRules });
  const aiSlopIssues = auditAiSlopFingerprints({ html: htmlStr, dom, cssRules });
  const choiceIssues = auditChoiceOverload({
    html: htmlStr,
    dom,
    maxNavItems,
    maxPrimaryCtasPerRegion,
  });

  const combined = [...truncationIssues, ...aiSlopIssues, ...choiceIssues];
  const deduped = [];
  const seen = new Set();
  for (const raw of combined) {
    const f = buildSafeFinding(raw);
    const sig = `${f.category}:${f.kind}:${f.element}:${f.line}:${raw.offset !== undefined ? raw.offset : ''}:${f.message}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    deduped.push(f);
  }

  const counts = {
    truncation: deduped.filter((f) => f.category === 'truncation').length,
    aiSlop: deduped.filter((f) => f.category === 'aiSlop').length,
    choiceOverload: deduped.filter((f) => f.category === 'choiceOverload').length,
    total: deduped.length,
  };

  const pass = counts.total === 0;
  const cap = Math.max(1, Number(maxFindings) || DEFAULT_MAX_FINDINGS);
  const findings = deduped.slice(0, cap);

  return {
    schemaVersion: SCHEMA_VERSION,
    name: 'slopDensity',
    status: 'ok',
    ok: pass,
    pass,
    target: scrubString(target, 120) || 'inline.html',
    counts,
    gates: {
      truncation: { pass: counts.truncation === 0, count: counts.truncation },
      aiSlop: { pass: counts.aiSlop === 0, count: counts.aiSlop },
      choiceOverload: { pass: counts.choiceOverload === 0, count: counts.choiceOverload },
    },
    heuristics: {
      maxNavItems,
      maxPrimaryCtasPerRegion,
      maxBlurLayers: DEFAULT_MAX_BLUR_LAYERS,
    },
    totalFindings: counts.total,
    findings,
    truncated: deduped.length > findings.length,
  };
}

function runSlopDensityAuditFile(filePath, options = {}) {
  const rootDir = path.resolve(options.root || process.cwd());
  const resolved = path.resolve(rootDir, String(filePath || ''));
  const stopDir = isContainedInside(rootDir, resolved) ? rootDir : null;
  const html = readRegularFileBounded(
    resolved,
    MAX_HTML_INPUT_BYTES,
    path.basename(resolved) || 'HTML file',
    stopDir
  );
  const relTarget = isContainedInside(rootDir, resolved)
    ? (path.relative(rootDir, resolved).replace(/\\/g, '/') || path.basename(resolved))
    : path.basename(resolved);

  return runSlopDensityAudit({
    ...options,
    html,
    target: relTarget,
  });
}

function fitAuditWithinBudget(summary, maxBytes = MAX_STDOUT_BYTES - 1) {
  const safeSummary = scrubValue(summary);
  const pretty = JSON.stringify(safeSummary, null, 2);
  const prettyBytes = Buffer.byteLength(pretty, 'utf8');
  if (prettyBytes <= maxBytes) {
    return { json: pretty, bytes: prettyBytes, payload: safeSummary };
  }

  const compact = JSON.stringify(safeSummary);
  const compactBytes = Buffer.byteLength(compact, 'utf8');
  if (compactBytes <= maxBytes) {
    return { json: compact, bytes: compactBytes, payload: safeSummary };
  }

  const clone = {
    ...safeSummary,
    findings: Array.isArray(safeSummary.findings) ? [...safeSummary.findings] : [],
    truncated: true,
  };

  const fitted = fitArrayFieldByBinarySearch(
    clone,
    (obj) => obj.findings,
    (obj, arr) => { obj.findings = arr; },
    maxBytes
  );
  if (fitted) return fitted;

  const minimal = {
    schemaVersion: SCHEMA_VERSION,
    ok: Boolean(safeSummary.ok),
    pass: Boolean(safeSummary.pass),
    status: String(safeSummary.status || 'ok'),
    target: scrubString(safeSummary.target || 'inline.html', 80),
    counts: isPlainObject(safeSummary.counts) ? safeSummary.counts : { total: 0 },
    totalFindings: Number(safeSummary.totalFindings) || 0,
    findings: [],
    truncated: true,
  };
  const minJson = JSON.stringify(minimal);
  const minBytes = Buffer.byteLength(minJson, 'utf8');
  if (minBytes > maxBytes) {
    throw makeError('PROOF_BUDGET_EXCEEDED', `Unable to fit slop-density audit output within ${maxBytes} bytes`);
  }
  return { json: minJson, bytes: minBytes, payload: minimal };
}

function fitAuditToonWithinBudget(summary, maxBytes = MAX_STDOUT_BYTES - 1) {
  const safe = scrubValue(summary);
  const toon = capToonPayload(safe, maxBytes);
  return {
    toon,
    bytes: Buffer.byteLength(toon, 'utf8'),
    payload: safe,
  };
}

function createSlopDensityRunAnalyzer(options = {}) {
  const { analyzerOptions = {} } = options || {};

  return async (ctx) => {
    const env = (ctx && ctx.env) || process.env;
    const stopDir = ctx && ctx.runPaths ? ctx.runPaths.stopDir : null;
    const runDir = ctx && ctx.runPaths ? ctx.runPaths.runDir : null;
    const capturedCells = Array.isArray(ctx && ctx.cellResults)
      ? ctx.cellResults.filter((c) => c && c.domStatus === 'captured' && c.id)
      : [];

    const samples = [];
    if (ctx && !ctx.isUrl && typeof ctx.htmlContent === 'string' && ctx.htmlContent.trim()) {
      samples.push({
        cellId: (capturedCells[0] && capturedCells[0].id) || 'input',
        html: ctx.htmlContent,
      });
    } else if (runDir && capturedCells.length > 0) {
      const firstCell = capturedCells[0];
      const domAbs = path.join(runDir, 'dom', `${firstCell.id}.html`);
      try {
        const domHtml = readRegularFileBounded(domAbs, MAX_HTML_INPUT_BYTES, `dom snapshot (${firstCell.id})`, stopDir);
        if (domHtml.trim()) {
          samples.push({ cellId: firstCell.id, html: domHtml });
        }
      } catch {
        // If DOM snapshot is missing or unreadable, degrade cleanly below.
      }
    }

    if (samples.length === 0) {
      return {
        name: 'slopDensity',
        status: 'skipped-no-dom',
        pass: true,
        counts: { truncation: 0, aiSlop: 0, choiceOverload: 0, total: 0 },
        totalFindings: 0,
        findings: [],
      };
    }

    const res = runSlopDensityAudit({
      ...analyzerOptions,
      html: samples[0].html,
      target: (ctx && ctx.plan && ctx.plan.runId) || samples[0].cellId,
      env,
    });

    return {
      name: 'slopDensity',
      status: 'ok',
      pass: res.pass,
      counts: res.counts,
      gates: res.gates,
      totalFindings: res.totalFindings,
      findings: res.findings.slice(0, 6).map((f) => ({ ...f, cell: samples[0].cellId })),
      truncated: res.truncated,
    };
  };
}

// ---------------------------------------------------------------------------
// CLI Entrypoint
// ---------------------------------------------------------------------------

function parsePositiveInt(raw, flag) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1) {
    throw makeError('INVALID_ARGS', `${flag} requires a positive integer`);
  }
  return num;
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    target: '',
    html: '',
    root: process.cwd(),
    out: '',
    maxNavItems: undefined,
    maxPrimaryCtasPerRegion: undefined,
    maxFindings: DEFAULT_MAX_FINDINGS,
    json: false,
    toon: false,
    format: undefined,
    outputFormat: 'text',
    help: false,
  };

  const readVal = (flag, idx) => {
    if (idx + 1 >= argv.length) {
      throw makeError('INVALID_ARGS', `Missing value for ${flag}`);
    }
    return argv[idx + 1];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      opts.help = true;
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--toon') {
      opts.toon = true;
    } else if (a === '--format') {
      opts.format = readVal('--format', i);
      i += 1;
    } else if (a.startsWith('--format=')) {
      opts.format = a.slice('--format='.length);
    } else if (a === '--html' || a === '--file') {
      opts.html = readVal(a, i);
      i += 1;
    } else if (a.startsWith('--html=')) {
      opts.html = a.slice('--html='.length);
    } else if (a.startsWith('--file=')) {
      opts.html = a.slice('--file='.length);
    } else if (a === '--root') {
      opts.root = readVal('--root', i);
      i += 1;
    } else if (a.startsWith('--root=')) {
      opts.root = a.slice('--root='.length);
    } else if (a === '--out') {
      opts.out = readVal('--out', i);
      i += 1;
    } else if (a.startsWith('--out=')) {
      opts.out = a.slice('--out='.length);
    } else if (a === '--max-nav') {
      opts.maxNavItems = parsePositiveInt(readVal('--max-nav', i), '--max-nav');
      i += 1;
    } else if (a.startsWith('--max-nav=')) {
      opts.maxNavItems = parsePositiveInt(a.slice('--max-nav='.length), '--max-nav');
    } else if (a === '--max-primary-cta') {
      opts.maxPrimaryCtasPerRegion = parsePositiveInt(readVal('--max-primary-cta', i), '--max-primary-cta');
      i += 1;
    } else if (a.startsWith('--max-primary-cta=')) {
      opts.maxPrimaryCtasPerRegion = parsePositiveInt(a.slice('--max-primary-cta='.length), '--max-primary-cta');
    } else if (a === '--max-findings') {
      opts.maxFindings = parsePositiveInt(readVal('--max-findings', i), '--max-findings');
      i += 1;
    } else if (a.startsWith('--max-findings=')) {
      opts.maxFindings = parsePositiveInt(a.slice('--max-findings='.length), '--max-findings');
    } else if (a.startsWith('-')) {
      throw makeError('INVALID_ARGS', `Unknown option: ${a}`);
    } else if (!opts.target) {
      opts.target = a;
    } else {
      throw makeError('INVALID_ARGS', `Unexpected positional argument: ${a}`);
    }
  }

  const resolvedFmt = resolveCliOutputFormat({ format: opts.format, toon: opts.toon, json: opts.json });
  opts.outputFormat = resolvedFmt.mode;
  opts.json = resolvedFmt.mode === 'json';

  return opts;
}

function printUsage() {
  console.log([
    'Hipster Deterministic AI-Slop, Visual-Density & Truncation Escape-Hatch Gate',
    '',
    'Usage: node engine/slop-density-audit.js --html <file> [options]',
    '',
    'Options:',
    '  --html, --file <path>      Local HTML file to audit (positional path also accepted)',
    '  --root <dir>               Workspace root for symlink/path containment',
    '  --max-nav <n>              Override Hick\'s Law top-level nav cap (default: 7)',
    '  --max-primary-cta <n>      Override Miller\'s Law primary CTA cap per focal region (default: 1)',
    '  --max-findings <n>         Maximum findings in compact summary (default: 16)',
    '  --out <file>               Write full scrubbed JSON report atomically (O_NOFOLLOW)',
    '  --json                     Emit bounded JSON proof summary (<= 8192 UTF-8 bytes)',
    '  --format <json|toon>       Output format: json or toon (<= 8192 bytes)',
    '  --toon                     Shorthand for --format toon',
    '  -h, --help                 Show this help text',
  ].join('\n'));
}

function formatTextSummary(report) {
  const lines = [
    `Slop & Density Gate (${report.target}): ${report.pass ? 'PASS' : 'FAIL'}`,
    `Counts: truncation=${report.counts.truncation}, aiSlop=${report.counts.aiSlop}, choiceOverload=${report.counts.choiceOverload} (total=${report.counts.total})`,
  ];
  for (const f of Array.isArray(report.findings) ? report.findings.slice(0, 8) : []) {
    lines.push(`- [${f.category}:${f.kind}] L${f.line} ${f.element}: ${f.message}`);
  }
  return fitLinesByBinarySearch(lines, MAX_STDOUT_BYTES, 2);
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    console.error(`[hipster-slop-density] ${scrubString(err.message, 200)}`);
    process.exit(2);
    return;
  }

  if (opts.help) {
    printUsage();
    process.exit(0);
    return;
  }

  const fileArg = String(opts.html || opts.target || '').trim();
  if (!fileArg) {
    const msg = 'Missing target HTML file: provide --html <file> or a positional path';
    if (opts.outputFormat === 'json') {
      const { json } = fitAuditWithinBudget({ schemaVersion: SCHEMA_VERSION, ok: false, pass: false, code: 'INVALID_ARGS', error: msg });
      process.stdout.write(json + '\n');
    } else if (opts.outputFormat === 'toon') {
      const { toon } = fitAuditToonWithinBudget({ schemaVersion: SCHEMA_VERSION, ok: false, pass: false, code: 'INVALID_ARGS', error: msg });
      process.stdout.write(toon + '\n');
    } else {
      console.error(`[hipster-slop-density:INVALID_ARGS] ${msg}`);
    }
    process.exit(2);
    return;
  }

  let report;
  try {
    report = runSlopDensityAuditFile(fileArg, {
      root: opts.root,
      maxNavItems: opts.maxNavItems,
      maxPrimaryCtasPerRegion: opts.maxPrimaryCtasPerRegion,
      maxFindings: opts.maxFindings,
      env: process.env,
    });
    if (opts.out) {
      const rootDir = path.resolve(opts.root || process.cwd());
      const outAbs = path.resolve(rootDir, opts.out);
      if (!isContainedInside(rootDir, outAbs)) {
        throw makeError('PATH_ESCAPE', 'Refused --out path outside --root containment boundary', {
          isSecurityError: true,
        });
      }
      writeAtomicNoFollow(outAbs, JSON.stringify(scrubValue(report), null, 2) + '\n', 'slop-density report', 0o600, rootDir);
    }
  } catch (err) {
    const code = (err && err.code) ? err.code : 'SLOP_AUDIT_ERROR';
    const msg = scrubString((err && err.message) || String(err), 220);
    if (opts.outputFormat === 'json') {
      const { json } = fitAuditWithinBudget({ schemaVersion: SCHEMA_VERSION, ok: false, pass: false, code, error: msg });
      process.stdout.write(json + '\n');
    } else if (opts.outputFormat === 'toon') {
      const { toon } = fitAuditToonWithinBudget({ schemaVersion: SCHEMA_VERSION, ok: false, pass: false, code, error: msg });
      process.stdout.write(toon + '\n');
    } else {
      console.error(`[hipster-slop-density:${code}] ${msg}`);
    }
    process.exit(1);
    return;
  }

  if (opts.outputFormat === 'json') {
    const { json } = fitAuditWithinBudget(report, MAX_STDOUT_BYTES - 1);
    process.stdout.write(json + '\n');
  } else if (opts.outputFormat === 'toon') {
    const { toon } = fitAuditToonWithinBudget(report, MAX_STDOUT_BYTES - 1);
    process.stdout.write(toon + '\n');
  } else {
    console.log(formatTextSummary(report));
  }
  process.exit(report.pass ? 0 : 1);
}

if (require.main === module) {
  main();
}

module.exports = {
  SCHEMA_VERSION,
  MAX_STDOUT_BYTES,
  DEFAULT_MAX_NAV_ITEMS,
  DEFAULT_MAX_PRIMARY_CTAS_PER_REGION,
  DEFAULT_MAX_BLUR_LAYERS,
  DEFAULT_MAX_FINDINGS,
  maskNonMarkup,
  extractStyleBlocks,
  parseCssRules,
  parseDomTree,
  auditDeadEndTruncations,
  auditAiSlopFingerprints,
  auditChoiceOverload,
  runSlopDensityAudit,
  runSlopDensityAuditFile,
  fitAuditWithinBudget,
  fitAuditToonWithinBudget,
  createSlopDensityRunAnalyzer,
  parseCliArgs,
  main,
};

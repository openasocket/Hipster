'use strict';
// Zero-dependency Diagram Design engine for Hipster (Slick Sammy):
//   - Core catalog of 10 editorial diagram grammars with complexity budgets
//   - Deterministic SVG verifier (completeness, XSS/offline safety, accessible SVG contract,
//     ADR-0005 paint-order label-mask vs node overlap, border-riding connectors, port corner/spacing
//     clearance, viewBox containment, calibrated 0.60em/0.62em/1.0em text-fit width budget,
//     anti-slop & complexity warnings, and optional Brand Kit adherence)
//   - Lossless legacy importers for Mermaid, Draw.io (.drawio), Excalidraw (.excalidraw), and PlantUML (.puml)

const fs = require('fs');
const path = require('path');
const { checkTextContentAgainstBrand } = require('./brand');
const { stripHtmlComments, extractTagBlocks, stripTagBlocks, countBalancedTags } = require('../lib/safe-scan');
const { assertNotSymlinkIfExists, readRegularFileBounded } = require('../lib/fs-safe');
const { readProjectConfig, formatTasteContext } = (() => {
  // Lazy helper lookup avoids circular require when hooks/glass.js loads hooks/diagram.js.
  return {
    readProjectConfig: (...args) => require('./glass').readProjectConfig(...args),
    formatTasteContext: (...args) => require('./glass').formatTasteContext(...args),
  };
})();
const { formatBrandContext } = require('./brand');

const MAX_DIAGRAM_FILE_BYTES = 2 * 1024 * 1024;
const VIEWBOX_TOLERANCE = 2.0;
const BORDER_TOLERANCE = 1.0;
const BORDER_MIN_RUN = 4.0;
const PORT_TOLERANCE = 4.0;
const CORNER_CLEARANCE = 8.0;
const SHARED_PORT_MIN = 12.0;
const SMALL_PORT_MIN = 8.0;
const SMALL_EDGE = 48.0;
const AXIS_TOLERANCE = 0.5;
const SANS_ADVANCE = 0.60;
const MONO_ADVANCE = 0.62;
const WIDE_ADVANCE = 1.0;
const TEXT_FIT_TOLERANCE_EM = 0.3;
const CHORD_LENGTH = 2.0;

const DIAGRAM_TYPES = Object.freeze([
  Object.freeze({
    id: 'architecture',
    name: 'Architecture',
    trigger: 'System topology, services, data stores, and trust boundaries',
    maxNodes: 9,
    maxEdges: 12,
    extraBudget: 'max 4 zones; 5-layer paint order; 1-2 focal accent nodes',
  }),
  Object.freeze({
    id: 'architecture-delta',
    name: 'Architecture Delta',
    trigger: 'Before/after topology diff highlighting added, changed, and removed components',
    maxNodes: 9,
    maxEdges: 12,
    extraBudget: 'stable baseline + accented delta nodes; bottom status legend',
  }),
  Object.freeze({
    id: 'data-flow',
    name: 'Data Flow',
    trigger: 'Pipelines, fan-in queues, finite capacity, bottlenecks, transforms',
    maxNodes: 9,
    maxEdges: 12,
    extraBudget: 'explicit queue/buffer capacity labels; directional left-to-right flow',
  }),
  Object.freeze({
    id: 'sequence',
    name: 'Sequence',
    trigger: 'Ordered request/response handshakes, auth flows, retries, timeouts',
    maxNodes: 6,
    maxEdges: 14,
    extraBudget: 'max 6 lifelines, 14 messages; activation bars on active spans',
  }),
  Object.freeze({
    id: 'state',
    name: 'State Machine',
    trigger: 'Finite states, guarded transitions, terminal/failure recovery paths',
    maxNodes: 8,
    maxEdges: 14,
    extraBudget: 'max 8 states, 14 transitions; explicit guard labels on arrows',
  }),
  Object.freeze({
    id: 'er-schema',
    name: 'ER / Database Schema',
    trigger: 'Entities, primary/foreign keys, cardinality, relational tables',
    maxNodes: 6,
    maxEdges: 8,
    extraBudget: 'max 6 tables, 8 columns shown per table, 8 foreign-key edges',
  }),
  Object.freeze({
    id: 'swimlane',
    name: 'Swimlane',
    trigger: 'Cross-actor workflows, ownership handoffs across teams or services',
    maxNodes: 9,
    maxEdges: 12,
    extraBudget: 'max 4 horizontal/vertical lanes; clear actor headers',
  }),
  Object.freeze({
    id: 'service-blueprint',
    name: 'Service Blueprint',
    trigger: 'Customer actions vs. frontstage/backstage work across a line of visibility',
    maxNodes: 9,
    maxEdges: 12,
    extraBudget: 'max 5 stages; explicit horizontal line of visibility separator',
  }),
  Object.freeze({
    id: 'layers',
    name: 'Layer Stack',
    trigger: 'Abstraction stacks, protocol strata, platform capability tiers',
    maxNodes: 9,
    maxEdges: 12,
    extraBudget: 'max 6 horizontal layers, max 4 blocks per layer',
  }),
  Object.freeze({
    id: 'timeline',
    name: 'Timeline',
    trigger: 'Ordered milestones, phased rollouts, release or incident chronologies',
    maxNodes: 7,
    maxEdges: 12,
    extraBudget: 'max 7 milestones across max 3 parallel tracks',
  }),
]);

const PAIRED_CONTAINER_TAGS = [
  'svg', 'g', 'defs', 'title', 'desc', 'text', 'tspan',
  'style', 'script', 'figure', 'div', 'section', 'header', 'footer',
];

const UNPAINTED_TAGS = new Set([
  'defs', 'symbol', 'marker', 'pattern', 'clippath', 'mask', 'foreignobject',
]);

function lineOf(text, index) {
  return String(text || '').slice(0, Math.max(0, index)).split('\n').length;
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseAttributes(attrStr) {
  const attrs = Object.create(null);
  const re = /([A-Za-z_:][A-Za-z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(String(attrStr || ''))) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ''));
    attrs[key] = decodeXmlEntities(val);
  }
  return attrs;
}

function parseStyleProp(styleStr, propName) {
  if (!styleStr || !propName) return '';
  const target = String(propName).trim().toLowerCase();
  for (const decl of String(styleStr).split(';')) {
    const colon = decl.indexOf(':');
    if (colon === -1) continue;
    if (decl.slice(0, colon).trim().toLowerCase() === target) {
      return decl.slice(colon + 1).trim();
    }
  }
  return '';
}

function scanSvgTokens(svgInner) {
  const s = String(svgInner || '');
  const n = s.length;
  const tokens = [];
  const unclosedQuotes = new Set();
  let pos = s.indexOf('<');
  while (pos !== -1 && pos + 2 < n) {
    if (s.startsWith('<!--', pos)) {
      const end = s.indexOf('-->', pos + 4);
      if (end === -1) break;
      pos = s.indexOf('<', end + 3);
      continue;
    }
    const isClose = s[pos + 1] === '/';
    const nameStart = isClose ? pos + 2 : pos + 1;
    if (nameStart >= n || !/[A-Za-z]/.test(s[nameStart])) {
      pos = s.indexOf('<', pos + 1);
      continue;
    }
    let nameEnd = nameStart + 1;
    while (nameEnd < n && /[A-Za-z0-9:-]/.test(s[nameEnd])) nameEnd += 1;
    if (nameEnd >= n || !/[ \t\r\n\f/>]/.test(s[nameEnd])) {
      pos = s.indexOf('<', pos + 1);
      continue;
    }
    let gt = nameEnd;
    while (gt < n) {
      const ch = s[gt];
      if (ch === '>') break;
      if ((ch === '"' || ch === "'") && !unclosedQuotes.has(ch)) {
        const cq = s.indexOf(ch, gt + 1);
        if (cq === -1) { unclosedQuotes.add(ch); gt += 1; }
        else { gt = cq + 1; }
        continue;
      }
      gt += 1;
    }
    if (gt >= n) break;
    const selfClosing = gt > nameEnd && s[gt - 1] === '/';
    const rawAttrs = s.slice(nameEnd, selfClosing ? gt - 1 : gt);
    tokens.push({
      index: pos,
      openTagEnd: gt + 1,
      isClose,
      tag: s.slice(nameStart, nameEnd).toLowerCase(),
      rawAttrs,
      selfClosing,
    });
    pos = s.indexOf('<', gt + 1);
  }
  return tokens;
}

function scanStartTagAttrs(src, targetTag) {
  const s = String(src || '');
  const targetLower = String(targetTag || '').toLowerCase();
  const tagLen = targetLower.length;
  const n = s.length;
  const out = [];
  const unclosedQuotes = new Set();
  let pos = s.indexOf('<');
  while (pos !== -1 && pos + 1 + tagLen < n) {
    if (s.slice(pos + 1, pos + 1 + tagLen).toLowerCase() === targetLower && /[ \t\r\n\f/>]/.test(s[pos + 1 + tagLen])) {
      const nameEnd = pos + 1 + tagLen;
      let gt = nameEnd;
      while (gt < n) {
        const ch = s[gt];
        if (ch === '>') break;
        if ((ch === '"' || ch === "'") && !unclosedQuotes.has(ch)) {
          const cq = s.indexOf(ch, gt + 1);
          if (cq === -1) { unclosedQuotes.add(ch); gt += 1; }
          else { gt = cq + 1; }
          continue;
        }
        gt += 1;
      }
      if (gt >= n) break;
      out.push(s.slice(nameEnd, gt));
      pos = s.indexOf('<', gt + 1);
      continue;
    }
    pos = s.indexOf('<', pos + 1);
  }
  return out;
}

function getAttrOrStyle(attrs, name) {
  if (attrs[name] !== undefined && attrs[name] !== '') return attrs[name];
  return parseStyleProp(attrs.style || '', name);
}

function numAttr(attrs, name, fallback = null) {
  const raw = attrs[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(String(raw).replace(/px$/i, '').trim());
  return Number.isFinite(n) ? n : fallback;
}

function parseTranslate(transformStr) {
  if (!transformStr) return [0, 0];
  let tx = 0;
  let ty = 0;
  const re = /translate\(\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)(?:[\s,]+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?))?\s*\)/g;
  let m;
  while ((m = re.exec(String(transformStr))) !== null) {
    tx += Number(m[1]) || 0;
    ty += m[2] !== undefined ? (Number(m[2]) || 0) : 0;
  }
  return [tx, ty];
}

function isWideCodePoint(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x2fffd)
  );
}

function measureTextWidth(text, fontSize, fontFamily) {
  const isMono = /\b(?:mono|courier|menlo|consolas|jetbrains|fira\s*code|sfmono)\b/i.test(String(fontFamily || ''));
  const baseAdvance = isMono ? MONO_ADVANCE : SANS_ADVANCE;
  let width = 0;
  for (const ch of String(text || '')) {
    const cp = ch.codePointAt(0) || 0;
    const adv = isWideCodePoint(cp) ? WIDE_ADVANCE : baseAdvance;
    width += adv * fontSize;
  }
  return width;
}

// ---------------------------------------------------------------------------
// Path flattening (M/L/H/V/Q/T/C/S/A/Z)
// ---------------------------------------------------------------------------

const PATH_ARITY = { M: 2, L: 2, H: 1, V: 1, Q: 4, T: 2, C: 6, S: 4, A: 7, Z: 0 };

function chordCount(points) {
  let length = 0;
  for (let i = 1; i < points.length; i++) {
    length += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  }
  return Math.max(4, Math.min(256, Math.ceil(length / CHORD_LENGTH)));
}

function flattenBezier(points) {
  const steps = chordCount(points);
  const out = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    let level = points;
    while (level.length > 1) {
      const next = [];
      for (let j = 0; j < level.length - 1; j++) {
        next.push([
          level[j][0] + (level[j + 1][0] - level[j][0]) * t,
          level[j][1] + (level[j + 1][1] - level[j][1]) * t,
        ]);
      }
      level = next;
    }
    out.push(level[0]);
  }
  return out;
}

function flattenArc(start, rx, ry, rotation, large, sweep, end) {
  const [x1, y1] = start;
  const [x2, y2] = end;
  rx = Math.abs(rx);
  ry = Math.abs(ry);
  if (rx === 0 || ry === 0 || (x1 === x2 && y1 === y2)) return [end];
  const phi = (rotation * Math.PI) / 180;
  const cosP = Math.cos(phi);
  const sinP = Math.sin(phi);
  const hx = (x1 - x2) / 2;
  const hy = (y1 - y2) / 2;
  const x1p = cosP * hx + sinP * hy;
  const y1p = -sinP * hx + cosP * hy;
  const scale = (x1p / rx) ** 2 + (y1p / ry) ** 2;
  if (scale > 1) {
    rx *= Math.sqrt(scale);
    ry *= Math.sqrt(scale);
  }
  const denom = (rx * y1p) ** 2 + (ry * x1p) ** 2;
  const numer = (rx * ry) ** 2 - denom;
  let root = denom ? Math.sqrt(Math.max(0, numer / denom)) : 0;
  if ((large !== 0) === (sweep !== 0)) root = -root;
  const cxp = denom ? (root * rx * y1p) / ry : 0;
  const cyp = denom ? (-root * ry * x1p) / rx : 0;
  const cx = cosP * cxp - sinP * cyp + (x1 + x2) / 2;
  const cy = sinP * cxp + cosP * cyp + (y1 + y2) / 2;

  const vecAngle = (ux, uy, vx, vy) => {
    const dot = ux * vx + uy * vy;
    const mag = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    const ratio = mag ? Math.max(-1, Math.min(1, dot / mag)) : 1;
    const ang = Math.acos(ratio);
    return ux * vy - uy * vx < 0 ? -ang : ang;
  };
  const theta1 = vecAngle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dTheta = vecAngle((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!sweep && dTheta > 0) dTheta -= 2 * Math.PI;
  if (sweep && dTheta < 0) dTheta += 2 * Math.PI;

  const steps = Math.max(4, Math.min(256, Math.ceil((Math.abs(dTheta) * Math.max(rx, ry)) / CHORD_LENGTH)));
  const out = [];
  for (let i = 1; i <= steps; i++) {
    const t = theta1 + (dTheta * i) / steps;
    const px = rx * Math.cos(t);
    const py = ry * Math.sin(t);
    out.push([cosP * px - sinP * py + cx, sinP * px + cosP * py + cy]);
  }
  return out;
}

function tokenizePath(d) {
  const tokens = [];
  const str = String(d || '');
  let i = 0;
  const numRe = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/y;
  while (i < str.length) {
    while (i < str.length && /[\s,]/.test(str[i])) i++;
    if (i >= str.length) break;
    const ch = str[i];
    if (/[MmLlHhVvQqCcSsTtAaZz]/.test(ch)) {
      tokens.push({ cmd: ch });
      i++;
      const upper = ch.toUpperCase();
      if (upper === 'A') {
        // Elliptical arc params: rx ry rot large sweep x y (flags may be concatenated like 0120)
        while (i < str.length) {
          while (i < str.length && /[\s,]/.test(str[i])) i++;
          if (i >= str.length || /[A-Za-z]/.test(str[i])) break;
          const nums = [];
          for (let k = 0; k < 7; k++) {
            while (i < str.length && /[\s,]/.test(str[i])) i++;
            if (k === 3 || k === 4) {
              if (str[i] === '0' || str[i] === '1') {
                nums.push(Number(str[i]));
                i++;
              } else {
                break;
              }
            } else {
              numRe.lastIndex = i;
              const nm = numRe.exec(str);
              if (!nm) break;
              nums.push(Number(nm[0]));
              i = numRe.lastIndex;
            }
          }
          if (nums.length === 7) tokens.push(...nums);
          else break;
        }
      }
      continue;
    }
    numRe.lastIndex = i;
    const nm = numRe.exec(str);
    if (nm) {
      tokens.push(Number(nm[0]));
      i = numRe.lastIndex;
    } else {
      i++;
    }
  }
  return tokens;
}

function pathToSegments(d, tx, ty) {
  const tokens = tokenizePath(d);
  const segments = [];
  let idx = 0;
  let cur = [0, 0];
  let subStart = [0, 0];
  let lastCmd = '';
  let lastCtrl = null;
  let firstPoint = null;
  let lastPoint = null;

  const pushSeg = (a, b) => {
    const x1 = a[0] + tx;
    const y1 = a[1] + ty;
    const x2 = b[0] + tx;
    const y2 = b[1] + ty;
    if (Math.hypot(x2 - x1, y2 - y1) > 0.01) {
      segments.push({ x1, y1, x2, y2 });
    }
    if (!firstPoint) firstPoint = [x1, y1];
    lastPoint = [x2, y2];
  };

  while (idx < tokens.length) {
    let cmd = '';
    if (typeof tokens[idx] === 'object' && tokens[idx].cmd) {
      cmd = tokens[idx].cmd;
      idx++;
    } else if (lastCmd) {
      cmd = lastCmd === 'M' ? 'L' : (lastCmd === 'm' ? 'l' : lastCmd);
    } else {
      break;
    }

    const upper = cmd.toUpperCase();
    const rel = cmd !== upper;
    const arity = PATH_ARITY[upper];
    if (arity === undefined) break;

    if (upper === 'Z') {
      pushSeg(cur, subStart);
      cur = [...subStart];
      lastCtrl = null;
      lastCmd = cmd;
      continue;
    }

    let firstIteration = true;
    while (idx + arity <= tokens.length && typeof tokens[idx] === 'number') {
      const args = tokens.slice(idx, idx + arity);
      idx += arity;
      const effectiveCmd = !firstIteration && upper === 'M' ? (rel ? 'l' : 'L') : cmd;
      const effUpper = effectiveCmd.toUpperCase();
      firstIteration = false;

      if (effUpper === 'M') {
        const nx = rel ? cur[0] + args[0] : args[0];
        const ny = rel ? cur[1] + args[1] : args[1];
        cur = [nx, ny];
        subStart = [nx, ny];
        if (!firstPoint) firstPoint = [nx + tx, ny + ty];
        lastPoint = [nx + tx, ny + ty];
        lastCtrl = null;
      } else if (effUpper === 'L') {
        const next = [rel ? cur[0] + args[0] : args[0], rel ? cur[1] + args[1] : args[1]];
        pushSeg(cur, next);
        cur = next;
        lastCtrl = null;
      } else if (effUpper === 'H') {
        const next = [rel ? cur[0] + args[0] : args[0], cur[1]];
        pushSeg(cur, next);
        cur = next;
        lastCtrl = null;
      } else if (effUpper === 'V') {
        const next = [cur[0], rel ? cur[1] + args[0] : args[0]];
        pushSeg(cur, next);
        cur = next;
        lastCtrl = null;
      } else if (effUpper === 'Q') {
        const ctrl = [rel ? cur[0] + args[0] : args[0], rel ? cur[1] + args[1] : args[1]];
        const end = [rel ? cur[0] + args[2] : args[2], rel ? cur[1] + args[3] : args[3]];
        let prev = cur;
        for (const pt of flattenBezier([cur, ctrl, end])) {
          pushSeg(prev, pt);
          prev = pt;
        }
        cur = end;
        lastCtrl = { type: 'Q', pt: ctrl };
      } else if (effUpper === 'T') {
        const ctrl = lastCtrl && lastCtrl.type === 'Q'
          ? [2 * cur[0] - lastCtrl.pt[0], 2 * cur[1] - lastCtrl.pt[1]]
          : [...cur];
        const end = [rel ? cur[0] + args[0] : args[0], rel ? cur[1] + args[1] : args[1]];
        let prev = cur;
        for (const pt of flattenBezier([cur, ctrl, end])) {
          pushSeg(prev, pt);
          prev = pt;
        }
        cur = end;
        lastCtrl = { type: 'Q', pt: ctrl };
      } else if (effUpper === 'C') {
        const c1 = [rel ? cur[0] + args[0] : args[0], rel ? cur[1] + args[1] : args[1]];
        const c2 = [rel ? cur[0] + args[2] : args[2], rel ? cur[1] + args[3] : args[3]];
        const end = [rel ? cur[0] + args[4] : args[4], rel ? cur[1] + args[5] : args[5]];
        let prev = cur;
        for (const pt of flattenBezier([cur, c1, c2, end])) {
          pushSeg(prev, pt);
          prev = pt;
        }
        cur = end;
        lastCtrl = { type: 'C', pt: c2 };
      } else if (effUpper === 'S') {
        const c1 = lastCtrl && lastCtrl.type === 'C'
          ? [2 * cur[0] - lastCtrl.pt[0], 2 * cur[1] - lastCtrl.pt[1]]
          : [...cur];
        const c2 = [rel ? cur[0] + args[0] : args[0], rel ? cur[1] + args[1] : args[1]];
        const end = [rel ? cur[0] + args[2] : args[2], rel ? cur[1] + args[3] : args[3]];
        let prev = cur;
        for (const pt of flattenBezier([cur, c1, c2, end])) {
          pushSeg(prev, pt);
          prev = pt;
        }
        cur = end;
        lastCtrl = { type: 'C', pt: c2 };
      } else if (effUpper === 'A') {
        const end = [rel ? cur[0] + args[5] : args[5], rel ? cur[1] + args[6] : args[6]];
        let prev = cur;
        for (const pt of flattenArc(cur, args[0], args[1], args[2], args[3], args[4], end)) {
          pushSeg(prev, pt);
          prev = pt;
        }
        cur = end;
        lastCtrl = null;
      }

      lastCmd = cmd;
      if (arity === 0) break;
    }
  }

  return { segments, start: firstPoint, end: lastPoint };
}

// ---------------------------------------------------------------------------
// Geometry Predicates (ADR-0005, border-riding, port clearance, viewBox, text-fit)
// ---------------------------------------------------------------------------

function rectOverlap(a, b) {
  const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return [ox, oy];
}

function rectContained(inner, outer, eps = 1.0) {
  return (
    inner.x >= outer.x - eps &&
    inner.y >= outer.y - eps &&
    inner.x + inner.w <= outer.x + outer.w + eps &&
    inner.y + inner.h <= outer.y + outer.h + eps
  );
}

function segmentRidesNodeBorder(seg, node) {
  const dx = Math.abs(seg.x2 - seg.x1);
  const dy = Math.abs(seg.y2 - seg.y1);
  if (dx <= AXIS_TOLERANCE) {
    const x = (seg.x1 + seg.x2) / 2;
    const minY = Math.min(seg.y1, seg.y2);
    const maxY = Math.max(seg.y1, seg.y2);
    const overlapY = Math.min(maxY, node.y + node.h) - Math.max(minY, node.y);
    if (overlapY >= BORDER_MIN_RUN) {
      if (Math.abs(x - node.x) <= BORDER_TOLERANCE) return 'left';
      if (Math.abs(x - (node.x + node.w)) <= BORDER_TOLERANCE) return 'right';
    }
  } else if (dy <= AXIS_TOLERANCE) {
    const y = (seg.y1 + seg.y2) / 2;
    const minX = Math.min(seg.x1, seg.x2);
    const maxX = Math.max(seg.x1, seg.x2);
    const overlapX = Math.min(maxX, node.x + node.w) - Math.max(minX, node.x);
    if (overlapX >= BORDER_MIN_RUN) {
      if (Math.abs(y - node.y) <= BORDER_TOLERANCE) return 'top';
      if (Math.abs(y - (node.y + node.h)) <= BORDER_TOLERANCE) return 'bottom';
    }
  }
  return null;
}

function findAttachedPort(pt, node) {
  if (!pt) return null;
  const [px, py] = pt;
  const edges = [
    { edge: 'top', dist: Math.abs(py - node.y), along: px - node.x, len: node.w, inSpan: px >= node.x - PORT_TOLERANCE && px <= node.x + node.w + PORT_TOLERANCE },
    { edge: 'bottom', dist: Math.abs(py - (node.y + node.h)), along: px - node.x, len: node.w, inSpan: px >= node.x - PORT_TOLERANCE && px <= node.x + node.w + PORT_TOLERANCE },
    { edge: 'left', dist: Math.abs(px - node.x), along: py - node.y, len: node.h, inSpan: py >= node.y - PORT_TOLERANCE && py <= node.y + node.h + PORT_TOLERANCE },
    { edge: 'right', dist: Math.abs(px - (node.x + node.w)), along: py - node.y, len: node.h, inSpan: py >= node.y - PORT_TOLERANCE && py <= node.y + node.h + PORT_TOLERANCE },
  ];
  let best = null;
  for (const cand of edges) {
    if (!cand.inSpan || cand.dist > PORT_TOLERANCE) continue;
    if (!best || cand.dist < best.dist) best = cand;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Complete SVG & HTML Verifier
// ---------------------------------------------------------------------------

function verifyDiagramContent(source, filePath = 'diagram.html', opts = {}) {
  const src = String(source || '');
  const base = path.basename(String(filePath || 'diagram.html'));
  const isHtml = /\.(?:html|htm)$/i.test(base) || /^\s*(?:<!DOCTYPE\s+html\b|<html\b)/i.test(src);
  const surface = isHtml ? 'diagram-html' : 'diagram-svg';
  const errors = [];
  const warnings = [];
  const seenErr = new Set();
  const seenWarn = new Set();

  const addError = (code, line, message) => {
    const key = `${code}:${line}:${message}`;
    if (seenErr.has(key)) return;
    seenErr.add(key);
    errors.push({ code, line, message });
  };
  const addWarn = (code, line, message) => {
    const key = `${code}:${line}:${message}`;
    if (seenWarn.has(key)) return;
    seenWarn.add(key);
    warnings.push({ code, line, message });
  };

  // 1. Completeness & encoding
  const badCharIdx = src.indexOf('\ufffd');
  if (badCharIdx >= 0) {
    addError('mojibake', lineOf(src, badCharIdx), 'Replacement character U+FFFD detected; file may be truncated or mis-encoded.');
  }

  if (isHtml && !/<\/html\s*>/i.test(src)) {
    addError('truncated-html', src.split('\n').length, 'HTML document is missing closing </html>.');
  }

  // Strip comments and <script>/<style> bodies before counting paired tags
  const tagScanSrc = stripTagBlocks(
    stripHtmlComments(src, true),
    ['script', 'style'],
    { keepTags: true }
  );
  const tagCounts = countBalancedTags(tagScanSrc, PAIRED_CONTAINER_TAGS);

  for (const tag of PAIRED_CONTAINER_TAGS) {
    const { opens, closes } = tagCounts[tag] || { opens: 0, closes: 0 };
    if (opens !== closes) {
      addError('unbalanced-tag', 1, `Unbalanced <${tag}> tags (${opens} open vs ${closes} close).`);
    }
  }

  // 2. Single-file safety & XSS
  const eventMatch = /\s(on[a-z]+)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i.exec(tagScanSrc);
  if (eventMatch) {
    addError('unsafe-event-attr', lineOf(tagScanSrc, eventMatch.index), `Inline event attribute "${eventMatch[1]}" is forbidden in standalone diagrams.`);
  }

  const jsUriMatch = /\b(?:href|xlink:href|src|action|formaction)\s*=\s*(?:"\s*javascript:|'\s*javascript:)/i.exec(tagScanSrc);
  if (jsUriMatch) {
    addError('unsafe-uri', lineOf(tagScanSrc, jsUriMatch.index), 'javascript: URI is forbidden in standalone diagrams.');
  }

  const allowRemoteFonts = Boolean(opts && opts.allowRemoteFonts);
  const isAllowedFontUrl = (u) => allowRemoteFonts && /^https:\/\/fonts\.(?:googleapis|gstatic)\.com\//i.test(u);
  const remoteAttrRe = /\b(?:src|href|xlink:href)\s*=\s*(?:"((?:https?:)?\/\/[^"]+)"|'((?:https?:)?\/\/[^']+)')/gi;
  let rm;
  while ((rm = remoteAttrRe.exec(tagScanSrc)) !== null) {
    const url = rm[1] || rm[2] || '';
    if (!isAllowedFontUrl(url)) {
      addError('remote-asset', lineOf(tagScanSrc, rm.index), `Remote external URL "${url}" breaks offline/self-contained diagram guarantees.`);
    }
  }

  for (const sm of extractTagBlocks(src, 'style')) {
    const css = sm.body;
    const cssLineBase = lineOf(src, sm.startIndex);
    const importRe = /@import\b[^;\n@]*((?:https?:)?\/\/[^\s;)'"]+)/gi;
    let im;
    while ((im = importRe.exec(css)) !== null) {
      if (!isAllowedFontUrl(im[1])) {
        addError('remote-asset', cssLineBase + lineOf(css, im.index) - 1, `Remote CSS @import "${im[1]}" is forbidden.`);
      }
    }
    const cssUrlRe = /url\([ \t]*['"]?((?:https?:)?\/\/[^'")\s]+)['"]?[ \t]*\)/gi;
    let um;
    while ((um = cssUrlRe.exec(css)) !== null) {
      if (!isAllowedFontUrl(um[1])) {
        addError('remote-asset', cssLineBase + lineOf(css, um.index) - 1, `Remote CSS url("${um[1]}") is forbidden.`);
      }
    }
    if (/box-shadow\s*:\s*(?!none\b)[^;}\n]+/i.test(css) || /drop-shadow\s*\(/i.test(css)) {
      addWarn('shadow-slop', cssLineBase, 'Drop shadows detected in diagram CSS; prefer 1px hairline borders without shadows.');
    }
  }
  if (/<feDropShadow\b/i.test(tagScanSrc)) {
    addWarn('shadow-slop', lineOf(tagScanSrc, tagScanSrc.search(/<feDropShadow\b/i)), '<feDropShadow> detected; prefer clean 1px hairline borders.');
  }

  if (/<script\b/i.test(src) && /<\/script\s*>/i.test(src)) {
    const compileFn = (opts && typeof opts.verifyHtmlInlineScripts === 'function')
      ? opts.verifyHtmlInlineScripts
      : require('./glass').verifyHtmlInlineScripts;
    const sc = compileFn(src, base);
    if (!sc.valid && Array.isArray(sc.errors)) {
      for (const e of sc.errors) {
        addError('broken-inline-script', e.line || 1, `Inline <script> #${e.scriptIndex} failed vm.Script: ${e.message}`);
      }
    }
  }

  // 3 & 4 & 5 & 6 & 7: Parse top-level <svg> diagrams
  let svgCount = 0;
  let totalNodes = 0;
  let totalConnectors = 0;

  for (const svgMatch of extractTagBlocks(src, 'svg')) {
    svgCount++;
    const svgAttrs = parseAttributes(svgMatch.attrs);
    const svgLine = lineOf(src, svgMatch.startIndex);
    const svgInner = svgMatch.body;
    const svgInnerLineOffset = svgLine + (src.slice(svgMatch.startIndex, svgMatch.openTagEnd).match(/\n/g) || []).length - 1;

    // Accessible SVG contract
    const vbParts = String(svgAttrs.viewbox || '').trim().split(/\s+/);
    const vbNumRe = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/;
    const vbValid = vbParts.length === 4 && vbParts.every((p) => vbNumRe.test(p));
    let vb = null;
    if (!vbValid) {
      addError('missing-viewbox', svgLine, `SVG #${svgCount} is missing a valid numeric viewBox="x y w h".`);
    } else {
      const [vx, vy, vw, vh] = vbParts.map(Number);
      if (!(vw > 0 && vh > 0)) {
        addError('missing-viewbox', svgLine, `SVG #${svgCount} viewBox width/height must be > 0.`);
      } else {
        vb = { x: vx, y: vy, w: vw, h: vh };
      }
    }

    if (String(svgAttrs.role || '').trim().toLowerCase() !== 'img') {
      addError('missing-role-img', svgLine, `SVG #${svgCount} must set role="img" for screen-reader semantics.`);
    }

    const titleBlocks = extractTagBlocks(svgInner, 'title');
    if (titleBlocks.length === 0 || !titleBlocks[0].body.replace(/<[^<>]+>/g, '').trim()) {
      addError('missing-svg-title', svgLine, `SVG #${svgCount} must include a non-empty <title>.`);
    }

    const descBlocks = extractTagBlocks(svgInner, 'desc');
    const hasDesc = Boolean(descBlocks.length > 0 && descBlocks[0].body.replace(/<[^<>]+>/g, '').trim());
    const hasAriaLabel = Boolean((svgAttrs['aria-label'] || '').trim() || (svgAttrs['aria-labelledby'] || '').trim());
    if (!hasDesc && !hasAriaLabel) {
      addError('missing-svg-desc', svgLine, `SVG #${svgCount} must include a non-empty <desc> (or aria-label / aria-labelledby).`);
    }

    // Walk SVG tokens in document order for geometry checks
    const frameStack = [{ tag: 'svg', tx: 0, ty: 0, unpainted: false }];
    const rects = [];
    const connectors = [];
    const textEntries = [];
    const pointsToCheck = [];
    let order = 0;

    for (const tm of scanSvgTokens(svgInner)) {
      const isClose = tm.isClose;
      const tag = tm.tag;
      const rawAttrs = tm.rawAttrs;
      const selfClosing = tm.selfClosing;
      const relLine = svgInnerLineOffset + lineOf(svgInner, tm.index) - 1;

      if (isClose) {
        for (let i = frameStack.length - 1; i > 0; i--) {
          if (frameStack[i].tag === tag) {
            frameStack.length = i;
            break;
          }
        }
        continue;
      }

      const top = frameStack[frameStack.length - 1];
      const attrs = parseAttributes(rawAttrs);
      const [etx, ety] = parseTranslate(attrs.transform || '');
      const tx = top.tx + etx;
      const ty = top.ty + ety;
      const unpainted = top.unpainted || UNPAINTED_TAGS.has(tag);

      if (!selfClosing) {
        frameStack.push({ tag, tx, ty, unpainted });
      }
      if (unpainted) continue;

      if (tag === 'rect') {
        const x = numAttr(attrs, 'x', 0);
        const y = numAttr(attrs, 'y', 0);
        const w = numAttr(attrs, 'width', 0);
        const h = numAttr(attrs, 'height', 0);
        const rx = numAttr(attrs, 'rx', 0);
        if (w > 0 && h > 0) {
          const rect = { x: x + tx, y: y + ty, w, h, rx, line: relLine, order: order++, attrs };
          rects.push(rect);
          pointsToCheck.push({ x: rect.x, y: rect.y, line: relLine, label: '<rect>' });
          pointsToCheck.push({ x: rect.x + rect.w, y: rect.y + rect.h, line: relLine, label: '<rect>' });
          if (w >= 60 && h >= 40 && rx > 12) {
            addWarn('excessive-radius', relLine, `Node <rect> uses rx=${rx} (> 12px); keep corner radii <= 10px for editorial crispness.`);
          }
        }
      } else if (tag === 'circle') {
        const cx = numAttr(attrs, 'cx', 0) + tx;
        const cy = numAttr(attrs, 'cy', 0) + ty;
        const r = numAttr(attrs, 'r', 0);
        if (r > 0) {
          pointsToCheck.push({ x: cx - r, y: cy - r, line: relLine, label: '<circle>' });
          pointsToCheck.push({ x: cx + r, y: cy + r, line: relLine, label: '<circle>' });
        }
      } else if (tag === 'ellipse') {
        const cx = numAttr(attrs, 'cx', 0) + tx;
        const cy = numAttr(attrs, 'cy', 0) + ty;
        const rx = numAttr(attrs, 'rx', 0);
        const ry = numAttr(attrs, 'ry', 0);
        if (rx > 0 && ry > 0) {
          pointsToCheck.push({ x: cx - rx, y: cy - ry, line: relLine, label: '<ellipse>' });
          pointsToCheck.push({ x: cx + rx, y: cy + ry, line: relLine, label: '<ellipse>' });
        }
      } else if (tag === 'line') {
        const x1 = numAttr(attrs, 'x1', 0) + tx;
        const y1 = numAttr(attrs, 'y1', 0) + ty;
        const x2 = numAttr(attrs, 'x2', 0) + tx;
        const y2 = numAttr(attrs, 'y2', 0) + ty;
        const stroke = getAttrOrStyle(attrs, 'stroke').toLowerCase();
        pointsToCheck.push({ x: x1, y: y1, line: relLine, label: '<line>' });
        pointsToCheck.push({ x: x2, y: y2, line: relLine, label: '<line>' });
        if (stroke !== 'none') {
          connectors.push({
            segments: [{ x1, y1, x2, y2 }],
            start: [x1, y1],
            end: [x2, y2],
            line: relLine,
          });
        }
      } else if (tag === 'path' && attrs.d) {
        const parsed = pathToSegments(attrs.d, tx, ty);
        for (const s of parsed.segments) {
          pointsToCheck.push({ x: s.x1, y: s.y1, line: relLine, label: '<path>' });
          pointsToCheck.push({ x: s.x2, y: s.y2, line: relLine, label: '<path>' });
        }
        const stroke = getAttrOrStyle(attrs, 'stroke').toLowerCase();
        const fill = getAttrOrStyle(attrs, 'fill').toLowerCase();
        const isStroked = stroke !== 'none' && (stroke !== '' || fill === '' || fill === 'none');
        if (isStroked && parsed.segments.length > 0) {
          connectors.push({
            segments: parsed.segments,
            start: parsed.start,
            end: parsed.end,
            line: relLine,
          });
        }
      } else if (tag === 'text' && !selfClosing) {
        const closeTextIdx = svgInner.indexOf('</text>', tm.openTagEnd);
        const bodyRaw = closeTextIdx >= 0 ? svgInner.slice(tm.openTagEnd, closeTextIdx) : '';
        const x = numAttr(attrs, 'x', null);
        const y = numAttr(attrs, 'y', null);
        const fontSize = numAttr({ 'font-size': getAttrOrStyle(attrs, 'font-size') }, 'font-size', 12) || 12;
        const fontFamily = getAttrOrStyle(attrs, 'font-family');
        const anchor = (getAttrOrStyle(attrs, 'text-anchor') || 'start').toLowerCase();
        const writingMode = getAttrOrStyle(attrs, 'writing-mode').toLowerCase();
        if (writingMode && /(?:vertical|tb)/i.test(writingMode)) {
          addError('vertical-text-banned', relLine, `Vertical writing-mode "${writingMode}" on <text> is unreadable and forbidden.`);
        }
        // Split multiline <tspan> segments that declare their own x/y/dy offsets.
        const lines = [];
        const tspanSplit = bodyRaw.split(/<tspan\b([^<>]*)>/gi);
        if (tspanSplit.length === 1) {
          lines.push({
            x,
            y,
            fontSize,
            fontFamily,
            anchor,
            text: decodeXmlEntities(bodyRaw.replace(/<[^<>]+>/g, '')).trim(),
          });
        } else {
          let curLineText = decodeXmlEntities(tspanSplit[0].replace(/<[^<>]+>/g, ''));
          let curX = x;
          let curY = y;
          let curSize = fontSize;
          let curFamily = fontFamily;
          let curAnchor = anchor;
          for (let k = 1; k < tspanSplit.length; k += 2) {
            const spAttrs = parseAttributes(tspanSplit[k] || '');
            const spContent = decodeXmlEntities((tspanSplit[k + 1] || '').replace(/<\/tspan\s*>/gi, '').replace(/<[^<>]+>/g, ''));
            const hasLineJump = spAttrs.x !== undefined || spAttrs.y !== undefined || spAttrs.dy !== undefined;
            if (hasLineJump) {
              if (curLineText.trim()) {
                lines.push({ x: curX, y: curY, fontSize: curSize, fontFamily: curFamily, anchor: curAnchor, text: curLineText.trim() });
              }
              curX = numAttr(spAttrs, 'x', x);
              const dy = numAttr(spAttrs, 'dy', 0);
              curY = numAttr(spAttrs, 'y', curY !== null ? curY + dy : null);
              curSize = numAttr({ 'font-size': getAttrOrStyle(spAttrs, 'font-size') }, 'font-size', fontSize) || fontSize;
              curFamily = getAttrOrStyle(spAttrs, 'font-family') || fontFamily;
              curAnchor = (getAttrOrStyle(spAttrs, 'text-anchor') || anchor).toLowerCase();
              curLineText = spContent;
            } else {
              curLineText += spContent;
            }
          }
          if (curLineText.trim()) {
            lines.push({ x: curX, y: curY, fontSize: curSize, fontFamily: curFamily, anchor: curAnchor, text: curLineText.trim() });
          }
        }
        for (const item of lines) {
          if (item.text && item.x !== null && item.y !== null) {
            textEntries.push({ ...item, line: relLine, order: order++ });
          }
        }
      }
    }

    // Separate node rects (>= 60x40), excluding large outer zone wrappers (> 340w and > 200h)
    // Wait: ADR-0005 distinguishes zones (large background containers) from nodes. Any rect >= 60x40
    // is treated as a node unless it's clearly a backdrop/zone >= 300x200 that contains child rects.
    const rawNodes = rects.filter((r) => r.w >= 60 && r.h >= 40);
    const nodeRects = rawNodes.filter((cand) => {
      if (cand.w >= 280 && cand.h >= 180) {
        const hasChildNode = rawNodes.some(
          (other) => other !== cand && other.order > cand.order && rectContained(other, cand, 0)
        );
        if (hasChildNode) return false; // Zone container painted before children
      }
      return true;
    });
    const labelMaskRects = rects.filter((r) => r.w >= 20 && r.w <= 200 && r.h >= 8 && r.h <= 16);

    totalNodes += nodeRects.length;
    totalConnectors += connectors.length;

    // 4. ADR-0005: Label mask must not overlap any node painted later in document order
    for (const mask of labelMaskRects) {
      for (const node of nodeRects) {
        if (node.order <= mask.order) continue;
        const [ox, oy] = rectOverlap(mask, node);
        if (ox > 0.5 && oy > 0.5 && !rectContained(mask, node, 1.0)) {
          addError(
            'label-mask-clipped',
            mask.line,
            `Label mask (${Math.round(mask.w)}x${Math.round(mask.h)} at line ${mask.line}) overlaps later-painted node at line ${node.line}; move label to open canvas.`
          );
        }
      }
    }

    // 5. Connector geometry: border-riding, corner clearance, shared-edge spacing
    const edgePorts = new Map();
    for (const conn of connectors) {
      const startInNode = nodeRects.find((n) => rectContained({ x: conn.start[0], y: conn.start[1], w: 0, h: 0 }, n, -1));
      const endInNode = nodeRects.find((n) => rectContained({ x: conn.end[0], y: conn.end[1], w: 0, h: 0 }, n, -1));
      const internalSingleNode = startInNode && endInNode && startInNode === endInNode;

      if (!internalSingleNode) {
        for (const seg of conn.segments) {
          for (const node of nodeRects) {
            const riddenEdge = segmentRidesNodeBorder(seg, node);
            if (riddenEdge) {
              addError(
                'connector-border-ride',
                conn.line,
                `Connector at line ${conn.line} rides along ${riddenEdge} border of node at line ${node.line}; route at least 12px clear.`
              );
              break;
            }
          }
        }
      }

      for (const endpoint of [conn.start, conn.end]) {
        if (!endpoint) continue;
        for (let ni = 0; ni < nodeRects.length; ni++) {
          const node = nodeRects[ni];
          const port = findAttachedPort(endpoint, node);
          if (!port) continue;
          if (port.len >= 24 && (port.along < CORNER_CLEARANCE - 0.1 || port.len - port.along < CORNER_CLEARANCE - 0.1)) {
            addError(
              'port-corner-crowding',
              conn.line,
              `Connector port at line ${conn.line} is < ${CORNER_CLEARANCE}px from a corner of node at line ${node.line} (${port.edge} edge).`
            );
          }
          const key = `${ni}:${port.edge}`;
          if (!edgePorts.has(key)) edgePorts.set(key, { len: port.len, nodeLine: node.line, edge: port.edge, ports: [] });
          edgePorts.get(key).ports.push({ pos: port.along, line: conn.line });
          break;
        }
      }
    }

    for (const entry of edgePorts.values()) {
      if (entry.ports.length < 2) continue;
      const sorted = [...entry.ports].sort((a, b) => a.pos - b.pos);
      const minGap = entry.len < SMALL_EDGE ? SMALL_PORT_MIN : SHARED_PORT_MIN;
      for (let i = 1; i < sorted.length; i++) {
        const gap = sorted[i].pos - sorted[i - 1].pos;
        if (gap < minGap - 0.1) {
          addError(
            'port-spacing-collision',
            sorted[i].line,
            `Two connectors on ${entry.edge} edge of node (line ${entry.nodeLine}) are ${gap.toFixed(1)}px apart (minimum ${minGap}px).`
          );
        }
      }
    }

    // 6. ViewBox containment
    if (vb) {
      for (const pt of pointsToCheck) {
        if (
          pt.x < vb.x - VIEWBOX_TOLERANCE ||
          pt.y < vb.y - VIEWBOX_TOLERANCE ||
          pt.x > vb.x + vb.w + VIEWBOX_TOLERANCE ||
          pt.y > vb.y + vb.h + VIEWBOX_TOLERANCE
        ) {
          addError(
            'viewbox-overflow',
            pt.line,
            `${pt.label} at (${pt.x.toFixed(1)}, ${pt.y.toFixed(1)}) extends outside viewBox (${vb.x} ${vb.y} ${vb.w} ${vb.h}).`
          );
        }
      }
    }

    // 7. Calibrated text-fit width budget inside enclosing node boxes
    for (const t of textEntries) {
      const candidates = nodeRects.filter(
        (box) =>
          box.order < t.order &&
          t.y >= box.y &&
          t.y <= box.y + box.h + 2 &&
          t.x >= box.x - 1 &&
          t.x <= box.x + box.w + 1
      );
      if (candidates.length === 0) continue;
      // Pick innermost enclosing node box
      candidates.sort((a, b) => a.w * a.h - b.w * b.h);
      const box = candidates[0];
      const estW = measureTextWidth(t.text, t.fontSize, t.fontFamily);
      let left = t.x;
      let right = t.x + estW;
      if (t.anchor === 'middle') {
        left = t.x - estW / 2;
        right = t.x + estW / 2;
      } else if (t.anchor === 'end') {
        left = t.x - estW;
        right = t.x;
      }
      const tol = TEXT_FIT_TOLERANCE_EM * t.fontSize;
      if (left < box.x - tol || right > box.x + box.w + tol) {
        addError(
          'text-box-overflow',
          t.line,
          `Text "${t.text.slice(0, 32)}" (~${Math.round(estW)}px at ${t.fontSize}px) overflows enclosing ${Math.round(box.w)}px box (line ${box.line}).`
        );
      }
    }
  }

  if (svgCount === 0) {
    addError('missing-svg', 1, 'No <svg> diagram element found.');
  }

  // 8. Complexity budget warning unless explicitly overridden
  const hasOverride = /data-budget-override\s*=/i.test(src);
  if (!hasOverride && (totalNodes > 9 || totalConnectors > 12)) {
    addWarn(
      'complexity-budget',
      1,
      `Diagram has ${totalNodes} nodes and ${totalConnectors} connectors (target budget <= 9 nodes, <= 12 connectors); consider splitting into overview + detail.`
    );
  }

  // 9. Optional active Brand Kit verification
  if (opts && opts.brandProfile) {
    const brandRes = checkTextContentAgainstBrand(src, opts.brandProfile, opts.brandMode || 'strict', base);
    for (const err of brandRes.errors || []) {
      addError(err.kind || 'brand-drift', 1, err.message);
    }
    for (const warn of brandRes.warnings || []) {
      addWarn(warn.kind || 'brand-drift', 1, warn.message);
    }
  }

  return {
    valid: errors.length === 0,
    file: base,
    surface,
    svgCount,
    errors,
    warnings,
    stats: {
      nodes: totalNodes,
      connectors: totalConnectors,
    },
  };
}

function verifyDiagramFile(targetPath, cwd = process.cwd(), opts = {}) {
  const rawTarget = String(targetPath || '').trim();
  if (!rawTarget) {
    return {
      valid: false,
      file: '',
      surface: 'diagram-verify',
      svgCount: 0,
      errors: [{ code: 'missing-path', line: 1, message: 'Provide a path to an .html or .svg diagram file.' }],
      warnings: [],
      stats: { nodes: 0, connectors: 0 },
    };
  }
  const resolved = path.resolve(cwd, rawTarget);
  let st;
  try {
    st = assertNotSymlinkIfExists(resolved, 'diagram file');
  } catch (err) {
    return {
      valid: false,
      file: path.basename(resolved),
      surface: 'diagram-verify',
      svgCount: 0,
      errors: [{ code: 'symlink-rejected', line: 1, message: err && err.message ? err.message : 'Symlink rejected' }],
      warnings: [],
      stats: { nodes: 0, connectors: 0 },
    };
  }
  if (!st || !st.isFile()) {
    return {
      valid: false,
      file: rawTarget,
      surface: 'diagram-verify',
      svgCount: 0,
      errors: [{ code: 'not-found', line: 1, message: `Diagram file not found: ${rawTarget}` }],
      warnings: [],
      stats: { nodes: 0, connectors: 0 },
    };
  }
  if (st.size > MAX_DIAGRAM_FILE_BYTES) {
    return {
      valid: false,
      file: path.basename(resolved),
      surface: 'diagram-verify',
      svgCount: 0,
      errors: [{ code: 'file-too-large', line: 1, message: `Diagram file exceeds ${MAX_DIAGRAM_FILE_BYTES} bytes.` }],
      warnings: [],
      stats: { nodes: 0, connectors: 0 },
    };
  }
  const content = readRegularFileBounded(resolved, MAX_DIAGRAM_FILE_BYTES, 'diagram file');
  return verifyDiagramContent(content, resolved, opts);
}

// ---------------------------------------------------------------------------
// Legacy Diagram Importers (Mermaid, Draw.io, Excalidraw, PlantUML)
// ---------------------------------------------------------------------------

function stripHtmlTags(s) {
  return decodeXmlEntities(String(s || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^<>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractMermaid(source) {
  let body = String(source || '').trim();
  const fence = /```mermaid\s*([\s\S]*?)```/i.exec(body);
  if (fence) body = fence[1].trim();
  const lines = body.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('%%'));
  const nodesMap = new Map();
  const edges = [];
  const zones = [];
  const zoneStack = [];
  let diagramKind = 'flowchart';

  const upsertNode = (rawId, rawLabel) => {
    const id = String(rawId || '').trim();
    if (!id) return null;
    const label = rawLabel ? stripHtmlTags(rawLabel) : id;
    if (!nodesMap.has(id)) {
      nodesMap.set(id, { id, label, zone: zoneStack[zoneStack.length - 1] || null });
    } else if (rawLabel && nodesMap.get(id).label === id) {
      nodesMap.get(id).label = label;
    }
    return id;
  };

  const parseEndpoint = (tok) => {
    const s = String(tok || '').trim();
    const m = /^([A-Za-z0-9_.:-]+)\s*(?:\[\[([^\]]+)\]|\[([^\]]+)\]|\(\(([^)]+)\)\)|\(([^)]+)\)|\{([^}]+)\}|>"([^"]+)")?$/.exec(s);
    if (!m) return { id: s.replace(/[^A-Za-z0-9_.:-]/g, ''), label: '' };
    return {
      id: m[1],
      label: m[2] || m[3] || m[4] || m[5] || m[6] || m[7] || '',
    };
  };

  for (const line of lines) {
    if (/^sequenceDiagram\b/i.test(line)) { diagramKind = 'sequence'; continue; }
    if (/^stateDiagram(?:-v2)?\b/i.test(line)) { diagramKind = 'state'; continue; }
    if (/^(?:flowchart|graph)\b/i.test(line)) { diagramKind = 'flowchart'; continue; }

    const subMatch = /^subgraph\s+(?:([A-Za-z0-9_.:-]+)\s*\[([^\]]+)\]|(.+))$/i.exec(line);
    if (subMatch) {
      const zName = (subMatch[2] || subMatch[3] || subMatch[1] || '').trim().replace(/^["']|["']$/g, '');
      zones.push(zName);
      zoneStack.push(zName);
      continue;
    }
    if (/^end$/i.test(line)) {
      zoneStack.pop();
      continue;
    }

    if (diagramKind === 'sequence') {
      const pMatch = /^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i.exec(line);
      if (pMatch) {
        upsertNode(pMatch[1], pMatch[2] || pMatch[1]);
        continue;
      }
      const msgMatch = /^([A-Za-z0-9_.-]+)\s*(--?>>?|--?>|->)\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
      if (msgMatch) {
        upsertNode(msgMatch[1], '');
        upsertNode(msgMatch[3], '');
        edges.push({ from: msgMatch[1], to: msgMatch[3], label: msgMatch[4].trim(), style: msgMatch[2].startsWith('--') ? 'dashed' : 'solid' });
        continue;
      }
    }

    if (diagramKind === 'state') {
      const stMatch = /^(\[\*\]|[A-Za-z0-9_.-]+)\s*(-->)\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.+))?$/.exec(line);
      if (stMatch) {
        const f = stMatch[1] === '[*]' ? '_start_' : stMatch[1];
        const t = stMatch[3] === '[*]' ? '_end_' : stMatch[3];
        upsertNode(f, stMatch[1] === '[*]' ? 'Start' : f);
        upsertNode(t, stMatch[3] === '[*]' ? 'End' : t);
        edges.push({ from: f, to: t, label: (stMatch[4] || '').trim(), style: 'solid' });
        continue;
      }
    }

    // Flowchart edge forms: A --> B, A -->|lbl| B, A -- lbl --> B, A -.-> B, A ==> B
    if (line.length <= 8192) {
      const dashIdx = line.search(/\s--\s/);
      let matchedTextEdge = false;
      if (dashIdx > 0) {
        const afterDash = line.slice(dashIdx + 4);
        const arrowMatch = /\s(-->|-.->)\s/.exec(afterDash);
        if (arrowMatch && arrowMatch.index > 0) {
          const lbl = afterDash.slice(0, arrowMatch.index).trim();
          const rightRaw = afterDash.slice(arrowMatch.index + arrowMatch[0].length).trim();
          const leftRaw = line.slice(0, dashIdx).trim();
          if (leftRaw && rightRaw && lbl && !lbl.startsWith('>') && !lbl.startsWith('-') && !lbl.includes('>')) {
            const left = parseEndpoint(leftRaw);
            const right = parseEndpoint(rightRaw);
            upsertNode(left.id, left.label);
            upsertNode(right.id, right.label);
            edges.push({
              from: left.id,
              to: right.id,
              label: lbl,
              style: arrowMatch[1].includes('.') ? 'dashed' : 'solid',
            });
            matchedTextEdge = true;
          }
        }
      }
      if (matchedTextEdge) continue;

      const arrowRe = /\s(-->|-.->|==>|---|-\.-)(?:\s*\|([^|\n]{1,256})\||\s+)/;
      const am = arrowRe.exec(line);
      if (am && am.index > 0) {
        const leftRaw = line.slice(0, am.index).trim();
        const rightRaw = line.slice(am.index + am[0].length).trim();
        if (leftRaw && rightRaw) {
          const left = parseEndpoint(leftRaw);
          const right = parseEndpoint(rightRaw);
          upsertNode(left.id, left.label);
          upsertNode(right.id, right.label);
          edges.push({
            from: left.id,
            to: right.id,
            label: (am[2] || '').trim(),
            style: am[1].includes('.') ? 'dashed' : 'solid',
          });
          continue;
        }
      }
    }

    const solo = parseEndpoint(line);
    if (solo.id && solo.label) {
      upsertNode(solo.id, solo.label);
    }
  }

  return {
    format: 'mermaid',
    suggestedType: diagramKind,
    title: '',
    zones,
    nodes: [...nodesMap.values()],
    edges,
  };
}

function extractDrawio(source) {
  const src = String(source || '');
  const nodes = [];
  const edges = [];
  const zones = [];
  for (const rawAttrs of scanStartTagAttrs(src, 'mxCell')) {
    const a = parseAttributes(rawAttrs);
    const id = a.id || '';
    if (!id || id === '0' || id === '1') continue;
    const style = a.style || '';
    const label = stripHtmlTags(a.value || '');
    if (a.edge === '1' || (a.source && a.target)) {
      edges.push({
        from: a.source || '',
        to: a.target || '',
        label,
        style: /dashed=1/i.test(style) ? 'dashed' : 'solid',
      });
    } else if (a.vertex === '1') {
      if (/swimlane/i.test(style) && label) zones.push(label);
      nodes.push({ id, label: label || id, zone: a.parent && a.parent !== '1' ? a.parent : null });
    }
  }
  return {
    format: 'drawio',
    suggestedType: zones.length > 0 ? 'swimlane' : 'architecture',
    title: '',
    zones,
    nodes,
    edges,
  };
}

function extractExcalidraw(source) {
  const data = JSON.parse(String(source || '{}'));
  const elements = Array.isArray(data.elements) ? data.elements.filter((e) => e && !e.isDeleted) : [];
  const boundText = new Map();
  for (const el of elements) {
    if (el.type === 'text' && el.containerId) {
      boundText.set(el.containerId, String(el.text || '').trim());
    }
  }
  const nodes = [];
  const edges = [];
  for (const el of elements) {
    if (el.type === 'rectangle' || el.type === 'ellipse' || el.type === 'diamond') {
      nodes.push({
        id: String(el.id),
        label: boundText.get(el.id) || String(el.id),
        zone: null,
      });
    } else if (el.type === 'arrow' || el.type === 'line') {
      const from = el.startBinding && el.startBinding.elementId ? String(el.startBinding.elementId) : '';
      const to = el.endBinding && el.endBinding.elementId ? String(el.endBinding.elementId) : '';
      if (from || to) {
        edges.push({
          from,
          to,
          label: boundText.get(el.id) || '',
          style: el.strokeStyle === 'dashed' || el.strokeStyle === 'dotted' ? 'dashed' : 'solid',
        });
      }
    }
  }
  return {
    format: 'excalidraw',
    suggestedType: 'architecture',
    title: '',
    zones: [],
    nodes,
    edges,
  };
}

function extractPlantUml(source) {
  const lines = String(source || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("'"));
  const nodesMap = new Map();
  const edges = [];
  const zones = [];
  let title = '';
  let suggestedType = 'architecture';

  const upsert = (id, label) => {
    if (!id) return;
    const clean = id.replace(/^["']|["']$/g, '');
    if (!nodesMap.has(clean)) nodesMap.set(clean, { id: clean, label: label || clean, zone: null });
    else if (label && nodesMap.get(clean).label === clean) nodesMap.get(clean).label = label;
  };

  for (const line of lines) {
    if (/^@startuml|^@enduml/i.test(line)) continue;
    const tMatch = /^title\s+(.+)$/i.exec(line);
    if (tMatch) { title = tMatch[1].trim(); continue; }
    const pkgMatch = /^(?:package|rectangle|frame|cloud|node)\s+"?([^"{]+)"?\s*\{$/i.exec(line);
    if (pkgMatch) { zones.push(pkgMatch[1].trim()); continue; }

    const decl = /^(participant|actor|component|node|database|queue|boundary|control|entity|class)\s+(?:"([^"]+)"\s+as\s+([A-Za-z0-9_.-]+)|([A-Za-z0-9_.-]+)(?:\s+as\s+"([^"]+)")?)/i.exec(line);
    if (decl) {
      if (decl[1].toLowerCase() === 'participant') suggestedType = 'sequence';
      if (decl[1].toLowerCase() === 'class') suggestedType = 'er-schema';
      const id = decl[3] || decl[4];
      const lbl = decl[2] || decl[5] || id;
      upsert(id, lbl);
      continue;
    }

    const arr = /^([A-Za-z0-9_.-]+|"[^"]+")\s*(\.\.?>|--?>|->|<--|<\.\.|-->)\s*([A-Za-z0-9_.-]+|"[^"]+")(?:\s*:\s*(.+))?$/.exec(line);
    if (arr) {
      const from = arr[1].replace(/^["']|["']$/g, '');
      const to = arr[3].replace(/^["']|["']$/g, '');
      upsert(from, '');
      upsert(to, '');
      edges.push({
        from,
        to,
        label: (arr[4] || '').trim(),
        style: arr[2].includes('.') ? 'dashed' : 'solid',
      });
    }
  }

  return {
    format: 'plantuml',
    suggestedType,
    title,
    zones,
    nodes: [...nodesMap.values()],
    edges,
  };
}

function extractLegacyDiagram(source, formatHint = '') {
  const src = String(source || '');
  let fmt = String(formatHint || '').trim().toLowerCase().replace(/^\./, '');
  if (!fmt) {
    if (/<mxGraphModel\b|<mxfile\b|<mxCell\b/i.test(src)) fmt = 'drawio';
    else if (/^\s*\{[\s\S]*"elements"\s*:\s*\[/i.test(src)) fmt = 'excalidraw';
    else if (/@startuml\b/i.test(src)) fmt = 'plantuml';
    else if (/^(?:```mermaid|flowchart\b|graph\b|sequenceDiagram\b|stateDiagram\b)/im.test(src)) fmt = 'mermaid';
  }

  let parsed;
  if (fmt === 'drawio' || fmt === 'xml') parsed = extractDrawio(src);
  else if (fmt === 'excalidraw' || fmt === 'json') parsed = extractExcalidraw(src);
  else if (fmt === 'plantuml' || fmt === 'puml' || fmt === 'pu') parsed = extractPlantUml(src);
  else if (fmt === 'mermaid' || fmt === 'mmd') parsed = extractMermaid(src);
  else throw new Error('Could not detect legacy diagram format (supported: mermaid, drawio, excalidraw, plantuml).');

  const overBudget = parsed.nodes.length > 9 || parsed.edges.length > 12;
  const warnings = overBudget
    ? [`Extracted ${parsed.nodes.length} nodes and ${parsed.edges.length} edges — exceeds 9-node / 12-edge budget; split into overview + detail.`]
    : [];

  return {
    valid: true,
    ...parsed,
    overBudget,
    warnings,
  };
}

function extractLegacyDiagramFile(targetPath, cwd = process.cwd()) {
  const rawTarget = String(targetPath || '').trim();
  if (!rawTarget) {
    return { valid: false, error: 'Provide a path to a .mmd, .mermaid, .drawio, .excalidraw, or .puml file.' };
  }
  const resolved = path.resolve(cwd, rawTarget);
  let st;
  try {
    st = assertNotSymlinkIfExists(resolved, 'source diagram file');
  } catch (err) {
    return { valid: false, error: err && err.message ? err.message : 'Symlink rejected' };
  }
  if (!st || !st.isFile()) {
    return { valid: false, error: `Source diagram file not found: ${rawTarget}` };
  }
  if (st.size > MAX_DIAGRAM_FILE_BYTES) {
    return { valid: false, error: `Source diagram file exceeds ${MAX_DIAGRAM_FILE_BYTES} bytes.` };
  }
  const ext = path.extname(resolved).toLowerCase().replace(/^\./, '');
  const content = readRegularFileBounded(resolved, MAX_DIAGRAM_FILE_BYTES, 'source diagram file');
  try {
    return { ...extractLegacyDiagram(content, ext), file: path.basename(resolved) };
  } catch (err) {
    return { valid: false, file: path.basename(resolved), error: err && err.message ? err.message : String(err) };
  }
}

function formatDiagramTypesSummary(cwd = process.cwd(), env = process.env) {
  let tokenLine = 'Palette/Type Tokens: Synthesize fresh domain-grounded tokens (no preset themes)';
  try {
    const cfg = readProjectConfig(cwd, env);
    if (cfg && cfg.brand) {
      tokenLine = `Palette/Type Tokens: ${formatBrandContext(cfg.brand, cfg.brandMode || 'strict', env) || `Active Brand [${cfg.brand}]`}`;
    } else {
      const taste = formatTasteContext(env);
      if (taste) tokenLine = `Palette/Type Tokens: Unbound · ${taste}`;
    }
  } catch { /* best-effort */ }

  const rows = DIAGRAM_TYPES.map(
    (t) => `  - ${t.id.padEnd(20)} | max ${String(t.maxNodes).padStart(2)} nodes / ${String(t.maxEdges).padStart(2)} edges | ${t.trigger}`
  );
  return [
    'HIPSTER DIAGRAM — Core Editorial Grammars & Complexity Budgets',
    '─'.repeat(76),
    `  ${tokenLine}`,
    '  Paint Order : background -> zones -> arrows -> arrow-label masks -> nodes',
    '  Geometry    : >= 6-10px arrow-label gap, >= 8px port corner clearance, >= 12px port spacing',
    '  Width Budget: 0.60em sans / 0.62em mono / 1.0em CJK (0.3em tolerance)',
    '─'.repeat(76),
    ...rows,
    '─'.repeat(76),
    '  Commands: /hipster-diagram <prompt> | /hipster-diagram verify <file.html|svg> | /hipster-diagram import <file.mmd|drawio|excalidraw|puml>',
  ].join('\n');
}

module.exports = {
  DIAGRAM_TYPES,
  MAX_DIAGRAM_FILE_BYTES,
  verifyDiagramContent,
  verifyDiagramFile,
  extractLegacyDiagram,
  extractLegacyDiagramFile,
  formatDiagramTypesSummary,
};

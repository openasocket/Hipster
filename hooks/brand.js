'use strict';
// Local Brand System engine for Hipster (Slick Sammy):
//   - Privacy-first local Brand Kit store (~/.config/hipster/brands/<slug>.json, 0o600, never in git)
//   - Zero-dependency extractors for local folders (OOXML .pptx/.potx/.docx/.dotx, CSS, JSON tokens, logos),
//     local PDFs (FlateDecode stream + /BaseFont + RGB/CMYK/hex scanner), and public website URLs (SSRF-pinned fetch)
//   - Deterministic brand-adherence, placeholder AI-slop, and slide-density/overflow verifier across
//     PPTX, DOCX, PDF, HTML, CSS, and SVG deliverables (strict | flexible | off)

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');
const { configBase, sanitizeText, atomicWriteJson } = require('./lib');
const { extractTagBlocks, stripTagBlocks } = require('../lib/safe-scan');

const BRAND_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ALLOWED_BRAND_MODES = new Set(['strict', 'flexible', 'off']);
const HEX6_RE = /^#[0-9A-F]{6}$/;
const SAFE_FONT_RE = /^[A-Za-z0-9 ._+-]{1,48}$/;

// Limits enforced across all extractors and verifiers (security + <50ms hook envelope).
const LIMITS = {
  MAX_BRAND_JSON_BYTES: 64 * 1024,
  MAX_ARCHIVE_BYTES: 25 * 1024 * 1024,
  MAX_ZIP_ENTRIES: 200,
  MAX_ZIP_ENTRY_INFLATE: 2 * 1024 * 1024,
  MAX_ZIP_TOTAL_INFLATE: 16 * 1024 * 1024,
  MAX_ZIP_RATIO: 100,
  MAX_PDF_BYTES: 25 * 1024 * 1024,
  MAX_PDF_STREAMS: 40,
  MAX_PDF_STREAM_INFLATE: 2 * 1024 * 1024,
  MAX_PDF_TOTAL_TEXT: 512 * 1024,
  MAX_URL_BYTES: 2 * 1024 * 1024,
  MAX_CSS_BYTES: 512 * 1024,
  MAX_URL_TIMEOUT_MS: 5000,
  MAX_URL_REDIRECTS: 3,
  MAX_FOLDER_DEPTH: 4,
  MAX_FOLDER_FILES: 150,
  MAX_FOLDER_TOTAL_BYTES: 32 * 1024 * 1024,
  MAX_GUARD_TEXT_BYTES: 512 * 1024,
};

const OFFICE_DEFAULT_FONTS = new Set([
  'calibri', 'calibri light', 'aptos', 'aptos display', 'cambria',
  'times new roman', 'comic sans ms', 'papyrus', 'brush script mt',
]);

const GENERIC_CSS_FONTS = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui',
  'ui-sans-serif', 'ui-serif', 'ui-monospace', 'inherit', 'initial', 'unset',
  '-apple-system', 'blinkmacsystemfont', 'segoe ui', 'roboto', 'helvetica', 'arial',
]);

const SKIP_WALK_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'coverage', '.next', '.worktrees', '.ai-audit', '.sloptimize', '.crew', '.propellerhead-graph', 'rustygraphify-out',
]);

// ---------------------------------------------------------------------------
// Normalization & Color Utilities
// ---------------------------------------------------------------------------

function normalizeBrandSlug(raw) {
  const s = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+/, '')
    .replace(/(?<!-)-+$/, '')
    .slice(0, 63);
  return BRAND_SLUG_RE.test(s) ? s : '';
}

function isValidBrandSlug(raw) {
  return BRAND_SLUG_RE.test(String(raw || ''));
}

function normalizeBrandMode(raw, fallback = 'strict') {
  const v = String(raw || '').trim().toLowerCase();
  return ALLOWED_BRAND_MODES.has(v) ? v : fallback;
}

function normalizeHex(raw) {
  const s = String(raw || '').trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(s)) {
    return ('#' + s[0] + s[0] + s[1] + s[1] + s[2] + s[2]).toUpperCase();
  }
  if (/^[0-9a-fA-F]{6}$/.test(s)) {
    return ('#' + s).toUpperCase();
  }
  if (/^[0-9a-fA-F]{8}$/.test(s)) {
    return ('#' + s.slice(0, 6)).toUpperCase();
  }
  return '';
}

function hexToRgb(hex) {
  const n = normalizeHex(hex);
  if (!n) return null;
  return {
    r: parseInt(n.slice(1, 3), 16),
    g: parseInt(n.slice(3, 5), 16),
    b: parseInt(n.slice(5, 7), 16),
  };
}

function rgbToHex(r, g, b) {
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0)));
  return '#' + [clamp(r), clamp(g), clamp(b)].map((n) => n.toString(16).padStart(2, '0')).join('').toUpperCase();
}

function rgbToHsl(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
  else if (max === gn) h = ((bn - rn) / d + 2) / 6;
  else h = ((rn - gn) / d + 4) / 6;
  return { h: h * 360, s, l };
}

function isNeutralHex(hex) {
  const rgb = hexToRgb(hex);
  if (!rgb) return true;
  const { s, l } = rgbToHsl(rgb.r, rgb.g, rgb.b);
  return s < 0.10 || l > 0.96 || l < 0.06;
}

function colorMatchesBrand(hex, brandPaletteList, strict = true) {
  const norm = normalizeHex(hex);
  if (!norm) return true;
  if (isNeutralHex(norm)) return true;
  const rgb = hexToRgb(norm);
  const hsl = rgbToHsl(rgb.r, rgb.g, rgb.b);

  for (const allowed of brandPaletteList) {
    const aNorm = normalizeHex(allowed);
    if (!aNorm) continue;
    if (aNorm === norm) return true;
    const aRgb = hexToRgb(aNorm);
    const dist = Math.hypot(rgb.r - aRgb.r, rgb.g - aRgb.g, rgb.b - aRgb.b);
    if (dist <= (strict ? 32 : 55)) return true;
    // Allow lighter tints / darker shades of the same brand hue (hover states, subtle fills)
    const aHsl = rgbToHsl(aRgb.r, aRgb.g, aRgb.b);
    if (aHsl.s >= 0.12) {
      const dh = Math.min(Math.abs(hsl.h - aHsl.h), 360 - Math.abs(hsl.h - aHsl.h));
      if (dh <= (strict ? 14 : 24)) return true;
    }
  }
  return false;
}

function sanitizeFontName(raw) {
  const cleaned = String(raw || '')
    .replace(/^[A-Z]{6}\+/, '') // strip PDF embedded subset prefix (e.g. ABCDEE+Montserrat-Bold)
    .replace(/["'`]/g, '')
    .replace(/-(?:Regular|Bold|Italic|Medium|Light|SemiBold|Semibold|ExtraBold|Black|Thin|BoldItalic|MT|PSMT|Std|Pro)$/i, '')
    .replace(/,/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned || !SAFE_FONT_RE.test(cleaned)) return '';
  if (GENERIC_CSS_FONTS.has(cleaned.toLowerCase())) return '';
  return cleaned;
}

function fontKey(name) {
  return String(name || '').toLowerCase().replace(/[\s_-]+/g, '');
}

function fontMatchesAllowed(fontName, allowedFonts) {
  const key = fontKey(fontName);
  if (!key) return true;
  return allowedFonts.some((af) => {
    const aKey = fontKey(af);
    return aKey && (key === aKey || key.includes(aKey) || aKey.includes(key));
  });
}

function dedupeHexList(list, maxItems = 12) {
  const out = [];
  for (const raw of (Array.isArray(list) ? list : [])) {
    const h = normalizeHex(raw);
    if (h && !out.includes(h)) {
      out.push(h);
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

function dedupeFontList(list, maxItems = 8) {
  const out = [];
  const seen = new Set();
  for (const raw of (Array.isArray(list) ? list : [])) {
    const f = sanitizeFontName(raw);
    if (f && !seen.has(f.toLowerCase())) {
      seen.add(f.toLowerCase());
      out.push(f);
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

function classifyColors(rankedHexes) {
  const primary = [];
  const accent = [];
  const neutral = [];
  for (const hex of dedupeHexList(rankedHexes, 24)) {
    if (isNeutralHex(hex)) {
      if (neutral.length < 6) neutral.push(hex);
    } else if (primary.length < 3) {
      primary.push(hex);
    } else if (accent.length < 5) {
      accent.push(hex);
    }
  }
  return { primary, accent, neutral, forbidden: [] };
}

// ---------------------------------------------------------------------------
// Local Brand Kit Store (~/.config/hipster/brands/<slug>.json)
// ---------------------------------------------------------------------------

function brandsDir(env = process.env) {
  return env.HIPSTER_BRANDS_DIR || path.join(configBase(env), 'hipster', 'brands');
}

function resolveBrandFilePath(slug, env = process.env) {
  if (!isValidBrandSlug(slug)) return null;
  const dir = path.resolve(brandsDir(env));
  const candidate = path.resolve(dir, `${slug}.json`);
  if (!candidate.startsWith(dir + path.sep)) return null;
  return candidate;
}

function sanitizeLocalAssetPath(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 260 || /[\r\n\0]/.test(trimmed)) return '';
  return trimmed;
}

function sanitizeBrandProfile(raw = {}) {
  const slug = normalizeBrandSlug(raw.slug || raw.name || 'brand') || 'brand';
  const name = sanitizeText(String(raw.name || slug), 80) || slug;
  const sourceKind = ['folder', 'pdf', 'url', 'manual'].includes(raw.sourceKind) ? raw.sourceKind : 'manual';
  const extractionConfidence = ['high', 'medium', 'low'].includes(raw.extractionConfidence) ? raw.extractionConfidence : 'medium';

  const pal = raw.palette && typeof raw.palette === 'object' ? raw.palette : {};
  const palette = {
    primary: dedupeHexList(pal.primary, 6),
    accent: dedupeHexList(pal.accent, 8),
    neutral: dedupeHexList(pal.neutral, 8),
    forbidden: dedupeHexList(pal.forbidden, 8),
  };

  const typ = raw.typography && typeof raw.typography === 'object' ? raw.typography : {};
  const typography = {
    display: dedupeFontList(typ.display, 6),
    body: dedupeFontList(typ.body, 6),
    mono: dedupeFontList(typ.mono, 4),
  };

  const ast = raw.assets && typeof raw.assets === 'object' ? raw.assets : {};
  const logos = [];
  for (const item of (Array.isArray(ast.logos) ? ast.logos : [])) {
    const clean = sanitizeLocalAssetPath(item);
    if (clean && !logos.includes(clean) && logos.length < 12) logos.push(clean);
  }
  const assets = {
    logos,
    pptxMaster: sanitizeLocalAssetPath(ast.pptxMaster || ''),
    docxReference: sanitizeLocalAssetPath(ast.docxReference || ''),
  };

  const lay = raw.layout && typeof raw.layout === 'object' ? raw.layout : {};
  const layout = {
    slideRatio: ['16:9', '4:3', '16:10'].includes(lay.slideRatio) ? lay.slideRatio : '16:9',
    marginsIn: Math.max(0.25, Math.min(2, Number(lay.marginsIn) || 0.6)),
    minSlideBodyPt: Math.max(10, Math.min(24, Number(lay.minSlideBodyPt) || 14)),
    maxSlideWords: Math.max(25, Math.min(180, Number(lay.maxSlideWords) || 65)),
  };

  return {
    version: 1,
    slug,
    name,
    sourceKind,
    extractionConfidence,
    palette,
    typography,
    assets,
    layout,
    updatedAt: sanitizeText(String(raw.updatedAt || ''), 40) || new Date().toISOString(),
  };
}

function readBrandProfile(slug, env = process.env) {
  const fp = resolveBrandFilePath(slug, env);
  if (!fp) return null;
  try {
    const st = fs.lstatSync(fp);
    if (!st.isFile() || st.isSymbolicLink() || st.size > LIMITS.MAX_BRAND_JSON_BYTES) return null;
    return sanitizeBrandProfile(JSON.parse(fs.readFileSync(fp, 'utf8')));
  } catch {
    return null;
  }
}

function writeBrandProfile(profile, env = process.env) {
  const clean = sanitizeBrandProfile({ ...profile, updatedAt: new Date().toISOString() });
  const fp = resolveBrandFilePath(clean.slug, env);
  if (!fp) throw new Error('Invalid brand slug');
  try {
    if (fs.existsSync(fp) && fs.lstatSync(fp).isSymbolicLink()) {
      throw new Error('Refusing to overwrite symlinked brand profile');
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }
  atomicWriteJson(fp, clean, 0o600);
  return clean;
}

function listBrandProfiles(env = process.env) {
  const dir = brandsDir(env);
  const out = [];
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isFile() || e.isSymbolicLink() || !e.name.endsWith('.json')) continue;
      const slug = e.name.slice(0, -5);
      const prof = readBrandProfile(slug, env);
      if (prof) out.push(prof);
    }
  } catch { /* brands dir not created yet */ }
  return out.sort((a, b) => a.slug.localeCompare(b.slug));
}

function allBrandHexColors(profile) {
  if (!profile || !profile.palette) return [];
  return dedupeHexList([
    ...(profile.palette.primary || []),
    ...(profile.palette.accent || []),
    ...(profile.palette.neutral || []),
  ], 24);
}

function allBrandFonts(profile) {
  if (!profile || !profile.typography) return [];
  return dedupeFontList([
    ...(profile.typography.display || []),
    ...(profile.typography.body || []),
    ...(profile.typography.mono || []),
  ], 16);
}

// ---------------------------------------------------------------------------
// Zero-Dependency Safe ZIP / OOXML Reader (EOCD + Central Directory)
// ---------------------------------------------------------------------------

function readZipEntriesSafe(buf, allowEntryFn) {
  if (!Buffer.isBuffer(buf) || buf.length < 22 || buf.length > LIMITS.MAX_ARCHIVE_BYTES) {
    throw new Error('Archive missing, corrupt, or exceeds 25MB safety limit');
  }

  // Locate End-of-Central-Directory signature (0x06054b50) within last 64KB + 22 bytes
  const searchStart = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= searchStart; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('Invalid ZIP/OOXML archive (missing EOCD record)');

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (totalEntries > LIMITS.MAX_ZIP_ENTRIES) {
    throw new Error(`Archive contains ${totalEntries} entries (limit ${LIMITS.MAX_ZIP_ENTRIES})`);
  }
  if (cdOffset + cdSize > buf.length) {
    throw new Error('Invalid ZIP/OOXML central directory bounds');
  }

  const entries = new Map();
  const entryNames = [];
  let offset = cdOffset;
  let totalInflated = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('Corrupt ZIP/OOXML central directory entry');
    }
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const uncompSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);

    const rawName = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    offset += 46 + nameLen + extraLen + commentLen;

    // Zip-slip & traversal guard
    const normName = rawName.replace(/\\/g, '/');
    if (!normName || normName.startsWith('/') || normName.includes('\0') || normName.split('/').includes('..')) {
      throw new Error(`Unsafe ZIP entry path rejected: ${sanitizeText(normName, 40)}`);
    }
    entryNames.push(normName);

    if (allowEntryFn && !allowEntryFn(normName)) continue;

    if (uncompSize > LIMITS.MAX_ZIP_ENTRY_INFLATE) {
      throw new Error(`ZIP entry ${normName} exceeds 2MB safety cap`);
    }
    if (compSize > 0 && uncompSize / compSize > LIMITS.MAX_ZIP_RATIO && uncompSize > 65536) {
      throw new Error(`Suspicious ZIP compression ratio detected in ${normName} (zip-bomb guard)`);
    }
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Corrupt local file header for ${normName}`);
    }
    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) throw new Error(`Truncated ZIP entry data for ${normName}`);

    const slice = buf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = Buffer.from(slice);
    } else if (method === 8) {
      data = zlib.inflateRawSync(slice, { maxOutputLength: LIMITS.MAX_ZIP_ENTRY_INFLATE });
    } else {
      continue; // skip unsupported compression method
    }

    if (data.length > LIMITS.MAX_ZIP_ENTRY_INFLATE) {
      throw new Error(`Inflated ZIP entry ${normName} exceeds 2MB cap`);
    }
    totalInflated += data.length;
    if (totalInflated > LIMITS.MAX_ZIP_TOTAL_INFLATE) {
      throw new Error('Total inflated OOXML payload exceeds 16MB safety cap');
    }

    const text = data.toString('utf8');
    if (/<!ENTITY\b/i.test(text)) {
      throw new Error(`XML entity declaration rejected in ${normName} (XXE guard)`);
    }
    entries.set(normName, text);
  }

  return { entries, entryNames };
}

function extractBrandFromOoxmlBuffer(buf, fileName = 'template.pptx') {
  const isPpt = /\.(?:pptx|potx)$/i.test(fileName);
  const allowXml = (name) => (
    /^(?:ppt|word)\/theme\/theme\d+\.xml$/i.test(name) ||
    /^ppt\/presentation\.xml$/i.test(name) ||
    /^word\/styles\.xml$/i.test(name)
  );
  const { entries, entryNames } = readZipEntriesSafe(buf, allowXml);

  const primary = [];
  const accent = [];
  const neutral = [];
  const displayFonts = [];
  const bodyFonts = [];
  let slideRatio = '16:9';

  // Parse theme1.xml (works for both PPTX and DOCX!)
  for (const [name, xml] of entries.entries()) {
    if (/theme\d+\.xml$/i.test(name)) {
      const clrBlocks = extractTagBlocks(xml, 'a:clrScheme');
      if (clrBlocks.length > 0) {
        const block = clrBlocks[0].body;
        const pullTagHex = (tag) => {
          const tagBlocks = extractTagBlocks(block, `a:${tag}`);
          if (tagBlocks.length === 0) return '';
          const m = /(?:<a:srgbClr\b[^<>]{0,256}val="([0-9A-Fa-f]{6})"|lastClr="([0-9A-Fa-f]{6})")/i.exec(tagBlocks[0].body);
          return m ? normalizeHex(m[1] || m[2]) : '';
        };
        for (const t of ['dk1', 'lt1', 'dk2', 'lt2']) {
          const h = pullTagHex(t);
          if (h) (isNeutralHex(h) ? neutral : primary).push(h);
        }
        for (let i = 1; i <= 6; i++) {
          const h = pullTagHex(`accent${i}`);
          if (h) (i === 1 && !isNeutralHex(h) ? primary : accent).push(h);
        }
      }
      const majBlocks = extractTagBlocks(xml, 'a:majorFont');
      if (majBlocks.length > 0) {
        const maj = /<a:latin\b[^<>]{0,256}typeface="([^"]+)"/i.exec(majBlocks[0].body);
        if (maj) displayFonts.push(maj[1]);
      }
      const minBlocks = extractTagBlocks(xml, 'a:minorFont');
      if (minBlocks.length > 0) {
        const min = /<a:latin\b[^<>]{0,256}typeface="([^"]+)"/i.exec(minBlocks[0].body);
        if (min) bodyFonts.push(min[1]);
      }
    }

    if (/^ppt\/presentation\.xml$/i.test(name)) {
      const sz = /<p:sldSz\b[^<>]{0,256}cx="(\d+)"[^<>]{0,256}cy="(\d+)"/i.exec(xml);
      if (sz) {
        const ratio = Number(sz[1]) / Math.max(1, Number(sz[2]));
        if (Math.abs(ratio - 4 / 3) < 0.1) slideRatio = '4:3';
        else if (Math.abs(ratio - 16 / 10) < 0.08) slideRatio = '16:10';
        else slideRatio = '16:9';
      }
    }

    if (/^word\/styles\.xml$/i.test(name)) {
      const fRe = /<w:rFonts\b[^<>]{0,256}(?:w:ascii|w:hAnsi)="([^"]+)"/gi;
      let fm;
      while ((fm = fRe.exec(xml)) !== null) bodyFonts.push(fm[1]);
      const cRe = /<w:color\b[^<>]{0,256}w:val="([0-9A-Fa-f]{6})"/gi;
      let cm;
      while ((cm = cRe.exec(xml)) !== null) {
        const h = normalizeHex(cm[1]);
        if (h && !isNeutralHex(h)) accent.push(h);
      }
    }
  }

  const mediaCount = entryNames.filter((n) => /^(?:ppt|word)\/media\/[^/]+\.(?:png|svg|jpe?g|webp)$/i.test(n)).length;

  return {
    palette: {
      primary: dedupeHexList(primary, 6),
      accent: dedupeHexList(accent, 8),
      neutral: dedupeHexList(neutral, 6),
      forbidden: [],
    },
    typography: {
      display: dedupeFontList(displayFonts, 6),
      body: dedupeFontList(bodyFonts, 6),
      mono: [],
    },
    layout: { slideRatio },
    meta: { isPpt, mediaCount },
  };
}

// ---------------------------------------------------------------------------
// Zero-Dependency Pure-Node PDF Token Extractor (/BaseFont + RGB/CMYK + Hex)
// ---------------------------------------------------------------------------

function extractBrandFromPdfBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || buf.length > LIMITS.MAX_PDF_BYTES) {
    throw new Error('PDF file missing or exceeds 25MB safety limit');
  }
  if (!buf.subarray(0, 1024).toString('latin1').includes('%PDF-')) {
    throw new Error('Target file is not a valid PDF document');
  }

  const rawLatin = buf.toString('latin1');
  const displayFonts = [];
  const bodyFonts = [];
  const monoFonts = [];
  const colorCounts = new Map();

  const bumpColor = (hex, weight = 1) => {
    const h = normalizeHex(hex);
    if (!h) return;
    colorCounts.set(h, (colorCounts.get(h) || 0) + weight);
  };

  // 1. Scan PDF dictionary /BaseFont declarations
  const fontRe = /\/BaseFont\s*\/([^\s/<>\[\]()]+)/g;
  let fm;
  while ((fm = fontRe.exec(rawLatin)) !== null) {
    const rawName = fm[1];
    const clean = sanitizeFontName(rawName);
    if (!clean) continue;
    if (/mono|code|courier|consolas/i.test(rawName)) monoFonts.push(clean);
    else if (/bold|black|heavy|display|semibold|headline/i.test(rawName)) displayFonts.push(clean);
    else bodyFonts.push(clean);
  }

  // 2. Scan raw PDF text + FlateDecode streams for color operators & explicit hex specs
  const chunks = [rawLatin.slice(0, 128 * 1024)];
  const streamRe = /stream\r?\n/g;
  let streamsScanned = 0;
  let streamAttempts = 0;
  let totalDecompressed = 0;
  let sm;
  while ((sm = streamRe.exec(rawLatin)) !== null && streamsScanned < LIMITS.MAX_PDF_STREAMS && streamAttempts < LIMITS.MAX_PDF_STREAMS * 4 && totalDecompressed < LIMITS.MAX_PDF_TOTAL_TEXT) {
    streamAttempts += 1;
    const start = sm.index + sm[0].length;
    const end = rawLatin.indexOf('endstream', start);
    if (end < 0) break;
    if (end - start > LIMITS.MAX_PDF_STREAM_INFLATE) continue;
    const headerSlice = rawLatin.slice(Math.max(0, sm.index - 220), sm.index);
    const streamBuf = buf.subarray(start, end);
    let text = '';
    if (/\/FlateDecode\b/.test(headerSlice)) {
      try {
        const inflated = zlib.inflateSync(streamBuf, { maxOutputLength: LIMITS.MAX_PDF_STREAM_INFLATE });
        text = inflated.toString('latin1');
      } catch {
        continue;
      }
    } else if (!/\/DCTDecode|\/JPXDecode|\/CCITTFaxDecode/.test(headerSlice)) {
      text = streamBuf.toString('latin1');
    }
    if (text) {
      streamsScanned += 1;
      totalDecompressed += text.length;
      chunks.push(text.slice(0, LIMITS.MAX_PDF_TOTAL_TEXT));
    }
  }

  const combined = chunks.join('\n').slice(0, LIMITS.MAX_PDF_TOTAL_TEXT);

  // Explicit hex mentions in brand guide prose (highest signal weight!)
  const hexRe = /#([0-9A-Fa-f]{6})\b/g;
  let hm;
  while ((hm = hexRe.exec(combined)) !== null) bumpColor('#' + hm[1], 5);

  // PDF RGB color operators: "0.06 0.24 0.37 rg" or "RG"
  const rgbOpRe = /\b(0(?:\.\d+)?|1(?:\.0+)?)\s+(0(?:\.\d+)?|1(?:\.0+)?)\s+(0(?:\.\d+)?|1(?:\.0+)?)\s+(?:rg|RG)\b/g;
  let rm;
  while ((rm = rgbOpRe.exec(combined)) !== null) {
    bumpColor(rgbToHex(Number(rm[1]) * 255, Number(rm[2]) * 255, Number(rm[3]) * 255), 2);
  }

  // PDF CMYK color operators: "c m y k k" or "K"
  const cmykOpRe = /\b(0(?:\.\d+)?|1(?:\.0+)?)\s+(0(?:\.\d+)?|1(?:\.0+)?)\s+(0(?:\.\d+)?|1(?:\.0+)?)\s+(0(?:\.\d+)?|1(?:\.0+)?)\s+(?:k|K)\b/g;
  let km;
  while ((km = cmykOpRe.exec(combined)) !== null) {
    const c = Number(km[1]), m = Number(km[2]), y = Number(km[3]), k = Number(km[4]);
    bumpColor(rgbToHex(255 * (1 - c) * (1 - k), 255 * (1 - m) * (1 - k), 255 * (1 - y) * (1 - k)), 2);
  }

  const rankedColors = [...colorCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([h]) => h);

  const palette = classifyColors(rankedColors);
  const typography = {
    display: dedupeFontList(displayFonts.length ? displayFonts : bodyFonts.slice(0, 1), 6),
    body: dedupeFontList(bodyFonts.length ? bodyFonts : displayFonts, 6),
    mono: dedupeFontList(monoFonts, 4),
  };

  const hasColor = palette.primary.length > 0 || palette.accent.length > 0;
  const hasFont = typography.display.length > 0 || typography.body.length > 0;
  const extractionConfidence = hasColor && hasFont ? 'high' : (hasColor || hasFont ? 'medium' : 'low');

  return { palette, typography, extractionConfidence };
}

// ---------------------------------------------------------------------------
// CSS / HTML / JSON Design-Token Extractor
// ---------------------------------------------------------------------------

function extractBrandFromCssOrHtml(text) {
  const s = String(text || '').slice(0, LIMITS.MAX_URL_BYTES);
  const colorCounts = new Map();
  const displayFonts = [];
  const bodyFonts = [];
  const monoFonts = [];

  const bump = (hex, weight = 1) => {
    const h = normalizeHex(hex);
    if (!h) return;
    colorCounts.set(h, (colorCounts.get(h) || 0) + weight);
  };

  // Prioritize CSS custom properties & meta theme-color
  const metaTheme = /<meta\b[^<>]{0,512}name=["']theme-color["'][^<>]{0,512}content=["']([^"']+)["']/i.exec(s);
  if (metaTheme) bump(metaTheme[1], 10);

  const explicitPrimary = [];
  const explicitAccent = [];
  const allCssVarRe = /(?<![A-Za-z0-9_-])--([a-z0-9_-]{1,128})[ \t]*:[ \t]*([^;}\n]{1,512})/gi;
  let vm;
  while ((vm = allCssVarRe.exec(s)) !== null) {
    const varName = vm[1];
    const varVal = vm[2];
    if (/(?:brand|primary|accent|secondary|bg|surface|text|ink|color)/i.test(varName)) {
      const hm = /#([0-9a-fA-F]{3,8})\b/.exec(varVal);
      if (hm) {
        const norm = normalizeHex('#' + hm[1]);
        if (/accent|secondary/i.test(varName)) explicitAccent.push(norm);
        else if (/primary/i.test(varName)) explicitPrimary.push(norm);
        bump(norm, /brand|primary|accent/i.test(varName) ? 8 : 4);
      }
    }
    if (/font/i.test(varName)) {
      for (const part of varVal.split(',')) {
        const clean = sanitizeFontName(part);
        if (!clean) continue;
        if (/mono|code/i.test(varName)) monoFonts.push(clean);
        else if (/display|head|title|serif/i.test(varName)) displayFonts.push(clean);
        else bodyFonts.push(clean);
      }
    }
  }

  // Google Fonts <link href="...fonts.googleapis.com/css2?family=...">
  const gfRe = /family=([A-Za-z0-9+%_-]+)/g;
  let gm;
  while ((gm = gfRe.exec(s)) !== null) {
    const decoded = sanitizeFontName(decodeURIComponent(gm[1].replace(/\+/g, ' ')).split(':')[0]);
    if (decoded) {
      if (/mono/i.test(decoded)) monoFonts.push(decoded);
      else displayFonts.push(decoded);
    }
  }

  // General font-family rules
  const ffRe = /font-family[ \t]*:[ \t]*([^;}\n"]{1,512})/gi;
  let fm;
  while ((fm = ffRe.exec(s)) !== null) {
    for (const part of fm[1].split(',').slice(0, 2)) {
      const clean = sanitizeFontName(part);
      if (!clean) continue;
      if (/mono|code/i.test(clean)) monoFonts.push(clean);
      else bodyFonts.push(clean);
    }
  }

  // General hex literals
  const hexRe = /#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g;
  let hm;
  while ((hm = hexRe.exec(s)) !== null) bump('#' + hm[1], 1);

  const ranked = [...colorCounts.entries()].sort((a, b) => b[1] - a[1]).map(([h]) => h);
  const classified = classifyColors(ranked);
  const palette = {
    primary: dedupeHexList([...explicitPrimary, ...classified.primary.filter((h) => !explicitAccent.includes(h))], 6),
    accent: dedupeHexList([...explicitAccent, ...classified.accent], 8),
    neutral: classified.neutral,
    forbidden: [],
  };
  const typography = {
    display: dedupeFontList(displayFonts.length ? displayFonts : bodyFonts.slice(0, 1), 6),
    body: dedupeFontList(bodyFonts.length ? bodyFonts : displayFonts, 6),
    mono: dedupeFontList(monoFonts, 4),
  };

  const titleBlocks = extractTagBlocks(s, 'title');
  const titleName = titleBlocks.length > 0 ? sanitizeText(titleBlocks[0].body.split(/[|–—-]/)[0], 60) : '';
  return { palette, typography, titleName };
}

function extractBrandFromTokensJson(text) {
  let obj;
  try { obj = JSON.parse(text); } catch { return null; }
  const colors = [];
  const fonts = [];
  const seen = new WeakSet();
  let visited = 0;
  const walk = (node, keyPath, depth) => {
    if (depth > 8 || node == null || visited >= 4096) return;
    if (typeof node === 'object') {
      if (seen.has(node)) return;
      seen.add(node);
    }
    visited += 1;
    if (typeof node === 'string') {
      const h = normalizeHex(node);
      if (h) colors.push(h);
      else if (/font|type|family/i.test(keyPath)) {
        for (const p of node.split(',')) {
          const f = sanitizeFontName(p);
          if (f) fonts.push(f);
        }
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 32)) walk(item, keyPath, depth + 1);
      return;
    }
    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node).slice(0, 64)) {
        walk(v, `${keyPath}.${k}`, depth + 1);
      }
    }
  };
  walk(obj, '', 0);
  if (colors.length === 0 && fonts.length === 0) return null;
  return {
    palette: classifyColors(colors),
    typography: {
      display: dedupeFontList(fonts.slice(0, 2), 4),
      body: dedupeFontList(fonts, 6),
      mono: dedupeFontList(fonts.filter((f) => /mono|code/i.test(f)), 4),
    },
  };
}

// ---------------------------------------------------------------------------
// SSRF-Safe Website URL Fetcher (DNS-Pinned + Manual Redirect Guard)
// ---------------------------------------------------------------------------

function isPrivateOrReservedIp(ip) {
  const raw = String(ip || '').trim().toLowerCase();
  if (!raw) return true;
  if (raw.startsWith('::ffff:')) return isPrivateOrReservedIp(raw.slice(7));

  if (net.isIPv4(raw)) {
    const parts = raw.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }

  if (net.isIPv6(raw)) {
    if (raw === '::' || raw === '::1') return true;
    if (/^(?:fc|fd|fe8|fe9|fea|feb|ff)/i.test(raw)) return true; // ULA, link-local, multicast
    return false;
  }
  return true;
}

async function resolveSafeTargetIp(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').trim().toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`SSRF guard blocked non-public host: ${sanitizeText(host, 40)}`);
  }
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) throw new Error(`SSRF guard blocked private/reserved IP`);
    return { address: host, family: net.isIPv6(host) ? 6 : 4 };
  }
  const records = await dns.promises.lookup(host, { all: true, verbatim: true });
  if (!records || records.length === 0) throw new Error(`DNS resolution failed for host`);
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error(`SSRF guard blocked private/reserved resolved IP for host`);
    }
  }
  return { address: records[0].address, family: records[0].family };
}

async function fetchPublicUrlSafe(rawUrl, maxBytes = LIMITS.MAX_URL_BYTES, redirectsLeft = LIMITS.MAX_URL_REDIRECTS) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('Invalid URL provided to brand extractor');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`SSRF guard blocked unsupported URL protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Credentials in URL are not permitted');
  }

  const pinned = await resolveSafeTargetIp(parsed.hostname);
  const isHttps = parsed.protocol === 'https:';
  const mod = isHttps ? https : http;
  const port = parsed.port ? Number(parsed.port) : (isHttps ? 443 : 80);

  return new Promise((resolve, reject) => {
    const req = mod.request({
      host: pinned.address,
      family: pinned.family,
      port,
      path: `${parsed.pathname || '/'}${parsed.search || ''}`,
      method: 'GET',
      servername: isHttps ? parsed.hostname : undefined,
      timeout: LIMITS.MAX_URL_TIMEOUT_MS,
      headers: {
        Host: parsed.host,
        'User-Agent': 'HipsterBrandExtractor/0.2',
        Accept: 'text/html,text/css;q=0.9,*/*;q=0.1',
        'Accept-Encoding': 'identity',
      },
    }, (res) => {
      const code = Number(res.statusCode) || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) {
          reject(new Error('Too many HTTP redirects while fetching brand URL'));
          return;
        }
        try {
          const nextUrl = new URL(res.headers.location, parsed).toString();
          resolve(fetchPublicUrlSafe(nextUrl, maxBytes, redirectsLeft - 1));
        } catch {
          reject(new Error('Invalid redirect Location header'));
        }
        return;
      }
      if (code < 200 || code >= 400) {
        res.resume();
        reject(new Error(`HTTP ${code} while fetching brand URL`));
        return;
      }
      const chunks = [];
      let received = 0;
      res.on('data', (chunk) => {
        received += chunk.length;
        if (received > maxBytes) {
          req.destroy();
          reject(new Error(`Remote response exceeded ${Math.round(maxBytes / 1024)}KB safety limit`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ url: parsed.toString(), body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('Brand URL fetch timed out (5s limit)')); });
    req.on('error', (err) => reject(err));
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Unified Multi-Source Ingest (Folder | PDF | OOXML | CSS/JSON | Public URL)
// ---------------------------------------------------------------------------

function mergeExtractedFragments(fragments) {
  const primary = [], accent = [], neutral = [];
  const display = [], body = [], mono = [];
  const logos = [];
  let pptxMaster = '', docxReference = '', slideRatio = '16:9';

  for (const f of fragments) {
    if (!f) continue;
    if (f.palette) {
      primary.push(...(f.palette.primary || []));
      accent.push(...(f.palette.accent || []));
      neutral.push(...(f.palette.neutral || []));
    }
    if (f.typography) {
      display.push(...(f.typography.display || []));
      body.push(...(f.typography.body || []));
      mono.push(...(f.typography.mono || []));
    }
    if (f.assets) {
      logos.push(...(f.assets.logos || []));
      if (!pptxMaster && f.assets.pptxMaster) pptxMaster = f.assets.pptxMaster;
      if (!docxReference && f.assets.docxReference) docxReference = f.assets.docxReference;
    }
    if (f.layout && f.layout.slideRatio) slideRatio = f.layout.slideRatio;
  }

  const palette = {
    primary: dedupeHexList(primary, 6),
    accent: dedupeHexList(accent, 8),
    neutral: dedupeHexList(neutral, 8),
    forbidden: [],
  };
  const typography = {
    display: dedupeFontList(display, 6),
    body: dedupeFontList(body, 6),
    mono: dedupeFontList(mono, 4),
  };
  const hasColors = palette.primary.length > 0 || palette.accent.length > 0;
  const hasFonts = typography.display.length > 0 || typography.body.length > 0;
  const extractionConfidence = hasColors && hasFonts ? 'high' : (hasColors || hasFonts ? 'medium' : 'low');

  return {
    palette,
    typography,
    assets: { logos: [...new Set(logos)].slice(0, 12), pptxMaster, docxReference },
    layout: { slideRatio },
    extractionConfidence,
  };
}

function extractBrandFromFolder(dirPath) {
  const root = path.resolve(dirPath);
  const fragments = [];
  const logos = [];
  let pptxMaster = '';
  let docxReference = '';
  let filesVisited = 0;
  let totalRead = 0;
  const deadline = Date.now() + 5000;
  const seenDirs = new Set();

  (function walk(current, depth) {
    if (depth > LIMITS.MAX_FOLDER_DEPTH || filesVisited >= LIMITS.MAX_FOLDER_FILES || totalRead >= LIMITS.MAX_FOLDER_TOTAL_BYTES || Date.now() > deadline) return;
    try {
      const curSt = fs.lstatSync(current);
      if (curSt.isSymbolicLink() || !curSt.isDirectory()) return;
      if (curSt.ino) {
        const dirKey = `${curSt.dev}:${curSt.ino}`;
        if (seenDirs.has(dirKey)) return;
        seenDirs.add(dirKey);
      }
    } catch { return; }
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (filesVisited >= LIMITS.MAX_FOLDER_FILES || totalRead >= LIMITS.MAX_FOLDER_TOTAL_BYTES || Date.now() > deadline) break;
      if (e.isSymbolicLink() || SKIP_WALK_DIRS.has(e.name)) continue;
      const full = path.join(current, e.name);
      if (e.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      filesVisited += 1;

      const lower = e.name.toLowerCase();
      if (/\.(?:min\.css|min\.js|map)$/i.test(lower) || lower === 'package-lock.json' || lower === 'yarn.lock' || lower === 'pnpm-lock.yaml') {
        continue;
      }
      let st;
      try { st = fs.lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;

      if (/\.(?:svg|png|webp)$/i.test(lower) && /(?:logo|brand|mark|wordmark|lockup|icon)/i.test(lower)) {
        logos.push(full);
        continue;
      }

      if (/\.(?:pptx|potx|docx|dotx)$/i.test(lower) && st.size <= LIMITS.MAX_ARCHIVE_BYTES && totalRead + st.size <= LIMITS.MAX_FOLDER_TOTAL_BYTES) {
        if (/\.(?:pptx|potx)$/i.test(lower) && !pptxMaster) pptxMaster = full;
        if (/\.(?:docx|dotx)$/i.test(lower) && !docxReference) docxReference = full;
        try {
          const buf = fs.readFileSync(full);
          totalRead += buf.length;
          fragments.push(extractBrandFromOoxmlBuffer(buf, e.name));
        } catch { /* skip unreadable archive */ }
      } else if (/\.pdf$/i.test(lower) && st.size <= LIMITS.MAX_PDF_BYTES && totalRead + st.size <= LIMITS.MAX_FOLDER_TOTAL_BYTES) {
        try {
          const buf = fs.readFileSync(full);
          totalRead += buf.length;
          fragments.push(extractBrandFromPdfBuffer(buf));
        } catch { /* skip unreadable pdf */ }
      } else if (/\.(?:css|scss|html|htm|md|txt)$/i.test(lower) && st.size <= 1024 * 1024 && totalRead + st.size <= LIMITS.MAX_FOLDER_TOTAL_BYTES) {
        try {
          const text = fs.readFileSync(full, 'utf8');
          totalRead += st.size;
          fragments.push(extractBrandFromCssOrHtml(text));
        } catch {}
      } else if (/\.json$/i.test(lower) && /(?:token|brand|theme|design|style)/i.test(lower) && st.size <= 1024 * 1024 && totalRead + st.size <= LIMITS.MAX_FOLDER_TOTAL_BYTES) {
        try {
          const text = fs.readFileSync(full, 'utf8');
          totalRead += st.size;
          const parsed = extractBrandFromTokensJson(text);
          if (parsed) fragments.push(parsed);
        } catch {}
      }
    }
  })(root, 0);

  fragments.push({ assets: { logos, pptxMaster, docxReference } });
  return { ...mergeExtractedFragments(fragments), filesVisited };
}

async function ingestBrandSource(source, options = {}) {
  const raw = String(source || '').trim();
  const root = options.root || process.cwd();
  const env = options.env || process.env;
  if (!raw) throw new Error('Provide a local folder, PDF/PPTX/DOCX/CSS file, or public https:// URL to ingest');

  let extracted;
  let sourceKind = 'folder';
  let inferredName = options.name || '';

  if (/^https?:\/\//i.test(raw) || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    sourceKind = 'url';
    const page = await fetchPublicUrlSafe(raw, LIMITS.MAX_URL_BYTES);
    const baseParsed = new URL(page.url);
    const fragments = [extractBrandFromCssOrHtml(page.body)];
    // Fetch up to 2 same-origin stylesheets safely
    const linkRe = /<link\b[^<>]{0,512}rel=["'][^"'\n]{0,128}stylesheet[^"'\n]{0,128}["'][^<>]{0,512}href=["']([^"']+)["']/gi;
    let lm;
    let cssCount = 0;
    while ((lm = linkRe.exec(page.body)) !== null && cssCount < 2) {
      try {
        const cssUrl = new URL(lm[1], baseParsed);
        if (cssUrl.origin === baseParsed.origin) {
          const sheet = await fetchPublicUrlSafe(cssUrl.toString(), LIMITS.MAX_CSS_BYTES);
          fragments.push(extractBrandFromCssOrHtml(sheet.body));
          cssCount += 1;
        }
      } catch { /* skip unreachable/blocked sheet */ }
    }
    extracted = mergeExtractedFragments(fragments);
    inferredName = inferredName || fragments[0].titleName || baseParsed.hostname.replace(/^www\./, '').split('.')[0];
  } else {
    const resolved = path.resolve(root, raw);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Brand source path not found: ${sanitizeText(raw, 80)}`);
    }
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink()) {
      throw new Error('Refusing to ingest symlinked brand source directly');
    }
    if (st.isDirectory()) {
      sourceKind = 'folder';
      extracted = extractBrandFromFolder(resolved);
      inferredName = inferredName || path.basename(resolved);
    } else if (/\.pdf$/i.test(resolved)) {
      sourceKind = 'pdf';
      extracted = extractBrandFromPdfBuffer(fs.readFileSync(resolved));
      inferredName = inferredName || path.basename(resolved, path.extname(resolved));
    } else if (/\.(?:pptx|potx|docx|dotx)$/i.test(resolved)) {
      sourceKind = 'folder';
      const parsed = extractBrandFromOoxmlBuffer(fs.readFileSync(resolved), path.basename(resolved));
      const isPpt = /\.(?:pptx|potx)$/i.test(resolved);
      extracted = mergeExtractedFragments([
        parsed,
        { assets: { pptxMaster: isPpt ? resolved : '', docxReference: isPpt ? '' : resolved } },
      ]);
      inferredName = inferredName || path.basename(resolved, path.extname(resolved));
    } else if (/\.(?:css|scss|html|htm|md|txt)$/i.test(resolved)) {
      sourceKind = 'folder';
      extracted = mergeExtractedFragments([extractBrandFromCssOrHtml(fs.readFileSync(resolved, 'utf8'))]);
      inferredName = inferredName || path.basename(resolved, path.extname(resolved));
    } else if (/\.json$/i.test(resolved)) {
      sourceKind = 'folder';
      const tok = extractBrandFromTokensJson(fs.readFileSync(resolved, 'utf8'));
      if (!tok) throw new Error('JSON file contained no recognizable color or typography tokens');
      extracted = mergeExtractedFragments([tok]);
      inferredName = inferredName || path.basename(resolved, path.extname(resolved));
    } else {
      throw new Error(`Unsupported brand source file type: ${path.extname(resolved) || path.basename(resolved)}`);
    }
  }

  const slug = normalizeBrandSlug(options.slug || inferredName) || `brand-${Date.now().toString(36)}`;
  const saved = writeBrandProfile({
    slug,
    name: inferredName || slug,
    sourceKind,
    extractionConfidence: extracted.extractionConfidence,
    palette: extracted.palette,
    typography: extracted.typography,
    assets: extracted.assets,
    layout: extracted.layout,
  }, env);

  return saved;
}

// ---------------------------------------------------------------------------
// Deterministic Multi-Artifact Brand Adherence & Quality Verifier
// (HTML / CSS / SVG / PPTX / DOCX / PDF)
// ---------------------------------------------------------------------------

const PLACEHOLDER_RE = /\b(?:lorem\s+ipsum|dolor\s+sit\s+amet|click\s+to\s+add\s+(?:title|subtitle|text)|elevate\s+your\s+workflow|unleash\s+the\s+power\s+of\s+ai)\b|\[\s*(?:your\s+)?(?:company|brand|client|tagline|date)\b[^\[\]\n]{0,128}\]/i;

function checkTextContentAgainstBrand(text, brandProfile, brandMode = 'strict', fileName = 'artifact.html') {
  const mode = normalizeBrandMode(brandMode, 'strict');
  if (mode === 'off' || !brandProfile) {
    return { valid: true, mode, errors: [], warnings: [] };
  }
  const src = String(text || '').slice(0, LIMITS.MAX_GUARD_TEXT_BYTES);
  if (/(?:<!--|\/\*)\s*hipster-brand\s*:\s*off\s*(?:-->|\*\/)/i.test(src)) {
    return { valid: true, mode: 'off', errors: [], warnings: [] };
  }

  const issues = [];
  const allowedHexes = allBrandHexColors(brandProfile);
  const forbiddenHexes = new Set((brandProfile.palette && brandProfile.palette.forbidden) || []);
  const allowedFonts = allBrandFonts(brandProfile).map((f) => f.toLowerCase());

  // 1. Hex color drift check
  if (allowedHexes.length > 0 || forbiddenHexes.size > 0) {
    const offBrand = new Set();
    const hexRe = /#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g;
    let m;
    while ((m = hexRe.exec(src)) !== null) {
      const norm = normalizeHex('#' + m[1]);
      if (!norm) continue;
      if (forbiddenHexes.has(norm)) {
        offBrand.add(`${norm} (forbidden)`);
      } else if (allowedHexes.length > 0 && !colorMatchesBrand(norm, allowedHexes, mode === 'strict')) {
        offBrand.add(norm);
      }
      if (offBrand.size >= 6) break;
    }
    if (offBrand.size > 0) {
      issues.push({
        kind: 'brand-color-drift',
        file: fileName,
        message: `Off-brand color(s) ${[...offBrand].join(', ')} outside "${brandProfile.slug}" palette (${allowedHexes.slice(0, 5).join(', ')})`,
      });
    }
  }

  // 2. Font drift check (only when brand defines fonts)
  if (allowedFonts.length > 0) {
    const offFonts = new Set();
    const ffRe = /font-family[ \t]*:[ \t]*([^;}\n"]{1,512})/gi;
    let fm;
    while ((fm = ffRe.exec(src)) !== null) {
      const first = sanitizeFontName(fm[1].split(',')[0]);
      if (!first) continue;
      if (!fontMatchesAllowed(first, allowedFonts)) offFonts.add(first);
      if (offFonts.size >= 4) break;
    }
    if (offFonts.size > 0) {
      issues.push({
        kind: 'brand-font-drift',
        file: fileName,
        message: `Off-brand font(s) ${[...offFonts].join(', ')} outside "${brandProfile.slug}" typography (${allBrandFonts(brandProfile).slice(0, 4).join(', ')})`,
      });
    }
  }

  // 3. Placeholder AI-slop check on visible content
  const visible = stripTagBlocks(src, ['script', 'style'], { replacement: ' ' }).replace(/<[^<>]+>/g, ' ');
  if (PLACEHOLDER_RE.test(visible)) {
    issues.push({
      kind: 'brand-placeholder-slop',
      file: fileName,
      message: `Unfilled template or AI-slop placeholder text detected in ${fileName}`,
    });
  }

  const errors = mode === 'strict' ? issues : [];
  const warnings = mode === 'flexible' ? issues : [];
  return { valid: errors.length === 0, mode, errors, warnings };
}

function verifyOoxmlArtifactAgainstBrand(buf, fileName, brandProfile, brandMode = 'strict') {
  const mode = normalizeBrandMode(brandMode, 'strict');
  if (mode === 'off' || !brandProfile) {
    return { valid: true, mode, surface: 'ooxml', slidesChecked: 0, errors: [], warnings: [] };
  }
  const isPpt = /\.(?:pptx|potx)$/i.test(fileName);
  const allowXml = (name) => (
    /^ppt\/slides\/slide\d+\.xml$/i.test(name) ||
    /^(?:ppt|word)\/theme\/theme\d+\.xml$/i.test(name) ||
    /^word\/(?:document|styles)\.xml$/i.test(name)
  );
  const { entries } = readZipEntriesSafe(buf, allowXml);

  const allowedHexes = allBrandHexColors(brandProfile);
  const forbiddenHexes = new Set((brandProfile.palette && brandProfile.palette.forbidden) || []);
  const allowedFonts = allBrandFonts(brandProfile).map((f) => f.toLowerCase());
  const maxSlideWords = (brandProfile.layout && brandProfile.layout.maxSlideWords) || 65;

  const driftIssues = [];
  const advisoryWarnings = [];
  const offColors = new Set();
  const offFonts = new Set();
  let slidesChecked = 0;

  for (const [entryName, xml] of entries.entries()) {
    const isSlide = /^ppt\/slides\/slide(\d+)\.xml$/i.test(entryName);
    if (isSlide) slidesChecked += 1;

    // Color checks (<a:srgbClr val="..."/>, <w:color w:val="..."/>, <w:shd w:fill="..."/>)
    if (allowedHexes.length > 0 || forbiddenHexes.size > 0) {
      const clrRe = /(?:<a:srgbClr\b[^<>]{0,256}\bval|<w:color\b[^<>]{0,256}\bw:val|<w:shd\b[^<>]{0,256}\bw:fill)="([0-9A-Fa-f]{6})"/gi;
      let cm;
      while ((cm = clrRe.exec(xml)) !== null) {
        const norm = normalizeHex(cm[1]);
        if (!norm) continue;
        if (forbiddenHexes.has(norm)) offColors.add(`${norm} (forbidden)`);
        else if (allowedHexes.length > 0 && !colorMatchesBrand(norm, allowedHexes, mode === 'strict')) offColors.add(norm);
        if (offColors.size >= 6) break;
      }
    }

    // Font checks (<a:latin typeface="..."/>, <w:rFonts w:ascii="..."/>)
    if (allowedFonts.length > 0) {
      const fRe = /(?:typeface|w:ascii|w:hAnsi)="([^"]+)"/gi;
      let fm;
      while ((fm = fRe.exec(xml)) !== null) {
        const rawFont = fm[1];
        if (rawFont.startsWith('+')) continue; // OOXML theme reference (+mj-lt / +mn-lt)
        const clean = sanitizeFontName(rawFont);
        if (!clean) continue;
        const lower = clean.toLowerCase();
        const isAllowed = fontMatchesAllowed(clean, allowedFonts);
        if (!isAllowed && (OFFICE_DEFAULT_FONTS.has(lower) || mode === 'strict')) {
          offFonts.add(clean);
        }
        if (offFonts.size >= 5) break;
      }
    }

    // Visible text extraction (<a:t> or <w:t>) for placeholders, density, and overflow
    const textTokens = extractTagBlocks(xml, ['a:t', 'w:t']).map((b) => b.body);
    const joinedText = textTokens.join(' ').replace(/\s+/g, ' ').trim();

    if (PLACEHOLDER_RE.test(joinedText)) {
      driftIssues.push({
        kind: 'brand-placeholder-slop',
        file: entryName,
        message: `Unfilled placeholder or AI-slop copy detected in ${entryName}`,
      });
    }

    if (isSlide) {
      const words = joinedText ? joinedText.split(/\s+/).length : 0;
      if (words > Math.round(maxSlideWords * 1.6)) {
        advisoryWarnings.push({
          kind: 'slide-density-wall',
          file: entryName,
          message: `${entryName} has ${words} words (HID slide budget <= ${maxSlideWords}); split or move detail to speaker notes`,
        });
      }
      // Text-box bounding overflow heuristic per <p:sp> shape
      for (const spBlock of extractTagBlocks(xml, 'p:sp')) {
        const shapeXml = spBlock.body;
        const ext = /<a:ext\b[^<>]{0,256}cx="(\d+)"[^<>]{0,256}cy="(\d+)"/i.exec(shapeXml);
        if (!ext) continue;
        const widthIn = Number(ext[1]) / 914400;
        const heightIn = Number(ext[2]) / 914400;
        if (widthIn <= 0.1 || heightIn <= 0.1) continue;
        const szMatch = /\bsz="(\d+)"/.exec(shapeXml);
        const fontPt = szMatch ? Number(szMatch[1]) / 100 : 18;
        const spTexts = extractTagBlocks(shapeXml, 'a:t').map((b) => b.body);
        const chars = spTexts.join(' ').trim().length;
        if (chars < 30) continue;
        const charsPerLine = Math.max(8, (widthIn * 72) / (fontPt * 0.52));
        const maxLines = Math.max(1, (heightIn * 72) / (fontPt * 1.25));
        const estLines = Math.ceil(chars / charsPerLine);
        if (estLines > maxLines * 1.35) {
          advisoryWarnings.push({
            kind: 'slide-text-overflow',
            file: entryName,
            message: `Likely text overflow in ${entryName} (~${chars} chars at ${fontPt}pt inside ${widthIn.toFixed(1)}"×${heightIn.toFixed(1)}" box)`,
          });
          break;
        }
      }
    }
  }

  if (offColors.size > 0) {
    driftIssues.push({
      kind: 'brand-color-drift',
      file: fileName,
      message: `Off-brand color(s) ${[...offColors].join(', ')} outside "${brandProfile.slug}" palette (${allowedHexes.slice(0, 5).join(', ')})`,
    });
  }
  if (offFonts.size > 0) {
    driftIssues.push({
      kind: 'brand-font-drift',
      file: fileName,
      message: `Off-brand/default font(s) ${[...offFonts].join(', ')} outside "${brandProfile.slug}" typography (${allBrandFonts(brandProfile).slice(0, 4).join(', ')})`,
    });
  }

  const errors = mode === 'strict' ? driftIssues : [];
  const warnings = mode === 'strict' ? advisoryWarnings : [...driftIssues, ...advisoryWarnings];
  return {
    valid: errors.length === 0,
    mode,
    surface: isPpt ? 'pptx-ooxml' : 'docx-ooxml',
    slidesChecked,
    errors,
    warnings,
  };
}

function verifyPdfArtifactAgainstBrand(buf, fileName, brandProfile, brandMode = 'strict') {
  const mode = normalizeBrandMode(brandMode, 'strict');
  if (mode === 'off' || !brandProfile) {
    return { valid: true, mode, surface: 'pdf', errors: [], warnings: [] };
  }
  const extracted = extractBrandFromPdfBuffer(buf);
  const allowedHexes = allBrandHexColors(brandProfile);
  const allowedFonts = allBrandFonts(brandProfile).map((f) => f.toLowerCase());
  const driftIssues = [];

  if (allowedHexes.length > 0) {
    const foundHexes = [...extracted.palette.primary, ...extracted.palette.accent];
    const off = foundHexes.filter((h) => !colorMatchesBrand(h, allowedHexes, mode === 'strict'));
    if (off.length > 0) {
      driftIssues.push({
        kind: 'brand-color-drift',
        file: fileName,
        message: `Off-brand PDF color(s) ${off.slice(0, 5).join(', ')} outside "${brandProfile.slug}" palette`,
      });
    }
  }
  if (allowedFonts.length > 0) {
    const foundFonts = dedupeFontList([...extracted.typography.display, ...extracted.typography.body, ...extracted.typography.mono], 12);
    const offF = foundFonts.filter((f) => !fontMatchesAllowed(f, allowedFonts));
    if (offF.length > 0) {
      driftIssues.push({
        kind: 'brand-font-drift',
        file: fileName,
        message: `Off-brand PDF font(s) ${offF.slice(0, 4).join(', ')} outside "${brandProfile.slug}" typography`,
      });
    }
  }

  const errors = mode === 'strict' ? driftIssues : [];
  const warnings = mode === 'flexible' ? driftIssues : [];
  return { valid: errors.length === 0, mode, surface: 'pdf', errors, warnings };
}

function verifyArtifactFileAgainstBrand(targetPath, brandProfile, brandMode = 'strict', root = process.cwd()) {
  const mode = normalizeBrandMode(brandMode, 'strict');
  if (mode === 'off' || !brandProfile) {
    return { valid: true, mode, surface: 'brand-skipped', errors: [], warnings: [] };
  }
  const resolved = path.resolve(root, String(targetPath || ''));
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    return { valid: false, mode, surface: 'brand-verify', errors: [{ kind: 'not-found', file: String(targetPath), message: `Artifact not found: ${targetPath}` }], warnings: [] };
  }
  const base = path.basename(resolved);
  if (/\.(?:pptx|potx|docx|dotx)$/i.test(base)) {
    return verifyOoxmlArtifactAgainstBrand(fs.readFileSync(resolved), base, brandProfile, mode);
  }
  if (/\.pdf$/i.test(base)) {
    return verifyPdfArtifactAgainstBrand(fs.readFileSync(resolved), base, brandProfile, mode);
  }
  if (/\.(?:html|htm|css|svg)$/i.test(base)) {
    return { ...checkTextContentAgainstBrand(fs.readFileSync(resolved, 'utf8'), brandProfile, mode, base), surface: 'web-brand' };
  }
  return { valid: true, mode, surface: 'unsupported', errors: [], warnings: [{ kind: 'brand-unsupported', file: base, message: `Unsupported artifact type for brand audit: ${base}` }] };
}

// ---------------------------------------------------------------------------
// Context & Summary Formatters (Validated Tokens Only — Zero Prompt Injection)
// ---------------------------------------------------------------------------

function formatBrandContext(slug, brandMode = 'strict', env = process.env) {
  const mode = normalizeBrandMode(brandMode, 'off');
  if (!slug || mode === 'off') return '';
  const profile = readBrandProfile(slug, env);
  if (!profile) return `Brand Kit "${slug}" (${mode}): not found locally — run /hipster brand ingest <pdf|url|folder>`;
  const colors = [...profile.palette.primary, ...profile.palette.accent].slice(0, 5).join(',');
  const fonts = [...profile.typography.display.slice(0, 1), ...profile.typography.body.slice(0, 1)].filter(Boolean).join('/');
  const templates = [
    profile.assets.pptxMaster ? `pptx:${path.basename(profile.assets.pptxMaster)}` : '',
    profile.assets.docxReference ? `docx:${path.basename(profile.assets.docxReference)}` : '',
    profile.assets.logos.length ? `${profile.assets.logos.length} logo(s)` : '',
  ].filter(Boolean).join(', ');
  const parts = [
    `Active Brand [${profile.slug} · ${mode}]`,
    colors ? `colors(${colors})` : '',
    fonts ? `fonts(${fonts})` : '',
    templates ? `assets(${templates})` : '',
  ].filter(Boolean);
  return parts.join(' | ').slice(0, 240);
}

function formatBrandSummary(slug, brandMode = 'off', env = process.env) {
  const list = listBrandProfiles(env);
  if (!slug) {
    const saved = list.map((b) => `${b.slug} (${b.palette.primary.slice(0, 2).join(',') || 'no-hex'})`).join(', ') || 'none yet';
    return [
      'Hipster Local Brand System (~/.config/hipster/brands/)',
      '─'.repeat(72),
      `  Workspace Binding : unbound (flexible art direction + user taste memory active)`,
      `  Saved Brand Kits  : ${saved}`,
      `  Quick Start       : /hipster brand ingest <pdf|url|folder> [--name <slug>]`,
      '─'.repeat(72),
    ].join('\n');
  }
  const p = readBrandProfile(slug, env);
  if (!p) {
    return `Hipster Brand "${slug}" is bound (${brandMode}) in .hipster.json, but ~/.config/hipster/brands/${slug}.json is missing on this machine. Run /hipster brand ingest <pdf|url|folder> --name ${slug}.`;
  }
  return [
    `Hipster Local Brand Kit: ${p.name} (${p.slug})`,
    '─'.repeat(72),
    `  Adherence Mode   : ${brandMode.toUpperCase()} (${brandMode === 'strict' ? 'strict corporate lock — overrides personal taste' : brandMode === 'flexible' ? 'core palette/fonts anchored, layout stretch allowed' : 'disabled'})`,
    `  Source & Quality : ${p.sourceKind} · extraction confidence: ${p.extractionConfidence}`,
    `  Primary Colors   : ${p.palette.primary.join(', ') || 'none'}`,
    `  Accent Colors    : ${p.palette.accent.join(', ') || 'none'}`,
    `  Neutral Colors   : ${p.palette.neutral.join(', ') || 'none'}`,
    `  Typography       : display[${p.typography.display.join(', ') || 'unset'}] | body[${p.typography.body.join(', ') || 'unset'}] | mono[${p.typography.mono.join(', ') || 'unset'}]`,
    `  Local Assets     : ${p.assets.logos.length} logo(s)${p.assets.pptxMaster ? ` · pptx:${path.basename(p.assets.pptxMaster)}` : ''}${p.assets.docxReference ? ` · docx:${path.basename(p.assets.docxReference)}` : ''}`,
    `  Deck/Doc Defaults: ${p.layout.slideRatio} · margins ${p.layout.marginsIn}" · body >= ${p.layout.minSlideBodyPt}pt · <= ${p.layout.maxSlideWords} words/slide`,
    `  Saved Brand Kits : ${list.map((b) => b.slug).join(', ')}`,
    '─'.repeat(72),
  ].join('\n');
}

module.exports = {
  BRAND_SLUG_RE,
  ALLOWED_BRAND_MODES,
  LIMITS,
  normalizeBrandSlug,
  isValidBrandSlug,
  normalizeBrandMode,
  normalizeHex,
  isNeutralHex,
  colorMatchesBrand,
  sanitizeFontName,
  brandsDir,
  resolveBrandFilePath,
  sanitizeBrandProfile,
  readBrandProfile,
  writeBrandProfile,
  listBrandProfiles,
  allBrandHexColors,
  allBrandFonts,
  readZipEntriesSafe,
  extractBrandFromOoxmlBuffer,
  extractBrandFromPdfBuffer,
  extractBrandFromCssOrHtml,
  extractBrandFromTokensJson,
  extractBrandFromFolder,
  isPrivateOrReservedIp,
  resolveSafeTargetIp,
  fetchPublicUrlSafe,
  ingestBrandSource,
  checkTextContentAgainstBrand,
  verifyOoxmlArtifactAgainstBrand,
  verifyPdfArtifactAgainstBrand,
  verifyArtifactFileAgainstBrand,
  formatBrandContext,
  formatBrandSummary,
};

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    if (args.includes('--list')) {
      const list = listBrandProfiles(process.env);
      process.stdout.write(JSON.stringify(list.map((b) => ({ slug: b.slug, name: b.name, sourceKind: b.sourceKind, confidence: b.extractionConfidence })), null, 2) + '\n');
      return;
    }
    const ingestIdx = args.findIndex((a) => a === '--ingest' || a === '--analyze' || a === '--extract');
    if (ingestIdx >= 0) {
      const src = args[ingestIdx + 1];
      const nameIdx = args.indexOf('--name');
      const name = nameIdx >= 0 ? args[nameIdx + 1] : '';
      const saved = await ingestBrandSource(src, { name, root: process.cwd(), env: process.env });
      process.stdout.write(formatBrandSummary(saved.slug, 'strict', process.env) + '\n');
      return;
    }
    const verifyIdx = args.indexOf('--verify');
    if (verifyIdx >= 0) {
      const file = args[verifyIdx + 1];
      const brandIdx = args.indexOf('--brand');
      const modeIdx = args.indexOf('--mode');
      const slug = brandIdx >= 0 ? args[brandIdx + 1] : '';
      const mode = modeIdx >= 0 ? args[modeIdx + 1] : 'strict';
      const prof = readBrandProfile(slug, process.env);
      const res = verifyArtifactFileAgainstBrand(file, prof, mode, process.cwd());
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      process.exitCode = res.valid ? 0 : 1;
      return;
    }
    process.stdout.write(formatBrandSummary('', 'off', process.env) + '\n');
  })().catch((err) => {
    process.stderr.write(`hipster-brand error: ${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}

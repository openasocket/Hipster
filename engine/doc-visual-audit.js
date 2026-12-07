#!/usr/bin/env node
'use strict';
// Rendered Visual Deck & Document Gate (`engine/doc-visual-audit.js`) for PPTX/DOCX/PDF.
// Pairs structural/brand verification (`hooks/brand.js`) with real headless rasterization
// (`soffice` -> PDF -> `pdftoppm` -> PNGs under `.local/live-glass/docs/<run-id>/`) and
// pure-Node PNG scanline analysis (`zlib.inflateSync`) detecting near-blank pages (> 98.5%
// uniform background) and edge/margin clipping (non-background ink within <= 4px of border).
// Degrades cleanly to `status: "structural-only-no-renderer"` when renderers are absent,
// enforces `lib/fs-safe.js` symlink/path containment, uses `shell: false` + scrubbed env,
// and caps JSON stdout strictly at <= 8192 UTF-8 bytes.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

const {
  isPlainObject,
  makeSymlinkError,
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  readRegularFileBounded,
  writeAtomicNoFollow,
} = require('../lib/fs-safe');
const {
  readRegularBufferBoundedNoFollow,
} = require('./glass-analyzers');
const {
  MAX_STDOUT_BYTES,
  scrubString,
  scrubValue,
} = require('./datasets');
const {
  scrubChildEnv,
  findExecutable,
} = require('../scripts/install-tools');
const {
  LIMITS,
  isValidBrandSlug,
  normalizeBrandMode,
  resolveBrandFilePath,
  sanitizeBrandProfile,
  readZipEntriesSafe,
  verifyArtifactFileAgainstBrand,
} = require('../hooks/brand');

const SCHEMA_VERSION = 1;
const DEFAULT_DOC_ARTIFACT_DIR = '.local/live-glass/docs';
const DEFAULT_DPI = 150;
const DEFAULT_BLANK_THRESHOLD_PERCENT = 98.5;
const DEFAULT_EDGE_MARGIN_PX = 4;
const DEFAULT_COLOR_TOLERANCE = 12;
const DEFAULT_TIMEOUT_MS = 60000;
const MAX_ARTIFACT_BYTES = 25 * 1024 * 1024;
const MAX_PNG_BYTES = 32 * 1024 * 1024;
const MAX_PNG_DIM = 16384;
const MAX_PNG_PIXELS = 33554432;
const MAX_PNG_INFLATE_BYTES = 128 * 1024 * 1024;
const MAX_PAGES = 100;
const RUN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SUPPORTED_EXTENSIONS = Object.freeze(['.pptx', '.potx', '.docx', '.dotx', '.pdf']);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ADAM7_PASSES = Object.freeze([
  { x0: 0, y0: 0, dx: 8, dy: 8 },
  { x0: 4, y0: 0, dx: 8, dy: 8 },
  { x0: 0, y0: 4, dx: 4, dy: 8 },
  { x0: 2, y0: 0, dx: 4, dy: 4 },
  { x0: 0, y0: 2, dx: 2, dy: 4 },
  { x0: 1, y0: 0, dx: 2, dy: 2 },
  { x0: 0, y0: 1, dx: 1, dy: 2 },
]);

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
  return `doc-${ts}-${rand}`;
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

function sanitizeDisplayPath(targetPath, rootDir) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return scrubString(rel.replace(/\\/g, '/'), 160);
  }
  return scrubString(path.basename(targetPath), 160);
}

function detectDocumentFormat(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.pptx' || ext === '.potx') return { ext, format: 'pptx' };
  if (ext === '.docx' || ext === '.dotx') return { ext, format: 'docx' };
  if (ext === '.pdf') return { ext, format: 'pdf' };
  return { ext, format: '' };
}

function resolveDocArtifactRunDir({
  root = process.cwd(),
  artifactDir = DEFAULT_DOC_ARTIFACT_DIR,
  runId,
} = {}) {
  const resolvedRoot = path.resolve(root);
  const safeRunId = sanitizeRunId(runId);

  const rawArt = String(artifactDir || DEFAULT_DOC_ARTIFACT_DIR).trim() || DEFAULT_DOC_ARTIFACT_DIR;
  if (rawArt.includes('\0')) {
    throw makeError('INVALID_ARGS', 'artifactDir must not contain NUL bytes');
  }

  const artifactRoot = assertContainedPath(
    resolvedRoot,
    path.resolve(resolvedRoot, rawArt),
    'doc-visual artifact dir'
  );

  assertNoAncestorSymlinks(artifactRoot, 'doc-visual artifact dir', resolvedRoot);
  const artStat = assertNotSymlinkIfExists(artifactRoot, 'doc-visual artifact dir');
  if (artStat && !artStat.isDirectory()) {
    throw makeError('INVALID_ARTIFACT_DIR', 'doc-visual artifact path exists and is not a directory');
  }

  const runDir = path.join(artifactRoot, safeRunId);
  assertNoAncestorSymlinks(runDir, 'doc-visual run dir', resolvedRoot);
  const runStat = assertNotSymlinkIfExists(runDir, 'doc-visual run dir');
  if (runStat && !runStat.isDirectory()) {
    throw makeError('INVALID_ARTIFACT_DIR', 'doc-visual run path exists and is not a directory');
  }

  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  assertNoAncestorSymlinks(runDir, 'doc-visual run dir', resolvedRoot);
  assertNoSymlinksInTree(runDir, 'doc-visual run dir');

  const relRoot = path.relative(resolvedRoot, artifactRoot).replace(/\\/g, '/') || DEFAULT_DOC_ARTIFACT_DIR;
  const runRelDir = `${relRoot}/${safeRunId}`;

  return {
    runId: safeRunId,
    rootDir: resolvedRoot,
    artifactRoot,
    runDir,
    runRelDir,
  };
}

// ---------------------------------------------------------------------------
// Structural & Brand Verification (hooks/brand.js + lib/fs-safe.js preflight)
// ---------------------------------------------------------------------------

function loadBrandProfileSafe(slug, env = process.env) {
  if (!isValidBrandSlug(slug)) {
    throw makeError('INVALID_ARGS', `Invalid brand slug: "${scrubString(String(slug || ''), 48)}"`);
  }
  const brandPath = resolveBrandFilePath(slug, env);
  if (!brandPath) {
    throw makeError('INVALID_ARGS', `Invalid brand slug: "${scrubString(String(slug || ''), 48)}"`);
  }
  assertNoAncestorSymlinks(brandPath, 'brand profile');
  const st = assertNotSymlinkIfExists(brandPath, 'brand profile');
  if (!st) return null;
  const raw = readRegularFileBounded(brandPath, LIMITS.MAX_BRAND_JSON_BYTES, 'brand profile');
  return sanitizeBrandProfile(JSON.parse(raw));
}

function resolveBoundBrand({
  root = process.cwd(),
  brandSlug = '',
  brandMode = '',
  brandProfile = null,
  env = process.env,
} = {}) {
  const resolvedRoot = path.resolve(root);
  const explicitMode = brandMode ? normalizeBrandMode(brandMode, 'strict') : '';

  if (isPlainObject(brandProfile)) {
    return {
      source: 'injected',
      slug: brandProfile.slug || 'custom',
      mode: explicitMode || 'strict',
      profile: sanitizeBrandProfile(brandProfile),
    };
  }

  const trimmedSlug = String(brandSlug || '').trim();
  if (trimmedSlug) {
    const profile = loadBrandProfileSafe(trimmedSlug, env);
    if (!profile) {
      throw makeError('BRAND_NOT_FOUND', `Brand Kit "${scrubString(trimmedSlug, 48)}" not found locally`);
    }
    return {
      source: 'cli-flag',
      slug: profile.slug,
      mode: explicitMode || 'strict',
      profile,
    };
  }

  const hipsterJsonPath = path.join(resolvedRoot, '.hipster.json');
  assertNoAncestorSymlinks(hipsterJsonPath, '.hipster.json', resolvedRoot);
  const cfgStat = assertNotSymlinkIfExists(hipsterJsonPath, '.hipster.json');
  if (!cfgStat) {
    return { source: 'none', slug: null, mode: explicitMode || 'off', profile: null };
  }

  let cfg = null;
  try {
    const rawCfg = readRegularFileBounded(hipsterJsonPath, 64 * 1024, '.hipster.json', resolvedRoot);
    cfg = JSON.parse(rawCfg);
  } catch (err) {
    if (err && (err.code === 'ESYMLINK' || err.isSecurityError)) throw err;
    return { source: 'none', slug: null, mode: explicitMode || 'off', profile: null };
  }

  const boundSlug = cfg && typeof cfg.brand === 'string' ? cfg.brand.trim() : '';
  if (!boundSlug) {
    return { source: 'none', slug: null, mode: explicitMode || 'off', profile: null };
  }

  const resolvedMode = explicitMode || normalizeBrandMode(cfg.brandMode, 'strict');
  if (resolvedMode === 'off') {
    return { source: 'hipster-json', slug: boundSlug, mode: 'off', profile: null };
  }

  let profile = null;
  try {
    profile = loadBrandProfileSafe(boundSlug, env);
  } catch (err) {
    if (err && (err.code === 'ESYMLINK' || err.isSecurityError)) throw err;
    profile = null;
  }
  return {
    source: 'hipster-json',
    slug: boundSlug,
    mode: resolvedMode,
    profile,
  };
}

function auditDocumentStructural({
  filePath,
  buf,
  format,
  root,
  brand,
}) {
  const errors = [];
  const warnings = [];
  let pageOrSlideCount = 0;

  if (format === 'pptx' || format === 'docx') {
    try {
      const { entries, entryNames } = readZipEntriesSafe(buf, (name) => (
        /^ppt\/slides\/slide\d+\.xml$/i.test(name) ||
        /^ppt\/presentation\.xml$/i.test(name) ||
        /^word\/document\.xml$/i.test(name)
      ));
      if (format === 'pptx') {
        const slides = entryNames.filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name));
        pageOrSlideCount = slides.length;
        if (slides.length === 0 && !entries.has('ppt/presentation.xml')) {
          errors.push({
            rule: 'corrupt-ooxml',
            message: 'PPTX archive missing presentation.xml and slide XML entries',
          });
        }
      } else {
        pageOrSlideCount = entries.has('word/document.xml') ? 1 : 0;
        if (!entries.has('word/document.xml')) {
          errors.push({
            rule: 'corrupt-ooxml',
            message: 'DOCX archive missing word/document.xml',
          });
        }
      }
    } catch (err) {
      errors.push({
        rule: 'corrupt-ooxml',
        message: scrubString(err && err.message ? err.message : 'Invalid OOXML archive', 180),
      });
    }
  } else if (format === 'pdf') {
    const head = buf.subarray(0, Math.min(buf.length, 1024)).toString('latin1');
    if (!head.includes('%PDF-')) {
      errors.push({
        rule: 'corrupt-pdf',
        message: 'PDF file missing %PDF- header signature within first 1024 bytes',
      });
    }
  }

  let brandResult = null;
  if (brand && brand.profile && brand.mode !== 'off' && errors.length === 0) {
    const res = verifyArtifactFileAgainstBrand(filePath, brand.profile, brand.mode, root);
    brandResult = {
      valid: Boolean(res.valid),
      mode: res.mode,
      surface: res.surface,
      slidesChecked: res.slidesChecked || 0,
      errorCount: Array.isArray(res.errors) ? res.errors.length : 0,
      warningCount: Array.isArray(res.warnings) ? res.warnings.length : 0,
    };
    if (res.slidesChecked && pageOrSlideCount === 0) {
      pageOrSlideCount = res.slidesChecked;
    }
    for (const e of (Array.isArray(res.errors) ? res.errors : [])) {
      errors.push({
        rule: e.kind || 'brand-error',
        file: scrubString(String(e.file || ''), 64),
        message: scrubString(String(e.message || ''), 180),
      });
    }
    for (const w of (Array.isArray(res.warnings) ? res.warnings : [])) {
      warnings.push({
        rule: w.kind || 'brand-warning',
        file: scrubString(String(w.file || ''), 64),
        message: scrubString(String(w.message || ''), 180),
      });
    }
  }

  return {
    pass: errors.length === 0,
    format,
    pageOrSlideCount,
    brand: brandResult,
    errors,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Headless Conversion & Rasterization (soffice -> PDF -> pdftoppm -> PNG)
// ---------------------------------------------------------------------------

function buildInstallHint(missingTools = [], platform = process.platform) {
  if (!missingTools || missingTools.length === 0) return null;
  const baseCmd = 'node scripts/install-tools.js --category docs-visual';
  if (platform === 'darwin') {
    const pkgs = [];
    if (missingTools.includes('pdftoppm')) pkgs.push('brew install poppler');
    if (missingTools.includes('soffice')) pkgs.push('brew install --cask libreoffice');
    return `Install missing renderer(s) (${missingTools.join(', ')}) via \`${baseCmd}\`${pkgs.length ? ` or: ${pkgs.join(' && ')}` : ''}`;
  }
  if (platform === 'win32') {
    return `Install missing renderer(s) (${missingTools.join(', ')}) via \`${baseCmd}\` (LibreOffice + Poppler)`;
  }
  return `Install missing renderer(s) (${missingTools.join(', ')}) via \`${baseCmd}\` (libreoffice + poppler-utils)`;
}

function detectRenderers({
  format,
  sofficeBin = null,
  pdftoppmBin = null,
  disableRenderers = false,
  env = process.env,
  includeDefaultDirs = true,
  platform = process.platform,
} = {}) {
  const needsSoffice = format === 'pptx' || format === 'docx';
  const needsPdftoppm = true;

  if (disableRenderers) {
    const missing = [];
    if (needsSoffice) missing.push('soffice');
    if (needsPdftoppm) missing.push('pdftoppm');
    return {
      ready: false,
      needsSoffice,
      needsPdftoppm,
      sofficePath: null,
      pdftoppmPath: null,
      missing,
      installHint: buildInstallHint(missing, platform),
    };
  }

  const resolvedSoffice = needsSoffice
    ? (sofficeBin ||
        findExecutable('soffice', env, { includeDefaultDirs, platform }) ||
        findExecutable('libreoffice', env, { includeDefaultDirs, platform }))
    : null;
  const resolvedPdftoppm = pdftoppmBin || findExecutable('pdftoppm', env, { includeDefaultDirs, platform });

  const missing = [];
  if (needsSoffice && !resolvedSoffice) missing.push('soffice');
  if (needsPdftoppm && !resolvedPdftoppm) missing.push('pdftoppm');

  return {
    ready: missing.length === 0,
    needsSoffice,
    needsPdftoppm,
    sofficePath: resolvedSoffice || null,
    pdftoppmPath: resolvedPdftoppm || null,
    missing,
    installHint: buildInstallHint(missing, platform),
  };
}

function parsePageSortIndex(fileName) {
  const m = /-(\d+)\.png$/i.exec(fileName);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

function convertOfficeToPdf({
  inputPath,
  runDir,
  sofficeBin,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  env = process.env,
  spawnSync: spawnFn = spawnSync,
}) {
  assertNoSymlinksInTree(runDir, 'doc-visual run dir');
  const convertDir = path.join(runDir, 'converted');
  assertNotSymlinkIfExists(convertDir, 'soffice converted dir');
  fs.mkdirSync(convertDir, { recursive: true, mode: 0o700 });
  assertNoSymlinksInTree(convertDir, 'soffice converted dir');

  const profileDir = fs.mkdtempSync(path.join(runDir, '.lo-profile-'));
  try {
    if (process.platform !== 'win32') {
      try { fs.chmodSync(profileDir, 0o700); } catch {}
    }
    const profileUrl = pathToFileURL(profileDir).href;
    const args = [
      `-env:UserInstallation=${profileUrl}`,
      '--headless',
      '--norestore',
      '--nolockcheck',
      '--convert-to',
      'pdf',
      '--outdir',
      convertDir,
      inputPath,
    ];

    const res = spawnFn(sofficeBin, args, {
      shell: false,
      encoding: 'utf8',
      env: scrubChildEnv(env),
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });

    if (!res || res.error || res.status !== 0) {
      const detail = res && res.error
        ? res.error.message
        : ((res && res.stderr) || (res && res.stdout) || `exit status ${res ? res.status : 'unknown'}`);
      throw makeError(
        'SOFFICE_FAILED',
        `soffice PDF conversion failed: ${scrubString(String(detail || '').trim(), 200)}`
      );
    }

    assertNoSymlinksInTree(convertDir, 'soffice output dir');
    const stem = path.basename(inputPath, path.extname(inputPath));
    const expectedPdf = path.join(convertDir, `${stem}.pdf`);
    let pdfPath = null;
    if (fs.existsSync(expectedPdf)) {
      pdfPath = expectedPdf;
    } else {
      const pdfs = fs.readdirSync(convertDir).filter((name) => /\.pdf$/i.test(name)).sort();
      if (pdfs.length > 0) {
        pdfPath = path.join(convertDir, pdfs[0]);
      }
    }
    if (!pdfPath) {
      throw makeError('SOFFICE_NO_OUTPUT', 'soffice completed without producing a PDF file');
    }
    const st = assertNotSymlinkIfExists(pdfPath, 'converted PDF');
    if (!st || !st.isFile()) {
      throw makeError('SOFFICE_NO_OUTPUT', 'soffice output PDF is not a regular file');
    }
    return pdfPath;
  } finally {
    try {
      const st = fs.lstatSync(profileDir);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        fs.rmSync(profileDir, { recursive: true, force: true });
      }
    } catch {}
  }
}

function rasterizePdfToPngs({
  pdfPath,
  runDir,
  pdftoppmBin,
  dpi = DEFAULT_DPI,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  env = process.env,
  spawnSync: spawnFn = spawnSync,
}) {
  assertNoSymlinksInTree(runDir, 'doc-visual run dir');
  const pagePrefix = path.join(runDir, 'page');
  const args = ['-png', '-r', String(dpi), pdfPath, pagePrefix];

  const res = spawnFn(pdftoppmBin, args, {
    shell: false,
    encoding: 'utf8',
    env: scrubChildEnv(env),
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
  });

  if (!res || res.error || res.status !== 0) {
    const detail = res && res.error
      ? res.error.message
      : ((res && res.stderr) || (res && res.stdout) || `exit status ${res ? res.status : 'unknown'}`);
    throw makeError(
      'PDFTOPPM_FAILED',
      `pdftoppm rasterization failed: ${scrubString(String(detail || '').trim(), 200)}`
    );
  }

  assertNoSymlinksInTree(runDir, 'doc-visual run dir');
  const pngNames = fs.readdirSync(runDir)
    .filter((name) => /\.png$/i.test(name))
    .sort((a, b) => {
      const idxDiff = parsePageSortIndex(a) - parsePageSortIndex(b);
      return idxDiff !== 0 ? idxDiff : a.localeCompare(b);
    });

  const pngPaths = [];
  for (const name of pngNames) {
    const full = path.join(runDir, name);
    const st = assertNotSymlinkIfExists(full, 'rendered page PNG');
    if (st && st.isFile()) {
      pngPaths.push(full);
    }
  }
  if (pngPaths.length === 0) {
    throw makeError('PDFTOPPM_NO_OUTPUT', 'pdftoppm completed without producing any PNG pages');
  }
  return pngPaths;
}

// ---------------------------------------------------------------------------
// Pure-Node PNG Decoder & Visual Quality Analyzer (zlib.inflateSync)
// ---------------------------------------------------------------------------

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilterPngScanlines(inflated, width, height, bpp, bytesPerPixelSampleRow, offsetStart = 0) {
  const rowStride = bytesPerPixelSampleRow(width);
  const expectedBytes = height * (1 + rowStride);
  if (offsetStart + expectedBytes > inflated.length) {
    throw makeError('PNG_TRUNCATED', 'Inflated PNG scanlines shorter than expected');
  }

  const out = Buffer.allocUnsafe(height * rowStride);
  let srcOff = offsetStart;
  let dstOff = 0;

  for (let y = 0; y < height; y += 1) {
    const filterType = inflated[srcOff];
    srcOff += 1;
    const prevRowOff = dstOff - rowStride;

    for (let x = 0; x < rowStride; x += 1) {
      const raw = inflated[srcOff + x];
      const left = x >= bpp ? out[dstOff + x - bpp] : 0;
      const up = y > 0 ? out[prevRowOff + x] : 0;
      const upLeft = (y > 0 && x >= bpp) ? out[prevRowOff + x - bpp] : 0;

      let val;
      if (filterType === 0) {
        val = raw;
      } else if (filterType === 1) {
        val = (raw + left) & 0xff;
      } else if (filterType === 2) {
        val = (raw + up) & 0xff;
      } else if (filterType === 3) {
        val = (raw + ((left + up) >> 1)) & 0xff;
      } else if (filterType === 4) {
        val = (raw + paethPredictor(left, up, upLeft)) & 0xff;
      } else {
        throw makeError('PNG_INVALID_FILTER', `Unsupported PNG scanline filter type: ${filterType}`);
      }
      out[dstOff + x] = val;
    }

    srcOff += rowStride;
    dstOff += rowStride;
  }

  return { rawPixels: out, rowStride, nextOffset: srcOff };
}

function readSampleValue(rowBuf, rowOffset, pixelIdx, channelIdx, channels, bitDepth) {
  if (bitDepth === 8) {
    return rowBuf[rowOffset + pixelIdx * channels + channelIdx];
  }
  if (bitDepth === 16) {
    return rowBuf[rowOffset + (pixelIdx * channels + channelIdx) * 2];
  }
  const bitPos = pixelIdx * bitDepth;
  const byteVal = rowBuf[rowOffset + (bitPos >> 3)];
  const shift = 8 - bitDepth - (bitPos & 7);
  const mask = (1 << bitDepth) - 1;
  const sample = (byteVal >> shift) & mask;
  if (bitDepth === 1) return sample ? 255 : 0;
  if (bitDepth === 2) return sample * 85;
  if (bitDepth === 4) return sample * 17;
  return sample;
}

function readPaletteIndex(rowBuf, rowOffset, pixelIdx, bitDepth) {
  if (bitDepth === 8) return rowBuf[rowOffset + pixelIdx];
  const bitPos = pixelIdx * bitDepth;
  const byteVal = rowBuf[rowOffset + (bitPos >> 3)];
  const shift = 8 - bitDepth - (bitPos & 7);
  const mask = (1 << bitDepth) - 1;
  return (byteVal >> shift) & mask;
}

function writeRgbaPixel(rgbaOut, dstIdx, r, g, b, a) {
  if (a < 255) {
    const alpha = a / 255;
    const inv = 1 - alpha;
    rgbaOut[dstIdx] = Math.round(r * alpha + 255 * inv);
    rgbaOut[dstIdx + 1] = Math.round(g * alpha + 255 * inv);
    rgbaOut[dstIdx + 2] = Math.round(b * alpha + 255 * inv);
    rgbaOut[dstIdx + 3] = 255;
    return;
  }
  rgbaOut[dstIdx] = r;
  rgbaOut[dstIdx + 1] = g;
  rgbaOut[dstIdx + 2] = b;
  rgbaOut[dstIdx + 3] = 255;
}

function decodePngBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33) {
    throw makeError('PNG_INVALID', 'Invalid PNG buffer (too short)');
  }
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw makeError('PNG_INVALID', 'Invalid PNG signature');
  }

  let offset = 8;
  let ihdr = null;
  let plte = null;
  let trns = null;
  const idatChunks = [];
  let seenIend = false;

  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (len > 0x7fffffff || dataEnd + 4 > buf.length) {
      throw makeError('PNG_CORRUPT', `Truncated PNG chunk "${scrubString(type, 8)}"`);
    }
    const data = buf.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;

    if (type === 'IHDR') {
      if (len !== 13 || ihdr) {
        throw makeError('PNG_CORRUPT', 'Invalid or duplicate PNG IHDR chunk');
      }
      ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
    } else if (type === 'PLTE') {
      if (len === 0 || len % 3 !== 0) {
        throw makeError('PNG_CORRUPT', 'Invalid PNG PLTE chunk length');
      }
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      seenIend = true;
      break;
    }
  }

  if (!ihdr || !seenIend || idatChunks.length === 0) {
    throw makeError('PNG_CORRUPT', 'PNG missing required IHDR, IDAT, or IEND chunk');
  }

  const { width, height, bitDepth, colorType, compression, filter, interlace } = ihdr;
  if (width <= 0 || height <= 0 || width > MAX_PNG_DIM || height > MAX_PNG_DIM || width * height > MAX_PNG_PIXELS) {
    throw makeError('PNG_DIMENSIONS_EXCEEDED', `PNG dimensions ${width}x${height} exceed safety limits`);
  }
  if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
    throw makeError('PNG_UNSUPPORTED', 'Unsupported PNG compression, filter, or interlace method');
  }

  const channelsByType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const allowedDepthsByType = {
    0: [1, 2, 4, 8, 16],
    2: [8, 16],
    3: [1, 2, 4, 8],
    4: [8, 16],
    6: [8, 16],
  };
  const channels = channelsByType[colorType];
  const allowedDepths = allowedDepthsByType[colorType];
  if (!channels || !allowedDepths || !allowedDepths.includes(bitDepth)) {
    throw makeError('PNG_UNSUPPORTED', `Unsupported PNG colorType=${colorType} bitDepth=${bitDepth}`);
  }
  if (colorType === 3 && !plte) {
    throw makeError('PNG_CORRUPT', 'Indexed PNG missing PLTE chunk');
  }

  const bpp = Math.max(1, Math.ceil((channels * bitDepth) / 8));
  const rowByteLen = (w) => Math.ceil((w * channels * bitDepth) / 8);

  let expectedInflatedBytes = 0;
  if (interlace === 0) {
    expectedInflatedBytes = height * (1 + rowByteLen(width));
  } else {
    for (const pass of ADAM7_PASSES) {
      if (width <= pass.x0 || height <= pass.y0) continue;
      const pw = Math.ceil((width - pass.x0) / pass.dx);
      const ph = Math.ceil((height - pass.y0) / pass.dy);
      expectedInflatedBytes += ph * (1 + rowByteLen(pw));
    }
  }
  if (expectedInflatedBytes <= 0 || expectedInflatedBytes > MAX_PNG_INFLATE_BYTES) {
    throw makeError('PNG_TOO_LARGE', 'Inflated PNG payload exceeds safety bound');
  }

  const idatBuf = idatChunks.length === 1 ? idatChunks[0] : Buffer.concat(idatChunks);
  let inflated;
  try {
    inflated = zlib.inflateSync(idatBuf, { maxOutputLength: expectedInflatedBytes + 1024 });
  } catch (err) {
    throw makeError('PNG_INFLATE_FAILED', `PNG zlib inflate failed: ${scrubString(err && err.message ? err.message : '', 120)}`);
  }

  const rgba = new Uint8Array(width * height * 4);

  const decodePass = (pw, ph, x0, y0, dx, dy, rawOffset) => {
    const { rawPixels, rowStride, nextOffset } = unfilterPngScanlines(inflated, pw, ph, bpp, rowByteLen, rawOffset);
    for (let py = 0; py < ph; py += 1) {
      const y = y0 + py * dy;
      const srcRowOff = py * rowStride;
      for (let px = 0; px < pw; px += 1) {
        const x = x0 + px * dx;
        const dstIdx = (y * width + x) * 4;
        if (colorType === 0) {
          const gray = readSampleValue(rawPixels, srcRowOff, px, 0, 1, bitDepth);
          writeRgbaPixel(rgba, dstIdx, gray, gray, gray, 255);
        } else if (colorType === 2) {
          const r = readSampleValue(rawPixels, srcRowOff, px, 0, 3, bitDepth);
          const g = readSampleValue(rawPixels, srcRowOff, px, 1, 3, bitDepth);
          const b = readSampleValue(rawPixels, srcRowOff, px, 2, 3, bitDepth);
          writeRgbaPixel(rgba, dstIdx, r, g, b, 255);
        } else if (colorType === 3) {
          const idx = readPaletteIndex(rawPixels, srcRowOff, px, bitDepth);
          const pOff = idx * 3;
          const r = pOff + 2 < plte.length ? plte[pOff] : 0;
          const g = pOff + 2 < plte.length ? plte[pOff + 1] : 0;
          const b = pOff + 2 < plte.length ? plte[pOff + 2] : 0;
          const a = trns && idx < trns.length ? trns[idx] : 255;
          writeRgbaPixel(rgba, dstIdx, r, g, b, a);
        } else if (colorType === 4) {
          const gray = readSampleValue(rawPixels, srcRowOff, px, 0, 2, bitDepth);
          const a = readSampleValue(rawPixels, srcRowOff, px, 1, 2, bitDepth);
          writeRgbaPixel(rgba, dstIdx, gray, gray, gray, a);
        } else if (colorType === 6) {
          const r = readSampleValue(rawPixels, srcRowOff, px, 0, 4, bitDepth);
          const g = readSampleValue(rawPixels, srcRowOff, px, 1, 4, bitDepth);
          const b = readSampleValue(rawPixels, srcRowOff, px, 2, 4, bitDepth);
          const a = readSampleValue(rawPixels, srcRowOff, px, 3, 4, bitDepth);
          writeRgbaPixel(rgba, dstIdx, r, g, b, a);
        }
      }
    }
    return nextOffset;
  };

  if (interlace === 0) {
    decodePass(width, height, 0, 0, 1, 1, 0);
  } else {
    let off = 0;
    for (const pass of ADAM7_PASSES) {
      if (width <= pass.x0 || height <= pass.y0) continue;
      const pw = Math.ceil((width - pass.x0) / pass.dx);
      const ph = Math.ceil((height - pass.y0) / pass.dy);
      off = decodePass(pw, ph, pass.x0, pass.y0, pass.dx, pass.dy, off);
    }
  }

  return { width, height, bitDepth, colorType, interlace, rgba };
}

function rgbToHex(r, g, b) {
  const hex2 = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${hex2(r)}${hex2(g)}${hex2(b)}`.toUpperCase();
}

function analyzePngBuffer(buf, options = {}) {
  const blankThresholdPercent = Number.isFinite(Number(options.blankThresholdPercent))
    ? Number(options.blankThresholdPercent)
    : DEFAULT_BLANK_THRESHOLD_PERCENT;
  const edgeMarginPx = Number.isFinite(Number(options.edgeMarginPx))
    ? Math.max(1, Math.floor(Number(options.edgeMarginPx)))
    : DEFAULT_EDGE_MARGIN_PX;
  const colorTolerance = Number.isFinite(Number(options.colorTolerance))
    ? Math.max(0, Math.floor(Number(options.colorTolerance)))
    : DEFAULT_COLOR_TOLERANCE;
  const pageNumber = Number.isInteger(options.pageNumber) ? options.pageNumber : 1;
  const pageLabel = String(options.fileLabel || `page-${pageNumber}.png`);
  const allowFullBleedCover = options.allowFullBleedCover !== false;
  const isCoverSlide = options.isCoverSlide !== undefined
    ? Boolean(options.isCoverSlide)
    : pageNumber === 1;

  const decoded = decodePngBuffer(buf);
  const { width, height, rgba } = decoded;
  const totalPixels = width * height;

  // Pass 1: 32x32x32 quantized RGB histogram to locate dominant background color
  const histCounts = new Int32Array(32768);
  const sumR = new Float64Array(32768);
  const sumG = new Float64Array(32768);
  const sumB = new Float64Array(32768);

  let bestBucket = 0;
  let bestCount = -1;
  for (let p = 0; p < totalPixels; p += 1) {
    const idx = p * 4;
    const r = rgba[idx];
    const g = rgba[idx + 1];
    const b = rgba[idx + 2];
    const bucket = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    const nextCount = histCounts[bucket] + 1;
    histCounts[bucket] = nextCount;
    sumR[bucket] += r;
    sumG[bucket] += g;
    sumB[bucket] += b;
    if (nextCount > bestCount) {
      bestCount = nextCount;
      bestBucket = bucket;
    }
  }

  const bgR = Math.round(sumR[bestBucket] / Math.max(1, bestCount));
  const bgG = Math.round(sumG[bestBucket] / Math.max(1, bestCount));
  const bgB = Math.round(sumB[bestBucket] / Math.max(1, bestCount));
  const backgroundHex = rgbToHex(bgR, bgG, bgB);

  const isBgAt = (x, y) => {
    const idx = (y * width + x) * 4;
    return (
      Math.abs(rgba[idx] - bgR) <= colorTolerance &&
      Math.abs(rgba[idx + 1] - bgG) <= colorTolerance &&
      Math.abs(rgba[idx + 2] - bgB) <= colorTolerance
    );
  };

  // Pass 2: Uniform background coverage + edge/margin clipping detection
  const useFullEdgeMargin = width > edgeMarginPx * 2 && height > edgeMarginPx * 2;
  const effectiveMargin = useFullEdgeMargin ? edgeMarginPx : 1;
  let uniformPixels = 0;
  let edgeInkPixels = 0;
  const edgeCounts = { top: 0, right: 0, bottom: 0, left: 0 };

  for (let y = 0; y < height; y += 1) {
    const isTop = y < effectiveMargin;
    const isBottom = y >= height - effectiveMargin;
    for (let x = 0; x < width; x += 1) {
      if (isBgAt(x, y)) {
        uniformPixels += 1;
      } else {
        const isLeft = x < effectiveMargin;
        const isRight = x >= width - effectiveMargin;
        if (isTop || isBottom || isLeft || isRight) {
          edgeInkPixels += 1;
          if (isTop) edgeCounts.top += 1;
          if (isRight) edgeCounts.right += 1;
          if (isBottom) edgeCounts.bottom += 1;
          if (isLeft) edgeCounts.left += 1;
        }
      }
    }
  }

  // Pass 3: Full-bleed cover slide awareness (prevents false positives on intentional bleed covers)
  let isFullBleedCover = false;
  let fullBleedEdges = [];

  if (allowFullBleedCover && isCoverSlide && edgeInkPixels > 0 && width >= 20 && height >= 20) {
    const inwardTol = Math.max(24, colorTolerance * 2);
    const matchesInward = (x, y, ix, iy) => {
      const idxA = (y * width + x) * 4;
      const idxB = (iy * width + ix) * 4;
      return (
        Math.abs(rgba[idxA] - rgba[idxB]) <= inwardTol &&
        Math.abs(rgba[idxA + 1] - rgba[idxB + 1]) <= inwardTol &&
        Math.abs(rgba[idxA + 2] - rgba[idxB + 2]) <= inwardTol
      );
    };

    const outerStats = {
      top: { total: width, nonBg: 0 },
      bottom: { total: width, nonBg: 0 },
      left: { total: height, nonBg: 0 },
      right: { total: height, nonBg: 0 },
    };
    const stripStats = {
      top: { nonBg: 0, continuous: 0 },
      bottom: { nonBg: 0, continuous: 0 },
      left: { nonBg: 0, continuous: 0 },
      right: { nonBg: 0, continuous: 0 },
    };

    for (let x = 0; x < width; x += 1) {
      if (!isBgAt(x, 0)) outerStats.top.nonBg += 1;
      if (!isBgAt(x, height - 1)) outerStats.bottom.nonBg += 1;
      for (let y = 0; y < effectiveMargin; y += 1) {
        if (!isBgAt(x, y)) {
          stripStats.top.nonBg += 1;
          if (matchesInward(x, y, x, effectiveMargin)) stripStats.top.continuous += 1;
        }
      }
      for (let y = height - effectiveMargin; y < height; y += 1) {
        if (!isBgAt(x, y)) {
          stripStats.bottom.nonBg += 1;
          if (matchesInward(x, y, x, height - 1 - effectiveMargin)) stripStats.bottom.continuous += 1;
        }
      }
    }

    for (let y = 0; y < height; y += 1) {
      if (!isBgAt(0, y)) outerStats.left.nonBg += 1;
      if (!isBgAt(width - 1, y)) outerStats.right.nonBg += 1;
      for (let x = 0; x < effectiveMargin; x += 1) {
        if (!isBgAt(x, y)) {
          stripStats.left.nonBg += 1;
          if (matchesInward(x, y, effectiveMargin, y)) stripStats.left.continuous += 1;
        }
      }
      for (let x = width - effectiveMargin; x < width; x += 1) {
        if (!isBgAt(x, y)) {
          stripStats.right.nonBg += 1;
          if (matchesInward(x, y, width - 1 - effectiveMargin, y)) stripStats.right.continuous += 1;
        }
      }
    }

    const outerCov = {
      top: outerStats.top.nonBg / outerStats.top.total,
      right: outerStats.right.nonBg / outerStats.right.total,
      bottom: outerStats.bottom.nonBg / outerStats.bottom.total,
      left: outerStats.left.nonBg / outerStats.left.total,
    };
    const contRatio = {
      top: stripStats.top.nonBg > 0 ? stripStats.top.continuous / stripStats.top.nonBg : 0,
      right: stripStats.right.nonBg > 0 ? stripStats.right.continuous / stripStats.right.nonBg : 0,
      bottom: stripStats.bottom.nonBg > 0 ? stripStats.bottom.continuous / stripStats.bottom.nonBg : 0,
      left: stripStats.left.nonBg > 0 ? stripStats.left.continuous / stripStats.left.nonBg : 0,
    };

    const allEdgesBleed = ['top', 'right', 'bottom', 'left'].every((e) => outerCov[e] >= 0.85);
    const totalOuterNonBg = outerStats.top.nonBg + outerStats.right.nonBg + outerStats.bottom.nonBg + outerStats.left.nonBg;
    const totalOuterPx = outerStats.top.total + outerStats.right.total + outerStats.bottom.total + outerStats.left.total;
    const totalStripNonBg = stripStats.top.nonBg + stripStats.right.nonBg + stripStats.bottom.nonBg + stripStats.left.nonBg;
    const totalStripCont = stripStats.top.continuous + stripStats.right.continuous + stripStats.bottom.continuous + stripStats.left.continuous;
    const perimeterFullBleed =
      totalOuterNonBg / totalOuterPx >= 0.75 &&
      totalStripNonBg > 0 &&
      totalStripCont / totalStripNonBg >= 0.85;

    if (allEdgesBleed || perimeterFullBleed) {
      isFullBleedCover = true;
      fullBleedEdges = ['top', 'right', 'bottom', 'left'];
      edgeCounts.top = 0;
      edgeCounts.right = 0;
      edgeCounts.bottom = 0;
      edgeCounts.left = 0;
      edgeInkPixels = 0;
    } else {
      const primaryEdges = new Set(
        ['top', 'right', 'bottom', 'left'].filter((e) => outerCov[e] >= 0.90 && contRatio[e] >= 0.85)
      );

      if (primaryEdges.size > 0) {
        isFullBleedCover = true;
        fullBleedEdges = ['top', 'right', 'bottom', 'left'].filter((e) => primaryEdges.has(e));

        const markExemptHorizontal = (yStart, yEnd, inwardY) => {
          const exemptCols = new Uint8Array(width);
          const colHasBleedInk = (x) => {
            let nonBg = 0;
            for (let y = yStart; y < yEnd; y += 1) {
              if (!isBgAt(x, y)) {
                nonBg += 1;
                if (!matchesInward(x, y, x, inwardY)) return false;
              }
            }
            return nonBg > 0;
          };
          if (primaryEdges.has('left')) {
            for (let x = 0; x < width && colHasBleedInk(x); x += 1) exemptCols[x] = 1;
          }
          if (primaryEdges.has('right')) {
            for (let x = width - 1; x >= 0 && colHasBleedInk(x); x -= 1) exemptCols[x] = 1;
          }
          return exemptCols;
        };

        const markExemptVertical = (xStart, xEnd, inwardX) => {
          const exemptRows = new Uint8Array(height);
          const rowHasBleedInk = (y) => {
            let nonBg = 0;
            for (let x = xStart; x < xEnd; x += 1) {
              if (!isBgAt(x, y)) {
                nonBg += 1;
                if (!matchesInward(x, y, inwardX, y)) return false;
              }
            }
            return nonBg > 0;
          };
          if (primaryEdges.has('top')) {
            for (let y = 0; y < height && rowHasBleedInk(y); y += 1) exemptRows[y] = 1;
          }
          if (primaryEdges.has('bottom')) {
            for (let y = height - 1; y >= 0 && rowHasBleedInk(y); y -= 1) exemptRows[y] = 1;
          }
          return exemptRows;
        };

        const exemptTopCols = primaryEdges.has('top') ? null : markExemptHorizontal(0, effectiveMargin, effectiveMargin);
        const exemptBottomCols = primaryEdges.has('bottom') ? null : markExemptHorizontal(height - effectiveMargin, height, height - 1 - effectiveMargin);
        const exemptLeftRows = primaryEdges.has('left') ? null : markExemptVertical(0, effectiveMargin, effectiveMargin);
        const exemptRightRows = primaryEdges.has('right') ? null : markExemptVertical(width - effectiveMargin, width, width - 1 - effectiveMargin);

        let remEdgeInk = 0;
        const remCounts = { top: 0, right: 0, bottom: 0, left: 0 };
        for (let y = 0; y < height; y += 1) {
          const isTop = y < effectiveMargin;
          const isBottom = y >= height - effectiveMargin;
          for (let x = 0; x < width; x += 1) {
            const isLeft = x < effectiveMargin;
            const isRight = x >= width - effectiveMargin;
            if (!isTop && !isBottom && !isLeft && !isRight) continue;
            if (isBgAt(x, y)) continue;

            const topBleed = isTop && (primaryEdges.has('top') || (exemptTopCols && exemptTopCols[x] === 1));
            const bottomBleed = isBottom && (primaryEdges.has('bottom') || (exemptBottomCols && exemptBottomCols[x] === 1));
            const leftBleed = isLeft && (primaryEdges.has('left') || (exemptLeftRows && exemptLeftRows[y] === 1));
            const rightBleed = isRight && (primaryEdges.has('right') || (exemptRightRows && exemptRightRows[y] === 1));

            const unexemptTop = isTop && !topBleed;
            const unexemptBottom = isBottom && !bottomBleed;
            const unexemptLeft = isLeft && !leftBleed;
            const unexemptRight = isRight && !rightBleed;
            if (unexemptTop || unexemptBottom || unexemptLeft || unexemptRight) {
              remEdgeInk += 1;
              if (unexemptTop) remCounts.top += 1;
              if (unexemptRight) remCounts.right += 1;
              if (unexemptBottom) remCounts.bottom += 1;
              if (unexemptLeft) remCounts.left += 1;
            }
          }
        }
        edgeInkPixels = remEdgeInk;
        edgeCounts.top = remCounts.top;
        edgeCounts.right = remCounts.right;
        edgeCounts.bottom = remCounts.bottom;
        edgeCounts.left = remCounts.left;
      }
    }
  }

  const uniformPercent = round((uniformPixels / totalPixels) * 100, 2);
  const inkPixels = totalPixels - uniformPixels;
  const isNearBlank = uniformPercent > blankThresholdPercent;
  const clippedEdges = ['top', 'right', 'bottom', 'left'].filter((edge) => edgeCounts[edge] > 0);
  const hasEdgeClipping = edgeInkPixels > 0;

  const findings = [];
  if (isNearBlank) {
    findings.push({
      rule: 'doc-near-blank-page',
      severity: 'error',
      page: pageNumber,
      file: pageLabel,
      message: `Page ${pageNumber} (${pageLabel}) is near-blank: ${uniformPercent}% uniform ${backgroundHex} (> ${blankThresholdPercent}% limit)`,
    });
  }
  if (hasEdgeClipping) {
    findings.push({
      rule: 'doc-edge-margin-clipping',
      severity: 'error',
      page: pageNumber,
      file: pageLabel,
      message: `Page ${pageNumber} (${pageLabel}) has ${edgeInkPixels} non-background pixel(s) within <= ${effectiveMargin}px of ${clippedEdges.join(',')} edge(s)`,
    });
  }

  return {
    page: pageNumber,
    file: pageLabel,
    width,
    height,
    totalPixels,
    backgroundHex,
    uniformPercent,
    inkPixels,
    isNearBlank,
    isFullBleedCover,
    fullBleedEdges,
    edgeInkPixels,
    clippedEdges,
    hasEdgeClipping,
    pass: findings.length === 0,
    findings,
  };
}

function analyzePngFile(filePath, options = {}) {
  const stopDir = options.stopDir || null;
  const buf = readRegularBufferBoundedNoFollow(filePath, MAX_PNG_BYTES, 'rendered page PNG', stopDir);
  return analyzePngBuffer(buf, {
    ...options,
    fileLabel: options.fileLabel || path.basename(filePath),
  });
}

// ---------------------------------------------------------------------------
// Main Orchestrator: auditDocument
// ---------------------------------------------------------------------------

function auditDocument(options = {}) {
  const {
    file,
    root = process.cwd(),
    artifactDir = DEFAULT_DOC_ARTIFACT_DIR,
    runId,
    brandSlug = '',
    brandMode = '',
    brandProfile = null,
    dpi = DEFAULT_DPI,
    blankThresholdPercent = DEFAULT_BLANK_THRESHOLD_PERCENT,
    edgeMarginPx = DEFAULT_EDGE_MARGIN_PX,
    colorTolerance = DEFAULT_COLOR_TOLERANCE,
    maxPages = MAX_PAGES,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    disableRenderers = false,
    sofficeBin = null,
    pdftoppmBin = null,
    env = process.env,
    includeDefaultDirs = true,
    spawnSync: spawnFn = spawnSync,
  } = options;

  if (typeof file !== 'string' || !file.trim() || file.includes('\0')) {
    throw makeError('INVALID_ARGS', 'Provide a valid document path (.pptx, .potx, .docx, .dotx, or .pdf)');
  }

  const safeDpi = Number(dpi);
  if (!Number.isFinite(safeDpi) || safeDpi < 72 || safeDpi > 300) {
    throw makeError('INVALID_ARGS', '--dpi must be between 72 and 300');
  }
  const safeBlankThreshold = Number(blankThresholdPercent);
  if (!Number.isFinite(safeBlankThreshold) || safeBlankThreshold < 50 || safeBlankThreshold > 100) {
    throw makeError('INVALID_ARGS', '--blank-threshold must be between 50 and 100');
  }
  const safeEdgeMargin = Number(edgeMarginPx);
  if (!Number.isFinite(safeEdgeMargin) || safeEdgeMargin < 1 || safeEdgeMargin > 64) {
    throw makeError('INVALID_ARGS', '--edge-margin-px must be between 1 and 64');
  }
  const safeTolerance = Number(colorTolerance);
  if (!Number.isFinite(safeTolerance) || safeTolerance < 0 || safeTolerance > 64) {
    throw makeError('INVALID_ARGS', '--color-tolerance must be between 0 and 64');
  }
  const safeMaxPages = Number(maxPages);
  if (!Number.isInteger(safeMaxPages) || safeMaxPages < 1 || safeMaxPages > 500) {
    throw makeError('INVALID_ARGS', '--max-pages must be an integer between 1 and 500');
  }
  const safeTimeout = Number(timeoutMs);
  if (!Number.isFinite(safeTimeout) || safeTimeout < 1000 || safeTimeout > 300000) {
    throw makeError('INVALID_ARGS', '--timeout-ms must be between 1000 and 300000');
  }

  const resolvedRoot = path.resolve(root);
  const resolvedInput = path.resolve(resolvedRoot, file.trim());
  const { ext, format } = detectDocumentFormat(resolvedInput);
  if (!format) {
    throw makeError(
      'UNSUPPORTED_FORMAT',
      `Unsupported document extension "${ext || '<none>'}"; expected ${SUPPORTED_EXTENSIONS.join(', ')}`
    );
  }

  // Fail closed on symlinks (including dangling leaf symlinks) before any read/verify.
  const inputStop = isContainedInside(resolvedRoot, resolvedInput) ? resolvedRoot : null;
  assertNoAncestorSymlinks(resolvedInput, 'document artifact', inputStop);
  const inputStat = assertNotSymlinkIfExists(resolvedInput, 'document artifact');
  if (!inputStat) {
    throw makeError('NOT_FOUND', `Document artifact not found: ${sanitizeDisplayPath(resolvedInput, resolvedRoot)}`);
  }

  const buf = readRegularBufferBoundedNoFollow(resolvedInput, MAX_ARTIFACT_BYTES, 'document artifact', inputStop);
  const brand = resolveBoundBrand({
    root: resolvedRoot,
    brandSlug,
    brandMode,
    brandProfile,
    env,
  });

  const dirInfo = resolveDocArtifactRunDir({
    root: resolvedRoot,
    artifactDir,
    runId,
  });

  const structural = auditDocumentStructural({
    filePath: resolvedInput,
    buf,
    format,
    root: resolvedRoot,
    brand,
  });

  const rendererInfo = detectRenderers({
    format,
    sofficeBin,
    pdftoppmBin,
    disableRenderers,
    env,
    includeDefaultDirs,
  });

  const targetRel = sanitizeDisplayPath(resolvedInput, resolvedRoot);
  const reportRel = `${dirInfo.runRelDir}/report.json`;
  const reportAbs = path.join(dirInfo.runDir, 'report.json');

  if (!rendererInfo.ready) {
    const result = {
      schemaVersion: SCHEMA_VERSION,
      capability: 'doc-visual-audit',
      ok: true,
      pass: structural.pass,
      status: structural.pass ? 'structural-only-no-renderer' : 'failed',
      runId: dirInfo.runId,
      target: targetRel,
      format,
      brand: {
        slug: brand.slug,
        mode: brand.mode,
        source: brand.source,
        loaded: Boolean(brand.profile),
      },
      structural,
      renderers: {
        ready: false,
        sofficeAvailable: Boolean(rendererInfo.sofficePath),
        pdftoppmAvailable: Boolean(rendererInfo.pdftoppmPath),
        missing: rendererInfo.missing,
        installHint: rendererInfo.installHint,
      },
      visual: {
        checked: false,
        pass: null,
        dpi: safeDpi,
        blankThresholdPercent: safeBlankThreshold,
        edgeMarginPx: Math.floor(safeEdgeMargin),
        pagesRendered: 0,
        pagesAnalyzed: 0,
        blankPages: 0,
        clippedPages: 0,
        pages: [],
      },
      findings: structural.errors.map((e) => ({
        rule: e.rule,
        severity: 'error',
        message: e.message,
      })),
      artifacts: {
        runDir: dirInfo.runRelDir,
        reportJson: reportRel,
        pngDir: null,
      },
    };

    writeAtomicNoFollow(
      reportAbs,
      JSON.stringify(scrubValue(result), null, 2) + '\n',
      'doc-visual report.json',
      0o600,
      dirInfo.rootDir
    );
    return result;
  }

  let pdfPath = resolvedInput;
  if (format === 'pptx' || format === 'docx') {
    pdfPath = convertOfficeToPdf({
      inputPath: resolvedInput,
      runDir: dirInfo.runDir,
      sofficeBin: rendererInfo.sofficePath,
      timeoutMs: safeTimeout,
      env,
      spawnSync: spawnFn,
    });
  }

  const allPngPaths = rasterizePdfToPngs({
    pdfPath,
    runDir: dirInfo.runDir,
    pdftoppmBin: rendererInfo.pdftoppmPath,
    dpi: safeDpi,
    timeoutMs: safeTimeout,
    env,
    spawnSync: spawnFn,
  });

  const selectedPngs = allPngPaths.slice(0, safeMaxPages);
  const pages = [];
  let blankPages = 0;
  let clippedPages = 0;
  const visualFindings = [];

  for (let i = 0; i < selectedPngs.length; i += 1) {
    const pngAbs = selectedPngs[i];
    const pageAnalysis = analyzePngFile(pngAbs, {
      stopDir: dirInfo.rootDir,
      pageNumber: i + 1,
      fileLabel: path.basename(pngAbs),
      blankThresholdPercent: safeBlankThreshold,
      edgeMarginPx: Math.floor(safeEdgeMargin),
      colorTolerance: Math.floor(safeTolerance),
    });
    if (pageAnalysis.isNearBlank) blankPages += 1;
    if (pageAnalysis.hasEdgeClipping) clippedPages += 1;
    for (const f of pageAnalysis.findings) {
      visualFindings.push(f);
    }
    pages.push({
      page: pageAnalysis.page,
      file: pageAnalysis.file,
      width: pageAnalysis.width,
      height: pageAnalysis.height,
      backgroundHex: pageAnalysis.backgroundHex,
      uniformPercent: pageAnalysis.uniformPercent,
      isNearBlank: pageAnalysis.isNearBlank,
      isFullBleedCover: pageAnalysis.isFullBleedCover,
      edgeInkPixels: pageAnalysis.edgeInkPixels,
      clippedEdges: pageAnalysis.clippedEdges,
      hasEdgeClipping: pageAnalysis.hasEdgeClipping,
      pass: pageAnalysis.pass,
    });
  }

  const visualPass = visualFindings.length === 0;
  const overallPass = structural.pass && visualPass;
  const allFindings = [
    ...structural.errors.map((e) => ({ rule: e.rule, severity: 'error', message: e.message })),
    ...visualFindings,
  ];

  const result = {
    schemaVersion: SCHEMA_VERSION,
    capability: 'doc-visual-audit',
    ok: true,
    pass: overallPass,
    status: overallPass ? 'passed' : 'failed',
    runId: dirInfo.runId,
    target: targetRel,
    format,
    brand: {
      slug: brand.slug,
      mode: brand.mode,
      source: brand.source,
      loaded: Boolean(brand.profile),
    },
    structural,
    renderers: {
      ready: true,
      sofficeAvailable: Boolean(rendererInfo.sofficePath),
      pdftoppmAvailable: Boolean(rendererInfo.pdftoppmPath),
      missing: [],
      installHint: null,
    },
    visual: {
      checked: true,
      pass: visualPass,
      dpi: safeDpi,
      blankThresholdPercent: safeBlankThreshold,
      edgeMarginPx: Math.floor(safeEdgeMargin),
      pagesRendered: allPngPaths.length,
      pagesAnalyzed: pages.length,
      blankPages,
      clippedPages,
      pages,
    },
    findings: allFindings,
    artifacts: {
      runDir: dirInfo.runRelDir,
      reportJson: reportRel,
      pngDir: dirInfo.runRelDir,
    },
  };

  writeAtomicNoFollow(
    reportAbs,
    JSON.stringify(scrubValue(result), null, 2) + '\n',
    'doc-visual report.json',
    0o600,
    dirInfo.rootDir
  );
  return result;
}

// ---------------------------------------------------------------------------
// Budget Enforcement (<= 8192 UTF-8 bytes including trailing newline) & CLI
// ---------------------------------------------------------------------------

function fitResultWithinBudget(payload, maxBytes = MAX_STDOUT_BYTES - 1) {
  const safe = scrubValue(payload);
  const pretty = JSON.stringify(safe, null, 2);
  if (Buffer.byteLength(pretty, 'utf8') <= maxBytes) {
    return { json: pretty, bytes: Buffer.byteLength(pretty, 'utf8'), payload: safe };
  }

  const compact = JSON.stringify(safe);
  if (Buffer.byteLength(compact, 'utf8') <= maxBytes) {
    return { json: compact, bytes: Buffer.byteLength(compact, 'utf8'), payload: safe };
  }

  const clone = isPlainObject(safe) ? { ...safe, truncated: true } : { ok: false, truncated: true };
  if (Array.isArray(clone.findings)) {
    clone.findings = clone.findings.slice(0, 12).map((f) => ({
      rule: f.rule,
      severity: f.severity || 'error',
      ...(Number.isInteger(f.page) ? { page: f.page } : {}),
      message: scrubString(String(f.message || ''), 96),
    }));
  }

  if (isPlainObject(clone.visual) && Array.isArray(clone.visual.pages)) {
    const failed = clone.visual.pages.filter((p) => !p.pass);
    const passed = clone.visual.pages.filter((p) => p.pass);
    clone.visual = {
      ...clone.visual,
      pages: [...failed, ...passed].map((p) => ({
        page: p.page,
        file: scrubString(String(p.file || ''), 48),
        uniformPercent: p.uniformPercent,
        isNearBlank: p.isNearBlank,
        edgeInkPixels: p.edgeInkPixels,
        hasEdgeClipping: p.hasEdgeClipping,
        pass: p.pass,
      })),
    };

    let candidate = JSON.stringify(clone);
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      return { json: candidate, bytes: Buffer.byteLength(candidate, 'utf8'), payload: clone };
    }

    while (clone.visual.pages.length > 0) {
      clone.visual.pages.pop();
      candidate = JSON.stringify(clone);
      if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
        return { json: candidate, bytes: Buffer.byteLength(candidate, 'utf8'), payload: clone };
      }
    }
  }

  while (Array.isArray(clone.findings) && clone.findings.length > 0) {
    clone.findings.pop();
    const candidate = JSON.stringify(clone);
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      return { json: candidate, bytes: Buffer.byteLength(candidate, 'utf8'), payload: clone };
    }
  }

  const minimal = {
    schemaVersion: SCHEMA_VERSION,
    capability: String(safe && safe.capability ? safe.capability : 'doc-visual-audit'),
    ok: Boolean(safe && safe.ok),
    pass: Boolean(safe && safe.pass),
    status: scrubString(String((safe && safe.status) || 'unknown'), 48),
    ...(safe && safe.code ? { code: String(safe.code) } : {}),
    ...(safe && safe.runId ? { runId: scrubString(String(safe.runId), 64) } : {}),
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

function printUsage() {
  console.log([
    'Usage: node engine/doc-visual-audit.js <file> [options]',
    '',
    'Audits rendered PPTX, DOCX, and PDF deliverables for structural/brand adherence,',
    'near-blank pages (> 98.5% uniform), and edge/margin clipping (<= 4px border ink).',
    '',
    'Options:',
    '  --file <path>                 Document path (.pptx, .potx, .docx, .dotx, .pdf)',
    '  --brand <slug>                Local Brand Kit slug under ~/.config/hipster/brands/<slug>.json',
    '  --brand-mode <mode>           strict | flexible | off (default: .hipster.json or strict)',
    '  --root <dir>                  Workspace containment root (default: cwd)',
    '  --artifact-dir <dir>          Output root under --root (default: .local/live-glass/docs)',
    '  --run-id <id>                 Deterministic run ID',
    '  --dpi <n>                     pdftoppm rasterization DPI 72..300 (default: 150)',
    '  --blank-threshold <pct>       Uniform background % above which page is blank (default: 98.5)',
    '  --edge-margin-px <px>         Outer edge margin width in px (default: 4)',
    '  --color-tolerance <n>         RGB channel tolerance around page background (default: 12)',
    '  --max-pages <n>               Maximum rendered pages to analyze (default: 100)',
    '  --timeout-ms <ms>             soffice/pdftoppm subprocess timeout in ms (default: 60000)',
    '  --no-render                   Skip soffice/pdftoppm and run structural/brand gate only',
    '  --json                        Emit compact <= 8192 byte JSON output',
    '  -h, --help                    Show this help message',
  ].join('\n'));
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    file: '',
    brandSlug: '',
    brandMode: '',
    root: process.cwd(),
    artifactDir: DEFAULT_DOC_ARTIFACT_DIR,
    runId: '',
    dpi: DEFAULT_DPI,
    blankThresholdPercent: DEFAULT_BLANK_THRESHOLD_PERCENT,
    edgeMarginPx: DEFAULT_EDGE_MARGIN_PX,
    colorTolerance: DEFAULT_COLOR_TOLERANCE,
    maxPages: MAX_PAGES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    disableRenderers: false,
    json: false,
    help: false,
  };

  const requireValue = (i, flag) => {
    if (i + 1 >= argv.length || String(argv[i + 1]).startsWith('--')) {
      throw makeError('INVALID_ARGS', `Missing value for ${flag}`);
    }
    return argv[i + 1];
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
    if (arg === '--no-render') {
      opts.disableRenderers = true;
      continue;
    }
    if (arg === '--file') {
      opts.file = requireValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--brand') {
      opts.brandSlug = requireValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--brand-mode') {
      opts.brandMode = requireValue(i, arg);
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
    if (arg === '--dpi') {
      opts.dpi = Number(requireValue(i, arg));
      i += 1;
      continue;
    }
    if (arg === '--blank-threshold') {
      opts.blankThresholdPercent = Number(requireValue(i, arg));
      i += 1;
      continue;
    }
    if (arg === '--edge-margin-px') {
      opts.edgeMarginPx = Number(requireValue(i, arg));
      i += 1;
      continue;
    }
    if (arg === '--color-tolerance') {
      opts.colorTolerance = Number(requireValue(i, arg));
      i += 1;
      continue;
    }
    if (arg === '--max-pages') {
      opts.maxPages = Number(requireValue(i, arg));
      i += 1;
      continue;
    }
    if (arg === '--timeout-ms') {
      opts.timeoutMs = Number(requireValue(i, arg));
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      throw makeError('INVALID_ARGS', `Unknown option: ${scrubString(arg, 48)}`);
    }
    if (opts.file) {
      throw makeError('INVALID_ARGS', `Unexpected extra positional argument: ${scrubString(arg, 48)}`);
    }
    opts.file = arg;
  }

  if (!opts.file) {
    throw makeError('INVALID_ARGS', 'Provide a document path via <file> or --file <path>');
  }

  return opts;
}

function formatTextSummary(result) {
  const lines = [
    `Doc Visual Audit (${result.target}, ${result.format.toUpperCase()}): ${result.status.toUpperCase()}`,
    `Structural: ${result.structural.pass ? 'PASS' : 'FAIL'}${result.brand.slug ? ` | Brand: ${result.brand.slug} (${result.brand.mode})` : ''}`,
  ];
  if (result.visual.checked) {
    lines.push(
      `Visual PNG Gate: ${result.visual.pass ? 'PASS' : 'FAIL'} (${result.visual.pagesAnalyzed}/${result.visual.pagesRendered} pages, blank=${result.visual.blankPages}, clipped=${result.visual.clippedPages})`
    );
  } else {
    lines.push(`Visual PNG Gate: SKIPPED (${result.renderers.installHint || 'no local renderer'})`);
  }
  for (const f of (result.findings || []).slice(0, 6)) {
    lines.push(`- [${f.rule}] ${f.message}`);
  }
  lines.push(`Report: ${result.artifacts.reportJson}`);
  return lines.join('\n');
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    const msg = scrubString((err && err.message) || String(err), 220);
    if (argv.includes('--json')) {
      const { json } = fitResultWithinBudget(
        { schemaVersion: SCHEMA_VERSION, ok: false, pass: false, code: err.code || 'INVALID_ARGS', error: msg },
        MAX_STDOUT_BYTES - 1
      );
      process.stdout.write(json + '\n');
    } else {
      console.error(`[hipster-doc-visual:${err.code || 'INVALID_ARGS'}] ${msg}`);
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
    result = auditDocument(opts);
  } catch (err) {
    const code = err && err.code ? err.code : 'DOC_AUDIT_ERROR';
    const isUsage = code === 'INVALID_ARGS' || code === 'INVALID_RUN_ID' || code === 'UNSUPPORTED_FORMAT';
    const msg = scrubString((err && err.message) || String(err), 220);
    if (opts.json) {
      const { json } = fitResultWithinBudget(
        { schemaVersion: SCHEMA_VERSION, ok: false, pass: false, code, error: msg },
        MAX_STDOUT_BYTES - 1
      );
      process.stdout.write(json + '\n');
    } else {
      console.error(`[hipster-doc-visual:${code}] ${msg}`);
    }
    process.exit(isUsage ? 2 : 1);
    return;
  }

  if (opts.json) {
    const { json } = fitResultWithinBudget(result, MAX_STDOUT_BYTES - 1);
    process.stdout.write(json + '\n');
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
  DEFAULT_DOC_ARTIFACT_DIR,
  DEFAULT_DPI,
  DEFAULT_BLANK_THRESHOLD_PERCENT,
  DEFAULT_EDGE_MARGIN_PX,
  DEFAULT_COLOR_TOLERANCE,
  DEFAULT_TIMEOUT_MS,
  MAX_ARTIFACT_BYTES,
  MAX_PNG_BYTES,
  MAX_PNG_DIM,
  MAX_PNG_PIXELS,
  MAX_PAGES,
  SUPPORTED_EXTENSIONS,
  isContainedInside,
  assertContainedPath,
  sanitizeRunId,
  detectDocumentFormat,
  resolveDocArtifactRunDir,
  resolveBoundBrand,
  auditDocumentStructural,
  buildInstallHint,
  detectRenderers,
  convertOfficeToPdf,
  rasterizePdfToPngs,
  paethPredictor,
  decodePngBuffer,
  analyzePngBuffer,
  analyzePngFile,
  auditDocument,
  fitResultWithinBudget,
  parseCliArgs,
  main,
};

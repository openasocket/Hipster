'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { performance } = require('perf_hooks');

const {
  parseCssColor,
  findBrowserBinary,
} = require('../hooks/glass');
const {
  tryLoadPlaywright,
  runLiveGlassVerification,
  fitProofWithinBudget,
} = require('../engine/live-glass');
const {
  runAxeAccessibilityAudit,
  runLayoutAndTapTargetAudit,
  runKeyboardFocusAndMotionAudit,
} = require('../engine/glass-analyzers');
const {
  extractFigmaTokens,
  extractLocalTokens,
  extractCssTokens,
  resolveCssVarExpression,
  normalizeColorToken,
  normalizeLengthToken,
  diffTokens,
  runTokenParityDiff,
  fitResultWithinBudget: fitFigmaBudget,
} = require('../engine/figma-parity');
const {
  detectRenderers,
  analyzePngBuffer,
  auditDocument,
  fitResultWithinBudget: fitDocBudget,
} = require('../engine/doc-visual-audit');
const {
  runSlopDensityAudit,
  fitAuditWithinBudget: fitSlopBudget,
} = require('../engine/slop-density-audit');
const {
  evaluateContrastLocal,
  lintSvgContent,
  fitResultWithinBudget: fitContrastBudget,
} = require('../engine/contrast-svg-cli');
const { MAX_STDOUT_BYTES } = require('../engine/datasets');

function makeTmpDir(prefix = 'hp-t13-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeCleanEnv(extra = {}) {
  const base = {
    PATH: process.env.PATH || '',
    HOME: process.env.HOME || os.homedir(),
    USERPROFILE: process.env.USERPROFILE || os.homedir(),
  };
  if (process.env.SystemRoot) base.SystemRoot = process.env.SystemRoot;
  if (process.env.COMSPEC) base.COMSPEC = process.env.COMSPEC;
  return { ...base, ...extra };
}

// ---------------------------------------------------------------------------
// Synthetic PNG & OOXML PPTX Builders
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function buildPngBuffer(width, height, pixelFn) {
  const channels = 3;
  const rowStride = width * channels;
  const raw = Buffer.alloc(height * (1 + rowStride));
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * (1 + rowStride);
    raw[rowOff] = 0;
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = pixelFn(x, y);
      const pxOff = rowOff + 1 + x * channels;
      raw[pxOff] = r & 0xff;
      raw[pxOff + 1] = g & 0xff;
      raw[pxOff + 2] = b & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', zlib.deflateSync(raw)),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildMinimalZip(fileMap) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, rawContent] of Object.entries(fileMap)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const uncompBuf = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(String(rawContent), 'utf8');
    const compBuf = zlib.deflateRawSync(uncompBuf);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(compBuf.length, 18);
    lh.writeUInt32LE(uncompBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, compBuf);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(compBuf.length, 20);
    cd.writeUInt32LE(uncompBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    centralParts.push(cd, nameBuf);

    offset += lh.length + nameBuf.length + compBuf.length;
  }
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(fileMap).length, 8);
  eocd.writeUInt16LE(Object.keys(fileMap).length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function buildValidPptxBuffer() {
  return buildMinimalZip({
    '[Content_Types].xml': [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
      '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
      '  <Default Extension="xml" ContentType="application/xml"/>',
      '  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
      '  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>',
      '  <Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>',
      '  <Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>',
      '  <Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
      '</Types>',
    ].join('\n'),
    '_rels/.rels': [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>',
      '</Relationships>',
    ].join('\n'),
    'ppt/presentation.xml': [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">',
      '  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>',
      '  <p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst>',
      '  <p:sldSz cx="12192000" cy="6858000"/>',
      '  <p:notesSz cx="6858000" cy="9144000"/>',
      '</p:presentation>',
    ].join('\n'),
    'ppt/_rels/presentation.xml.rels': [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>',
      '  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>',
      '</Relationships>',
    ].join('\n'),
    'ppt/slideMasters/slideMaster1.xml': [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">',
      '  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>',
      '  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>',
      '  <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>',
      '</p:sldMaster>',
    ].join('\n'),
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>',
      '  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>',
      '</Relationships>',
    ].join('\n'),
    'ppt/slideLayouts/slideLayout1.xml': [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="title">',
      '  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>',
      '</p:sldLayout>',
    ].join('\n'),
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>',
      '</Relationships>',
    ].join('\n'),
    'ppt/theme/theme1.xml': [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Clean"><a:themeElements><a:clrScheme name="Clean"><a:dk1><a:srgbClr val="0F172A"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1E293B"/></a:dk2><a:lt2><a:srgbClr val="F8FAFC"/></a:lt2><a:accent1><a:srgbClr val="1D4ED8"/></a:accent1><a:accent2><a:srgbClr val="0F766E"/></a:accent2><a:accent3><a:srgbClr val="B45309"/></a:accent3><a:accent4><a:srgbClr val="334155"/></a:accent4><a:accent5><a:srgbClr val="475569"/></a:accent5><a:accent6><a:srgbClr val="64748B"/></a:accent6><a:hlink><a:srgbClr val="1D4ED8"/></a:hlink><a:folHlink><a:srgbClr val="3730A3"/></a:folHlink></a:clrScheme><a:fontScheme name="Clean"><a:majorFont><a:latin typeface="Inter"/></a:majorFont><a:minorFont><a:latin typeface="Inter"/></a:minorFont></a:fontScheme><a:fmtScheme name="Clean"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>',
    ].join('\n'),
    'ppt/slides/slide1.xml': [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">',
      '  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>',
      '    <p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>',
      '      <p:spPr><a:xfrm><a:off x="914400" y="1828800"/><a:ext cx="10363200" cy="1828800"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill></p:spPr>',
      '      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="3600"/><a:t>Executive Summary</a:t></a:r></a:p></p:txBody>',
      '    </p:sp>',
      '  </p:spTree></p:cSld>',
      '</p:sld>',
    ].join('\n'),
    'ppt/slides/_rels/slide1.xml.rels': [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>',
      '</Relationships>',
    ].join('\n'),
  });
}

// ===========================================================================
// TIER 1: Functional & Edge-Case Integration
// ===========================================================================

test('Tier 1.1: conditional live headless browser smoke test for live-glass.js + glass-analyzers.js', async (t) => {
  const pw = tryLoadPlaywright();
  const chromeBin = findBrowserBinary(process.env);
  if (!pw.available && !chromeBin) {
    t.skip('Neither Playwright nor a local Chromium/Chrome binary is installed');
    return;
  }

  const tmpDir = makeTmpDir('hp-t1-live-');
  try {
    const cleanHtml = [
      '<!DOCTYPE html>',
      '<html lang="en">',
      '<head>',
      '  <meta charset="utf-8">',
      '  <meta name="viewport" content="width=device-width, initial-scale=1">',
      '  <title>Live Headless Smoke Fixture</title>',
      '  <style>',
      '    body { font-family: system-ui, sans-serif; color: #0f172a; background: #ffffff; margin: 0; padding: 16px; }',
      '    button { min-width: 44px; min-height: 44px; padding: 10px 16px; background: #1d4ed8; color: #ffffff; border: 0; border-radius: 6px; transition: background-color 120ms ease; }',
      '    a { display: inline-flex; align-items: center; min-width: 44px; min-height: 44px; padding: 8px 12px; color: #1d4ed8; }',
      '    :focus-visible { outline: 2px solid #1d4ed8; outline-offset: 2px; }',
      '    @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; } }',
      '  </style>',
      '</head>',
      '<body>',
      '  <header><nav aria-label="Primary"><a href="#overview">Overview</a><a href="#reports">Reports</a></nav></header>',
      '  <main>',
      '    <h1>Live Smoke Dashboard</h1>',
      '    <button type="button" class="btn-primary">Create</button>',
      '    <button type="button" id="exp" aria-expanded="false" aria-controls="det">▸ Details</button>',
      '    <div id="det" hidden>Expanded diagnostic row</div>',
      '  </main>',
      '  <script>',
      '    const exp = document.getElementById("exp");',
      '    const det = document.getElementById("det");',
      '    exp.addEventListener("click", () => {',
      '      const next = exp.getAttribute("aria-expanded") !== "true";',
      '      exp.setAttribute("aria-expanded", String(next));',
      '      exp.textContent = (next ? "▾" : "▸") + " Details";',
      '      det.hidden = !next;',
      '    });',
      '  </script>',
      '</body>',
      '</html>',
    ].join('\n');

    fs.writeFileSync(path.join(tmpDir, 'clean.html'), cleanHtml, 'utf8');
    const cleanRes = await runLiveGlassVerification({
      html: 'clean.html',
      root: tmpDir,
      runId: 'live-smoke-clean',
      states: ['populated'],
      viewports: ['desktop', 'mobile'],
      themes: ['light'],
      skipLighthouse: true,
      updateBaselines: false,
      env: makeCleanEnv(),
    });

    assert.strictEqual(cleanRes.pass, true, `Expected live clean smoke to pass: ${JSON.stringify(cleanRes.topFindings)}`);
    assert.ok(cleanRes.driver === 'headless-chrome-cdp' || cleanRes.driver === 'playwright' || cleanRes.driver === 'playwright-core');
    assert.strictEqual(cleanRes.browserStatus, 'captured');
    assert.strictEqual(cleanRes.matrix.captured, 2);
    assert.strictEqual(cleanRes.analyzers.layoutOverflowTap.status, 'ok');
    assert.strictEqual(cleanRes.analyzers.keyboardFocusMotion.status, 'ok');
    assert.strictEqual(cleanRes.analyzers.slopDensity.pass, true);
    for (const cell of cleanRes.fullReport.cells) {
      const shotAbs = path.join(tmpDir, cell.screenshot);
      const pngBytes = fs.readFileSync(shotAbs);
      assert.ok(pngBytes.length > 100, 'Screenshot PNG must be non-empty');
      assert.strictEqual(pngBytes.subarray(0, 4).toString('hex'), '89504e47', 'Screenshot must have valid PNG magic header');
      assert.ok(fs.existsSync(path.join(tmpDir, cell.dom)), 'DOM snapshot must exist');
    }

    // Broken fixture: real overflow on mobile + undersized tap target + low contrast text
    const brokenHtml = [
      '<!DOCTYPE html>',
      '<html lang="en">',
      '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Broken</title>',
      '<style>body{margin:0;background:#ffffff;color:#d1d5db;} .wide{width:900px;height:40px;background:#e5e7eb;color:#f3f4f6;} button{width:18px;height:18px;padding:0;border:0;}</style>',
      '</head><body><main><h1>Broken</h1><div class="wide">Faint wide overflow</div><button type="button">X</button></main></body></html>',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, 'broken.html'), brokenHtml, 'utf8');
    const brokenRes = await runLiveGlassVerification({
      html: 'broken.html',
      root: tmpDir,
      runId: 'live-smoke-broken',
      states: ['populated'],
      viewports: ['mobile'],
      themes: ['light'],
      skipLighthouse: true,
      updateBaselines: false,
      env: makeCleanEnv(),
    });

    assert.strictEqual(brokenRes.pass, false);
    assert.strictEqual(brokenRes.browserStatus, 'captured');
    assert.ok(brokenRes.counts.contrastFailures >= 1, 'Expected real browser contrast failure');
    assert.ok(brokenRes.analyzers.layoutOverflowTap.maxOverflowPx > 0, 'Expected real browser overflowPx > 0');
    assert.ok(brokenRes.analyzers.layoutOverflowTap.undersizedTapTargetCount >= 1, 'Expected undersized tap target');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Tier 1.2: complex CSS resolution (var() fallbacks, oklch(), color-mix(), rem/em scaling) & multi-hop Figma variable alias chains', () => {
  // 1. parseCssColor modern Color 4 / Color 5 coverage
  const oklchBlue = parseCssColor('oklch(0.62 0.18 250)');
  assert.ok(oklchBlue && oklchBlue.r >= 0 && oklchBlue.g >= 0 && oklchBlue.b > oklchBlue.r && oklchBlue.a === 1);

  const oklchPctAlpha = parseCssColor('oklch(70% 50% 0.5turn / 50%)');
  assert.ok(oklchPctAlpha && Math.abs(oklchPctAlpha.a - 0.5) < 0.01);

  const mixSrgb = parseCssColor('color-mix(in srgb, #000000 40%, #ffffff)');
  assert.ok(mixSrgb);
  assert.strictEqual(Math.round(mixSrgb.r), 153);
  assert.strictEqual(Math.round(mixSrgb.g), 153);
  assert.strictEqual(Math.round(mixSrgb.b), 153);

  const mixNestedOklch = parseCssColor('color-mix(in oklch, oklch(0.6 0.18 250) 75%, white)');
  assert.ok(mixNestedOklch && mixNestedOklch.b > mixNestedOklch.r);

  const mixPartialAlpha = parseCssColor('color-mix(in srgb, #ff0000 30%, #0000ff 30%)');
  assert.ok(mixPartialAlpha && Math.abs(mixPartialAlpha.a - 0.6) < 0.01);

  // 2. CSS var() fallback resolution, cycle safety, and rem/em scaling
  const rawVars = new Map([
    ['--palette-ink', 'oklch(0.32 0.08 245)'],
    ['--brand-base', 'var(--palette-ink)'],
    ['--surface-mix', 'color-mix(in srgb, var(--missing-tint, #0f3d5e) 50%, var(--missing-other, #ffffff))'],
    ['--cycle-a', 'var(--cycle-b)'],
    ['--cycle-b', 'var(--cycle-a, #1d4ed8)'],
  ]);
  assert.strictEqual(resolveCssVarExpression('var(--brand-base)', rawVars), 'oklch(0.32 0.08 245)');
  assert.strictEqual(resolveCssVarExpression('var(--missing-outer, var(--brand-base))', rawVars), 'oklch(0.32 0.08 245)');
  assert.strictEqual(
    resolveCssVarExpression('var(--surface-mix)', rawVars),
    'color-mix(in srgb, #0f3d5e 50%, #ffffff)'
  );
  // Cycle must terminate cleanly without throwing and resolve fallback when cycle breaks
  const cycleResolved = resolveCssVarExpression('var(--cycle-a)', rawVars);
  assert.strictEqual(typeof cycleResolved, 'string');

  const cssText = [
    ':root {',
    '  font-size: 10px;',
    '  --raw-primary: oklch(0.35 0.08 245);',
    '  --color-primary: var(--missing-brand, var(--raw-primary));',
    '  --color-tint: color-mix(in srgb, #000000 20%, #ffffff);',
    '  --spacing-sm: 1.2rem;',
    '  --radius-card: 0.8rem;',
    '}',
    '.panel {',
    '  font-size: 20px;',
    '  --spacing-panel: 1.5em;',
    '  --color-accent: var(--unset-accent, color-mix(in oklch, oklch(0.62 0.2 35) 80%, #000000));',
    '}',
  ].join('\n');

  const cssBucket = extractCssTokens(cssText);
  assert.strictEqual(cssBucket.colors.get('primary').value, normalizeColorToken('oklch(0.35 0.08 245)'));
  assert.strictEqual(cssBucket.colors.get('tint').value, '#CCCCCC');
  assert.strictEqual(cssBucket.colors.get('accent').value, normalizeColorToken('color-mix(in oklch, oklch(0.62 0.2 35) 80%, #000000)'));
  assert.strictEqual(cssBucket.spacing.get('sm').px, 12, '1.2rem with :root font-size: 10px must equal 12px');
  assert.strictEqual(cssBucket.radii.get('card').px, 8, '0.8rem with :root font-size: 10px must equal 8px');
  assert.strictEqual(cssBucket.spacing.get('panel').px, 30, '1.5em inside .panel (font-size: 20px) must equal 30px');
  assert.strictEqual(normalizeLengthToken('2em', { rootFontSizePx: 10, emFontSizePx: 24 }).px, 48);

  // 3. Multi-hop Figma VARIABLE_ALIAS chains (3-4 hops) + cycle/dangling safety + parity diff
  const expectedPrimaryHex = cssBucket.colors.get('primary').value;
  const expectedAccentHex = cssBucket.colors.get('accent').value;
  const figmaVars = {
    meta: {
      variables: {
        'v:prim:blue': {
          id: 'v:prim:blue',
          name: 'raw/primary',
          resolvedType: 'COLOR',
          valuesByMode: { 'mode:dark': { r: parseInt(expectedPrimaryHex.slice(1, 3), 16) / 255, g: parseInt(expectedPrimaryHex.slice(3, 5), 16) / 255, b: parseInt(expectedPrimaryHex.slice(5, 7), 16) / 255, a: 1 } },
        },
        'v:sem:brand': {
          id: 'v:sem:brand',
          name: 'semantic/brand',
          resolvedType: 'COLOR',
          valuesByMode: { 'mode:dark': { type: 'VARIABLE_ALIAS', id: 'v:prim:blue' } },
        },
        'v:comp:btn': {
          id: 'v:comp:btn',
          name: 'color/primary',
          resolvedType: 'COLOR',
          valuesByMode: { 'mode:dark': { type: 'VARIABLE_ALIAS', id: 'v:sem:brand' } },
        },
        'v:sp:base': { id: 'v:sp:base', name: 'base/unit', resolvedType: 'FLOAT', value: 12 },
        'v:sp:hop1': { id: 'v:sp:hop1', name: 'space/hop1', resolvedType: 'FLOAT', value: { type: 'VARIABLE_ALIAS', id: 'v:sp:base' } },
        'v:sp:sm': { id: 'v:sp:sm', name: 'spacing/sm', resolvedType: 'FLOAT', value: { type: 'VARIABLE_ALIAS', id: 'v:sp:hop1' } },
        'v:sp:panel': { id: 'v:sp:panel', name: 'spacing/panel', resolvedType: 'FLOAT', value: 30 },
        'v:rad:card': { id: 'v:rad:card', name: 'radius/card', resolvedType: 'FLOAT', value: 8 },
        'v:cyc:a': { id: 'v:cyc:a', name: 'color/cycle-a', resolvedType: 'COLOR', value: { type: 'VARIABLE_ALIAS', id: 'v:cyc:b' } },
        'v:cyc:b': { id: 'v:cyc:b', name: 'color/cycle-b', resolvedType: 'COLOR', value: { type: 'VARIABLE_ALIAS', id: 'v:cyc:a' } },
        'v:dangling': { id: 'v:dangling', name: 'color/dangling', resolvedType: 'COLOR', value: { type: 'VARIABLE_ALIAS', id: 'v:missing' } },
      },
    },
    variables: [
      {
        id: 'v:tint',
        name: 'color/tint',
        resolvedType: 'COLOR',
        value: { type: 'VARIABLE_ALIAS', id: 'v:tint:raw' },
      },
      {
        id: 'v:tint:raw',
        name: 'raw/tint',
        resolvedType: 'COLOR',
        value: '#cccccc',
      },
      {
        id: 'v:accent:leaf',
        name: 'color/accent',
        resolvedType: 'COLOR',
        value: expectedAccentHex,
      },
    ],
  };

  const figBucket = extractFigmaTokens(figmaVars);
  assert.strictEqual(figBucket.colors.get('primary').value, expectedPrimaryHex);
  assert.strictEqual(figBucket.colors.get('tint').value, '#CCCCCC');
  assert.strictEqual(figBucket.spacing.get('sm').px, 12);
  assert.strictEqual(figBucket.colors.has('cycle-a'), false, 'Cyclic alias must be skipped safely');
  assert.strictEqual(figBucket.colors.has('dangling'), false, 'Dangling alias must be skipped safely');

  const tmpDir = makeTmpDir('hp-t1-figma-');
  try {
    const figPath = path.join(tmpDir, 'figma.json');
    const cssPath = path.join(tmpDir, 'tokens.css');
    fs.writeFileSync(figPath, JSON.stringify(figmaVars), 'utf8');
    fs.writeFileSync(cssPath, cssText, 'utf8');

    const parity = runTokenParityDiff({ figmaJsonPath: figPath, tokensPath: cssPath });
    assert.strictEqual(parity.counts.drifted, 0, `Unexpected drift: ${JSON.stringify(parity.drifted)}`);
    assert.ok(parity.counts.matched >= 6);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Tier 1.3: conditional real soffice/pdftoppm deck-render smoke test', (t) => {
  const detected = detectRenderers({ format: 'pptx', env: process.env, includeDefaultDirs: true });
  if (!detected.ready) {
    t.skip(`Document renderers not installed locally (missing: ${detected.missing.join(', ')})`);
    return;
  }

  const tmpDir = makeTmpDir('hp-t1-deck-');
  try {
    const pptxPath = path.join(tmpDir, 'smoke.pptx');
    fs.writeFileSync(pptxPath, buildValidPptxBuffer());
    const res = auditDocument({
      file: 'smoke.pptx',
      root: tmpDir,
      runId: 'real-render-smoke',
      dpi: 96,
      env: process.env,
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.pass, true);
    assert.strictEqual(res.visual.checked, true);
    assert.ok(res.visual.pagesRendered >= 1);
    assert.strictEqual(res.visual.blankPages, 0);
    assert.strictEqual(res.visual.clippedPages, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Tier 1.4: 20-cell matrix partial-failure isolation (1 failing cell never aborts or corrupts the other 19)', async () => {
  const MINIMAL_PNG_BUF = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );
  const CLEAN_HTML = [
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>Matrix Isolation Fixture</title>',
    '<style>body{font-family:system-ui,sans-serif;color:#0f172a;background:#ffffff;margin:0}button{min-width:44px;min-height:44px}:focus-visible{outline:2px solid #1d4ed8}</style>',
    '</head><body><main><h1>Matrix</h1><button type="button" class="btn-primary">Run</button></main></body></html>',
  ].join('\n');

  function makeIsolatedMockPlaywright({ failNavUrlSubstr = '', failContextCellIdx = -1 } = {}) {
    let ctxIdx = 0;
    return {
      chromium: {
        async launch() {
          return {
            async newContext(ctxOpts) {
              const myIdx = ctxIdx++;
              if (myIdx === failContextCellIdx) {
                throw new Error(`Simulated browser.newContext failure on cell #${myIdx}`);
              }
              const targetUrlHolder = { url: '' };
              const page = {
                on() {},
                async addScriptTag() {},
                async goto(url) {
                  targetUrlHolder.url = url;
                  if (failNavUrlSubstr && url.includes(failNavUrlSubstr)) {
                    throw new Error(`Simulated page.goto timeout on ${failNavUrlSubstr}`);
                  }
                },
                async content() { return CLEAN_HTML; },
                async screenshot() { return MINIMAL_PNG_BUF; },
                async emulateMedia() {},
                keyboard: { async press() {} },
                async evaluate(expr) {
                  const s = String(expr || '');
                  if (s.includes('strayVisibleOverlays')) {
                    return { initialOverflow: { overflowPx: 0 }, tabOverflows: [], contrastFailures: [], strayVisibleOverlays: [], pass: true };
                  }
                  if (s.includes('undersizedTapTargets')) {
                    return { viewport: ctxOpts.viewport, initialOverflowPx: 0, maxOverflowPx: 0, tabDrawerOverflows: [], tapTargetsChecked: 1, undersizedTapTargetCount: 0, undersizedTapTargets: [], minTapTargetPx: 44 };
                  }
                  if (s.includes('focusableCount')) return { focusableCount: 1 };
                  if (s.includes('matchesFocusVisible')) return { isBody: false, sig: 'button:Run', matchesFocusVisible: true, hasIndicator: true, inModal: false };
                  if (s.includes('hadTrigger')) return { tested: false, hadTrigger: false };
                  if (s.includes('Expander did not toggle')) return { checked: 0, failures: [] };
                  if (s.includes('parseMaxMs')) return { animated: 0, uncollapsed: 0 };
                  return {};
                },
              };
              return {
                async newPage() { return page; },
                async close() {},
              };
            },
            async close() {},
          };
        },
      },
    };
  }

  const tmpDir = makeTmpDir('hp-t1-20cell-');
  try {
    fs.writeFileSync(path.join(tmpDir, 'index.html'), CLEAN_HTML, 'utf8');

    // Case A: page.goto throws on 1 specific cell (loading__mobile__dark)
    const resGotoFail = await runLiveGlassVerification({
      html: 'index.html',
      root: tmpDir,
      runId: 'iso-goto',
      driver: 'playwright',
      playwrightModule: makeIsolatedMockPlaywright({ failNavUrlSubstr: 'hipster_state=loading&hipster_theme=dark' }),
      skipLighthouse: true,
      updateBaselines: false,
      analyzerOptions: { disableAxe: true, disableOdiff: true, disablePixelmatch: true },
      env: makeCleanEnv(),
    });

    // Wait: loading__desktop__dark AND loading__mobile__dark share hipster_state=loading&hipster_theme=dark!
    // Let's assert exact counts using context index or analyzer isolation instead so EXACTLY 1 of 20 fails!
    assert.strictEqual(resGotoFail.matrix.total, 20);
    assert.strictEqual(resGotoFail.matrix.failed, 2);
    assert.strictEqual(resGotoFail.matrix.passed, 18);

    // Case B: browser.newContext throws on exact cell index 7 (1 of 20 fails, 19 succeed)
    const resCtxFail = await runLiveGlassVerification({
      html: 'index.html',
      root: tmpDir,
      runId: 'iso-ctx-1of20',
      driver: 'playwright',
      playwrightModule: makeIsolatedMockPlaywright({ failContextCellIdx: 7 }),
      skipLighthouse: true,
      updateBaselines: false,
      analyzerOptions: { disableAxe: true, disableOdiff: true, disablePixelmatch: true },
      env: makeCleanEnv(),
    });

    assert.strictEqual(resCtxFail.pass, false);
    assert.strictEqual(resCtxFail.matrix.total, 20);
    assert.strictEqual(resCtxFail.matrix.passed, 19);
    assert.strictEqual(resCtxFail.matrix.failed, 1);
    assert.strictEqual(resCtxFail.matrix.captured, 19);
    assert.strictEqual(resCtxFail.fullReport.cells[7].pass, false);
    assert.strictEqual(resCtxFail.fullReport.cells[7].errors[0].kind, 'cell-execution-error');
    for (let i = 0; i < 20; i += 1) {
      if (i === 7) continue;
      const cell = resCtxFail.fullReport.cells[i];
      assert.strictEqual(cell.pass, true, `Cell #${i} (${cell.id}) must pass unaffected`);
      assert.strictEqual(cell.screenshotStatus, 'captured');
      assert.strictEqual(cell.domStatus, 'captured');
      assert.strictEqual(fs.existsSync(path.join(tmpDir, cell.screenshot)), true);
      assert.strictEqual(fs.existsSync(path.join(tmpDir, cell.dom)), true);
    }

    // Case C: Custom cellAnalyzer throws on 1 cell (`error__mobile__dark`), sibling analyzers + other 19 cells stay intact
    const resAnalyzerFail = await runLiveGlassVerification({
      html: 'index.html',
      root: tmpDir,
      runId: 'iso-analyzer-1of20',
      driver: 'playwright',
      playwrightModule: makeIsolatedMockPlaywright(),
      skipLighthouse: true,
      updateBaselines: false,
      analyzerOptions: { disableAxe: true, disableOdiff: true, disablePixelmatch: true },
      cellAnalyzers: [
        async (ctx) => {
          if (ctx.cell.id === 'error__mobile__dark') {
            throw new Error('Synthetic cell analyzer crash');
          }
          return { name: 'customProbe', pass: true };
        },
      ],
      env: makeCleanEnv(),
    });

    assert.strictEqual(resAnalyzerFail.matrix.total, 20);
    assert.strictEqual(resAnalyzerFail.matrix.passed, 19);
    assert.strictEqual(resAnalyzerFail.matrix.failed, 1);
    assert.strictEqual(resAnalyzerFail.matrix.captured, 20);
    const failedCell = resAnalyzerFail.fullReport.cells.find((c) => c.id === 'error__mobile__dark');
    assert.strictEqual(failedCell.pass, false);
    assert.ok(failedCell.errors.some((e) => e.kind === 'analyzer-error'));
    assert.strictEqual(failedCell.analyzers.layoutOverflowTap.status, 'ok');

    const { fullReport: _drop, ...compactProof } = resAnalyzerFail;
    void _drop;
    const fitted = fitProofWithinBudget(compactProof, MAX_STDOUT_BYTES - 1);
    assert.ok(Buffer.byteLength(fitted.json + '\n', 'utf8') <= MAX_STDOUT_BYTES);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ===========================================================================
// TIER 3: Value-Validation Benchmarks
// ===========================================================================

test('Tier 3.1: AI-slop detector corpus achieves >= 90% recall on slop templates and <= 10% false positives on clean dark-mode UIs', () => {
  const slopCorpus = [
    // 1. Classic zinc-950 + purple/cyan radial glow
    '<!DOCTYPE html><html><head><style>body{background:#09090b;color:#fafafa}.hero{background:radial-gradient(circle,#a855f7,#22d3ee)}</style></head><body><main><h1>Platform</h1></main></body></html>',
    // 2. Tailwind bg-zinc-950 + neon shadow + gradient
    '<!DOCTYPE html><html><body class="bg-zinc-950 text-white"><div class="bg-gradient-to-r from-purple-500 to-cyan-400 shadow-purple-500">Launch</div></body></html>',
    // 3. Slate-950 + emerald/cyan glow orb
    '<!DOCTYPE html><html><head><style>body{background:#020617}.orb{background:#10b981;filter:blur(90px)}</style></head><body><main><h1>Cloud</h1></main></body></html>',
    // 4. Sparkle pill eyebrow + hype copy
    '<!DOCTYPE html><html><body><span class="pill">✨ Introducing Next-Gen Studio</span><h1>Build Faster</h1></body></html>',
    // 5. Sparkle SVG badge
    '<!DOCTYPE html><html><body><div class="badge"><svg class="lucide-sparkles" aria-label="Sparkles"></svg>AI-Powered</div></body></html>',
    // 6. Stacked backdrop-filter blur
    '<!DOCTYPE html><html><head><style>.a{backdrop-filter:blur(12px)}.b{backdrop-filter:blur(8px)}</style></head><body><div class="a"><div class="b">Glass</div></div></body></html>',
    // 7. Excessive (>2) backdrop blur layers
    '<!DOCTYPE html><html><body><div class="backdrop-blur-md">1</div><div class="backdrop-blur-lg">2</div><div class="backdrop-blur-xl">3</div></body></html>',
    // 8. Boilerplate 3-card feature grid
    '<!DOCTYPE html><html><head><style>.grid{display:grid;grid-template-columns:repeat(3,1fr)}</style></head><body><section class="grid"><article class="card"><h3>Fast</h3><p>Speed.</p></article><article class="card"><h3>Safe</h3><p>Trust.</p></article><article class="card"><h3>Scale</h3><p>Growth.</p></article></section></body></html>',
    // 9. Banned Calibri font
    '<!DOCTYPE html><html><head><style>body{font-family:Calibri,sans-serif}</style></head><body><h1>Memo</h1></body></html>',
    // 10. Banned Aptos font
    '<!DOCTYPE html><html><head><style>body{font-family:"Aptos",sans-serif}</style></head><body><h1>Deck</h1></body></html>',
    // 11. Unfilled placeholder / Lorem ipsum
    '<!DOCTYPE html><html><body><h1>[Your Company Name]</h1><p>Lorem ipsum dolor sit amet.</p></body></html>',
    // 12. AI cliché headline + dead-end ellipsis
    '<!DOCTYPE html><html><body><h1>Elevate Your Workflow Today</h1><div style="text-overflow:ellipsis;overflow:hidden">Truncated metric</div></body></html>',
  ];

  const cleanDarkModeCorpus = [
    // 1. Clean slate-950 terminal dashboard with neutral shadows and 1 emerald status dot
    '<!DOCTYPE html><html><head><style>body{background:#020617;color:#e2e8f0;font-family:Inter,sans-serif}.card{background:#0f172a;box-shadow:0 4px 12px rgba(0,0,0,0.45)}.ok{color:#10b981}</style></head><body><main><h1>Cluster Health</h1><div class="card"><span class="ok">Healthy</span></div></main></body></html>',
    // 2. Clean zinc-950 IDE workspace with accessible links and neutral border
    '<!DOCTYPE html><html><head><style>body{background:#09090b;color:#f4f4f5;font-family:"IBM Plex Sans",sans-serif}.panel{border:1px solid #27272a;box-shadow:0 2px 8px rgba(0,0,0,0.5)}</style></head><body><nav><a href="#files">Files</a><a href="#git">Git</a><a href="#run">Run</a></nav><main><h1>Editor</h1><section class="panel"><button class="btn-primary">Build</button></section></main></body></html>',
    // 3. Clean 3-column KPI stat strip (NOT a 3-card marketing grid)
    '<!DOCTYPE html><html><body class="bg-slate-900 text-slate-100"><div class="grid-cols-3"><div class="stat"><span>CPU</span><strong>42%</strong></div><div class="stat"><span>Mem</span><strong>61%</strong></div><div class="stat"><span>P99</span><strong>14ms</strong></div></div></body></html>',
    // 4. Clean dark-mode docs page with single sticky header backdrop-blur
    '<!DOCTYPE html><html><head><style>body{background:#0f172a;color:#f8fafc;font-family:system-ui}header{backdrop-filter:blur(8px);background:rgba(15,23,42,0.85)}</style></head><body><header><nav><a href="#docs">Docs</a><a href="#api">API</a></nav></header><main><h1>Reference</h1></main></body></html>',
    // 5. Clean dark-mode data table with hover title + ▸ expander escape hatches
    '<!DOCTYPE html><html><head><style>body{background:#09090b;color:#fafafa}.ell{text-overflow:ellipsis;overflow:hidden;white-space:nowrap}</style></head><body><table><tr><td><span class="ell" title="Full trace identifier">trace_9182</span><button type="button" aria-expanded="false">▸</button></td></tr></table></body></html>',
    // 6. Clean dark-mode telemetry console using Tailwind bg-zinc-950 + emerald-500 badge (no glow)
    '<!DOCTYPE html><html><body class="bg-zinc-950 text-zinc-100"><main><h1>Deployments</h1><span class="bg-emerald-500 px-2 py-1 rounded">Live</span></main></body></html>',
    // 7. Clean dark-mode modal with details disclosure + 2-column grid
    '<!DOCTYPE html><html><head><style>body{background:#0a0a0a;color:#ededed}.two{display:grid;grid-template-columns:1fr 1fr;gap:16px}</style></head><body><main><h1>Audit</h1><div class="two"><div>Left</div><div>Right</div></div><details><summary>Raw</summary><p class="truncate">Inside details</p></details></main></body></html>',
    // 8. Clean dark-mode form with 1 primary CTA and 1 secondary cancel
    '<!DOCTYPE html><html><head><style>body{background:#0b0f19;color:#e5e7eb;font-family:"Plus Jakarta Sans",sans-serif}</style></head><body><form><h1>API Token</h1><button type="submit" class="btn-primary">Create</button><button type="button" class="btn-secondary">Cancel</button></form></body></html>',
    // 9. Clean dark-mode billing view with breadcrumb (>7 links allowed) + 5-item main nav
    '<!DOCTYPE html><html><head><style>body{background:#030712;color:#f9fafb}</style></head><body><nav aria-label="Main"><a href="#1">A</a><a href="#2">B</a><a href="#3">C</a></nav><nav aria-label="Breadcrumb"><a href="#a">1</a><a href="#b">2</a><a href="#c">3</a><a href="#d">4</a><a href="#e">5</a><a href="#f">6</a><a href="#g">7</a><a href="#h">8</a></nav><main><h1>Usage</h1></main></body></html>',
    // 10. Clean dark-mode alert drawer with reduced motion + focus-visible
    '<!DOCTYPE html><html><head><style>body{background:#0f172a;color:#e2e8f0}:focus-visible{outline:2px solid #93c5fd}button{transition:opacity 120ms}@media(prefers-reduced-motion:reduce){*{transition-duration:0.01ms}}</style></head><body><main><h1>Alerts</h1><button type="button">Acknowledge</button></main></body></html>',
    // 11. Clean dark-mode status page mentioning literal word "magic" in prose outside pill badge
    '<!DOCTYPE html><html><head><style>body{background:#09090b;color:#e4e4e7}</style></head><body><main><h1>Parser Notes</h1><p>Removed magic constants from tokenizer.</p></main></body></html>',
    // 12. Clean dark-mode 4-column bento grid
    '<!DOCTYPE html><html><head><style>body{background:#020617;color:#f1f5f9}.bento{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}</style></head><body><section class="bento"><article class="card"><h3>A</h3><p>1</p></article><article class="card"><h3>B</h3><p>2</p></article><article class="card"><h3>C</h3><p>3</p></article><article class="card"><h3>D</h3><p>4</p></article></section></body></html>',
  ];

  const slopHits = slopCorpus.filter((html) => !runSlopDensityAudit({ html }).pass).length;
  const recall = slopHits / slopCorpus.length;

  const falsePositives = cleanDarkModeCorpus.filter((html) => !runSlopDensityAudit({ html }).pass).length;
  const falsePositiveRate = falsePositives / cleanDarkModeCorpus.length;

  assert.ok(recall >= 0.90, `AI-slop recall ${(recall * 100).toFixed(1)}% < 90% (${slopHits}/${slopCorpus.length})`);
  assert.ok(
    falsePositiveRate <= 0.10,
    `Clean dark-mode UI false positive rate ${(falsePositiveRate * 100).toFixed(1)}% > 10% (${falsePositives}/${cleanDarkModeCorpus.length})`
  );
});

test('Tier 3.2: APCA vs WCAG perceptual contrast lift on dark-surface edge cases', () => {
  // Cases where WCAG 2.x AA passes (>= 4.5:1) on dark surfaces, yet APCA W3 0.0.98G-4g
  // flags low perceptual readability (|Lc| < minLcRequired):
  const darkEdgeCases = [
    { fg: '#767676', bg: '#000000', fontSize: 16, fontWeight: 400, label: 'mid-gray on pure black' },
    { fg: '#ff0000', bg: '#000000', fontSize: 16, fontWeight: 400, label: 'pure red on pure black' },
    { fg: '#3b82f6', bg: '#09090b', fontSize: 16, fontWeight: 400, label: 'blue-500 on zinc-950' },
    { fg: '#94a3b8', bg: '#09090b', fontSize: 14, fontWeight: 400, label: 'slate-400 14px body on zinc-950' },
  ];

  for (const tc of darkEdgeCases) {
    const res = evaluateContrastLocal({
      foreground: tc.fg,
      background: tc.bg,
      fontSize: tc.fontSize,
      fontWeight: tc.fontWeight,
    });
    assert.strictEqual(res.wcag.aa, true, `${tc.label}: expected WCAG AA pass (ratio=${res.wcag.ratio})`);
    assert.strictEqual(res.apca.polarity, 'light-on-dark');
    assert.strictEqual(res.apca.pass, false, `${tc.label}: expected APCA fail (|Lc|=${res.apca.absLc} < ${res.apca.minLcRequired})`);
    assert.strictEqual(res.pass, false, `${tc.label}: combined gate must catch WCAG false-pass via APCA`);
  }

  // Polarity asymmetry: light-on-dark vs swapped dark-on-light produces distinct signed Lc magnitude
  const lightOnDark = evaluateContrastLocal({ foreground: '#767676', background: '#000000', fontSize: 16, fontWeight: 400 });
  const darkOnLight = evaluateContrastLocal({ foreground: '#000000', background: '#767676', fontSize: 16, fontWeight: 400 });
  assert.strictEqual(lightOnDark.wcag.ratio, darkOnLight.wcag.ratio);
  assert.ok(lightOnDark.apca.lc < 0 && darkOnLight.apca.lc > 0);
  assert.notStrictEqual(lightOnDark.apca.absLc, darkOnLight.apca.absLc);

  // Clean high-legibility dark surface passes both WCAG AAA and APCA
  const cleanDark = evaluateContrastLocal({ foreground: '#e2e8f0', background: '#0f172a', fontSize: 16, fontWeight: 400 });
  assert.strictEqual(cleanDark.wcag.aa, true);
  assert.strictEqual(cleanDark.apca.pass, true);
  assert.ok(cleanDark.apca.absLc >= 85);
  assert.strictEqual(cleanDark.pass, true);

  // Modern oklch() + color-mix() colors evaluate directly
  const modernDark = evaluateContrastLocal({
    foreground: 'color-mix(in srgb, oklch(0.92 0.02 250) 90%, #ffffff)',
    background: 'oklch(0.18 0.02 255)',
    fontSize: 16,
    fontWeight: 400,
  });
  assert.strictEqual(modernDark.pass, true);
  assert.strictEqual(modernDark.apca.polarity, 'light-on-dark');
});

test('Tier 3.3: full-bleed cover slides pass without false-positive margin clipping while true clipping still fails', () => {
  // 1. Solid dark cover with centered title block (dominant dark background, interior text)
  const solidDarkCover = buildPngBuffer(120, 80, (x, y) => (
    x >= 30 && x < 90 && y >= 30 && y < 50 ? [248, 250, 252] : [15, 23, 42]
  ));

  // 2. Full-bleed gradient cover (vertical dark-to-indigo gradient across full canvas)
  const gradientCover = buildPngBuffer(120, 80, (x, y) => {
    const t = y / 79;
    if (x >= 25 && x < 75 && y >= 32 && y < 44) return [248, 250, 252];
    return [Math.round(15 + t * 25), Math.round(23 + t * 20), Math.round(42 + t * 70)];
  });

  // 3. Split-panel cover (left 45% navy bleed, right 55% light canvas with interior title)
  const splitPanelCover = buildPngBuffer(120, 80, (x, y) => {
    if (x < 54) return [15, 61, 94];
    if (x >= 68 && x < 105 && y >= 28 && y < 52) return [15, 23, 42];
    return [248, 250, 252];
  });

  // 4. Hero-band cover (top 35% dark crimson header band bleeding left/top/right, bottom 65% light canvas)
  const heroBandCover = buildPngBuffer(120, 80, (x, y) => {
    if (y < 28) return [127, 29, 29];
    if (x >= 24 && x < 96 && y >= 42 && y < 60) return [15, 23, 42];
    return [248, 250, 252];
  });

  // 5. Full-bleed artwork cover (rich multi-band geometric bleed across all 4 edges)
  const artworkCover = buildPngBuffer(120, 80, (x, y) => {
    if (x >= 35 && x < 85 && y >= 32 && y < 48) return [255, 255, 255];
    if (x + y < 90) return [15, 61, 94];
    if (x + y < 140) return [30, 41, 59];
    return [17, 24, 39];
  });

  for (const [name, pngBuf] of [
    ['solidDarkCover', solidDarkCover],
    ['gradientCover', gradientCover],
    ['splitPanelCover', splitPanelCover],
    ['heroBandCover', heroBandCover],
    ['artworkCover', artworkCover],
  ]) {
    const res = analyzePngBuffer(pngBuf, { pageNumber: 1, fileLabel: `${name}.png` });
    assert.strictEqual(res.pass, true, `${name} should pass without false-positive clipping: ${JSON.stringify(res.findings)}`);
    assert.strictEqual(res.hasEdgeClipping, false, `${name} must have hasEdgeClipping === false`);
  }

  // Negative control 1: split-panel cover with clipped text on the non-bled right edge MUST still fail
  const splitPanelWithRightClip = buildPngBuffer(120, 80, (x, y) => {
    if (x < 54) return [15, 61, 94];
    if (x >= 117 && y >= 35 && y < 55) return [220, 38, 38];
    return [248, 250, 252];
  });
  const badSplitRes = analyzePngBuffer(splitPanelWithRightClip, { pageNumber: 1, fileLabel: 'bad-split.png' });
  assert.strictEqual(badSplitRes.pass, false);
  assert.strictEqual(badSplitRes.hasEdgeClipping, true);
  assert.deepStrictEqual(badSplitRes.clippedEdges, ['right']);

  // Negative control 2: interior content slide (page 2) with clipped left ink MUST still fail
  const clippedContentSlide = buildPngBuffer(120, 80, (x, y) => {
    if (x >= 25 && x < 95 && y >= 20 && y < 60) return [15, 23, 42];
    if (x >= 1 && x <= 3 && y >= 30 && y < 50) return [220, 38, 38];
    return [248, 250, 252];
  });
  const badContentRes = analyzePngBuffer(clippedContentSlide, { pageNumber: 2, fileLabel: 'page-2.png' });
  assert.strictEqual(badContentRes.pass, false);
  assert.strictEqual(badContentRes.hasEdgeClipping, true);
  assert.ok(badContentRes.findings.some((f) => f.rule === 'doc-edge-margin-clipping'));
});

test('Tier 3.4: latency SLAs (< 150ms / < 200ms / < 250ms) & >= 90% context-byte compression across engines', async () => {
  const rows = Array.from({ length: 200 }, (_, i) =>
    `<tr><td title="Full row ${i}" style="text-overflow:ellipsis;overflow:hidden;">Row ${i}</td><td><button type="button" aria-expanded="false" aria-controls="det-${i}">▸</button><div id="det-${i}">Detail ${i}</div></td></tr>`
  ).join('\n');
  const realisticHtml = [
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>SLA Benchmark Page</title>',
    '<style>body{background:#0f172a;color:#e2e8f0}:focus-visible{outline:2px solid #93c5fd}@media(prefers-reduced-motion:reduce){*{transition-duration:0.01ms}}</style>',
    '</head><body><header><nav aria-label="Main"><a href="#a">Overview</a><a href="#b">Metrics</a></nav></header>',
    `<main><h1>Bench</h1><button type="button" class="btn-primary">Run</button><table>${rows}</table></main></body></html>`,
  ].join('\n');

  const svgSample = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">${'<path d="M2 2h20v20H2z"/>'.repeat(100)}</svg>`;
  const figColors = {};
  const locColors = {};
  for (let i = 0; i < 200; i += 1) {
    figColors[`tok-${i}`] = '#0F3D5E';
    locColors[`tok-${i}`] = '#1D4ED8';
  }
  const hdPng = buildPngBuffer(1280, 720, (x, y) => (
    x >= 80 && x < 1200 && y >= 60 && y < 660 ? [15, 23, 42] : [248, 250, 252]
  ));

  const measureMs = async (fn) => {
    await fn();
    const t0 = performance.now();
    await fn();
    return performance.now() - t0;
  };

  // < 150ms SLA group
  const contrastMs = await measureMs(() => evaluateContrastLocal({ foreground: '#e2e8f0', background: '#0f172a' }));
  const svgMs = await measureMs(() => lintSvgContent(svgSample, 'bench.svg'));
  const figmaMs = await measureMs(() => diffTokens(extractFigmaTokens({ colors: figColors }), extractLocalTokens({ colors: locColors })));
  const glassStaticMs = await measureMs(async () => {
    await runAxeAccessibilityAudit({ html: realisticHtml, disableAxe: true });
    await runLayoutAndTapTargetAudit({ html: realisticHtml, viewport: 'desktop' });
    await runKeyboardFocusAndMotionAudit({ html: realisticHtml });
  });

  assert.ok(contrastMs < 150, `contrast SLA exceeded 150ms: ${contrastMs.toFixed(2)}ms`);
  assert.ok(svgMs < 150, `svg lint SLA exceeded 150ms: ${svgMs.toFixed(2)}ms`);
  assert.ok(figmaMs < 150, `figma-parity SLA exceeded 150ms: ${figmaMs.toFixed(2)}ms`);
  assert.ok(glassStaticMs < 150, `glass-analyzers static SLA exceeded 150ms: ${glassStaticMs.toFixed(2)}ms`);

  // < 200ms SLA
  const slopMs = await measureMs(() => runSlopDensityAudit({ html: realisticHtml }));
  assert.ok(slopMs < 200, `slop-density SLA exceeded 200ms: ${slopMs.toFixed(2)}ms`);

  // < 250ms SLA
  const docPngMs = await measureMs(() => analyzePngBuffer(hdPng, { pageNumber: 2, fileLabel: 'hd-slide.png' }));
  assert.ok(docPngMs < 250, `doc-visual PNG SLA exceeded 250ms: ${docPngMs.toFixed(2)}ms`);

  // >= 90% context-byte compression across all 5 payload fitters (>= 100 KiB -> <= 8192 bytes)
  const bigItems = Array.from({ length: 450 }, (_, i) => ({
    id: `item-${i}`,
    rule: `rule-${i}`,
    severity: 'error',
    element: `td#cell-${i}`,
    message: 'Diagnostic violation payload ' + 'x'.repeat(160),
    snippet: 'y'.repeat(80),
  }));

  const compressionCases = [
    ['live-glass', { schemaVersion: 1, runId: 'cmp', ok: false, pass: false, driver: 'static-fallback', browserStatus: 'skipped', artifactDir: '.local/live-glass/cmp', reportPath: '.local/live-glass/cmp/report.json', matrix: { total: 20, passed: 0, failed: 20, captured: 0 }, counts: { errors: 450 }, analyzers: { accessibility: { status: 'fallback', pass: false, topViolations: bigItems } }, cells: bigItems, topFindings: bigItems }, (p) => fitProofWithinBudget(p, MAX_STDOUT_BYTES - 1)],
    ['slop-density', { schemaVersion: 1, ok: false, pass: false, status: 'ok', target: 'big.html', counts: { total: 450 }, totalFindings: 450, findings: bigItems }, (p) => fitSlopBudget(p, MAX_STDOUT_BYTES - 1)],
    ['figma-parity', { schemaVersion: 1, capability: 'diff', ok: true, pass: false, inSync: false, counts: { drifted: 450 }, drifted: bigItems, missing: bigItems, extra: bigItems }, (p) => fitFigmaBudget(p, MAX_STDOUT_BYTES - 1)],
    ['doc-visual', { schemaVersion: 1, capability: 'doc-visual-audit', ok: true, pass: false, status: 'failed', runId: 'cmp', visual: { checked: true, pass: false, pages: bigItems }, findings: bigItems }, (p) => fitDocBudget(p, MAX_STDOUT_BYTES - 1)],
    ['contrast-svg-cli', { schemaVersion: 1, capability: 'lint-svg', ok: true, pass: false, counts: { filesChecked: 450, filesFailed: 450 }, files: bigItems, issues: bigItems }, (p) => fitContrastBudget(p, MAX_STDOUT_BYTES - 1)],
  ];

  for (const [name, rawPayload, fitFn] of compressionCases) {
    const rawBytes = Buffer.byteLength(JSON.stringify(rawPayload), 'utf8');
    assert.ok(rawBytes >= 100 * 1024, `${name}: expected >= 100 KiB raw payload, got ${rawBytes}`);
    const fitted = fitFn(rawPayload);
    const outBytes = Buffer.byteLength(fitted.json + '\n', 'utf8');
    assert.ok(outBytes <= MAX_STDOUT_BYTES, `${name}: fitted ${outBytes} > ${MAX_STDOUT_BYTES}`);
    const ratio = 1 - outBytes / rawBytes;
    assert.ok(ratio >= 0.90, `${name}: compression ${(ratio * 100).toFixed(2)}% < 90%`);
    assert.doesNotThrow(() => JSON.parse(fitted.json), `${name}: fitted output must remain valid JSON`);
  }
});

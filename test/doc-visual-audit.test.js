'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

const {
  decodePngBuffer,
  analyzePngBuffer,
  auditDocument,
  detectRenderers,
  fitResultWithinBudget,
} = require('../engine/doc-visual-audit');
const { MAX_STDOUT_BYTES } = require('../engine/datasets');

const ROOT = path.join(__dirname, '..');
const ENGINE_PATH = path.join(ROOT, 'engine', 'doc-visual-audit.js');

const SCRUBBED_KEYS = [
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
];

function makeTmpDir(prefix = 'hp-doc-visual-test-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeCleanEnv(extra = {}) {
  return {
    PATH: process.env.PATH || '',
    HOME: os.homedir(),
    USERPROFILE: os.homedir(),
    ...extra,
  };
}

function makeHostileEnv(extra = {}) {
  const env = {
    PATH: process.env.PATH || '',
    HOME: os.homedir(),
    USERPROFILE: os.homedir(),
  };
  for (const key of SCRUBBED_KEYS) {
    env[key] = `hostile-${key.toLowerCase()}-payload`;
  }
  return { ...env, ...extra };
}

function assertEnvScrubbed(childEnv) {
  assert.ok(childEnv && typeof childEnv === 'object', 'expected child env object');
  for (const key of SCRUBBED_KEYS) {
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(childEnv, key),
      false,
      `scrubbed env must omit ${key}`
    );
  }
}

function tryCreateSymlink(target, linkPath, type = 'file') {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'ENOTSUP')) {
      return false;
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Zero-Dependency PNG / ZIP (PPTX) / PDF Test Fixture Builders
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

function buildPngBuffer(width, height, pixelFn, options = {}) {
  const colorType = options.colorType !== undefined ? options.colorType : 2;
  const filterType = options.filterType !== undefined ? options.filterType : 0;
  const channels = colorType === 6 ? 4 : 3;
  const rowStride = width * channels;
  const raw = Buffer.alloc(height * (1 + rowStride));

  for (let y = 0; y < height; y += 1) {
    const rowOff = y * (1 + rowStride);
    raw[rowOff] = filterType;
    const rawRow = Buffer.alloc(rowStride);
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a = 255] = pixelFn(x, y);
      const pxOff = x * channels;
      rawRow[pxOff] = r & 0xff;
      rawRow[pxOff + 1] = g & 0xff;
      rawRow[pxOff + 2] = b & 0xff;
      if (channels === 4) rawRow[pxOff + 3] = a & 0xff;
    }
    if (filterType === 1) {
      for (let x = 0; x < rowStride; x += 1) {
        const left = x >= channels ? rawRow[x - channels] : 0;
        raw[rowOff + 1 + x] = (rawRow[x] - left) & 0xff;
      }
    } else {
      rawRow.copy(raw, rowOff + 1);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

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

function buildMinimalPdf(body = 'BT /F1 18 Tf 72 700 Td (Clean Slide) Tj ET') {
  const compressed = zlib.deflateSync(Buffer.from(body, 'latin1'));
  return Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
    compressed,
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ]);
}

function buildMinimalPptx() {
  return buildMinimalZip({
    'ppt/presentation.xml': '<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>',
    'ppt/slides/slide1.xml': '<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><a:t xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">Quarterly Summary</a:t></p:sld>',
  });
}

// ---------------------------------------------------------------------------
// 1. Synthetic PNG Blank-Page, Margin-Clipping & Clean Slide Detection
// ---------------------------------------------------------------------------

test('synthetic PNG gate detects near-blank (>98.5% uniform), edge/margin clipping (<=4px), and clean passing slides', () => {
  // Near-blank 100x100 PNG: 99.9% white (#FFFFFF) with 10 dark pixels in center
  const blankPng = buildPngBuffer(100, 100, (x, y) => {
    if (y === 50 && x >= 45 && x < 55) return [15, 23, 42];
    return [255, 255, 255];
  });
  const blankRes = analyzePngBuffer(blankPng, { pageNumber: 1, fileLabel: 'page-1.png' });
  assert.strictEqual(blankRes.pass, false);
  assert.strictEqual(blankRes.isNearBlank, true);
  assert.ok(blankRes.uniformPercent > 98.5, `expected uniformPercent > 98.5, got ${blankRes.uniformPercent}`);
  assert.strictEqual(blankRes.hasEdgeClipping, false);
  assert.ok(blankRes.findings.some((f) => f.rule === 'doc-near-blank-page'));

  // Margin-clipped 100x100 PNG: substantial interior content + ink touching <= 4px of left edge
  const leftClipPng = buildPngBuffer(100, 100, (x, y) => {
    if (x >= 20 && x < 70 && y >= 20 && y < 70) return [15, 23, 42];
    if (x >= 1 && x <= 3 && y >= 30 && y < 50) return [220, 38, 38];
    return [248, 250, 252];
  });
  const leftClipRes = analyzePngBuffer(leftClipPng, { pageNumber: 2, fileLabel: 'page-2.png' });
  assert.strictEqual(leftClipRes.pass, false);
  assert.strictEqual(leftClipRes.isNearBlank, false);
  assert.strictEqual(leftClipRes.hasEdgeClipping, true);
  assert.ok(leftClipRes.edgeInkPixels > 0);
  assert.deepStrictEqual(leftClipRes.clippedEdges, ['left']);
  assert.ok(leftClipRes.findings.some((f) => f.rule === 'doc-edge-margin-clipping'));

  // Multi-edge clipping (top + right + bottom) with Sub filter (1) and RGBA colorType (6)
  const multiClipRgbaPng = buildPngBuffer(
    80,
    80,
    (x, y) => {
      if (x >= 18 && x < 62 && y >= 18 && y < 62) return [15, 23, 42, 255];
      if (y === 2 && x >= 25 && x < 35) return [15, 23, 42, 255];
      if (x === 77 && y >= 25 && y < 35) return [15, 23, 42, 255];
      if (y === 78 && x >= 25 && x < 35) return [15, 23, 42, 255];
      return [255, 255, 255, 255];
    },
    { colorType: 6, filterType: 1 }
  );
  const decoded = decodePngBuffer(multiClipRgbaPng);
  assert.strictEqual(decoded.width, 80);
  assert.strictEqual(decoded.height, 80);
  const multiClipRes = analyzePngBuffer(multiClipRgbaPng, { pageNumber: 3, fileLabel: 'page-3.png' });
  assert.strictEqual(multiClipRes.pass, false);
  assert.strictEqual(multiClipRes.hasEdgeClipping, true);
  assert.deepStrictEqual(multiClipRes.clippedEdges, ['top', 'right', 'bottom']);

  // Clean passing 100x100 PNG with safe >= 20px margins
  const cleanPng = buildPngBuffer(100, 100, (x, y) => {
    if (x >= 20 && x < 80 && y >= 20 && y < 80) return [15, 23, 42];
    return [248, 250, 252];
  });
  const cleanRes = analyzePngBuffer(cleanPng, { pageNumber: 4, fileLabel: 'page-4.png' });
  assert.strictEqual(cleanRes.pass, true);
  assert.strictEqual(cleanRes.isNearBlank, false);
  assert.strictEqual(cleanRes.hasEdgeClipping, false);
  assert.deepStrictEqual(cleanRes.findings, []);
});

// ---------------------------------------------------------------------------
// 2. Mock soffice/pdftoppm Execution (shell:false + scrubbed env) & Fallback
// ---------------------------------------------------------------------------

test('mock soffice/pdftoppm verify shell:false + scrubbed env, and absent binaries fall back to structural-only-no-renderer', () => {
  const tmpDir = makeTmpDir('hp-doc-mock-');
  try {
    const pptxPath = path.join(tmpDir, 'deck.pptx');
    const pdfPath = path.join(tmpDir, 'handout.pdf');
    fs.writeFileSync(pptxPath, buildMinimalPptx());
    fs.writeFileSync(pdfPath, buildMinimalPdf());

    const cleanSlidePng = buildPngBuffer(100, 100, (x, y) => (
      x >= 20 && x < 80 && y >= 20 && y < 80 ? [15, 23, 42] : [248, 250, 252]
    ));
    const blankSlidePng = buildPngBuffer(100, 100, () => [255, 255, 255]);
    const clippedSlidePng = buildPngBuffer(100, 100, (x, y) => {
      if (x >= 20 && x < 70 && y >= 20 && y < 70) return [15, 23, 42];
      if (x === 0 && y >= 20 && y < 50) return [220, 38, 38];
      return [248, 250, 252];
    });

    // Passing mock soffice -> pdftoppm pipeline
    const passCalls = [];
    const passRes = auditDocument({
      file: 'deck.pptx',
      root: tmpDir,
      runId: 'mock-pass',
      sofficeBin: '/mock/soffice',
      pdftoppmBin: '/mock/pdftoppm',
      env: makeHostileEnv(),
      includeDefaultDirs: false,
      spawnSync(bin, args, opts) {
        passCalls.push({ bin, args, opts });
        if (bin === '/mock/soffice') {
          const outdirIdx = args.indexOf('--outdir');
          const outdir = args[outdirIdx + 1];
          fs.writeFileSync(path.join(outdir, 'deck.pdf'), buildMinimalPdf());
          return { status: 0, stdout: '', stderr: '' };
        }
        if (bin === '/mock/pdftoppm') {
          const prefix = args[args.length - 1];
          fs.writeFileSync(`${prefix}-1.png`, cleanSlidePng);
          fs.writeFileSync(`${prefix}-2.png`, cleanSlidePng);
          return { status: 0, stdout: '', stderr: '' };
        }
        throw new Error(`Unexpected binary ${bin}`);
      },
    });

    assert.strictEqual(passCalls.length, 2);
    assert.strictEqual(passCalls[0].bin, '/mock/soffice');
    assert.ok(passCalls[0].args.some((a) => a.startsWith('-env:UserInstallation=file://')));
    assert.ok(passCalls[0].args.includes('--headless'));
    assert.strictEqual(passCalls[0].opts.shell, false);
    assertEnvScrubbed(passCalls[0].opts.env);

    assert.strictEqual(passCalls[1].bin, '/mock/pdftoppm');
    assert.deepStrictEqual(passCalls[1].args.slice(0, 3), ['-png', '-r', '150']);
    assert.strictEqual(passCalls[1].opts.shell, false);
    assertEnvScrubbed(passCalls[1].opts.env);

    assert.strictEqual(passRes.pass, true);
    assert.strictEqual(passRes.status, 'passed');
    assert.strictEqual(passRes.visual.checked, true);
    assert.strictEqual(passRes.visual.pagesRendered, 2);
    assert.strictEqual(passRes.visual.pagesAnalyzed, 2);
    assert.strictEqual(fs.existsSync(path.join(tmpDir, passRes.artifacts.reportJson)), true);
    const passRunDir = path.join(tmpDir, passRes.artifacts.runDir);
    assert.strictEqual(
      fs.readdirSync(passRunDir).some((n) => n.startsWith('.lo-profile-')),
      false,
      'temporary LibreOffice profile dir must be cleaned up'
    );

    // Failing mock pipeline catching blank + edge-clipped slides
    const failRes = auditDocument({
      file: 'deck.pptx',
      root: tmpDir,
      runId: 'mock-fail',
      sofficeBin: '/mock/soffice',
      pdftoppmBin: '/mock/pdftoppm',
      env: makeHostileEnv(),
      includeDefaultDirs: false,
      spawnSync(bin, args) {
        if (bin === '/mock/soffice') {
          const outdir = args[args.indexOf('--outdir') + 1];
          fs.writeFileSync(path.join(outdir, 'deck.pdf'), buildMinimalPdf());
          return { status: 0, stdout: '', stderr: '' };
        }
        const prefix = args[args.length - 1];
        fs.writeFileSync(`${prefix}-1.png`, blankSlidePng);
        fs.writeFileSync(`${prefix}-2.png`, clippedSlidePng);
        return { status: 0, stdout: '', stderr: '' };
      },
    });

    assert.strictEqual(failRes.pass, false);
    assert.strictEqual(failRes.status, 'failed');
    assert.strictEqual(failRes.visual.blankPages, 1);
    assert.strictEqual(failRes.visual.clippedPages, 1);
    assert.ok(failRes.findings.some((f) => f.rule === 'doc-near-blank-page'));
    assert.ok(failRes.findings.some((f) => f.rule === 'doc-edge-margin-clipping'));

    // Absent binaries degrade cleanly to structural-only-no-renderer
    const absentDetected = detectRenderers({
      format: 'pptx',
      env: { PATH: '' },
      includeDefaultDirs: false,
    });
    assert.strictEqual(absentDetected.ready, false);
    assert.deepStrictEqual(absentDetected.missing, ['soffice', 'pdftoppm']);
    assert.ok(absentDetected.installHint.includes('install-tools.js'));

    const fallbackRes = auditDocument({
      file: 'deck.pptx',
      root: tmpDir,
      runId: 'no-render-pptx',
      env: { PATH: '' },
      includeDefaultDirs: false,
    });
    assert.strictEqual(fallbackRes.ok, true);
    assert.strictEqual(fallbackRes.pass, true);
    assert.strictEqual(fallbackRes.status, 'structural-only-no-renderer');
    assert.strictEqual(fallbackRes.visual.checked, false);
    assert.strictEqual(fallbackRes.renderers.ready, false);

    // CLI --no-render --json on valid vs corrupt PDF
    const cliPdfOk = spawnSync(
      process.execPath,
      [ENGINE_PATH, 'handout.pdf', '--root', tmpDir, '--run-id', 'cli-pdf-ok', '--no-render', '--json'],
      { cwd: ROOT, env: makeCleanEnv(), encoding: 'utf8', timeout: 15000, shell: false }
    );
    assert.strictEqual(cliPdfOk.status, 0, cliPdfOk.stderr);
    assert.ok(Buffer.byteLength(cliPdfOk.stdout, 'utf8') <= MAX_STDOUT_BYTES);
    const cliPdfOkJson = JSON.parse(cliPdfOk.stdout);
    assert.strictEqual(cliPdfOkJson.status, 'structural-only-no-renderer');

    const badPdfPath = path.join(tmpDir, 'corrupt.pdf');
    fs.writeFileSync(badPdfPath, 'not a pdf file', 'utf8');
    const cliPdfBad = spawnSync(
      process.execPath,
      [ENGINE_PATH, 'corrupt.pdf', '--root', tmpDir, '--run-id', 'cli-pdf-bad', '--no-render', '--json'],
      { cwd: ROOT, env: makeCleanEnv(), encoding: 'utf8', timeout: 15000, shell: false }
    );
    assert.strictEqual(cliPdfBad.status, 1);
    const cliPdfBadJson = JSON.parse(cliPdfBad.stdout);
    assert.strictEqual(cliPdfBadJson.pass, false);
    assert.ok(cliPdfBadJson.findings.some((f) => f.rule === 'corrupt-pdf'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Symlinked Input/Output Rejection (ESYMLINK), PATH_ESCAPE & <= 8192B Cap
// ---------------------------------------------------------------------------

test('rejects symlinked input/output (ESYMLINK), PATH_ESCAPE, and enforces <= 8192 byte JSON cap', () => {
  const tmpDir = makeTmpDir('hp-doc-sec-');
  try {
    const pdfPath = path.join(tmpDir, 'real.pdf');
    fs.writeFileSync(pdfPath, buildMinimalPdf());

    const symPdf = path.join(tmpDir, 'link.pdf');
    if (tryCreateSymlink(pdfPath, symPdf, 'file')) {
      assert.throws(
        () => auditDocument({ file: 'link.pdf', root: tmpDir, disableRenderers: true }),
        { code: 'ESYMLINK' }
      );

      const cliSym = spawnSync(
        process.execPath,
        [ENGINE_PATH, 'link.pdf', '--root', tmpDir, '--no-render', '--json'],
        { cwd: ROOT, env: makeCleanEnv(), encoding: 'utf8', timeout: 15000, shell: false }
      );
      assert.strictEqual(cliSym.status, 1);
      const cliSymJson = JSON.parse(cliSym.stdout);
      assert.strictEqual(cliSymJson.code, 'ESYMLINK');
      assert.strictEqual(cliSymJson.pass, false);
    }

    const realOut = path.join(tmpDir, 'real-out');
    fs.mkdirSync(realOut, { recursive: true });
    const symOut = path.join(tmpDir, 'sym-out');
    if (tryCreateSymlink(realOut, symOut, 'dir')) {
      assert.throws(
        () => auditDocument({
          file: 'real.pdf',
          root: tmpDir,
          artifactDir: 'sym-out',
          disableRenderers: true,
        }),
        { code: 'ESYMLINK' }
      );
    }

    // Hostile renderer creating symlinked page PNG inside runDir
    const outsidePng = path.join(tmpDir, 'outside.png');
    fs.writeFileSync(outsidePng, buildPngBuffer(20, 20, () => [255, 255, 255]));
    let createdRenderedSymlink = false;
    assert.throws(
      () => auditDocument({
        file: 'real.pdf',
        root: tmpDir,
        runId: 'sym-png-output',
        pdftoppmBin: '/mock/pdftoppm',
        includeDefaultDirs: false,
        spawnSync(_bin, args) {
          const prefix = args[args.length - 1];
          createdRenderedSymlink = tryCreateSymlink(outsidePng, `${prefix}-1.png`, 'file');
          if (!createdRenderedSymlink) {
            const err = new Error('skip');
            err.code = 'ESYMLINK';
            throw err;
          }
          return { status: 0, stdout: '', stderr: '' };
        },
      }),
      { code: 'ESYMLINK' }
    );

    // Path escape containment
    assert.throws(
      () => auditDocument({
        file: 'real.pdf',
        root: tmpDir,
        artifactDir: '../../escape',
        disableRenderers: true,
      }),
      { code: 'PATH_ESCAPE' }
    );

    // Invalid runId rejection
    assert.throws(
      () => auditDocument({
        file: 'real.pdf',
        root: tmpDir,
        runId: '../escape',
        disableRenderers: true,
      }),
      { code: 'INVALID_RUN_ID' }
    );

    // PNG zlib decompression bomb guard
    const bombIhdr = Buffer.alloc(13);
    bombIhdr.writeUInt32BE(2, 0);
    bombIhdr.writeUInt32BE(2, 4);
    bombIhdr[8] = 8;
    bombIhdr[9] = 2;
    const bombIdat = zlib.deflateSync(Buffer.alloc(1024 * 1024, 0));
    const bombPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      makePngChunk('IHDR', bombIhdr),
      makePngChunk('IDAT', bombIdat),
      makePngChunk('IEND', Buffer.alloc(0)),
    ]);
    assert.throws(() => decodePngBuffer(bombPng), { code: 'PNG_INFLATE_FAILED' });

    // 100-page report budget stress stays <= 8192 UTF-8 bytes
    const manyPages = Array.from({ length: 100 }, (_, i) => ({
      page: i + 1,
      file: `page-${String(i + 1).padStart(3, '0')}.png`,
      width: 1920,
      height: 1080,
      backgroundHex: '#FFFFFF',
      uniformPercent: 99.9,
      isNearBlank: true,
      edgeInkPixels: 12,
      clippedEdges: ['left'],
      hasEdgeClipping: true,
      pass: false,
    }));
    const manyFindings = manyPages.map((p) => ({
      rule: 'doc-near-blank-page',
      severity: 'error',
      page: p.page,
      message: `Page ${p.page} (${p.file}) is near-blank and clipped across slide margin boundary 🔥`,
    }));

    const fitted = fitResultWithinBudget(
      {
        schemaVersion: 1,
        capability: 'doc-visual-audit',
        ok: true,
        pass: false,
        status: 'failed',
        runId: 'stress-100',
        visual: {
          checked: true,
          pass: false,
          pagesRendered: 100,
          pagesAnalyzed: 100,
          blankPages: 100,
          clippedPages: 100,
          pages: manyPages,
        },
        findings: manyFindings,
        artifacts: {
          runDir: '.local/live-glass/docs/stress-100',
          reportJson: '.local/live-glass/docs/stress-100/report.json',
          pngDir: '.local/live-glass/docs/stress-100',
        },
      },
      MAX_STDOUT_BYTES - 1
    );
    assert.ok(Buffer.byteLength(fitted.json + '\n', 'utf8') <= MAX_STDOUT_BYTES);
    assert.strictEqual(fitted.payload.truncated, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

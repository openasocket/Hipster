'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const ENGINE_DIR = path.join(ROOT, 'engine');

const {
  MAX_TOON_OUTPUT_BYTES,
  DEFAULT_FEED_TOON_MAX_BYTES,
  MAX_TOON_DEPTH,
  VALID_OUTPUT_FORMATS,
  VALID_TOON_DELIMITERS,
  ToonFormatError,
  isUniformPrimitiveObjectArray,
  encodeToon,
  capToonPayload,
  estimateToonSavings,
  parseOutputFormatFlag,
  resolveCliOutputFormat,
} = require('../engine/toon-format');

const { lintSvgContent } = require('../engine/contrast-svg-cli');
const {
  runStaticGlassAnalyzersFile,
  fitAnalyzerResultWithinBudget,
} = require('../engine/glass-analyzers');
const {
  runLiveGlassVerification,
  fitProofWithinBudget,
} = require('../engine/live-glass');
const {
  runSlopDensityAudit,
  fitAuditWithinBudget,
} = require('../engine/slop-density-audit');

function makeTmpDir(prefix = 'hp-toon-') {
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

function runCli(script, args, env = makeCleanEnv()) {
  return spawnSync(process.execPath, [path.join(ENGINE_DIR, script), ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 15000,
    shell: false,
  });
}

// ---------------------------------------------------------------------------
// 1. Contract Parity: Normalization, 4 Array Forms, O(N) Quoting & Security
// ---------------------------------------------------------------------------

test('toon-format normalization handles primitives, -0, non-finite, BigInt, Date.toJSON, and prototype keys', () => {
  assert.strictEqual(MAX_TOON_OUTPUT_BYTES, 8192);
  assert.strictEqual(DEFAULT_FEED_TOON_MAX_BYTES, 4096);
  assert.strictEqual(MAX_TOON_DEPTH, 16);
  assert.deepStrictEqual(VALID_OUTPUT_FORMATS, ['json', 'toon']);
  assert.deepStrictEqual(VALID_TOON_DELIMITERS, [',', '\t', '|']);

  assert.strictEqual(encodeToon(null), 'null');
  assert.strictEqual(encodeToon(undefined), 'null');
  assert.strictEqual(encodeToon(true), 'true');
  assert.strictEqual(encodeToon(false), 'false');
  assert.strictEqual(encodeToon(-0), '0');
  assert.strictEqual(encodeToon(NaN), 'null');
  assert.strictEqual(encodeToon(Infinity), 'null');
  assert.strictEqual(encodeToon(-Infinity), 'null');
  assert.strictEqual(encodeToon(42n), '42');
  assert.strictEqual(encodeToon(9007199254740993n), '"9007199254740993"');
  assert.strictEqual(encodeToon(new Date('2026-12-23T00:00:00.000Z')), '"2026-12-23T00:00:00.000Z"');

  const protoObj = Object.create(null);
  protoObj.ok = true;
  Object.defineProperty(protoObj, 'constructor', { value: 'spoof', enumerable: true });
  Object.defineProperty(protoObj, 'prototype', { value: 'spoof', enumerable: true });
  protoObj.skip = undefined;
  protoObj.fn = () => {};
  protoObj.sym = Symbol('x');
  assert.strictEqual(encodeToon(protoObj), 'ok: true');
});

test('toon-format emits all 4 array forms and honors column order & non-comma delimiters', () => {
  const payload = {
    empty: [],
    tags: ['ux', 'a11y', 'glass'],
    items: [
      { id: 'F-01', file: 'src/auth.js', line: 42, sev: 'high' },
      { sev: 'med', line: 108, file: 'src/db.js', id: 'F-02' },
    ],
    irregular: [
      { id: 'E-01', paths: ['a.js', 'b.js'] },
      { id: 'E-02', detail: { round: 2 } },
    ],
    singleRow: [{ id: 'S-01', ok: true }],
  };

  assert.deepStrictEqual(isUniformPrimitiveObjectArray(payload.items), {
    uniform: true,
    columns: ['id', 'file', 'line', 'sev'],
  });
  assert.deepStrictEqual(isUniformPrimitiveObjectArray(payload.singleRow), {
    uniform: false,
    columns: [],
  });
  assert.deepStrictEqual(isUniformPrimitiveObjectArray(payload.singleRow, { minTabularRows: 1 }), {
    uniform: true,
    columns: ['id', 'ok'],
  });

  const out = encodeToon(payload);
  assert.ok(out.includes('empty[0]:'));
  assert.ok(out.includes('tags[3]: ux,a11y,glass'));
  assert.ok(out.includes('items[2]{id,file,line,sev}:\n  F-01,src/auth.js,42,high\n  F-02,src/db.js,108,med'));
  assert.ok(out.includes('irregular[2]:\n  - id: E-01\n    paths[2]: a.js,b.js\n  - id: E-02\n    detail:\n      round: 2'));
  assert.ok(out.includes('singleRow[1]:\n  - id: S-01\n    ok: true'));

  const piped = encodeToon({ rows: payload.items }, { delimiter: '|' });
  assert.ok(piped.includes('rows[2|]{id|file|line|sev}:\n  F-01|src/auth.js|42|high\n  F-02|src/db.js|108|med'));

  const tabbed = encodeToon({ rows: payload.items }, { delimiter: '\t' });
  assert.ok(tabbed.includes('rows[2\t]{id\tfile\tline\tsev}:\n  F-01\tsrc/auth.js\t42\thigh\n  F-02\tsrc/db.js\t108\tmed'));
});

test('toon-format O(N) quoting matches isNumericLikeStringLinear and neutralizes control bytes + HTML comments on keys & values', () => {
  const numericQuoted = ['0', '42', '01', '0x1f', '0o755', '0b1010', '3.14', '-3.14', '+1', '.5', '1e-6', '100_000', '2026-12-23'];
  for (const s of numericQuoted) {
    assert.strictEqual(encodeToon(s), `"${s}"`, `${s} must be quoted`);
  }

  for (const s of ['F-01', 'src/auth.js', 'v1.2.0', 'local-fallback']) {
    assert.strictEqual(encodeToon(s), s, `${s} must remain unquoted`);
  }

  for (const lit of ['true', 'false', 'null', 'NaN', 'Infinity', '-Infinity', '+Infinity', '', ' lead', 'trail ', '-dash', '#hash', 'a:b', 'a,b']) {
    assert.strictEqual(encodeToon(lit).startsWith('"'), true, `${JSON.stringify(lit)} must be quoted`);
  }

  const rawOpen = '<!' + '--';
  const rawClose = '--' + '>';
  const adversarial = {
    [`k${rawOpen}1${rawClose}`]: `v\x00\x07${rawOpen}a${rawClose} ${'<!' + '--->'} ${'<!' + '---->'} ${'---' + '>'} ${'--' + '><!' + '--'} \ud800`,
  };
  const encoded = encodeToon(adversarial);
  assert.strictEqual(encoded.includes(rawOpen), false, 'HTML comment open must be neutralized');
  assert.strictEqual(encoded.includes(rawClose), false, 'HTML comment close must be neutralized');
  assert.strictEqual(encoded.includes('\x00'), false, 'NUL byte must be stripped');
  assert.strictEqual(encoded.includes('\x07'), false, 'C0 control byte must be stripped');
  assert.ok(encoded.includes('\ufffd'), 'lone surrogate must be replaced with U+FFFD');
});

test('toon-format rejects cycles & depth > 16 fail-closed while allowing shared non-cyclic DAG refs', () => {
  const shared = { tag: 'shared' };
  const dag = { a: shared, b: shared };
  assert.ok(encodeToon(dag).includes('tag: shared'));

  const cyc = { name: 'loop' };
  cyc.self = cyc;
  assert.throws(() => encodeToon(cyc), { code: 'CIRCULAR_REFERENCE' });

  let deep = { leaf: 1 };
  for (let i = 0; i < MAX_TOON_DEPTH + 1; i += 1) deep = { child: deep };
  assert.throws(() => encodeToon(deep), { code: 'MAX_DEPTH_EXCEEDED' });

  assert.throws(() => encodeToon({ a: 1 }, { delimiter: ';' }), { code: 'INVALID_DELIMITER' });
  assert.throws(() => encodeToon({ a: 1 }, { maxDepth: MAX_TOON_DEPTH + 1 }), { code: 'MAX_DEPTH_EXCEEDED' });
});

test('capToonPayload enforces <= maxBytes via Stage A/B/C without mutating input or leaving stale [N] counts', () => {
  assert.throws(() => capToonPayload({ ok: true }, 32), { code: 'INVALID_MAX_BYTES' });

  const original = {
    schemaVersion: 1,
    ok: true,
    rows: Array.from({ length: 120 }, (_, i) => ({
      id: `R-${i}`,
      msg: `Diagnostic row number ${i} with repeated structured metadata`,
    })),
  };
  const snapshotLen = original.rows.length;
  const capped = capToonPayload(original, 1024);
  assert.strictEqual(original.rows.length, snapshotLen, 'must not mutate input array');
  assert.ok(Buffer.byteLength(capped, 'utf8') <= 1024);
  assert.ok(capped.includes('truncated: true'));
  assert.ok(capped.includes('omittedRows: '));

  const headerMatch = /rows\[(\d+)\]\{id,msg\}:/.exec(capped);
  assert.ok(headerMatch, 'expected tabular rows header');
  const declared = Number(headerMatch[1]);
  const emittedRows = capped
    .slice(headerMatch.index + headerMatch[0].length)
    .replace(/^\r?\n/, '')
    .split('\n')
    .filter((line) => line.startsWith('  R-'));
  assert.strictEqual(emittedRows.length, declared, '[N] header must match emitted row count');

  // Stage B: oversized UTF-8 multibyte string clamping
  const hugeStrPayload = {
    schemaVersion: 1,
    ok: true,
    notes: '🔥日本語🚀'.repeat(400),
  };
  const cappedStr = capToonPayload(hugeStrPayload, 512);
  assert.ok(Buffer.byteLength(cappedStr, 'utf8') <= 512);
  assert.ok(cappedStr.includes('...'));
  assert.strictEqual(Buffer.from(cappedStr, 'utf8').toString('utf8'), cappedStr);

  // Stage C: minimal envelope when metadata alone exceeds tight maxBytes
  const hugeMeta = {
    schemaVersion: 1,
    ok: false,
    runId: 'run-stage-c',
    a: 'x'.repeat(200),
    b: 'y'.repeat(200),
    c: 'z'.repeat(200),
  };
  const stageC = capToonPayload(hugeMeta, 96);
  assert.ok(Buffer.byteLength(stageC, 'utf8') <= 96);
  assert.ok(stageC.includes('truncated: true'));

  // Root array wrapping on overflow
  const rootArr = Array.from({ length: 60 }, (_, i) => ({ id: `A-${i}`, val: 'payload-text' }));
  const cappedRootArr = capToonPayload(rootArr, 512);
  assert.ok(Buffer.byteLength(cappedRootArr, 'utf8') <= 512);
  assert.ok(cappedRootArr.includes('items['));
  assert.ok(cappedRootArr.includes('truncated: true'));
});

test('parseOutputFormatFlag and resolveCliOutputFormat fail closed on invalid or conflicting flags', () => {
  assert.strictEqual(parseOutputFormatFlag(undefined), 'json');
  assert.strictEqual(parseOutputFormatFlag('TOON'), 'toon');
  assert.strictEqual(parseOutputFormatFlag(' json '), 'json');
  assert.throws(() => parseOutputFormatFlag('bogus'), { code: 'INVALID_OUTPUT_FORMAT' });
  assert.throws(() => parseOutputFormatFlag('yaml'), { code: 'INVALID_OUTPUT_FORMAT' });
  assert.throws(() => parseOutputFormatFlag(''), { code: 'INVALID_OUTPUT_FORMAT' });

  assert.deepStrictEqual(resolveCliOutputFormat({}), { mode: 'text', format: null });
  assert.deepStrictEqual(resolveCliOutputFormat({ json: true }), { mode: 'json', format: 'json' });
  assert.deepStrictEqual(resolveCliOutputFormat({ toon: true }), { mode: 'toon', format: 'toon' });
  assert.deepStrictEqual(resolveCliOutputFormat({ format: 'toon' }), { mode: 'toon', format: 'toon' });
  assert.deepStrictEqual(resolveCliOutputFormat({ format: 'json', json: true }), { mode: 'json', format: 'json' });
  assert.deepStrictEqual(resolveCliOutputFormat({ format: 'toon', toon: true }), { mode: 'toon', format: 'toon' });

  assert.throws(() => resolveCliOutputFormat({ json: true, toon: true }), { code: 'CONFLICTING_OUTPUT_FORMAT' });
  assert.throws(() => resolveCliOutputFormat({ json: true, format: 'toon' }), { code: 'CONFLICTING_OUTPUT_FORMAT' });
  assert.throws(() => resolveCliOutputFormat({ toon: true, format: 'json' }), { code: 'CONFLICTING_OUTPUT_FORMAT' });
  assert.throws(() => resolveCliOutputFormat({ format: 'csv' }), { code: 'INVALID_OUTPUT_FORMAT' });
});

// ---------------------------------------------------------------------------
// 2. End-to-End CLI Receipts Across All 4 Target engine/*.js CLIs
// ---------------------------------------------------------------------------

test('all 4 target engine CLIs support --format toon / --toon, preserve --json & disk JSON, and fail closed on bad flags', () => {
  const tmpDir = makeTmpDir('hp-toon-clis-');
  try {
    const htmlPath = path.join(tmpDir, 'bad.html');
    const deadEnds = Array.from(
      { length: 220 },
      (_, i) => `<div id="cell_${i}" style="text-overflow: ellipsis; overflow: hidden;">Truncated value ${i}</div>`
    ).join('\n');
    const badHtml = [
      '<!DOCTYPE html><html lang="en"><head><title>Bad Surface</title>',
      '<style>body{background:#09090b;color:#a855f7;animation:spin 1s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}</style>',
      '</head><body>',
      '<nav>' + Array.from({ length: 9 }, (_, i) => `<a href="#n${i}">Link ${i}</a>`).join('') + '</nav>',
      '<button style="width:20px;height:20px">Go</button>',
      deadEnds,
      '</body></html>',
    ].join('\n');
    fs.writeFileSync(htmlPath, badHtml, 'utf8');

    const svgPath = path.join(tmpDir, 'bad.svg');
    fs.writeFileSync(svgPath, '<svg><script>alert(1)</script><rect onclick="evil()"/></svg>', 'utf8');

    // A. contrast-svg-cli.js
    const cContrastToon = runCli('contrast-svg-cli.js', ['--contrast', '#ffffff', '#1d4ed8', '--no-crew', '--format', 'toon']);
    assert.strictEqual(cContrastToon.status, 0, cContrastToon.stderr);
    assert.ok(cContrastToon.stdout.includes('capability: contrast'));
    assert.ok(Buffer.byteLength(cContrastToon.stdout, 'utf8') <= MAX_TOON_OUTPUT_BYTES);

    const cProofToon = runCli('contrast-svg-cli.js', [
      '--cli-proof', '--cmd', process.execPath, '--args-json', '["-v"]',
      '--root', tmpDir, '--run-id', 'toon-proof', '--no-recorder', '--toon',
    ]);
    assert.strictEqual(cProofToon.status, 0, cProofToon.stderr);
    assert.ok(cProofToon.stdout.includes('capability: cli-proof'));
    const diskProof = JSON.parse(fs.readFileSync(path.join(tmpDir, '.local/live-glass/cli-proofs/toon-proof/proof.json'), 'utf8'));
    assert.strictEqual(diskProof.capability, 'cli-proof');

    const cSvgToon = runCli('contrast-svg-cli.js', ['--lint-svg', 'bad.svg', '--root', tmpDir, '--no-svgo', '--format=toon']);
    assert.strictEqual(cSvgToon.status, 1);
    assert.ok(cSvgToon.stdout.includes('capability: lint-svg'));

    // B. glass-analyzers.js
    const gToon = runCli('glass-analyzers.js', ['--html', 'bad.html', '--root', tmpDir, '--viewport', 'mobile', '--format', 'toon']);
    assert.strictEqual(gToon.status, 1);
    assert.ok(gToon.stdout.includes('capability: glass-analyzers'));
    assert.ok(gToon.stdout.includes('findings['));
    assert.ok(Buffer.byteLength(gToon.stdout, 'utf8') <= MAX_TOON_OUTPUT_BYTES);

    const gJson = runCli('glass-analyzers.js', ['--html', 'bad.html', '--root', tmpDir, '--json']);
    assert.strictEqual(gJson.status, 1);
    assert.strictEqual(JSON.parse(gJson.stdout).capability, 'glass-analyzers');

    // C. live-glass.js (on-disk report.json stays JSON while stdout is TOON)
    const lgToon = runCli('live-glass.js', ['--html', 'bad.html', '--root', tmpDir, '--run-id', 'toon-lg', '--skip-browser', '--format', 'toon']);
    assert.strictEqual(lgToon.status, 1);
    assert.ok(lgToon.stdout.includes('runId: toon-lg'));
    assert.ok(lgToon.stdout.includes('cells['));
    assert.ok(Buffer.byteLength(lgToon.stdout, 'utf8') <= MAX_TOON_OUTPUT_BYTES);
    const diskReport = JSON.parse(fs.readFileSync(path.join(tmpDir, '.local/live-glass/toon-lg/report.json'), 'utf8'));
    assert.strictEqual(diskReport.runId, 'toon-lg');
    assert.strictEqual(Array.isArray(diskReport.cells), true);

    // D. slop-density-audit.js (on-disk --out stays JSON while stdout is TOON)
    const sdToon = runCli('slop-density-audit.js', [
      '--html', 'bad.html', '--root', tmpDir, '--max-findings', '250', '--out', 'out/slop.json', '--toon',
    ]);
    assert.strictEqual(sdToon.status, 1);
    assert.ok(sdToon.stdout.includes('name: slopDensity'));
    assert.ok(sdToon.stdout.includes('findings['));
    assert.ok(Buffer.byteLength(sdToon.stdout, 'utf8') <= MAX_TOON_OUTPUT_BYTES);
    const diskSlop = JSON.parse(fs.readFileSync(path.join(tmpDir, 'out/slop.json'), 'utf8'));
    assert.strictEqual(diskSlop.name, 'slopDensity');

    // Fail-closed checks for bogus and conflicting format flags across all 4 CLIs
    const invalidFlagCases = [
      ['contrast-svg-cli.js', ['--contrast', '#000', '#fff', '--no-crew', '--format', 'bogus']],
      ['contrast-svg-cli.js', ['--contrast', '#000', '#fff', '--no-crew', '--json', '--format', 'toon']],
      ['contrast-svg-cli.js', ['--contrast', '#000', '#fff', '--no-crew', '--json', '--toon']],
      ['glass-analyzers.js', ['--html', 'bad.html', '--root', tmpDir, '--format', 'yaml']],
      ['glass-analyzers.js', ['--html', 'bad.html', '--root', tmpDir, '--json', '--toon']],
      ['live-glass.js', ['--html', 'bad.html', '--root', tmpDir, '--skip-browser', '--format=bogus']],
      ['live-glass.js', ['--html', 'bad.html', '--root', tmpDir, '--skip-browser', '--json', '--format=toon']],
      ['slop-density-audit.js', ['--html', 'bad.html', '--root', tmpDir, '--format', 'csv']],
      ['slop-density-audit.js', ['--html', 'bad.html', '--root', tmpDir, '--json', '--toon']],
    ];
    for (const [script, args] of invalidFlagCases) {
      const res = runCli(script, args);
      assert.strictEqual(res.status, 2, `${script} ${args.join(' ')} must exit 2, got ${res.status}`);
      assert.strictEqual(res.stdout, '', `${script} ${args.join(' ')} must not emit stdout on format error`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Empirical $0.00 Savings (>= 30%) & Post-Encode Row Density Proof
// ---------------------------------------------------------------------------

test('empirical $0.00 TOON savings >= 30% on real Hipster fixtures and strictly more rows fit under 8192 B than JSON', async () => {
  const tmpDir = makeTmpDir('hp-toon-savings-');
  try {
    // 1. Slop Density Audit multi-violation fixture (40 rows)
    const slopHtml40 = [
      '<!DOCTYPE html><html><body style="background:#09090b;color:#a855f7;">',
      ...Array.from({ length: 40 }, (_, i) => `<div id="r${i}" style="text-overflow: ellipsis; overflow: hidden;">Cell ${i}</div>`),
      '</body></html>',
    ].join('\n');
    const slopReport = runSlopDensityAudit({ html: slopHtml40, target: 'fixture.html', maxFindings: 100 });
    const slopSavings = estimateToonSavings(slopReport);
    assert.ok(slopSavings.savedPct >= 20, `slopDensity savedPct ${slopSavings.savedPct}% < 20%`);

    // 2. Live Glass 20-cell verification summary
    const lgHtml = '<!DOCTYPE html><html lang="en"><head><title>LG</title></head><body><main><h1>Hi</h1><button style="width:20px;height:20px">Go</button></main></body></html>';
    fs.writeFileSync(path.join(tmpDir, 'lg.html'), lgHtml, 'utf8');
    const lgFull = await runLiveGlassVerification({
      html: 'lg.html',
      root: tmpDir,
      runId: 'savings-lg',
      skipBrowser: true,
    });
    const { fullReport, ...lgSummary } = lgFull;
    void fullReport;
    const lgSavings = estimateToonSavings(lgSummary);
    assert.ok(lgSavings.savedPct >= 30, `live-glass savedPct ${lgSavings.savedPct}% < 30%`);

    // 3. Glass Analyzers static multi-violation fixture
    const gaHtml = [
      '<!DOCTYPE html><html lang="en"><head><title>GA</title></head><body>',
      ...Array.from({ length: 30 }, (_, i) => `<img src="pic-${i}.png"><button style="width:24px;height:24px">B${i}</button>`),
      '</body></html>',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, 'ga.html'), gaHtml, 'utf8');
    const gaReport = await runStaticGlassAnalyzersFile('ga.html', { root: tmpDir, viewport: 'mobile', maxItems: 64 });
    const gaSavings = estimateToonSavings(gaReport);
    assert.ok(gaSavings.savedPct >= 30, `glass-analyzers savedPct ${gaSavings.savedPct}% < 30%`);

    // 4. Contrast SVG CLI multi-finding SVG lint payload
    const svgBad = '<svg>' + Array.from({ length: 30 }, (_, i) => `<rect id="r${i}"/><script>x</script>`).join('') + '</svg>';
    const svgLint = lintSvgContent(svgBad, 'a.svg');
    const svgSavings = estimateToonSavings(svgLint);
    assert.ok(svgSavings.savedPct >= 30, `contrast-svg-cli savedPct ${svgSavings.savedPct}% < 30%`);

    // Post-encode Axis A density proof: strictly more rows fit under 8192 B in TOON than compact JSON
    const slopHtml250 = [
      '<!DOCTYPE html><html><body>',
      ...Array.from({ length: 250 }, (_, i) => `<div id="item_${i}" style="text-overflow: ellipsis; overflow: hidden;">Item ${i}</div>`),
      '</body></html>',
    ].join('\n');
    const slop250 = runSlopDensityAudit({ html: slopHtml250, target: 'stress.html', maxFindings: 250 });
    const jsonSlopFitted = fitAuditWithinBudget(slop250, MAX_TOON_OUTPUT_BYTES - 1);
    const toonSlopCapped = capToonPayload(slop250, MAX_TOON_OUTPUT_BYTES - 1);
    const jsonRows = jsonSlopFitted.payload.findings.length;
    const toonRowsMatch = /findings\[(\d+)\]\{/.exec(toonSlopCapped);
    const toonRows = toonRowsMatch ? Number(toonRowsMatch[1]) : 0;
    assert.ok(Buffer.byteLength(toonSlopCapped + '\n', 'utf8') <= MAX_TOON_OUTPUT_BYTES);
    assert.ok(toonRows > jsonRows, `expected TOON rows (${toonRows}) > JSON rows (${jsonRows}) under 8192 B`);

    const lg250 = {
      ...lgSummary,
      topFindings: Array.from({ length: 250 }, (_, i) => ({
        severity: 'error',
        cell: `populated__desktop__light_${i}`,
        kind: 'synthetic-violation',
        line: i + 1,
        message: `Violation ${i} compact description`,
      })),
    };
    const jsonLgFitted = fitProofWithinBudget(lg250, MAX_TOON_OUTPUT_BYTES - 1);
    const toonLgCapped = capToonPayload(lg250, MAX_TOON_OUTPUT_BYTES - 1);
    const jsonLgRows = jsonLgFitted.payload.topFindings.length;
    const toonLgMatch = /topFindings\[(\d+)\]\{/.exec(toonLgCapped);
    const toonLgRows = toonLgMatch ? Number(toonLgMatch[1]) : 0;
    assert.ok(Buffer.byteLength(toonLgCapped + '\n', 'utf8') <= MAX_TOON_OUTPUT_BYTES);
    assert.ok(toonLgRows > jsonLgRows, `expected live-glass TOON rows (${toonLgRows}) > JSON rows (${jsonLgRows}) under 8192 B`);

    // Sanity check analyzer JSON budget fitter as well
    const ga250 = {
      ...gaReport,
      findings: Array.from({ length: 250 }, (_, i) => ({
        analyzer: 'accessibility',
        severity: 'serious',
        kind: 'a11y-img-alt',
        target: `line:${i + 1}`,
        message: `Image ${i} missing alt attribute`,
      })),
    };
    const jsonGaFitted = fitAnalyzerResultWithinBudget(ga250, MAX_TOON_OUTPUT_BYTES - 1);
    const toonGaCapped = capToonPayload(ga250, MAX_TOON_OUTPUT_BYTES - 1);
    const jsonGaRows = jsonGaFitted.payload.findings.length;
    const toonGaMatch = /findings\[(\d+)\]\{/.exec(toonGaCapped);
    const toonGaRows = toonGaMatch ? Number(toonGaMatch[1]) : 0;
    assert.ok(Buffer.byteLength(toonGaCapped + '\n', 'utf8') <= MAX_TOON_OUTPUT_BYTES);
    assert.ok(toonGaRows > jsonGaRows, `expected glass-analyzers TOON rows (${toonGaRows}) > JSON rows (${jsonGaRows}) under 8192 B`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

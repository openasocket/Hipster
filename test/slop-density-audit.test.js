'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SLOP_AUDIT_PATH = path.join(ROOT, 'engine', 'slop-density-audit.js');

const {
  MAX_STDOUT_BYTES,
  DEFAULT_MAX_NAV_ITEMS,
  runSlopDensityAudit,
  runSlopDensityAuditFile,
  fitAuditWithinBudget,
  createSlopDensityRunAnalyzer,
} = require('../engine/slop-density-audit');

const CLEAN_HTML = [
  '<!DOCTYPE html>',
  '<html lang="en">',
  '<head>',
  '  <meta charset="utf-8">',
  '  <title>Clean Hipster Surface</title>',
  '  <style>',
  '    body { font-family: "Inter", system-ui, sans-serif; background: #f8fafc; color: #0f172a; }',
  '    .trunc-safe { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  '  </style>',
  '</head>',
  '<body>',
  '  <header>',
  '    <nav aria-label="Main">',
  '      <a href="#a">Overview</a>',
  '      <a href="#b">Metrics</a>',
  '      <a href="#c">Reports</a>',
  '      <a href="#d">Alerts</a>',
  '      <a href="#e">Settings</a>',
  '    </nav>',
  '  </header>',
  '  <main>',
  '    <section class="hero">',
  '      <h1>Workspace Summary</h1>',
  '      <button type="button" class="btn-primary">Run Audit</button>',
  '      <button type="button" class="btn-secondary">Export</button>',
  '    </section>',
  '    <section class="records">',
  '      <div class="trunc-safe" title="Full diagnostic summary on hover">Shortened summary</div>',
  '      <button type="button" aria-expanded="false" aria-controls="row-detail">▸ Expand</button>',
  '      <div id="row-detail">Full diagnostic summary on click</div>',
  '    </section>',
  '  </main>',
  '</body>',
  '</html>',
].join('\n') + '\n';

function makeTmpDir(prefix = 'hp-slop-') {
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

function tryCreateSymlink(target, linkPath) {
  try {
    fs.symlinkSync(target, linkPath, 'file');
    return true;
  } catch (err) {
    if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EACCES')) {
      return false;
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// 1. Dead-end truncation detection & escape-hatch exemptions
// ---------------------------------------------------------------------------

test('flags dead-end ellipsis/line-clamp truncations without tooltip or ▸/▾ expander and passes escaped ones', () => {
  const deadEndHtml = [
    '<!DOCTYPE html><html><head><style>',
    '  .clamp { display: -webkit-box; -webkit-line-clamp: 2; overflow: hidden; }',
    '</style></head><body>',
    '  <div style="text-overflow: ellipsis; overflow: hidden;">Inline dead end</div>',
    '  <p class="clamp">CSS line-clamp dead end</p>',
    '  <span class="truncate">Tailwind truncate dead end</span>',
    '  <table><tr><td>Very long table cell value that ends in literal ellipsis...</td></tr></table>',
    '</body></html>',
  ].join('\n');

  const failRes = runSlopDensityAudit({ html: deadEndHtml });
  assert.strictEqual(failRes.pass, false);
  assert.ok(failRes.counts.truncation >= 4);
  assert.strictEqual(failRes.gates.truncation.pass, false);
  assert.ok(failRes.findings.every((f) => f.kind === 'dead-end-truncation'));

  const escapedHtml = [
    '<!DOCTYPE html><html><head><style>',
    '  .ell { text-overflow: ellipsis; overflow: hidden; white-space: nowrap; }',
    '</style></head><body>',
    '  <div class="ell" title="Full text on hover">Short</div>',
    '  <div class="ell" aria-describedby="tip-1">Described</div><span id="tip-1" role="tooltip">Full text</span>',
    '  <div class="truncate" data-tooltip="Full">Tooltip attr</div>',
    '  <div><span style="text-overflow: ellipsis; overflow: hidden;">Row</span><button type="button" aria-expanded="false">▸</button></div>',
    '  <details><summary>Details</summary><p class="truncate">Inside details disclosure</p></details>',
    '</body></html>',
  ].join('\n');

  const passRes = runSlopDensityAudit({ html: escapedHtml });
  assert.strictEqual(passRes.pass, true);
  assert.strictEqual(passRes.counts.truncation, 0);
  assert.strictEqual(passRes.gates.truncation.pass, true);
});

// ---------------------------------------------------------------------------
// 2. AI-slop fingerprint detection (all 5 categories)
// ---------------------------------------------------------------------------

test('flags #09090b + neon glow, sparkle pill badges, stacked/excessive blur, 3-card grids, and Calibri/Aptos fonts', () => {
  const slopHtml = [
    '<!DOCTYPE html><html><head>',
    '  <link rel="stylesheet" href="https://fonts.example.test/css?family=Calibri">',
    '  <style>',
    '    body { background: #09090b; font-family: "Aptos", sans-serif; }',
    '    .hero-glow { background: radial-gradient(circle, #a855f7, #22d3ee); box-shadow: 0 0 40px #10b981; }',
    '    .glass-outer { backdrop-filter: blur(16px); }',
    '    .glass-inner { backdrop-filter: blur(8px); }',
    '    .features { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; }',
    '  </style>',
    '</head><body>',
    '  <section class="hero-glow">',
    '    <span class="pill">✨ AI-Powered Platform</span>',
    '    <div class="glass-outer"><div class="glass-inner">Stacked glass</div></div>',
    '  </section>',
    '  <section class="features">',
    '    <article class="card"><h3>Fast</h3><p>Sub-second builds.</p></article>',
    '    <article class="card"><h3>Smart</h3><p>Automated routing.</p></article>',
    '    <article class="card"><h3>Scale</h3><p>Global edge nodes.</p></article>',
    '  </section>',
    '</body></html>',
  ].join('\n');

  const res = runSlopDensityAudit({ html: slopHtml });
  assert.strictEqual(res.pass, false);
  assert.strictEqual(res.gates.aiSlop.pass, false);
  const kinds = new Set(res.findings.map((f) => f.kind));
  assert.ok(kinds.has('slop-dark-neon-glow'));
  assert.ok(kinds.has('slop-sparkle-pill'));
  assert.ok(kinds.has('slop-gratuitous-blur'));
  assert.ok(kinds.has('slop-three-card-grid'));
  assert.ok(kinds.has('slop-banned-font'));
  const fontFindings = res.findings.filter((f) => f.kind === 'slop-banned-font');
  assert.ok(fontFindings.some((f) => f.message.includes('Calibri')));
  assert.ok(fontFindings.every((f) => !f.message.includes('"undefined"')));
});

// ---------------------------------------------------------------------------
// 3. Hick's & Miller's Law choice overload
// ---------------------------------------------------------------------------

test('flags > 7 nav items and > 1 competing primary CTA per focal region while permitting <= 7 and breadcrumbs', () => {
  assert.strictEqual(DEFAULT_MAX_NAV_ITEMS, 7);

  const eightNavLinks = Array.from({ length: 8 }, (_, i) => `<a href="#n${i}">Item ${i}</a>`).join('');
  const sevenNavLinks = Array.from({ length: 7 }, (_, i) => `<a href="#n${i}">Item ${i}</a>`).join('');

  const overloadHtml = [
    '<!DOCTYPE html><html><body>',
    `  <nav aria-label="Main">${eightNavLinks}</nav>`,
    '  <section class="hero">',
    '    <button type="button" class="btn-primary">Start Free</button>',
    '    <a href="/buy" data-variant="primary">Buy Now</a>',
    '  </section>',
    '</body></html>',
  ].join('\n');

  const failRes = runSlopDensityAudit({ html: overloadHtml });
  assert.strictEqual(failRes.pass, false);
  assert.strictEqual(failRes.gates.choiceOverload.pass, false);
  const kinds = new Set(failRes.findings.map((f) => f.kind));
  assert.ok(kinds.has('hicks-nav-overload'));
  assert.ok(kinds.has('miller-competing-primary-cta'));

  const compliantHtml = [
    '<!DOCTYPE html><html><body>',
    `  <nav aria-label="Main">${sevenNavLinks}</nav>`,
    `  <nav aria-label="Breadcrumb">${eightNavLinks}<a href="#n8">Item 8</a></nav>`,
    '  <section class="hero">',
    '    <button type="button" class="btn-primary">Start Free</button>',
    '    <button type="button" class="btn-secondary">Learn More</button>',
    '  </section>',
    '</body></html>',
  ].join('\n');

  const passRes = runSlopDensityAudit({ html: compliantHtml });
  assert.strictEqual(passRes.pass, true);
  assert.strictEqual(passRes.counts.choiceOverload, 0);
});

// ---------------------------------------------------------------------------
// 4. Clean compliant fixture pass (API, CLI, --out, and run analyzer hook)
// ---------------------------------------------------------------------------

test('clean compliant fixture passes API, CLI --json, atomic --out, and createSlopDensityRunAnalyzer', async () => {
  const apiRes = runSlopDensityAudit({ html: CLEAN_HTML, target: 'clean.html' });
  assert.strictEqual(apiRes.pass, true);
  assert.strictEqual(apiRes.ok, true);
  assert.strictEqual(apiRes.counts.total, 0);
  assert.deepStrictEqual(apiRes.findings, []);

  const analyzer = createSlopDensityRunAnalyzer();
  const hookRes = await analyzer({
    isUrl: false,
    htmlContent: CLEAN_HTML,
    plan: { runId: 'hook-clean' },
    cellResults: [{ id: 'populated__desktop__light', domStatus: 'captured-static' }],
    env: makeCleanEnv(),
  });
  assert.strictEqual(hookRes.name, 'slopDensity');
  assert.strictEqual(hookRes.status, 'ok');
  assert.strictEqual(hookRes.pass, true);

  const tmpDir = makeTmpDir('hp-slop-cli-');
  try {
    fs.writeFileSync(path.join(tmpDir, 'clean.html'), CLEAN_HTML, 'utf8');
    const cliRes = spawnSync(
      process.execPath,
      [SLOP_AUDIT_PATH, '--html', 'clean.html', '--root', tmpDir, '--out', 'out/report.json', '--json'],
      { cwd: ROOT, env: makeCleanEnv(), encoding: 'utf8', timeout: 15000, shell: false }
    );
    assert.strictEqual(cliRes.status, 0, `Unexpected stderr: ${cliRes.stderr}`);
    assert.ok(Buffer.byteLength(cliRes.stdout, 'utf8') <= MAX_STDOUT_BYTES);
    const parsed = JSON.parse(cliRes.stdout);
    assert.strictEqual(parsed.pass, true);
    assert.strictEqual(parsed.counts.total, 0);
    assert.strictEqual(fs.existsSync(path.join(tmpDir, 'out', 'report.json')), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Security (ESYMLINK) and <= 8192 byte JSON cap under 200+ violations
// ---------------------------------------------------------------------------

test('rejects symlink inputs (ESYMLINK) and enforces <= 8192 UTF-8 byte JSON cap with 200+ violations', () => {
  const tmpDir = makeTmpDir('hp-slop-cap-');
  try {
    const outsideTarget = path.join(tmpDir, 'real.html');
    fs.writeFileSync(outsideTarget, CLEAN_HTML, 'utf8');
    const symInput = path.join(tmpDir, 'link.html');
    if (tryCreateSymlink(outsideTarget, symInput)) {
      assert.throws(() => runSlopDensityAuditFile('link.html', { root: tmpDir }), { code: 'ESYMLINK' });
      const symCli = spawnSync(
        process.execPath,
        [SLOP_AUDIT_PATH, '--html', 'link.html', '--root', tmpDir, '--json'],
        { cwd: ROOT, env: makeCleanEnv(), encoding: 'utf8', timeout: 15000, shell: false }
      );
      assert.strictEqual(symCli.status, 1);
      const symJson = JSON.parse(symCli.stdout);
      assert.strictEqual(symJson.code, 'ESYMLINK');
      assert.strictEqual(symJson.pass, false);
    }

    const deadEnds = Array.from(
      { length: 250 },
      (_, i) => `<div id="row_${i}_with_long_diagnostic_identifier" style="text-overflow: ellipsis; overflow: hidden;">Truncated cell ${i}</div>`
    ).join('\n');
    const hugeHtml = [
      '<!DOCTYPE html><html><body style="background:#09090b;color:#a855f7;box-shadow:0 0 20px #22d3ee;">',
      '  <nav>',
      ...Array.from({ length: 10 }, (_, i) => `<a href="#n${i}">Nav ${i}</a>`),
      '  </nav>',
      deadEnds,
      '</body></html>',
    ].join('\n');

    const report = runSlopDensityAudit({ html: hugeHtml, target: 'huge.html', maxFindings: 300 });
    assert.strictEqual(report.pass, false);
    assert.ok(report.counts.total >= 250);

    const fitted = fitAuditWithinBudget(report, MAX_STDOUT_BYTES - 1);
    assert.ok(Buffer.byteLength(fitted.json + '\n', 'utf8') <= MAX_STDOUT_BYTES);
    const fittedObj = JSON.parse(fitted.json);
    assert.strictEqual(fittedObj.truncated, true);
    assert.ok(fittedObj.counts.total >= 250);

    fs.writeFileSync(path.join(tmpDir, 'huge.html'), hugeHtml, 'utf8');
    const hugeCli = spawnSync(
      process.execPath,
      [SLOP_AUDIT_PATH, '--html', 'huge.html', '--root', tmpDir, '--max-findings', '300', '--json'],
      { cwd: ROOT, env: makeCleanEnv(), encoding: 'utf8', timeout: 15000, shell: false }
    );
    assert.strictEqual(hugeCli.status, 1);
    assert.ok(
      Buffer.byteLength(hugeCli.stdout, 'utf8') <= MAX_STDOUT_BYTES,
      `CLI stdout exceeded ${MAX_STDOUT_BYTES} bytes: ${Buffer.byteLength(hugeCli.stdout, 'utf8')}`
    );
    const parsedHuge = JSON.parse(hugeCli.stdout);
    assert.strictEqual(parsedHuge.pass, false);
    assert.ok(parsedHuge.counts.total >= 250);

    // Multibyte UTF-8 budget check including trailing newline
    const mbHtml = [
      '<!DOCTYPE html><html><body>',
      ...Array.from(
        { length: 220 },
        (_, i) => `<div id="日本語_🚀_${i}" style="text-overflow: ellipsis; overflow: hidden;">省略されたテキスト🚀 ${i}</div>`
      ),
      '</body></html>',
    ].join('\n');
    const mbReport = runSlopDensityAudit({ html: mbHtml, target: '日本語🚀.html', maxFindings: 220 });
    const mbFitted = fitAuditWithinBudget(mbReport, MAX_STDOUT_BYTES - 1);
    assert.ok(Buffer.byteLength(mbFitted.json + '\n', 'utf8') <= MAX_STDOUT_BYTES);

    // Reject --out escaping --root
    fs.writeFileSync(path.join(tmpDir, 'clean.html'), CLEAN_HTML, 'utf8');
    const outEscapeCli = spawnSync(
      process.execPath,
      [SLOP_AUDIT_PATH, '--html', 'clean.html', '--root', tmpDir, '--out', '../../outside.json', '--json'],
      { cwd: ROOT, env: makeCleanEnv(), encoding: 'utf8', timeout: 15000, shell: false }
    );
    assert.strictEqual(outEscapeCli.status, 1);
    const outEscapeJson = JSON.parse(outEscapeCli.stdout);
    assert.strictEqual(outEscapeJson.code, 'PATH_ESCAPE');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

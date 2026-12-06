'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const LIVE_GLASS_PATH = path.join(ROOT, 'engine', 'live-glass.js');

const {
  REQUIRED_CHROME_KEYCHAIN_ARGS,
  DEFAULT_LIGHTHOUSE_CHROME_FLAGS,
  DEFAULT_STATES,
  DEFAULT_VIEWPORTS,
  DEFAULT_THEMES,
  assertChromeKeychainArgs,
  assertChromeFlagsString,
  buildPlaywrightLaunchArgs,
  buildCdpChromeArgs,
  assertWorktreeTargetAllowed,
  planVerificationMatrix,
  sanitizeRunId,
  resolveArtifactRunDir,
  tryLoadPlaywright,
  fitProofWithinBudget,
  runLiveGlassVerification,
} = require('../engine/live-glass');

const {
  buildLighthouseArgs,
  runAxeAccessibilityAudit,
  runLighthouseAudit,
  runLayoutAndTapTargetAudit,
  runPixelDiffAudit,
  runKeyboardFocusAndMotionAudit,
} = require('../engine/glass-analyzers');

const { MAX_STDOUT_BYTES } = require('../engine/datasets');

const MINIMAL_PNG_BUF = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

const DANGEROUS_ENV_KEYS = Object.freeze([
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
]);

const CLEAN_HTML = [
  '<!DOCTYPE html>',
  '<html lang="en">',
  '<head>',
  '  <meta charset="utf-8">',
  '  <meta name="viewport" content="width=device-width, initial-scale=1">',
  '  <title>Compliant Live-Glass Fixture</title>',
  '  <style>',
  '    body { font-family: system-ui, sans-serif; color: #111827; background: #ffffff; margin: 0; }',
  '    .btn, button { min-width: 44px; min-height: 44px; transition: background-color 150ms ease; }',
  '    :focus-visible { outline: 2px solid #1d4ed8; outline-offset: 2px; }',
  '    @media (prefers-reduced-motion: reduce) {',
  '      *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; }',
  '    }',
  '  </style>',
  '</head>',
  '<body>',
  '  <header>',
  '    <nav aria-label="Primary">',
  '      <a href="#overview">Overview</a>',
  '      <a href="#metrics">Metrics</a>',
  '      <a href="#settings">Settings</a>',
  '    </nav>',
  '  </header>',
  '  <main>',
  '    <h1>Dashboard Overview</h1>',
  '    <section class="hero">',
  '      <button type="button" class="btn-primary">Create Report</button>',
  '      <button type="button" aria-expanded="false" aria-controls="detail-1">▸ Details</button>',
  '      <div id="detail-1">Full content row without dead-end truncation.</div>',
  '    </section>',
  '  </main>',
  '  <script>',
  '    const btn = document.querySelector("[aria-controls=\\"detail-1\\"]");',
  '    if (btn) { btn.dataset.ready = "true"; }',
  '  </script>',
  '</body>',
  '</html>',
].join('\n') + '\n';

function makeTmpDir(prefix = 'hp-lg-') {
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

function makePollutedEnv(extra = {}) {
  const env = makeCleanEnv(extra);
  for (const key of DANGEROUS_ENV_KEYS) {
    env[key] = `/tmp/evil-${key.toLowerCase()}`;
  }
  return env;
}

function tryCreateSymlink(target, linkPath, type = 'file') {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EACCES')) {
      return false;
    }
    throw err;
  }
}

function makeCompliantMockPage({ html = CLEAN_HTML, viewport = { width: 1440, height: 900 } } = {}) {
  let tabIdx = 0;
  const stops = ['button#primary:Create Report', 'button#expander:Details', 'a#nav-1:Overview'];
  let modalOpen = false;
  let focusOnTrigger = false;
  let expanderOpen = false;
  const keyboardCalls = [];
  const emulatedMedia = [];

  return {
    keyboardCalls,
    emulatedMedia,
    on() {},
    async addScriptTag() {},
    async goto() {},
    async content() {
      return html;
    },
    async screenshot() {
      return MINIMAL_PNG_BUF;
    },
    async emulateMedia(opts) {
      emulatedMedia.push(opts);
    },
    keyboard: {
      async press(key) {
        keyboardCalls.push(key);
        if (key === 'Tab') tabIdx += 1;
        else if (key === 'Shift+Tab') tabIdx = Math.max(0, tabIdx - 1);
        else if (key === 'Escape' && modalOpen) {
          modalOpen = false;
          focusOnTrigger = true;
        }
      },
    },
    async evaluate(expr) {
      const s = String(expr || '');
      if (s.includes('window.__HIPSTER_SET_STATE__')) {
        return { applied: true, state: 'populated', theme: 'light', hookCalled: false };
      }
      if (s.includes('strayVisibleOverlays') || s.includes('initialOverflow')) {
        return {
          initialOverflow: { scrollWidth: viewport.width, innerWidth: viewport.width, overflowPx: 0 },
          tabOverflows: [],
          contrastFailures: [],
          strayVisibleOverlays: [],
          pass: true,
        };
      }
      if (s.includes('undersizedTapTargets') || s.includes('tabDrawerOverflows')) {
        return {
          viewport,
          initialOverflowPx: 0,
          maxOverflowPx: 0,
          tabDrawerOverflows: [],
          tapTargetsChecked: 3,
          undersizedTapTargetCount: 0,
          undersizedTapTargets: [],
          minTapTargetPx: 44,
        };
      }
      if (s.includes('window.axe.run')) {
        return { violations: [] };
      }
      if (s.includes('focusableCount')) {
        return { focusableCount: stops.length };
      }
      if (s.includes('matchesFocusVisible')) {
        const sig = stops[(tabIdx - 1) % stops.length];
        return {
          isBody: false,
          sig,
          matchesFocusVisible: true,
          hasIndicator: true,
          inModal: false,
        };
      }
      if (s.includes('hadTrigger')) {
        modalOpen = true;
        focusOnTrigger = false;
        return { tested: true, hadTrigger: true };
      }
      if (s.includes('focusRestored')) {
        return { stillOpen: modalOpen, focusRestored: focusOnTrigger };
      }
      if (s.includes('Expander did not toggle')) {
        expanderOpen = !expanderOpen;
        return { checked: 1, failures: [] };
      }
      if (s.includes('parseMaxMs')) {
        return { animated: 2, uncollapsed: 0 };
      }
      return {};
    },
  };
}

function makeMockPlaywrightModule({ html = CLEAN_HTML } = {}) {
  const launches = [];
  const mod = {
    launches,
    chromium: {
      async launch(opts) {
        launches.push(opts);
        return {
          async newContext(ctxOpts) {
            const page = makeCompliantMockPage({ html, viewport: ctxOpts.viewport });
            return {
              async newPage() {
                return page;
              },
              async close() {},
            };
          },
          async close() {},
        };
      },
    },
  };
  return mod;
}

// ---------------------------------------------------------------------------
// 1. Mandatory Chrome keychain flags across Playwright, CDP, and Lighthouse
// ---------------------------------------------------------------------------

test('mandatory --use-mock-keychain and --password-store=basic enforced across Playwright, CDP, and Lighthouse', async () => {
  assert.deepStrictEqual(REQUIRED_CHROME_KEYCHAIN_ARGS, [
    '--use-mock-keychain',
    '--password-store=basic',
  ]);
  assert.ok(DEFAULT_LIGHTHOUSE_CHROME_FLAGS.includes('--use-mock-keychain'));
  assert.ok(DEFAULT_LIGHTHOUSE_CHROME_FLAGS.includes('--password-store=basic'));

  const pwArgs = buildPlaywrightLaunchArgs();
  assert.ok(pwArgs.includes('--headless=new'));
  assert.ok(pwArgs.includes('--use-mock-keychain'));
  assert.ok(pwArgs.includes('--password-store=basic'));

  const cdpArgs = buildCdpChromeArgs({ debugPort: 9222, profileDir: '/tmp/hp-cdp-prof' });
  assert.ok(cdpArgs.includes('--headless=new'));
  assert.ok(cdpArgs.includes('--use-mock-keychain'));
  assert.ok(cdpArgs.includes('--password-store=basic'));
  assert.ok(cdpArgs.includes('--remote-debugging-address=127.0.0.1'));
  assert.ok(cdpArgs.includes('--remote-debugging-port=9222'));

  assert.throws(
    () => assertChromeKeychainArgs(['--headless=new', '--use-mock-keychain'], 'playwright'),
    { code: 'CHROME_KEYCHAIN_FLAG_MISSING', isSecurityError: true }
  );
  assert.throws(
    () => assertChromeKeychainArgs(['--headless=new', '--password-store=basic'], 'cdp'),
    { code: 'CHROME_KEYCHAIN_FLAG_MISSING', isSecurityError: true }
  );
  assert.throws(
    () => assertChromeKeychainArgs('not-an-array', 'playwright'),
    { code: 'CHROME_KEYCHAIN_FLAG_MISSING', isSecurityError: true }
  );
  assert.throws(
    () => assertChromeFlagsString('--headless=new --use-mock-keychain', 'lighthouse'),
    { code: 'CHROME_KEYCHAIN_FLAG_MISSING', isSecurityError: true }
  );
  assert.throws(
    () => assertChromeFlagsString('--headless=new --password-store=basic', 'lighthouse'),
    { code: 'CHROME_KEYCHAIN_FLAG_MISSING', isSecurityError: true }
  );
  assert.throws(
    () => assertChromeKeychainArgs(['--headless=new', '--use-mock-keychain', '--password-store=basic', '--password-store=gnome'], 'playwright'),
    { code: 'CHROME_KEYCHAIN_FLAG_MISSING', isSecurityError: true }
  );
  assert.throws(
    () => buildPlaywrightLaunchArgs(['--password-store=gnome']),
    { code: 'CHROME_KEYCHAIN_FLAG_MISSING', isSecurityError: true }
  );
  assert.throws(
    () => buildCdpChromeArgs({ debugPort: 9222, profileDir: '/tmp/hp-cdp-prof', extraArgs: ['--password-store=kwallet'] }),
    { code: 'CHROME_KEYCHAIN_FLAG_MISSING', isSecurityError: true }
  );
  assert.throws(
    () => assertChromeFlagsString('--headless=new --use-mock-keychain --password-store=basic --password-store=detect', 'lighthouse'),
    { code: 'CHROME_KEYCHAIN_FLAG_MISSING', isSecurityError: true }
  );
  assert.throws(
    () =>
      buildLighthouseArgs({
        targetUrl: 'http://127.0.0.1:4100/',
        outputPath: '/tmp/lh.json',
        extraArgs: ['--chrome-flags=--headless=new'],
      }),
    { code: 'CHROME_KEYCHAIN_FLAG_MISSING', isSecurityError: true }
  );
  assert.throws(
    () =>
      buildLighthouseArgs({
        targetUrl: 'http://127.0.0.1:4100/',
        outputPath: '/tmp/lh.json',
        extraArgs: ['--chrome-flags', '--headless=new'],
      }),
    { code: 'CHROME_KEYCHAIN_FLAG_MISSING', isSecurityError: true }
  );

  const lhArgs = buildLighthouseArgs({
    targetUrl: 'http://127.0.0.1:4100/',
    outputPath: '/tmp/lh.json',
    preset: 'desktop',
  });
  const flagsArg = lhArgs.find((a) => a.startsWith('--chrome-flags='));
  assert.ok(flagsArg, 'Lighthouse args must include --chrome-flags=');
  assert.ok(flagsArg.includes('--use-mock-keychain'));
  assert.ok(flagsArg.includes('--password-store=basic'));

  assert.throws(
    () =>
      buildLighthouseArgs({
        targetUrl: 'http://127.0.0.1:4100/',
        outputPath: '/tmp/lh.json',
        chromeFlags: '--headless=new',
      }),
    { code: 'CHROME_KEYCHAIN_FLAG_MISSING' }
  );
  assert.throws(
    () =>
      runLighthouseAudit({
        targetUrl: 'http://127.0.0.1:4100/',
        skipBrowser: true,
        chromeFlags: '--headless=new --use-mock-keychain',
        env: makeCleanEnv({ CREW_PORT_BASE: '4100' }),
      }),
    { code: 'CHROME_KEYCHAIN_FLAG_MISSING' }
  );

  // Verify mock Playwright receives keychain flags + scrubbed env
  const tmpDir = makeTmpDir('hp-lg-pw-');
  try {
    fs.writeFileSync(path.join(tmpDir, 'index.html'), CLEAN_HTML, 'utf8');
    const pwMod = makeMockPlaywrightModule({ html: CLEAN_HTML });
    const res = await runLiveGlassVerification({
      html: 'index.html',
      root: tmpDir,
      runId: 'pw-flags',
      states: ['populated'],
      viewports: ['desktop'],
      themes: ['light'],
      driver: 'playwright',
      playwrightModule: pwMod,
      skipLighthouse: true,
      updateBaselines: false,
      analyzerOptions: { disableAxe: true, disableOdiff: true, disablePixelmatch: true },
      env: makePollutedEnv(),
    });

    assert.strictEqual(res.driver, 'playwright');
    assert.strictEqual(res.browserStatus, 'captured');
    assert.strictEqual(res.pass, true);
    assert.strictEqual(pwMod.launches.length, 1);

    const launchOpts = pwMod.launches[0];
    assert.ok(launchOpts.args.includes('--use-mock-keychain'));
    assert.ok(launchOpts.args.includes('--password-store=basic'));
    for (const key of DANGEROUS_ENV_KEYS) {
      assert.strictEqual(Object.prototype.hasOwnProperty.call(launchOpts.env, key), false, `Playwright env must scrub ${key}`);
    }
    assert.strictEqual(
      fs.existsSync(path.join(tmpDir, '.local', 'live-glass', 'pw-flags', 'screenshots', 'populated__desktop__light.png')),
      true
    );
    assert.strictEqual(
      fs.existsSync(path.join(tmpDir, '.local', 'live-glass', 'pw-flags', 'dom', 'populated__desktop__light.html')),
      true
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. CREW_PORT_BASE worktree isolation
// ---------------------------------------------------------------------------

test('CREW_PORT_BASE worktree isolation fails closed outside 20-port slot and permits 127.0.0.1:CREW_PORT_BASE', async () => {
  const env = makeCleanEnv({ CREW_PORT_BASE: '4100' });

  assert.throws(() => assertWorktreeTargetAllowed('http://127.0.0.1:3000/', env), {
    code: 'WORKTREE_PORT_ISOLATION',
    isSecurityError: true,
  });
  assert.throws(() => assertWorktreeTargetAllowed('http://localhost:1420/', env), {
    code: 'WORKTREE_PORT_ISOLATION',
    isSecurityError: true,
  });
  assert.throws(() => assertWorktreeTargetAllowed('http://127.0.0.1:4120/', env), {
    code: 'WORKTREE_PORT_ISOLATION',
  });
  assert.throws(() => assertWorktreeTargetAllowed('http://[::1]:3000/', env), {
    code: 'WORKTREE_PORT_ISOLATION',
    isSecurityError: true,
  });

  const okStart = assertWorktreeTargetAllowed('http://127.0.0.1:4100/', env);
  assert.strictEqual(okStart.ok, true);
  assert.strictEqual(okStart.portBase, 4100);

  const okEnd = assertWorktreeTargetAllowed('http://127.0.0.1:4119/', env);
  assert.strictEqual(okEnd.ok, true);
  assert.strictEqual(okEnd.targetPort, 4119);

  assert.throws(
    () => runLighthouseAudit({ targetUrl: 'http://127.0.0.1:3000/', skipBrowser: true, env }),
    { code: 'WORKTREE_PORT_ISOLATION' }
  );

  const tmpDir = makeTmpDir('hp-lg-port-');
  try {
    await assert.rejects(
      () => runLiveGlassVerification({ url: 'http://127.0.0.1:3000/', skipBrowser: true, root: tmpDir, env }),
      { code: 'WORKTREE_PORT_ISOLATION' }
    );
    await assert.rejects(
      () => runLiveGlassVerification({ url: 'http://localhost:1420/', skipBrowser: true, root: tmpDir, env }),
      { code: 'WORKTREE_PORT_ISOLATION' }
    );

    const allowed = await runLiveGlassVerification({
      url: 'http://127.0.0.1:4100/',
      skipBrowser: true,
      root: tmpDir,
      runId: 'port-ok',
      env,
    });
    assert.strictEqual(allowed.pass, true);
    assert.strictEqual(allowed.worktreePortBase, 4100);

    const cliFail = spawnSync(
      process.execPath,
      [LIVE_GLASS_PATH, '--url', 'http://127.0.0.1:3000/', '--skip-browser', '--root', tmpDir, '--json'],
      { cwd: ROOT, env, encoding: 'utf8', timeout: 15000, shell: false }
    );
    assert.strictEqual(cliFail.status, 1);
    assert.ok(Buffer.byteLength(cliFail.stdout, 'utf8') <= MAX_STDOUT_BYTES);
    const parsedFail = JSON.parse(cliFail.stdout);
    assert.strictEqual(parsedFail.pass, false);
    assert.strictEqual(parsedFail.code, 'WORKTREE_PORT_ISOLATION');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. 20-cell deterministic matrix, artifact persistence, and ESYMLINK rejection
// ---------------------------------------------------------------------------

test('20-cell matrix planner is deterministic, persists sanitized artifacts, and rejects symlinks (ESYMLINK)', async () => {
  const env = makeCleanEnv({ CREW_PORT_BASE: '4100' });
  const planA = planVerificationMatrix({
    runId: 'det-20',
    baseUrl: 'http://127.0.0.1:4100/',
    env,
  });
  const planB = planVerificationMatrix({
    runId: 'det-20',
    baseUrl: 'http://127.0.0.1:4100/',
    env,
  });

  assert.deepStrictEqual(planA, planB);
  assert.strictEqual(planA.total, 20);
  assert.strictEqual(planA.cells.length, 20);
  assert.deepStrictEqual(planA.states, [...DEFAULT_STATES]);
  assert.deepStrictEqual(planA.viewports.map((v) => v.id), [...DEFAULT_VIEWPORTS]);
  assert.deepStrictEqual(planA.themes, [...DEFAULT_THEMES]);

  const desktopCell = planA.cells.find((c) => c.viewport.id === 'desktop');
  const mobileCell = planA.cells.find((c) => c.viewport.id === 'mobile');
  assert.strictEqual(desktopCell.viewport.width, 1440);
  assert.strictEqual(desktopCell.viewport.height, 900);
  assert.strictEqual(mobileCell.viewport.width, 390);
  assert.strictEqual(mobileCell.viewport.height, 844);
  assert.deepStrictEqual(mobileCell.viewport.safeArea, { top: 47, right: 0, bottom: 34, left: 0 });
  assert.ok(mobileCell.targetUrl.includes(`hipster_state=${mobileCell.state}`));
  assert.ok(mobileCell.targetUrl.includes(`hipster_theme=${mobileCell.theme}`));
  assert.strictEqual(mobileCell.artifacts.screenshot, `.local/live-glass/det-20/screenshots/${mobileCell.id}.png`);
  assert.strictEqual(mobileCell.artifacts.dom, `.local/live-glass/det-20/dom/${mobileCell.id}.html`);

  for (const badId of ['../escape', 'a/b', 'a\\b', 'bad\0id']) {
    assert.throws(() => sanitizeRunId(badId), { code: 'INVALID_RUN_ID' });
  }

  const tmpDir = makeTmpDir('hp-lg-matrix-');
  try {
    const htmlWithSecretInComment = CLEAN_HTML.replace(
      '</body>',
      '  <!-- sk-secret1234567890abcdef1234567890 -->\n</body>'
    );
    fs.writeFileSync(path.join(tmpDir, 'index.html'), htmlWithSecretInComment, 'utf8');

    const res = await runLiveGlassVerification({
      html: 'index.html',
      root: tmpDir,
      runId: 'matrix-20',
      skipBrowser: true,
      env: makeCleanEnv(),
    });

    assert.strictEqual(res.pass, true);
    assert.strictEqual(res.matrix.total, 20);
    assert.strictEqual(res.matrix.passed, 20);
    assert.strictEqual(res.reportPath, '.local/live-glass/matrix-20/report.json');

    const runDir = path.join(tmpDir, '.local', 'live-glass', 'matrix-20');
    assert.strictEqual(fs.existsSync(path.join(runDir, 'report.json')), true);
    const domFiles = fs.readdirSync(path.join(runDir, 'dom'));
    assert.strictEqual(domFiles.length, 20);

    // Symlink traversal rejection (ESYMLINK)
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'evil.html'), CLEAN_HTML, 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'evil.png'), MINIMAL_PNG_BUF);

    const symHtml = path.join(tmpDir, 'sym-index.html');
    if (tryCreateSymlink(path.join(outsideDir, 'evil.html'), symHtml, 'file')) {
      await assert.rejects(
        () => runLiveGlassVerification({ html: 'sym-index.html', root: tmpDir, skipBrowser: true, env: makeCleanEnv() }),
        { code: 'ESYMLINK' }
      );
    }

    const symArtRoot = makeTmpDir('hp-lg-symroot-');
    try {
      fs.mkdirSync(path.join(symArtRoot, '.local'), { recursive: true });
      const symLinkDir = path.join(symArtRoot, '.local', 'live-glass');
      if (tryCreateSymlink(outsideDir, symLinkDir, 'dir')) {
        assert.throws(
          () => resolveArtifactRunDir({ root: symArtRoot, runId: 'sym-run' }),
          { code: 'ESYMLINK' }
        );
        fs.writeFileSync(path.join(symArtRoot, 'index.html'), CLEAN_HTML, 'utf8');
        await assert.rejects(
          () => runLiveGlassVerification({ html: 'index.html', root: symArtRoot, skipBrowser: true, env: makeCleanEnv() }),
          { code: 'ESYMLINK' }
        );
      }
    } finally {
      fs.rmSync(symArtRoot, { recursive: true, force: true });
    }

    // Root containment & cell.id / dangling-symlink rejection
    assert.throws(
      () => resolveArtifactRunDir({ root: tmpDir, artifactDir: '../../outside', runId: 'escape' }),
      { code: 'PATH_ESCAPE', isSecurityError: true }
    );
    await assert.rejects(
      () =>
        runAxeAccessibilityAudit({
          html: CLEAN_HTML,
          axeModule: { source: 'window.axe = { run: async () => ({ violations: [] }) };', version: '1.0.0' },
          page: makeCompliantMockPage(),
          cell: { id: '../escape', viewport: { id: 'desktop' } },
          runDir: path.join(tmpDir, 'axe-run'),
        }),
      { code: 'INVALID_CELL_ID', isSecurityError: true }
    );
    assert.throws(
      () =>
        runPixelDiffAudit({
          cellResults: [{ id: '../../outside/pwn', screenshotStatus: 'captured' }],
          runDir,
          baselinesDir: path.join(tmpDir, 'baselines-safe'),
          stopDir: tmpDir,
        }),
      { code: 'INVALID_CELL_ID', isSecurityError: true }
    );

    const danglingShotRunDir = path.join(tmpDir, '.local', 'live-glass', 'dangling-shot');
    fs.mkdirSync(path.join(danglingShotRunDir, 'screenshots'), { recursive: true });
    const danglingShot = path.join(danglingShotRunDir, 'screenshots', 'populated__desktop__light.png');
    if (tryCreateSymlink(path.join(outsideDir, 'missing-target.png'), danglingShot, 'file')) {
      assert.throws(
        () =>
          runPixelDiffAudit({
            cellResults: [{ id: 'populated__desktop__light', screenshotStatus: 'captured' }],
            runDir: danglingShotRunDir,
            baselinesDir: path.join(tmpDir, '.local', 'live-glass', 'baselines'),
            stopDir: tmpDir,
          }),
        { code: 'ESYMLINK' }
      );
    }

    // Symlinked baselines dir in runPixelDiffAudit
    const symBaseDir = path.join(tmpDir, 'sym-baselines');
    if (tryCreateSymlink(outsideDir, symBaseDir, 'dir')) {
      const fakeRunDir = path.join(tmpDir, '.local', 'live-glass', 'px-sym');
      fs.mkdirSync(path.join(fakeRunDir, 'screenshots'), { recursive: true });
      fs.writeFileSync(path.join(fakeRunDir, 'screenshots', 'populated__desktop__light.png'), MINIMAL_PNG_BUF);
      assert.throws(
        () =>
          runPixelDiffAudit({
            cellResults: [{ id: 'populated__desktop__light', screenshotStatus: 'captured' }],
            runDir: fakeRunDir,
            baselinesDir: symBaseDir,
            stopDir: tmpDir,
          }),
        { code: 'ESYMLINK' }
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Graceful fallback when tools are absent + mock-binary odiff & lighthouse
// ---------------------------------------------------------------------------

test('graceful fallback when playwright, axe-core, lighthouse, odiff, and pixelmatch are absent', async () => {
  const tmpDir = makeTmpDir('hp-lg-notools-');
  try {
    const emptyBinDir = path.join(tmpDir, 'empty-bin');
    fs.mkdirSync(emptyBinDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'index.html'), CLEAN_HTML, 'utf8');

    // Hermetic preload blocking optional packages + disabling findBrowserBinary
    const preloadPath = path.join(tmpDir, 'block-tools.cjs');
    fs.writeFileSync(
      preloadPath,
      [
        "'use strict';",
        "const Module = require('module');",
        "const origLoad = Module._load;",
        "const blocked = new Set(['playwright', 'playwright-core', 'axe-core', 'pixelmatch']);",
        "Module._load = function patchedLoad(request, parent, isMain) {",
        "  if (blocked.has(request)) {",
        "    const err = new Error(`Cannot find module '${request}'`);",
        "    err.code = 'MODULE_NOT_FOUND';",
        "    throw err;",
        "  }",
        "  const loaded = origLoad.call(this, request, parent, isMain);",
        "  if (typeof request === 'string' && request.endsWith('/hooks/glass') && loaded && typeof loaded === 'object') {",
        "    return { ...loaded, findBrowserBinary: () => null };",
        "  }",
        "  return loaded;",
        "};",
      ].join('\n') + '\n',
      'utf8'
    );

    const cliRes = spawnSync(
      process.execPath,
      [
        '-r', preloadPath,
        LIVE_GLASS_PATH,
        '--html', 'index.html',
        '--root', tmpDir,
        '--run-id', 'no-tools',
        '--states', 'populated',
        '--viewports', 'desktop',
        '--themes', 'light',
        '--json',
      ],
      {
        cwd: ROOT,
        env: makeCleanEnv({ PATH: emptyBinDir }),
        encoding: 'utf8',
        timeout: 15000,
        shell: false,
      }
    );

    assert.strictEqual(cliRes.status, 0, `Unexpected stderr: ${cliRes.stderr}`);
    assert.ok(Buffer.byteLength(cliRes.stdout, 'utf8') <= MAX_STDOUT_BYTES);
    const proof = JSON.parse(cliRes.stdout);
    assert.strictEqual(proof.pass, true);
    assert.strictEqual(proof.driver, 'static-fallback');
    assert.strictEqual(proof.browserStatus, 'skipped-no-tool');
    assert.strictEqual(proof.analyzers.accessibility.status, 'fallback');
    assert.strictEqual(proof.analyzers.layoutOverflowTap.status, 'fallback');
    assert.strictEqual(proof.analyzers.keyboardFocusMotion.status, 'fallback');
    assert.strictEqual(proof.analyzers.pixelDiff.status, 'skipped-no-screenshots');
    assert.strictEqual(proof.analyzers.lighthouse.status, 'skipped-non-http');

    // Direct unit checks for tryLoadPlaywright & individual analyzer fallbacks
    const pwMissing = tryLoadPlaywright();
    assert.strictEqual(typeof pwMissing.available, 'boolean');

    const axeFallbackClean = await runAxeAccessibilityAudit({ html: CLEAN_HTML, disableAxe: true });
    assert.strictEqual(axeFallbackClean.status, 'fallback');
    assert.strictEqual(axeFallbackClean.engine, 'live-glass-fallback');
    assert.strictEqual(axeFallbackClean.pass, true);

    const axeFallbackFail = await runAxeAccessibilityAudit({
      html: '<html><body><img src="logo.png"></body></html>',
      disableAxe: true,
    });
    assert.strictEqual(axeFallbackFail.status, 'fallback');
    assert.strictEqual(axeFallbackFail.pass, false);
    assert.ok(axeFallbackFail.counts.serious >= 1);

    const layoutFallback = await runLayoutAndTapTargetAudit({
      html: '<style>.wide{width:1800px;}</style><button style="width:24px;height:24px;">X</button>',
      viewport: 'mobile',
    });
    assert.strictEqual(layoutFallback.status, 'fallback');
    assert.strictEqual(layoutFallback.pass, false);
    assert.ok(layoutFallback.maxOverflowPx > 0);
    assert.ok(layoutFallback.undersizedTapTargetCount >= 1);

    const lhNoTool = runLighthouseAudit({
      targetUrl: 'http://127.0.0.1:4100/',
      runDir: tmpDir,
      env: makeCleanEnv({ PATH: emptyBinDir, CREW_PORT_BASE: '4100' }),
      includeDefaultDirs: false,
    });
    assert.strictEqual(lhNoTool.status, 'skipped-no-tool');
    assert.strictEqual(lhNoTool.pass, true);
    assert.strictEqual(lhNoTool.scores, null);

    // Pixel diff: baseline-created on first run, skipped-no-tool when baseline exists and neither odiff nor pixelmatch is present
    const pxRunDir = path.join(tmpDir, 'px-run');
    const baselinesDir = path.join(tmpDir, 'px-baselines');
    fs.mkdirSync(path.join(pxRunDir, 'screenshots'), { recursive: true });
    fs.writeFileSync(path.join(pxRunDir, 'screenshots', 'populated__desktop__light.png'), MINIMAL_PNG_BUF);

    const created = runPixelDiffAudit({
      cellResults: [{ id: 'populated__desktop__light', screenshotStatus: 'captured' }],
      runDir: pxRunDir,
      baselinesDir,
      updateBaselines: true,
      disableOdiff: true,
      disablePixelmatch: true,
    });
    assert.strictEqual(created.status, 'baseline-created');
    assert.strictEqual(created.created, 1);
    assert.strictEqual(created.pass, true);

    const noDiffTool = runPixelDiffAudit({
      cellResults: [{ id: 'populated__desktop__light', screenshotStatus: 'captured' }],
      runDir: pxRunDir,
      baselinesDir,
      updateBaselines: false,
      disableOdiff: true,
      disablePixelmatch: true,
    });
    assert.strictEqual(noDiffTool.status, 'skipped-no-tool');
    assert.strictEqual(noDiffTool.tool, null);
    assert.strictEqual(noDiffTool.pass, true);
    assert.strictEqual(noDiffTool.skipped, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mock-binary lighthouse and odiff execute with shell: false, scrubbed env, and bounded outputs', () => {
  const tmpDir = makeTmpDir('hp-lg-mockbin-');
  try {
    const runDir = path.join(tmpDir, '.local', 'live-glass', 'mock-run');
    const baselinesDir = path.join(tmpDir, '.local', 'live-glass', 'baselines');
    fs.mkdirSync(path.join(runDir, 'screenshots'), { recursive: true });
    fs.mkdirSync(baselinesDir, { recursive: true });

    const sampleLhr = {
      categories: {
        performance: { score: 0.96 },
        accessibility: { score: 1.0 },
        'best-practices': { score: 0.92 },
        seo: { score: 0.9 },
      },
      audits: {
        'largest-contentful-paint': { numericValue: 1200 },
        'cumulative-layout-shift': { numericValue: 0.02 },
        'interaction-to-next-paint': { numericValue: 95 },
        'total-blocking-time': { numericValue: 30 },
        'first-contentful-paint': { numericValue: 650 },
      },
    };

    // 1. Spy spawnSync verification for shell:false & scrubbed env on Lighthouse
    const lhSpyCalls = [];
    const lhSpy = runLighthouseAudit({
      targetUrl: 'http://127.0.0.1:4100/',
      runDir,
      runRelDir: '.local/live-glass/mock-run',
      stopDir: tmpDir,
      lighthouseBin: '/mock/lighthouse',
      env: makePollutedEnv({ CREW_PORT_BASE: '4100' }),
      spawnSync(bin, args, opts) {
        lhSpyCalls.push({ bin, args, opts });
        const outArg = args.find((a) => a.startsWith('--output-path='));
        fs.writeFileSync(outArg.slice('--output-path='.length), JSON.stringify(sampleLhr), 'utf8');
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.strictEqual(lhSpy.status, 'ok');
    assert.strictEqual(lhSpy.pass, true);
    assert.strictEqual(lhSpy.scores.performance, 96);
    assert.strictEqual(lhSpy.webVitals.lcpMs, 1200);
    assert.strictEqual(lhSpy.webVitals.cls, 0.02);
    assert.strictEqual(lhSpyCalls.length, 1);
    assert.strictEqual(lhSpyCalls[0].opts.shell, false);
    for (const key of DANGEROUS_ENV_KEYS) {
      assert.strictEqual(Object.prototype.hasOwnProperty.call(lhSpyCalls[0].opts.env, key), false);
    }

    // 2. Spy spawnSync verification for shell:false & scrubbed env on odiff
    const shotPath = path.join(runDir, 'screenshots', 'populated__desktop__light.png');
    const basePath = path.join(baselinesDir, 'populated__desktop__light.png');
    fs.writeFileSync(shotPath, MINIMAL_PNG_BUF);
    fs.writeFileSync(basePath, MINIMAL_PNG_BUF);

    const odiffSpyCalls = [];
    const odiffSpy = runPixelDiffAudit({
      cellResults: [{ id: 'populated__desktop__light', screenshotStatus: 'captured' }],
      runDir,
      runRelDir: '.local/live-glass/mock-run',
      baselinesDir,
      stopDir: tmpDir,
      odiffBin: '/mock/odiff',
      env: makePollutedEnv(),
      spawnSync(bin, args, opts) {
        odiffSpyCalls.push({ bin, args, opts });
        return { status: 0, stdout: 'Images match', stderr: '' };
      },
    });
    assert.strictEqual(odiffSpy.status, 'ok');
    assert.strictEqual(odiffSpy.tool, 'odiff');
    assert.strictEqual(odiffSpy.matched, 1);
    assert.strictEqual(odiffSpyCalls[0].opts.shell, false);
    for (const key of DANGEROUS_ENV_KEYS) {
      assert.strictEqual(Object.prototype.hasOwnProperty.call(odiffSpyCalls[0].opts.env, key), false);
    }

    // 3. Real mock executables on POSIX (process.execPath shebang scripts)
    if (process.platform !== 'win32') {
      const lhLog = path.join(tmpDir, 'lh-invoked.json');
      const fakeLh = path.join(tmpDir, 'fake-lighthouse');
      fs.writeFileSync(
        fakeLh,
        [
          `#!${process.execPath}`,
          "'use strict';",
          "const fs = require('fs');",
          "const args = process.argv.slice(2);",
          `fs.writeFileSync(${JSON.stringify(lhLog)}, JSON.stringify({ args, envKeys: Object.keys(process.env) }), 'utf8');`,
          "const outArg = args.find((a) => a.startsWith('--output-path='));",
          `fs.writeFileSync(outArg.slice('--output-path='.length), ${JSON.stringify(JSON.stringify(sampleLhr))}, 'utf8');`,
          'process.exit(0);',
        ].join('\n') + '\n',
        'utf8'
      );
      fs.chmodSync(fakeLh, 0o755);

      const lhReal = runLighthouseAudit({
        targetUrl: 'http://127.0.0.1:4100/',
        runDir,
        runRelDir: '.local/live-glass/mock-run',
        stopDir: tmpDir,
        lighthouseBin: fakeLh,
        minScores: { performance: 99 },
        env: makePollutedEnv({ CREW_PORT_BASE: '4100' }),
      });
      assert.strictEqual(lhReal.status, 'ok');
      assert.strictEqual(lhReal.pass, false, 'minScores threshold should fail when performance 96 < 99');
      assert.deepStrictEqual(lhReal.failedThresholds, ['performance:96<99']);
      const lhRecord = JSON.parse(fs.readFileSync(lhLog, 'utf8'));
      for (const key of DANGEROUS_ENV_KEYS) {
        assert.strictEqual(lhRecord.envKeys.includes(key), false, `mock lighthouse must not inherit ${key}`);
      }

      const odiffLog = path.join(tmpDir, 'odiff-invoked.json');
      const fakeOdiff = path.join(tmpDir, 'fake-odiff');
      fs.writeFileSync(
        fakeOdiff,
        [
          `#!${process.execPath}`,
          "'use strict';",
          "const fs = require('fs');",
          "const args = process.argv.slice(2);",
          `fs.writeFileSync(${JSON.stringify(odiffLog)}, JSON.stringify({ args, envKeys: Object.keys(process.env) }), 'utf8');`,
          "const mode = process.env.MOCK_ODIFF_MODE || 'match';",
          "if (mode === 'diff') {",
          "  fs.writeFileSync(args[2], Buffer.from('diffpng'));",
          "  process.stdout.write('Different pixels: 42 (2.5%)\\n');",
          '  process.exit(22);',
          '}',
          "if (mode === 'layout') {",
          '  process.exit(21);',
          '}',
          'process.exit(0);',
        ].join('\n') + '\n',
        'utf8'
      );
      fs.chmodSync(fakeOdiff, 0o755);

      const odiffDiff = runPixelDiffAudit({
        cellResults: [{ id: 'populated__desktop__light', screenshotStatus: 'captured' }],
        runDir,
        runRelDir: '.local/live-glass/mock-run',
        baselinesDir,
        stopDir: tmpDir,
        odiffBin: fakeOdiff,
        env: makePollutedEnv({ MOCK_ODIFF_MODE: 'diff' }),
      });
      assert.strictEqual(odiffDiff.status, 'diff-detected');
      assert.strictEqual(odiffDiff.pass, false);
      assert.strictEqual(odiffDiff.mismatched, 1);
      assert.strictEqual(odiffDiff.diffs[0].diffPixels, 42);
      assert.strictEqual(odiffDiff.diffs[0].diffPercent, 2.5);
      assert.strictEqual(odiffDiff.diffs[0].diffImage, '.local/live-glass/mock-run/diffs/populated__desktop__light.diff.png');

      const odiffRecord = JSON.parse(fs.readFileSync(odiffLog, 'utf8'));
      for (const key of DANGEROUS_ENV_KEYS) {
        assert.strictEqual(odiffRecord.envKeys.includes(key), false, `mock odiff must not inherit ${key}`);
      }

      // Clean up diff file before testing layout mismatch
      fs.rmSync(path.join(runDir, 'diffs', 'populated__desktop__light.diff.png'), { force: true });
      const odiffLayout = runPixelDiffAudit({
        cellResults: [{ id: 'populated__desktop__light', screenshotStatus: 'captured' }],
        runDir,
        runRelDir: '.local/live-glass/mock-run',
        baselinesDir,
        stopDir: tmpDir,
        odiffBin: fakeOdiff,
        env: makePollutedEnv({ MOCK_ODIFF_MODE: 'layout' }),
      });
      assert.strictEqual(odiffLayout.status, 'diff-detected');
      assert.strictEqual(odiffLayout.diffs[0].status, 'layout-mismatch');
    }

    // 4. pixelmatch module fallback test (match & mismatch)
    class FakePng {
      constructor({ width, height }) {
        this.width = width;
        this.height = height;
        this.data = Buffer.alloc(width * height * 4);
      }
    }
    FakePng.sync = {
      read() {
        return { width: 10, height: 10, data: Buffer.alloc(400) };
      },
      write() {
        return MINIMAL_PNG_BUF;
      },
    };
    const pmMismatch = runPixelDiffAudit({
      cellResults: [{ id: 'populated__desktop__light', screenshotStatus: 'captured' }],
      runDir,
      runRelDir: '.local/live-glass/mock-run',
      baselinesDir,
      stopDir: tmpDir,
      disableOdiff: true,
      pixelmatchModule: () => 25,
      pngjsModule: { PNG: FakePng },
    });
    assert.strictEqual(pmMismatch.tool, 'pixelmatch');
    assert.strictEqual(pmMismatch.status, 'diff-detected');
    assert.strictEqual(pmMismatch.pass, false);
    assert.strictEqual(pmMismatch.diffs[0].diffPixels, 25);
    assert.strictEqual(pmMismatch.diffs[0].diffPercent, 25);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. runKeyboardFocusAndMotionAudit (static & live mock-page modes)
// ---------------------------------------------------------------------------

test('runKeyboardFocusAndMotionAudit flags missing :focus-visible, focus traps, missing reduced-motion and passes compliant fixtures', async () => {
  // Static compliant pass
  const compliantStatic = await runKeyboardFocusAndMotionAudit({ html: CLEAN_HTML });
  assert.strictEqual(compliantStatic.status, 'fallback');
  assert.strictEqual(compliantStatic.pass, true);
  assert.strictEqual(compliantStatic.issueCount, 0);
  assert.strictEqual(compliantStatic.focusVisible.pass, true);
  assert.strictEqual(compliantStatic.focusTrap.pass, true);
  assert.strictEqual(compliantStatic.expanders.pass, true);
  assert.strictEqual(compliantStatic.reducedMotion.pass, true);
  assert.ok(compliantStatic.apgPatternsChecked.includes('apg-dialog-modal'));
  assert.ok(compliantStatic.apgPatternsChecked.includes('apg-disclosure'));

  // Multi-rule @media (prefers-reduced-motion: reduce) block must pass static audit
  const multiRuleMotionHtml = [
    '<!DOCTYPE html><html><head><style>',
    '  .a { animation: fade 200ms ease; }',
    '  .b { transition: opacity 200ms ease; }',
    '  :focus-visible { outline: 2px solid #1d4ed8; }',
    '  @media (prefers-reduced-motion: reduce) {',
    '    .a { animation: none; }',
    '    .b { transition: none; }',
    '  }',
    '</style></head><body><button type="button">OK</button></body></html>',
  ].join('\n');
  const multiRuleStatic = await runKeyboardFocusAndMotionAudit({ html: multiRuleMotionHtml });
  assert.strictEqual(multiRuleStatic.reducedMotion.pass, true);
  assert.strictEqual(multiRuleStatic.pass, true);

  // Static non-compliant failures
  const badStaticHtml = [
    '<!DOCTYPE html><html><head><style>',
    '  button:focus { outline: none; }',
    '  .card { transition: transform 300ms ease; }',
    '</style></head><body>',
    '  <dialog open>Modal</dialog>',
    '  <input id="trap" onblur="this.focus()">',
    '  <button>▸ Expand</button>',
    '</body></html>',
  ].join('\n');
  const badStatic = await runKeyboardFocusAndMotionAudit({ html: badStaticHtml });
  assert.strictEqual(badStatic.pass, false);
  const badKinds = new Set(badStatic.issues.map((i) => i.kind));
  assert.ok(badKinds.has('missing-focus-visible'));
  assert.ok(badKinds.has('unescaped-focus-trap'));
  assert.ok(badKinds.has('modal-missing-escape'));
  assert.ok(badKinds.has('expander-missing-aria-expanded'));
  assert.ok(badKinds.has('missing-reduced-motion'));

  // Live mock-page compliant pass
  const okPage = makeCompliantMockPage();
  const livePass = await runKeyboardFocusAndMotionAudit({ page: okPage });
  assert.strictEqual(livePass.status, 'ok');
  assert.strictEqual(livePass.mode, 'playwright');
  assert.strictEqual(livePass.pass, true);
  assert.strictEqual(livePass.issueCount, 0);
  assert.strictEqual(livePass.escapeDismiss.tested, true);
  assert.strictEqual(livePass.escapeDismiss.pass, true);
  assert.strictEqual(livePass.expanders.pass, true);
  assert.strictEqual(livePass.reducedMotion.pass, true);
  assert.ok(okPage.keyboardCalls.includes('Tab'));
  assert.ok(okPage.keyboardCalls.includes('Shift+Tab'));
  assert.ok(okPage.keyboardCalls.includes('Escape'));

  // Live mock-page non-compliant failure (missing :focus-visible, trap, failed Escape, failed expander, uncollapsed motion)
  const badPage = {
    async emulateMedia() {},
    keyboard: { async press() {} },
    async evaluate(expr) {
      const s = String(expr || '');
      if (s.includes('focusableCount')) return { focusableCount: 3 };
      if (s.includes('matchesFocusVisible')) {
        return {
          isBody: false,
          sig: 'button#stuck:Trap',
          matchesFocusVisible: true,
          hasIndicator: false,
          inModal: false,
        };
      }
      if (s.includes('hadTrigger')) return { tested: true, hadTrigger: true };
      if (s.includes('focusRestored')) return { stillOpen: true, focusRestored: false };
      if (s.includes('Expander did not toggle')) {
        return { checked: 1, failures: ['Expander did not toggle aria-expanded or ▸/▾ state'] };
      }
      if (s.includes('parseMaxMs')) return { animated: 2, uncollapsed: 2 };
      return {};
    },
  };
  const liveFail = await runKeyboardFocusAndMotionAudit({ page: badPage });
  assert.strictEqual(liveFail.status, 'ok');
  assert.strictEqual(liveFail.pass, false);
  const liveFailKinds = new Set(liveFail.issues.map((i) => i.kind));
  assert.ok(liveFailKinds.has('missing-focus-visible'));
  assert.ok(liveFailKinds.has('unescaped-focus-trap'));
  assert.ok(liveFailKinds.has('escape-not-dismissed'));
  assert.ok(liveFailKinds.has('expander-toggle-failed'));
  assert.ok(liveFailKinds.has('reduced-motion-uncollapsed'));
});

// ---------------------------------------------------------------------------
// 6. Compact JSON proof output <= 8192 UTF-8 bytes under 200+ violations
// ---------------------------------------------------------------------------

test('compact JSON proof output stays <= 8192 UTF-8 bytes even with 200+ synthetic violations', () => {
  const manyFindings = Array.from({ length: 250 }, (_, idx) => ({
    severity: 'error',
    cell: `populated__desktop__light_${idx}`,
    kind: 'synthetic-violation',
    line: idx + 1,
    message: `Synthetic live-glass failure number ${idx} with diagnostic context that bloats output`,
  }));

  const bloatedSummary = {
    schemaVersion: 1,
    runId: 'budget-stress-250',
    ok: false,
    pass: false,
    driver: 'skip-browser',
    browserStatus: 'skipped-browser',
    targetKind: 'file',
    targetLabel: 'bloated.html',
    artifactDir: '.local/live-glass/budget-stress-250',
    reportPath: '.local/live-glass/budget-stress-250/report.json',
    matrix: { total: 20, passed: 0, failed: 20, captured: 0, skippedScreenshots: 20 },
    counts: { errors: 250, warnings: 50, contrastFailures: 100, overflowCells: 20, strayOverlays: 0 },
    analyzers: {
      accessibility: {
        status: 'fallback',
        pass: false,
        counts: { critical: 0, serious: 250, moderate: 0, minor: 0, unknown: 0, total: 250, nodes: 250 },
        topViolations: manyFindings.map((f, i) => ({ id: `v-${i}`, impact: 'serious', nodes: 1, message: f.message })),
      },
      slopDensity: {
        status: 'ok',
        pass: false,
        counts: { truncation: 250, aiSlop: 5, choiceOverload: 2, total: 257 },
        findings: manyFindings,
      },
    },
    cells: Array.from({ length: 20 }, (_, i) => ({
      id: `cell_${i}`,
      state: 'populated',
      viewport: i % 2 === 0 ? 'desktop' : 'mobile',
      theme: i % 4 < 2 ? 'light' : 'dark',
      pass: false,
      errorCount: 15,
    })),
    topFindings: manyFindings,
    truncated: false,
  };

  const fitted = fitProofWithinBudget(bloatedSummary, MAX_STDOUT_BYTES - 1);
  assert.ok(Buffer.byteLength(fitted.json + '\n', 'utf8') <= MAX_STDOUT_BYTES);
  const parsed = JSON.parse(fitted.json);
  assert.strictEqual(parsed.truncated, true);
  assert.strictEqual(parsed.runId, 'budget-stress-250');
  assert.strictEqual(parsed.reportPath, '.local/live-glass/budget-stress-250/report.json');

  // Scrubbing + multibyte UTF-8 + huge matrix.states stress inside fitProofWithinBudget
  const secretMbSummary = {
    ...bloatedSummary,
    runId: 'sk-1234567890abcdef1234567890',
    targetLabel: '日本語🚀fixture.html',
    matrix: {
      total: 500,
      passed: 0,
      failed: 500,
      captured: 0,
      states: Array.from({ length: 500 }, (_, i) => `state_日本語_🚀_${i}`),
    },
    topFindings: Array.from({ length: 220 }, (_, idx) => ({
      severity: 'error',
      cell: `cell_${idx}`,
      kind: 'multibyte-violation',
      line: idx + 1,
      message: `日本語メッセージ🚀 ${idx} sk-1234567890abcdef1234567890`,
    })),
  };
  const fittedSecret = fitProofWithinBudget(secretMbSummary, MAX_STDOUT_BYTES - 1);
  assert.ok(Buffer.byteLength(fittedSecret.json + '\n', 'utf8') <= MAX_STDOUT_BYTES);
  assert.strictEqual(fittedSecret.json.includes('sk-1234567890abcdef1234567890'), false);

  // End-to-end CLI check with 240 violations in HTML
  const tmpDir = makeTmpDir('hp-lg-budget-');
  try {
    const imgs = Array.from({ length: 240 }, (_, i) => `<img src="pic-${i}.png">`).join('\n');
    const bloatedHtml = CLEAN_HTML.replace('</section>', `${imgs}\n</section>`);
    fs.writeFileSync(path.join(tmpDir, 'bloated.html'), bloatedHtml, 'utf8');

    const cliRes = spawnSync(
      process.execPath,
      [LIVE_GLASS_PATH, '--html', 'bloated.html', '--root', tmpDir, '--run-id', 'cli-budget-240', '--skip-browser', '--json'],
      { cwd: ROOT, env: makeCleanEnv(), encoding: 'utf8', timeout: 15000, shell: false }
    );
    assert.strictEqual(cliRes.status, 1);
    assert.ok(
      Buffer.byteLength(cliRes.stdout, 'utf8') <= MAX_STDOUT_BYTES,
      `CLI stdout exceeded ${MAX_STDOUT_BYTES} bytes: ${Buffer.byteLength(cliRes.stdout, 'utf8')}`
    );
    const cliProof = JSON.parse(cliRes.stdout);
    assert.strictEqual(cliProof.pass, false);
    assert.strictEqual(
      fs.existsSync(path.join(tmpDir, '.local', 'live-glass', 'cli-budget-240', 'report.json')),
      true
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

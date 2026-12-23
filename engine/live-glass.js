#!/usr/bin/env node
'use strict';
// Deterministic Local Live-Glass Verification Engine (`engine/live-glass.js`).
// Drives Playwright (when locally installed) or hardened Headless Chrome CDP fallback
// across 5 interaction states × Desktop (1440x900) & Mobile (390x844) × Light/Dark,
// enforcing mandatory `--use-mock-keychain --password-store=basic`, CREW_PORT_BASE
// 20-port loopback slot isolation, shell:false + scrubbed child env, symlink-safe
// artifact persistence under `.local/live-glass/<run-id>/`, and <= 8192 UTF-8 byte JSON stdout.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');

const {
  HEADLESS_CHROME_KEYCHAIN_ARGS,
  WORKTREE_PORT_SLOT_SIZE,
  LIVE_GLASS_AUDIT_SCRIPT,
  findBrowserBinary,
  resolveWorktreePortBase,
  checkWorktreeUrlPortIsolation,
  verifyHtmlInlineScripts,
  auditStaticHtmlUxAndA11y,
} = require('../hooks/glass');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  isPlainObject,
  makeSymlinkError,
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
const { scrubChildEnv } = require('../scripts/install-tools');
const {
  DEFAULT_LIGHTHOUSE_CHROME_FLAGS,
  runAxeAccessibilityAudit,
  runLighthouseAudit,
  runLayoutAndTapTargetAudit,
  runPixelDiffAudit,
  runKeyboardFocusAndMotionAudit,
  aggregateCellAnalyzers,
  createDefaultCellAnalyzers,
  createDefaultRunAnalyzers,
} = require('./glass-analyzers');
const {
  runSlopDensityAudit,
  createSlopDensityRunAnalyzer,
} = require('./slop-density-audit');
const {
  capToonPayload,
  resolveCliOutputFormat,
} = require('./toon-format');

const SCHEMA_VERSION = 1;
const DEFAULT_ARTIFACT_DIR = '.local/live-glass';
const DEFAULT_STATES = Object.freeze(['empty', 'loading', 'partial', 'populated', 'error']);
const DEFAULT_VIEWPORTS = Object.freeze(['desktop', 'mobile']);
const DEFAULT_THEMES = Object.freeze(['light', 'dark']);
const VALID_STATE_DRIVERS = Object.freeze(['auto', 'query', 'hash', 'hook']);
const VALID_DRIVERS = Object.freeze(['auto', 'playwright', 'cdp']);
const MOBILE_USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const RUN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MAX_HTML_INPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;
const REQUIRED_CHROME_KEYCHAIN_ARGS = HEADLESS_CHROME_KEYCHAIN_ARGS;

function makeError(code, message, extras = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extras);
  return err;
}

function assertNoConflictingPasswordStore(tokens, context) {
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = String(tokens[i] || '');
    if (/^--password-store=/i.test(tok)) {
      if (tok !== '--password-store=basic') {
        throw makeError(
          'CHROME_KEYCHAIN_FLAG_MISSING',
          `Refusing ${context}: conflicting password-store flag "${scrubString(tok, 48)}" overrides --password-store=basic`,
          { isSecurityError: true }
        );
      }
    } else if (/^--password-store$/i.test(tok)) {
      const next = i + 1 < tokens.length ? String(tokens[i + 1] || '') : '';
      if (next !== 'basic') {
        throw makeError(
          'CHROME_KEYCHAIN_FLAG_MISSING',
          `Refusing ${context}: conflicting --password-store value "${scrubString(next, 32)}" overrides --password-store=basic`,
          { isSecurityError: true }
        );
      }
    }
  }
}

function assertChromeKeychainArgs(args, context = 'browser') {
  if (!Array.isArray(args)) {
    throw makeError(
      'CHROME_KEYCHAIN_FLAG_MISSING',
      `Refusing ${context} launch: expected argument array containing ${REQUIRED_CHROME_KEYCHAIN_ARGS.join(' ')}`,
      { isSecurityError: true }
    );
  }
  const missing = REQUIRED_CHROME_KEYCHAIN_ARGS.filter((flag) => !args.includes(flag));
  if (missing.length > 0) {
    throw makeError(
      'CHROME_KEYCHAIN_FLAG_MISSING',
      `Refusing ${context} launch: missing mandatory Chrome keychain suppression flag(s): ${missing.join(', ')}`,
      { isSecurityError: true, missing }
    );
  }
  assertNoConflictingPasswordStore(args, `${context} launch`);
  return args;
}

function assertChromeFlagsString(flagsStr, context = 'chrome-flags') {
  const tokens = String(flagsStr || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const missing = REQUIRED_CHROME_KEYCHAIN_ARGS.filter((flag) => !tokens.includes(flag));
  if (missing.length > 0) {
    throw makeError(
      'CHROME_KEYCHAIN_FLAG_MISSING',
      `Refusing ${context}: missing mandatory Chrome keychain flag(s) in --chrome-flags: ${missing.join(', ')}`,
      { isSecurityError: true, missing }
    );
  }
  assertNoConflictingPasswordStore(tokens, context);
  return tokens;
}

function buildPlaywrightLaunchArgs(extraArgs = [], { headless = true } = {}) {
  const base = [
    ...(headless ? ['--headless=new'] : []),
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    ...REQUIRED_CHROME_KEYCHAIN_ARGS,
  ];
  const merged = [...base];
  for (const arg of Array.isArray(extraArgs) ? extraArgs : []) {
    const val = String(arg || '').trim();
    if (val && !merged.includes(val)) merged.push(val);
  }
  return assertChromeKeychainArgs(merged, 'playwright');
}

function buildCdpChromeArgs({
  debugPort,
  profileDir,
  width = 1440,
  height = 900,
  initialUrl = 'about:blank',
  extraArgs = [],
} = {}) {
  if (!Number.isInteger(debugPort) || debugPort < 1 || debugPort > 65535) {
    throw makeError('INVALID_ARGS', `Invalid CDP debugPort: ${debugPort}`);
  }
  if (typeof profileDir !== 'string' || !profileDir.trim()) {
    throw makeError('INVALID_ARGS', 'buildCdpChromeArgs requires a non-empty profileDir');
  }
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    ...REQUIRED_CHROME_KEYCHAIN_ARGS,
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profileDir}`,
    `--window-size=${width},${height}`,
  ];
  for (const arg of Array.isArray(extraArgs) ? extraArgs : []) {
    const val = String(arg || '').trim();
    if (val && !args.includes(val)) args.push(val);
  }
  args.push(String(initialUrl || 'about:blank'));
  return assertChromeKeychainArgs(args, 'headless-chrome-cdp');
}

function assertWorktreeTargetAllowed(targetUrl, env = process.env) {
  const check = checkWorktreeUrlPortIsolation(targetUrl, env);
  if (!check.ok) {
    throw makeError('WORKTREE_PORT_ISOLATION', check.message, {
      isSecurityError: true,
      details: check,
    });
  }
  return check;
}

function tryListenLoopbackPort(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(null));
    srv.listen(port, '127.0.0.1', () => {
      const addr = srv.address();
      const bound = addr && typeof addr === 'object' ? addr.port : port;
      srv.close(() => resolve(bound));
    });
  });
}

async function allocateLoopbackPort(env = process.env) {
  const portBase = resolveWorktreePortBase(env);
  if (portBase !== null) {
    const candidates = [];
    for (let offset = 10; offset < WORKTREE_PORT_SLOT_SIZE; offset += 1) {
      candidates.push(portBase + offset);
    }
    for (let offset = 0; offset < 10; offset += 1) {
      candidates.push(portBase + offset);
    }
    for (const port of candidates) {
      const bound = await tryListenLoopbackPort(port);
      if (bound !== null) return bound;
    }
    throw makeError(
      'WORKTREE_PORT_ISOLATION',
      `No free loopback port available within allocated CREW_PORT_BASE slot ${portBase}-${portBase + WORKTREE_PORT_SLOT_SIZE - 1}`,
      { isSecurityError: true }
    );
  }
  const bound = await tryListenLoopbackPort(0);
  if (bound === null) {
    throw makeError('PORT_ALLOCATION_FAILED', 'Unable to allocate an ephemeral loopback port on 127.0.0.1');
  }
  return bound;
}

function resolveViewportSpecs(viewportIds = DEFAULT_VIEWPORTS, env = process.env) {
  const requested = Array.isArray(viewportIds) && viewportIds.length > 0 ? viewportIds : [...DEFAULT_VIEWPORTS];
  const datasetViewports = getCollection('viewports', env);
  const byId = new Map();
  for (const item of Array.isArray(datasetViewports) ? datasetViewports : []) {
    if (item && item.id) byId.set(String(item.id).toLowerCase(), item);
  }

  return requested.map((rawId) => {
    const id = String(rawId || '').trim().toLowerCase();
    if (id === 'desktop') {
      const ds = byId.get('desktop-standard');
      return {
        id: 'desktop',
        datasetId: (ds && ds.id) || 'desktop-standard',
        width: (ds && Number(ds.width)) || 1440,
        height: (ds && Number(ds.height)) || 900,
        dpr: (ds && Number(ds.dpr)) || 1,
        isMobile: false,
        hasTouch: false,
        safeArea: isPlainObject(ds && ds.safeArea) ? { ...ds.safeArea } : { top: 0, right: 0, bottom: 0, left: 0 },
        userAgent: null,
      };
    }
    if (id === 'mobile') {
      const ds = byId.get('mobile-standard');
      return {
        id: 'mobile',
        datasetId: (ds && ds.id) || 'mobile-standard',
        width: (ds && Number(ds.width)) || 390,
        height: (ds && Number(ds.height)) || 844,
        dpr: (ds && Number(ds.dpr)) || 3,
        isMobile: true,
        hasTouch: true,
        safeArea: isPlainObject(ds && ds.safeArea) ? { ...ds.safeArea } : { top: 47, right: 0, bottom: 34, left: 0 },
        userAgent: MOBILE_USER_AGENT,
      };
    }
    const exact = byId.get(id);
    if (exact && Number.isFinite(Number(exact.width)) && Number.isFinite(Number(exact.height))) {
      const isMobile = String(exact.deviceClass || '').toLowerCase() === 'mobile';
      return {
        id,
        datasetId: exact.id,
        width: Number(exact.width),
        height: Number(exact.height),
        dpr: Number(exact.dpr) || 1,
        isMobile,
        hasTouch: isMobile || String(exact.deviceClass || '').toLowerCase() === 'tablet',
        safeArea: isPlainObject(exact.safeArea) ? { ...exact.safeArea } : { top: 0, right: 0, bottom: 0, left: 0 },
        userAgent: isMobile ? MOBILE_USER_AGENT : null,
      };
    }
    throw makeError('INVALID_ARGS', `Unknown viewport "${scrubString(rawId, 40)}". Expected desktop, mobile, or a dataset viewport ID`);
  });
}

function buildStateTargetUrl(baseUrl, state, theme, stateDriver = 'auto') {
  const mode = String(stateDriver || 'auto').toLowerCase();
  if (!VALID_STATE_DRIVERS.includes(mode)) {
    throw makeError('INVALID_ARGS', `Invalid stateDriver "${scrubString(stateDriver, 32)}". Expected: ${VALID_STATE_DRIVERS.join(', ')}`);
  }
  const url = new URL(String(baseUrl));
  if (mode === 'auto' || mode === 'query') {
    url.searchParams.set('hipster_state', state);
    url.searchParams.set('hipster_theme', theme);
  } else if (mode === 'hash') {
    const hashParams = new URLSearchParams();
    hashParams.set('state', state);
    hashParams.set('theme', theme);
    url.hash = hashParams.toString();
  }
  return url.toString();
}

function buildStateHookScript(state, theme) {
  return `(async () => {
    const state = ${JSON.stringify(String(state))};
    const theme = ${JSON.stringify(String(theme))};
    const root = document.documentElement;
    if (root) {
      root.setAttribute('data-hipster-state', state);
      root.setAttribute('data-hipster-theme', theme);
      if (!root.hasAttribute('data-state')) root.setAttribute('data-state', state);
      if (!root.hasAttribute('data-theme')) root.setAttribute('data-theme', theme);
      root.style.colorScheme = theme;
    }
    let hookCalled = false;
    if (typeof window.__HIPSTER_SET_STATE__ === 'function') {
      await window.__HIPSTER_SET_STATE__(state, { theme });
      hookCalled = true;
    }
    try {
      window.dispatchEvent(new CustomEvent('hipster:state', { detail: { state, theme } }));
    } catch {}
    const trigger = document.querySelector('[data-hipster-state-trigger="' + state + '"], [data-state-trigger="' + state + '"]');
    if (trigger && typeof trigger.click === 'function') {
      try { trigger.click(); } catch {}
    }
    return { applied: true, state, theme, hookCalled };
  })()`;
}

function planVerificationMatrix({
  runId,
  artifactRelRoot = DEFAULT_ARTIFACT_DIR,
  states = DEFAULT_STATES,
  viewports = DEFAULT_VIEWPORTS,
  themes = DEFAULT_THEMES,
  stateDriver = 'auto',
  baseUrl = null,
  env = process.env,
} = {}) {
  const safeRunId = sanitizeRunId(runId || 'run-preview');
  const stateList = (Array.isArray(states) && states.length > 0 ? states : [...DEFAULT_STATES])
    .map((s) => String(s || '').trim().toLowerCase())
    .filter(Boolean);
  if (stateList.length === 0) {
    throw makeError('INVALID_ARGS', 'At least one state is required');
  }
  for (const s of stateList) {
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(s)) {
      throw makeError('INVALID_ARGS', `Invalid state name "${scrubString(s, 32)}"`);
    }
  }

  const themeList = (Array.isArray(themes) && themes.length > 0 ? themes : [...DEFAULT_THEMES])
    .map((t) => String(t || '').trim().toLowerCase())
    .filter(Boolean);
  for (const t of themeList) {
    if (t !== 'light' && t !== 'dark') {
      throw makeError('INVALID_ARGS', `Invalid theme "${scrubString(t, 32)}". Expected light or dark`);
    }
  }

  const viewportSpecs = resolveViewportSpecs(viewports, env);
  const relBase = `${String(artifactRelRoot || DEFAULT_ARTIFACT_DIR).replace(/\\/g, '/').replace(/(?<!\/)\/+$/, '')}/${safeRunId}`;
  const cells = [];
  let index = 0;

  for (const state of stateList) {
    for (const vp of viewportSpecs) {
      for (const theme of themeList) {
        const id = `${state}__${vp.id}__${theme}`;
        cells.push({
          index,
          id,
          state,
          viewport: { ...vp, safeArea: { ...vp.safeArea } },
          theme,
          targetUrl: baseUrl ? buildStateTargetUrl(baseUrl, state, theme, stateDriver) : null,
          artifacts: {
            screenshot: `${relBase}/screenshots/${id}.png`,
            dom: `${relBase}/dom/${id}.html`,
          },
        });
        index += 1;
      }
    }
  }

  return {
    runId: safeRunId,
    states: stateList,
    viewports: viewportSpecs,
    themes: themeList,
    total: cells.length,
    cells,
  };
}

function generateRunId() {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const suffix = crypto.randomBytes(3).toString('hex');
  return `run-${stamp}-${suffix}`;
}

function sanitizeRunId(rawRunId) {
  if (rawRunId === undefined || rawRunId === null || String(rawRunId).trim() === '') {
    return generateRunId();
  }
  const trimmed = String(rawRunId).trim();
  if (trimmed.includes('\0') || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..') || !RUN_ID_RE.test(trimmed)) {
    throw makeError(
      'INVALID_RUN_ID',
      `Invalid runId "${scrubString(trimmed, 48)}": use 1-64 alphanumeric, dot, underscore, or hyphen characters`
    );
  }
  return trimmed;
}

function isContainedInside(parentDir, candidatePath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidatePath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveArtifactRunDir({
  root = process.cwd(),
  artifactDir = DEFAULT_ARTIFACT_DIR,
  runId,
} = {}) {
  const safeRunId = sanitizeRunId(runId);
  const resolvedRoot = path.resolve(root);
  const rawArt = typeof artifactDir === 'string' && artifactDir.trim() ? artifactDir.trim() : DEFAULT_ARTIFACT_DIR;
  if (rawArt.includes('\0')) {
    throw makeError('INVALID_ARGS', 'Artifact directory path must not contain NUL bytes');
  }
  const artifactRoot = path.resolve(resolvedRoot, rawArt);
  const insideRoot = isContainedInside(resolvedRoot, artifactRoot);
  if (!insideRoot) {
    throw makeError(
      'PATH_ESCAPE',
      'Refused artifact directory outside --root containment boundary',
      { isSecurityError: true }
    );
  }
  const stopDir = resolvedRoot;

  assertNoAncestorSymlinks(artifactRoot, 'live-glass artifact dir', stopDir);
  const artStat = assertNotSymlinkIfExists(artifactRoot, 'live-glass artifact dir');
  if (artStat && !artStat.isDirectory()) {
    throw makeError('INVALID_ARTIFACT_DIR', 'live-glass artifact path exists and is not a directory');
  }

  const runDir = path.join(artifactRoot, safeRunId);
  assertNoAncestorSymlinks(runDir, 'live-glass run dir', stopDir);
  const runStat = assertNotSymlinkIfExists(runDir, 'live-glass run dir');
  if (runStat && !runStat.isDirectory()) {
    throw makeError('INVALID_ARTIFACT_DIR', 'live-glass run path exists and is not a directory');
  }

  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  assertNoAncestorSymlinks(runDir, 'live-glass run dir', stopDir);

  const relFromRoot = insideRoot ? path.relative(resolvedRoot, artifactRoot).replace(/\\/g, '/') : '';
  const artifactRelRoot = relFromRoot && relFromRoot !== '.' ? relFromRoot : path.basename(artifactRoot) || 'live-glass';
  const runRelDir = `${artifactRelRoot}/${safeRunId}`;

  return {
    runId: safeRunId,
    resolvedRoot,
    stopDir,
    artifactRoot,
    runDir,
    artifactRelRoot,
    runRelDir,
    reportAbsPath: path.join(runDir, 'report.json'),
    reportRelPath: `${runRelDir}/report.json`,
  };
}

function writeArtifactFile(absPath, content, label = 'live-glass artifact', stopDir = null) {
  writeAtomicNoFollow(absPath, content, label, 0o600, stopDir);
  return absPath;
}

function tryLoadPlaywright(options = {}) {
  if (options && options.playwrightModule) {
    return { available: true, name: options.playwrightName || 'playwright', mod: options.playwrightModule };
  }
  for (const pkgName of ['playwright', 'playwright-core']) {
    try {
      const mod = require(pkgName);
      if (mod && mod.chromium && typeof mod.chromium.launch === 'function') {
        return { available: true, name: pkgName, mod };
      }
    } catch { /* not installed locally */ }
  }
  return { available: false, name: null, mod: null };
}

function formatSafeTargetLabel(target, isUrl, resolvedRoot, resolvedFile) {
  if (isUrl) {
    try {
      const u = new URL(String(target));
      const host = String(u.hostname || '').toLowerCase();
      const port = u.port || (u.protocol === 'https:' ? '443' : '80');
      const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
      const pathPart = u.pathname && u.pathname !== '/' ? u.pathname : '/';
      if (isLoopback) {
        return scrubString(`loopback:${port}${pathPart}`, 120);
      }
      return scrubString(`${host}${u.port ? `:${u.port}` : ''}${pathPart}`, 120);
    } catch {
      return 'url-target';
    }
  }
  if (resolvedFile && isContainedInside(resolvedRoot, resolvedFile)) {
    const rel = path.relative(resolvedRoot, resolvedFile).replace(/\\/g, '/');
    return scrubString(rel || path.basename(resolvedFile), 120);
  }
  return scrubString(path.basename(String(resolvedFile || target || 'index.html')), 120);
}

function summarizeLiveAuditResult(auditRes) {
  if (!isPlainObject(auditRes)) {
    return {
      overflowPx: 0,
      contrastFailures: [],
      strayVisibleOverlays: [],
      pass: true,
    };
  }
  const initOv = isPlainObject(auditRes.initialOverflow) ? auditRes.initialOverflow.overflowPx || 0 : 0;
  const tabOvMax = Array.isArray(auditRes.tabOverflows)
    ? auditRes.tabOverflows.reduce((m, item) => Math.max(m, Number(item && item.overflowPx) || 0), 0)
    : 0;
  return {
    overflowPx: Math.max(Number(initOv) || 0, tabOvMax),
    contrastFailures: Array.isArray(auditRes.contrastFailures) ? auditRes.contrastFailures : [],
    strayVisibleOverlays: Array.isArray(auditRes.strayVisibleOverlays) ? auditRes.strayVisibleOverlays : [],
    pass: auditRes.pass !== false,
  };
}

function isFatalSecurityError(err) {
  return Boolean(
    err &&
      (err.isSecurityError ||
        err.code === 'ESYMLINK' ||
        err.code === 'PATH_ESCAPE' ||
        err.code === 'INVALID_CELL_ID')
  );
}

async function runPlaywrightMatrix({
  pw,
  cells,
  runDir,
  runRelDir = '',
  artifactRoot = '',
  stopDir,
  env = process.env,
  launchArgs,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  cellAnalyzers = [],
} = {}) {
  const effectiveArgs = buildPlaywrightLaunchArgs(launchArgs || [], { headless: true });
  assertChromeKeychainArgs(effectiveArgs, 'playwright');
  const scrubbedEnv = scrubChildEnv(env);

  const browser = await pw.chromium.launch({
    headless: true,
    args: effectiveArgs,
    env: scrubbedEnv,
  });

  const cellResults = [];
  try {
    for (const cell of cells) {
      const cellErrors = [];
      const cellWarnings = [];
      const consoleErrors = [];
      let auditSummary = { overflowPx: 0, contrastFailures: [], strayVisibleOverlays: [], pass: true };
      let screenshotStatus = 'skipped';
      let domStatus = 'skipped';
      const analyzerResults = {};

      const contextOptions = {
        viewport: { width: cell.viewport.width, height: cell.viewport.height },
        deviceScaleFactor: cell.viewport.dpr || 1,
        isMobile: Boolean(cell.viewport.isMobile),
        hasTouch: Boolean(cell.viewport.hasTouch),
        colorScheme: cell.theme,
      };
      if (cell.viewport.userAgent) {
        contextOptions.userAgent = cell.viewport.userAgent;
      }

      let context = null;
      try {
        context = await browser.newContext(contextOptions);
        const page = await context.newPage();
        page.on('pageerror', (err) => {
          consoleErrors.push(scrubString((err && err.message) || String(err), 180));
        });
        page.on('console', (msg) => {
          try {
            if (msg && typeof msg.type === 'function' && msg.type() === 'error') {
              consoleErrors.push(scrubString(msg.text(), 180));
            }
          } catch {}
        });

        await page.goto(cell.targetUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
        await page.evaluate(buildStateHookScript(cell.state, cell.theme));
        const rawAudit = await page.evaluate(LIVE_GLASS_AUDIT_SCRIPT);
        auditSummary = summarizeLiveAuditResult(rawAudit);
        const html = await page.content();
        const pngBuf = await page.screenshot({ type: 'png', fullPage: false });

        const domAbs = path.join(runDir, 'dom', `${cell.id}.html`);
        const shotAbs = path.join(runDir, 'screenshots', `${cell.id}.png`);
        writeArtifactFile(domAbs, html, `dom snapshot (${cell.id})`, stopDir);
        domStatus = 'captured';
        writeArtifactFile(shotAbs, pngBuf, `screenshot (${cell.id})`, stopDir);
        screenshotStatus = 'captured';

        const uxWarnings = auditStaticHtmlUxAndA11y(html, cell.viewport.id);
        for (const w of uxWarnings) cellWarnings.push(w);
        for (const ce of consoleErrors) {
          cellErrors.push({ kind: 'runtime-console-error', line: 1, message: ce });
        }
        if (auditSummary.overflowPx > 0) {
          cellErrors.push({ kind: 'layout-overflow', line: 1, message: `Horizontal overflow ${auditSummary.overflowPx}px at ${cell.viewport.width}x${cell.viewport.height}` });
        }
        if (auditSummary.contrastFailures.length > 0) {
          cellErrors.push({ kind: 'wcag-contrast', line: 1, message: `${auditSummary.contrastFailures.length} contrast failure(s)` });
        }
        if (auditSummary.strayVisibleOverlays.length > 0) {
          cellErrors.push({ kind: 'stray-visible-overlay', line: 1, message: `${auditSummary.strayVisibleOverlays.length} stray visible overlay(s)` });
        }

        for (const analyzer of Array.isArray(cellAnalyzers) ? cellAnalyzers : []) {
          if (typeof analyzer === 'function') {
            try {
              const out = await analyzer({
                driver: 'playwright',
                page,
                cell,
                html,
                liveAudit: rawAudit,
                screenshotPath: shotAbs,
                domPath: domAbs,
                runDir,
                runRelDir,
                artifactRoot,
                stopDir,
                env,
              });
              if (isPlainObject(out) && out.name) {
                analyzerResults[out.name] = out;
              }
            } catch (err) {
              if (isFatalSecurityError(err)) throw err;
              cellErrors.push({
                kind: 'analyzer-error',
                line: 1,
                message: scrubString((err && err.message) || String(err), 180),
              });
            }
          }
        }
      } catch (err) {
        if (isFatalSecurityError(err)) throw err;
        cellErrors.push({
          kind: 'cell-execution-error',
          line: 1,
          message: scrubString((err && err.message) || String(err), 180),
        });
      } finally {
        if (context) {
          try { await context.close(); } catch {}
        }
      }

      const pass = cellErrors.length === 0 && auditSummary.pass;
      cellResults.push({
        id: cell.id,
        state: cell.state,
        viewport: cell.viewport.id,
        theme: cell.theme,
        pass,
        screenshotStatus,
        domStatus,
        screenshot: screenshotStatus === 'captured' ? cell.artifacts.screenshot : null,
        dom: domStatus === 'captured' ? cell.artifacts.dom : null,
        overflowPx: auditSummary.overflowPx,
        contrastFailures: auditSummary.contrastFailures.length,
        strayOverlays: auditSummary.strayVisibleOverlays.length,
        errors: cellErrors,
        warnings: cellWarnings,
        analyzers: analyzerResults,
      });
    }
  } finally {
    try { await browser.close(); } catch {}
  }

  return cellResults;
}

class CdpSession {
  constructor(wsUrl, timeoutMs = 8000) {
    this.wsUrl = wsUrl;
    this.timeoutMs = timeoutMs;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Map();
    this.ws = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      if (typeof globalThis.WebSocket !== 'function') {
        reject(makeError('CDP_WEBSOCKET_UNAVAILABLE', 'globalThis.WebSocket is unavailable in this Node runtime'));
        return;
      }
      const ws = new globalThis.WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(makeError('CDP_CONNECT_TIMEOUT', 'Timed out connecting to Chrome DevTools WebSocket'));
      }, this.timeoutMs);

      const cleanupConnect = () => clearTimeout(timer);
      ws.addEventListener('open', () => {
        cleanupConnect();
        resolve(this);
      }, { once: true });
      ws.addEventListener('error', () => {
        cleanupConnect();
        reject(makeError('CDP_CONNECT_ERROR', 'Failed to connect to Chrome DevTools WebSocket'));
      }, { once: true });
      ws.addEventListener('message', (evt) => {
        let msg;
        try {
          msg = JSON.parse(String(evt && evt.data ? evt.data : ''));
        } catch {
          return;
        }
        if (msg && msg.id !== undefined && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(makeError('CDP_COMMAND_ERROR', String(msg.error.message || 'CDP error')));
          } else {
            entry.resolve(msg.result || {});
          }
          return;
        }
        if (msg && msg.method && this.eventListeners.has(msg.method)) {
          const listeners = this.eventListeners.get(msg.method);
          this.eventListeners.delete(msg.method);
          for (const fn of listeners) {
            try { fn(msg.params || {}); } catch {}
          }
        }
      });
      ws.addEventListener('close', () => {
        for (const [, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          entry.reject(makeError('CDP_CLOSED', 'CDP WebSocket closed before command completed'));
        }
        this.pending.clear();
      });
    });
  }

  send(method, params = {}, timeoutMs = this.timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== 1) {
        reject(makeError('CDP_NOT_OPEN', `Cannot send ${method}: CDP WebSocket not open`));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(makeError('CDP_COMMAND_TIMEOUT', `CDP command ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  onceEvent(method, timeoutMs = this.timeoutMs) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const list = this.eventListeners.get(method) || [];
        this.eventListeners.set(method, list.filter((f) => f !== handler));
        resolve(null);
      }, timeoutMs);
      const handler = (params) => {
        clearTimeout(timer);
        resolve(params);
      };
      const list = this.eventListeners.get(method) || [];
      list.push(handler);
      this.eventListeners.set(method, list);
    });
  }

  close() {
    try {
      if (this.ws) this.ws.close();
    } catch {}
  }
}

function fetchLoopbackJson(port, urlPath, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('HTTP timeout'));
    });
  });
}

async function waitForCdpTarget(port, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await fetchLoopbackJson(port, '/json/list', 1000);
      if (Array.isArray(targets)) {
        const pageTarget = targets.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl);
        if (pageTarget) return pageTarget;
      }
    } catch { /* retry until ready */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw makeError('CDP_TARGET_TIMEOUT', `Timed out waiting for Chrome CDP target on loopback:${port}`);
}

async function runSingleShotDumpDomMatrix({
  chromeBin,
  cells,
  runDir,
  stopDir,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const scrubbedEnv = scrubChildEnv(env);
  const cellResults = [];

  for (const cell of cells) {
    const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'hipster-cdp-fallback-'));
    const cellErrors = [];
    let domStatus = 'skipped';
    let cellWarnings = [];
    try {
      const args = [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        ...REQUIRED_CHROME_KEYCHAIN_ARGS,
        `--user-data-dir=${tmpProfile}`,
        `--window-size=${cell.viewport.width},${cell.viewport.height}`,
        '--virtual-time-budget=1500',
        ...(cell.viewport.userAgent ? [`--user-agent=${cell.viewport.userAgent}`] : []),
        '--dump-dom',
        cell.targetUrl,
      ];
      assertChromeKeychainArgs(args, 'headless-chrome-dump-dom');
      const res = spawnSync(chromeBin, args, {
        encoding: 'utf8',
        shell: false,
        env: scrubbedEnv,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const dumpedDom = String(res.stdout || '').trim();
      const stderr = String(res.stderr || '');
      const consoleErrRe = /Uncaught (?:SyntaxError|ReferenceError|TypeError|Error):[^\n]+/g;
      let em;
      while ((em = consoleErrRe.exec(stderr)) !== null) {
        cellErrors.push({ kind: 'runtime-console-error', line: 1, message: scrubString(em[0].trim(), 180) });
      }
      if (dumpedDom) {
        const domAbs = path.join(runDir, 'dom', `${cell.id}.html`);
        writeArtifactFile(domAbs, dumpedDom, `dom snapshot (${cell.id})`, stopDir);
        domStatus = 'captured';
        cellWarnings = auditStaticHtmlUxAndA11y(dumpedDom, cell.viewport.id);
      } else if (res.status !== 0) {
        cellErrors.push({ kind: 'chrome-exit', line: 1, message: `Headless Chrome exited ${res.status}` });
      }
    } finally {
      try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch {}
    }

    cellResults.push({
      id: cell.id,
      state: cell.state,
      viewport: cell.viewport.id,
      theme: cell.theme,
      pass: cellErrors.length === 0,
      screenshotStatus: 'skipped-no-websocket',
      domStatus,
      screenshot: null,
      dom: domStatus === 'captured' ? cell.artifacts.dom : null,
      overflowPx: 0,
      contrastFailures: 0,
      strayOverlays: 0,
      errors: cellErrors,
      warnings: cellWarnings,
      analyzers: {},
    });
  }

  return cellResults;
}

async function runCdpMatrix({
  chromeBin,
  cells,
  runDir,
  runRelDir = '',
  artifactRoot = '',
  stopDir,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  cellAnalyzers = [],
} = {}) {
  if (typeof globalThis.WebSocket !== 'function') {
    return runSingleShotDumpDomMatrix({ chromeBin, cells, runDir, stopDir, env, timeoutMs });
  }

  const debugPort = await allocateLoopbackPort(env);
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'hipster-live-glass-'));
  const chromeArgs = buildCdpChromeArgs({
    debugPort,
    profileDir: tmpProfile,
    width: 1440,
    height: 900,
    initialUrl: 'about:blank',
  });
  assertChromeKeychainArgs(chromeArgs, 'headless-chrome-cdp');

  const child = spawn(chromeBin, chromeArgs, {
    shell: false,
    env: scrubChildEnv(env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderrBuf = '';
  if (child.stderr) {
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderrBuf.length < 16384) stderrBuf += chunk;
    });
  }

  let cdp = null;
  const cellResults = [];
  try {
    const target = await waitForCdpTarget(debugPort, Math.min(timeoutMs, 12000));
    cdp = new CdpSession(target.webSocketDebuggerUrl, Math.min(timeoutMs, 10000));
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    for (const cell of cells) {
      const cellErrors = [];
      const cellWarnings = [];
      let auditSummary = { overflowPx: 0, contrastFailures: [], strayVisibleOverlays: [], pass: true };
      let screenshotStatus = 'skipped';
      let domStatus = 'skipped';
      const analyzerResults = {};

      try {
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: cell.viewport.width,
          height: cell.viewport.height,
          deviceScaleFactor: cell.viewport.dpr || 1,
          mobile: Boolean(cell.viewport.isMobile),
        });
        await cdp.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-color-scheme', value: cell.theme }],
        });
        await cdp.send('Emulation.setUserAgentOverride', {
          userAgent: cell.viewport.userAgent || '',
        });

        const loaded = cdp.onceEvent('Page.loadEventFired', Math.min(timeoutMs, 8000));
        await cdp.send('Page.navigate', { url: cell.targetUrl });
        await loaded;
        await new Promise((r) => setTimeout(r, 60));

        await cdp.send('Runtime.evaluate', {
          expression: buildStateHookScript(cell.state, cell.theme),
          awaitPromise: true,
          returnByValue: true,
        });
        const auditEval = await cdp.send('Runtime.evaluate', {
          expression: LIVE_GLASS_AUDIT_SCRIPT,
          returnByValue: true,
        });
        const rawAudit = auditEval && auditEval.result ? auditEval.result.value : null;
        auditSummary = summarizeLiveAuditResult(rawAudit);

        const domEval = await cdp.send('Runtime.evaluate', {
          expression: 'document.documentElement ? document.documentElement.outerHTML : ""',
          returnByValue: true,
        });
        const html = String((domEval && domEval.result && domEval.result.value) || '');

        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
        const pngBuf = Buffer.from(String((shot && shot.data) || ''), 'base64');

        const domAbs = path.join(runDir, 'dom', `${cell.id}.html`);
        const shotAbs = path.join(runDir, 'screenshots', `${cell.id}.png`);
        writeArtifactFile(domAbs, html, `dom snapshot (${cell.id})`, stopDir);
        domStatus = 'captured';
        if (pngBuf.length > 0) {
          writeArtifactFile(shotAbs, pngBuf, `screenshot (${cell.id})`, stopDir);
          screenshotStatus = 'captured';
        }

        const uxWarnings = auditStaticHtmlUxAndA11y(html, cell.viewport.id);
        for (const w of uxWarnings) cellWarnings.push(w);
        if (auditSummary.overflowPx > 0) {
          cellErrors.push({ kind: 'layout-overflow', line: 1, message: `Horizontal overflow ${auditSummary.overflowPx}px at ${cell.viewport.width}x${cell.viewport.height}` });
        }
        if (auditSummary.contrastFailures.length > 0) {
          cellErrors.push({ kind: 'wcag-contrast', line: 1, message: `${auditSummary.contrastFailures.length} contrast failure(s)` });
        }
        if (auditSummary.strayVisibleOverlays.length > 0) {
          cellErrors.push({ kind: 'stray-visible-overlay', line: 1, message: `${auditSummary.strayVisibleOverlays.length} stray visible overlay(s)` });
        }

        for (const analyzer of Array.isArray(cellAnalyzers) ? cellAnalyzers : []) {
          if (typeof analyzer === 'function') {
            try {
              const out = await analyzer({
                driver: 'headless-chrome-cdp',
                cdp,
                cell,
                html,
                liveAudit: rawAudit,
                screenshotPath: shotAbs,
                domPath: domAbs,
                runDir,
                runRelDir,
                artifactRoot,
                stopDir,
                env,
              });
              if (isPlainObject(out) && out.name) {
                analyzerResults[out.name] = out;
              }
            } catch (err) {
              if (isFatalSecurityError(err)) throw err;
              cellErrors.push({
                kind: 'analyzer-error',
                line: 1,
                message: scrubString((err && err.message) || String(err), 180),
              });
            }
          }
        }
      } catch (err) {
        if (isFatalSecurityError(err)) throw err;
        cellErrors.push({
          kind: 'cell-execution-error',
          line: 1,
          message: scrubString((err && err.message) || String(err), 180),
        });
      }

      const pass = cellErrors.length === 0 && auditSummary.pass;
      cellResults.push({
        id: cell.id,
        state: cell.state,
        viewport: cell.viewport.id,
        theme: cell.theme,
        pass,
        screenshotStatus,
        domStatus,
        screenshot: screenshotStatus === 'captured' ? cell.artifacts.screenshot : null,
        dom: domStatus === 'captured' ? cell.artifacts.dom : null,
        overflowPx: auditSummary.overflowPx,
        contrastFailures: auditSummary.contrastFailures.length,
        strayOverlays: auditSummary.strayVisibleOverlays.length,
        errors: cellErrors,
        warnings: cellWarnings,
        analyzers: analyzerResults,
      });
    }
  } finally {
    if (cdp) cdp.close();
    try {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((r) => setTimeout(r, 150));
        if (child.exitCode === null) child.kill('SIGKILL');
      }
    } catch {}
    try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch {}
  }

  return cellResults;
}

async function runStaticMatrix({
  cells,
  htmlContent,
  isUrl,
  scriptRes,
  runDir,
  runRelDir = '',
  artifactRoot = '',
  stopDir,
  browserStatus,
  activeDriver = 'static-fallback',
  env = process.env,
  cellAnalyzers = [],
} = {}) {
  const cellResults = [];
  for (const cell of cells) {
    const cellErrors = [];
    const cellWarnings = [];
    let domStatus = 'skipped';
    let domAbs = null;
    const analyzerResults = {};

    if (!scriptRes.valid) {
      for (const err of scriptRes.errors) {
        cellErrors.push({ kind: 'inline-script-syntax', line: err.line || 1, message: scrubString(err.message, 180) });
      }
    }
    if (!isUrl) {
      const staticWarnings = auditStaticHtmlUxAndA11y(htmlContent, cell.viewport.id);
      for (const w of staticWarnings) cellWarnings.push(w);
      domAbs = path.join(runDir, 'dom', `${cell.id}.html`);
      writeArtifactFile(domAbs, htmlContent, `static dom snapshot (${cell.id})`, stopDir);
      domStatus = 'captured-static';
    }

    if (!isUrl && htmlContent) {
      for (const analyzer of Array.isArray(cellAnalyzers) ? cellAnalyzers : []) {
        if (typeof analyzer === 'function') {
          try {
            const out = await analyzer({
              driver: activeDriver,
              cell,
              html: htmlContent,
              screenshotPath: null,
              domPath: domAbs,
              runDir,
              runRelDir,
              artifactRoot,
              stopDir,
              env,
            });
            if (isPlainObject(out) && out.name) {
              analyzerResults[out.name] = out;
            }
          } catch (err) {
            if (isFatalSecurityError(err)) throw err;
            cellErrors.push({
              kind: 'analyzer-error',
              line: 1,
              message: scrubString((err && err.message) || String(err), 180),
            });
          }
        }
      }
    }

    cellResults.push({
      id: cell.id,
      state: cell.state,
      viewport: cell.viewport.id,
      theme: cell.theme,
      pass: cellErrors.length === 0,
      screenshotStatus: browserStatus,
      domStatus,
      screenshot: null,
      dom: domStatus !== 'skipped' ? cell.artifacts.dom : null,
      overflowPx: 0,
      contrastFailures: 0,
      strayOverlays: 0,
      errors: cellErrors,
      warnings: cellWarnings,
      analyzers: analyzerResults,
    });
  }
  return cellResults;
}

function buildCompactCellEntry(cell) {
  return {
    id: cell.id,
    state: cell.state,
    viewport: cell.viewport,
    theme: cell.theme,
    pass: Boolean(cell.pass),
    screenshot: cell.screenshot || null,
    dom: cell.dom || null,
    overflowPx: Number(cell.overflowPx) || 0,
    contrastFailures: Number(cell.contrastFailures) || 0,
    strayOverlays: Number(cell.strayOverlays) || 0,
    errorCount: Array.isArray(cell.errors) ? cell.errors.length : 0,
    warningCount: Array.isArray(cell.warnings) ? cell.warnings.length : 0,
  };
}

function collectTopFindings(cellResults, analyzersSummary = {}, maxFindings = 16) {
  const seen = new Set();
  const findings = [];
  for (const cell of cellResults) {
    for (const err of Array.isArray(cell.errors) ? cell.errors : []) {
      const kind = String(err.kind || 'error');
      const msg = scrubString(err.message || '', 140);
      const sig = `error:${kind}:${msg}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      findings.push({ severity: 'error', cell: cell.id, kind, line: Number(err.line) || 1, message: msg });
      if (findings.length >= maxFindings) return findings;
    }
  }
  for (const [azName, az] of Object.entries(isPlainObject(analyzersSummary) ? analyzersSummary : {})) {
    if (!isPlainObject(az) || az.pass !== false) continue;
    const nested = [
      ...(Array.isArray(az.topViolations) ? az.topViolations.map((v) => ({ kind: v.id || azName, cell: v.cell || 'run', message: v.message })) : []),
      ...(Array.isArray(az.topIssues) ? az.topIssues.map((i) => ({ kind: i.kind || azName, cell: i.cell || 'run', message: i.message })) : []),
      ...(Array.isArray(az.findings) ? az.findings.map((f) => ({ kind: f.kind || azName, cell: f.cell || 'run', message: f.message })) : []),
      ...(Array.isArray(az.undersizedTapTargets) ? az.undersizedTapTargets.map((t) => ({ kind: 'tap-target-size', cell: t.cell || 'run', message: `${t.element || 'target'} ${t.width}x${t.height}px < 44x44px` })) : []),
      ...(Array.isArray(az.diffs) ? az.diffs.filter((d) => d.status === 'diff-detected' || d.status === 'layout-mismatch').map((d) => ({ kind: d.status, cell: d.cell || 'run', message: `Visual diff ${d.diffPercent ?? '?'}%` })) : []),
    ];
    if (nested.length === 0) {
      nested.push({ kind: azName, cell: 'run', message: az.error || `${azName} analyzer failed` });
    }
    for (const item of nested) {
      const kind = String(item.kind || azName);
      const msg = scrubString(item.message || '', 140);
      const sig = `analyzer:${kind}:${msg}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      findings.push({ severity: 'error', cell: item.cell || 'run', kind, line: 1, message: msg });
      if (findings.length >= maxFindings) return findings;
    }
  }
  for (const cell of cellResults) {
    for (const warn of Array.isArray(cell.warnings) ? cell.warnings : []) {
      const kind = String(warn.kind || 'warning');
      const msg = scrubString(warn.message || '', 140);
      const sig = `warning:${kind}:${msg}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      findings.push({ severity: 'warning', cell: cell.id, kind, line: Number(warn.line) || 1, message: msg });
      if (findings.length >= maxFindings) return findings;
    }
  }
  return findings;
}

function fitProofWithinBudget(summary, maxBytes = MAX_STDOUT_BYTES - 1) {
  const safeSummary = scrubValue(summary);
  const pretty = JSON.stringify(safeSummary, null, 2);
  if (Buffer.byteLength(pretty, 'utf8') <= maxBytes) {
    return { json: pretty, bytes: Buffer.byteLength(pretty, 'utf8'), payload: safeSummary };
  }

  const compact = JSON.stringify(safeSummary);
  if (Buffer.byteLength(compact, 'utf8') <= maxBytes) {
    return { json: compact, bytes: Buffer.byteLength(compact, 'utf8'), payload: safeSummary };
  }

  const clone = {
    ...safeSummary,
    analyzers: isPlainObject(safeSummary.analyzers) ? { ...safeSummary.analyzers } : {},
    cells: Array.isArray(safeSummary.cells) ? [...safeSummary.cells] : [],
    topFindings: Array.isArray(safeSummary.topFindings) ? [...safeSummary.topFindings] : [],
    truncated: true,
  };

  const fittedTop = fitArrayFieldByBinarySearch(
    clone,
    (obj) => obj.topFindings,
    (obj, arr) => { obj.topFindings = arr; },
    maxBytes
  );
  if (fittedTop) return fittedTop;

  for (const key of Object.keys(clone.analyzers)) {
    const val = clone.analyzers[key];
    if (!isPlainObject(val)) continue;
    const trimmed = { ...val };
    for (const arrKey of ['topViolations', 'topIssues', 'findings', 'diffs', 'issues', 'undersizedTapTargets', 'tabDrawerOverflows', 'staticOverflowRisks']) {
      if (Array.isArray(trimmed[arrKey]) && trimmed[arrKey].length > 2) {
        trimmed[arrKey] = trimmed[arrKey].slice(0, 2);
      }
    }
    clone.analyzers[key] = trimmed;
    const candidate = JSON.stringify(clone);
    const len = Buffer.byteLength(candidate, 'utf8');
    if (len <= maxBytes) return { json: candidate, bytes: len, payload: clone };
  }

  const fittedCells = fitArrayFieldByBinarySearch(
    clone,
    (obj) => obj.cells,
    (obj, arr) => { obj.cells = arr; },
    maxBytes
  );
  if (fittedCells) return fittedCells;

  for (const key of Object.keys(clone.analyzers)) {
    const val = clone.analyzers[key];
    if (isPlainObject(val)) {
      clone.analyzers[key] = {
        status: val.status || 'ok',
        pass: val.pass !== false,
        count: Number(val.count ?? val.violations ?? val.total ?? val.issueCount ?? (val.counts && val.counts.total) ?? 0),
      };
    }
    const candidate = JSON.stringify(clone);
    const len = Buffer.byteLength(candidate, 'utf8');
    if (len <= maxBytes) return { json: candidate, bytes: len, payload: clone };
  }

  const compactMatrix = isPlainObject(safeSummary.matrix)
    ? {
        total: Number(safeSummary.matrix.total) || 0,
        passed: Number(safeSummary.matrix.passed) || 0,
        failed: Number(safeSummary.matrix.failed) || 0,
        captured: Number(safeSummary.matrix.captured) || 0,
      }
    : { total: 0 };

  const minimal = {
    schemaVersion: SCHEMA_VERSION,
    runId: String(safeSummary.runId || ''),
    ok: Boolean(safeSummary.ok),
    pass: Boolean(safeSummary.pass),
    driver: String(safeSummary.driver || 'unknown'),
    browserStatus: String(safeSummary.browserStatus || 'unknown'),
    artifactDir: String(safeSummary.artifactDir || ''),
    reportPath: String(safeSummary.reportPath || ''),
    matrix: compactMatrix,
    counts: isPlainObject(safeSummary.counts) ? safeSummary.counts : {},
    truncated: true,
  };
  const minimalJson = JSON.stringify(minimal);
  const minimalBytes = Buffer.byteLength(minimalJson, 'utf8');
  if (minimalBytes > maxBytes) {
    throw makeError('PROOF_BUDGET_EXCEEDED', `Unable to fit minimal live-glass proof within ${maxBytes} bytes`);
  }
  return { json: minimalJson, bytes: minimalBytes, payload: minimal };
}

function fitProofToonWithinBudget(summary, maxBytes = MAX_STDOUT_BYTES - 1) {
  const safe = scrubValue(summary);
  const toon = capToonPayload(safe, maxBytes);
  return {
    toon,
    bytes: Buffer.byteLength(toon, 'utf8'),
    payload: safe,
  };
}

async function runLiveGlassVerification(options = {}) {
  const {
    target = '',
    html = '',
    url = '',
    root = process.cwd(),
    artifactDir = DEFAULT_ARTIFACT_DIR,
    runId,
    states = DEFAULT_STATES,
    viewports = DEFAULT_VIEWPORTS,
    themes = DEFAULT_THEMES,
    stateDriver = 'auto',
    driver = 'auto',
    skipBrowser = false,
    allowExternalPort = false,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    env = process.env,
    playwrightModule = null,
    analyzers = true,
    analyzerOptions = {},
    skipLighthouse = false,
    skipSlopAudit = false,
    updateBaselines = true,
    keyboardAuditScope = 'representative',
    cellAnalyzers = [],
    runAnalyzers = [],
  } = options || {};

  const normalizedDriver = String(driver || 'auto').trim().toLowerCase();
  if (!VALID_DRIVERS.includes(normalizedDriver)) {
    throw makeError('INVALID_ARGS', `Invalid --driver "${scrubString(driver, 32)}". Expected: ${VALID_DRIVERS.join(', ')}`);
  }

  const resolvedRoot = path.resolve(root);
  const worktreePortBase = resolveWorktreePortBase(env);

  let effectiveTarget = String(url || html || target || '').trim();
  if (!effectiveTarget && worktreePortBase !== null) {
    effectiveTarget = `http://127.0.0.1:${worktreePortBase}/`;
  }
  if (!effectiveTarget) {
    throw makeError('INVALID_ARGS', 'Missing target: provide --html <file>, --url <url>, or a positional path/URL');
  }

  const isUrl = /^https?:\/\//i.test(effectiveTarget);
  if (isUrl && !allowExternalPort) {
    assertWorktreeTargetAllowed(effectiveTarget, env);
  }

  let resolvedFile = null;
  let htmlContent = '';
  let baseUrl = null;
  let scriptRes = { valid: true, scriptsChecked: 0, errors: [] };

  if (isUrl) {
    baseUrl = effectiveTarget;
  } else {
    resolvedFile = path.resolve(resolvedRoot, effectiveTarget);
    const stopReadDir = isContainedInside(resolvedRoot, resolvedFile) ? resolvedRoot : null;
    htmlContent = readRegularFileBounded(
      resolvedFile,
      MAX_HTML_INPUT_BYTES,
      path.basename(resolvedFile) || 'HTML file',
      stopReadDir
    );
    scriptRes = verifyHtmlInlineScripts(htmlContent, path.basename(resolvedFile));
    baseUrl = pathToFileURL(resolvedFile).href;
  }

  const runPaths = resolveArtifactRunDir({
    root: resolvedRoot,
    artifactDir,
    runId,
  });

  const plan = planVerificationMatrix({
    runId: runPaths.runId,
    artifactRelRoot: runPaths.artifactRelRoot,
    states,
    viewports,
    themes,
    stateDriver,
    baseUrl,
    env,
  });

  const pwInfo = tryLoadPlaywright({ playwrightModule });
  const chromeBin = findBrowserBinary(env);

  const azConfig = isPlainObject(analyzers) ? analyzers : {};
  const analyzersEnabled = analyzers !== false;
  const effectiveCellAnalyzers = [
    ...(analyzersEnabled
      ? createDefaultCellAnalyzers({
          accessibility: azConfig.accessibility !== false,
          layoutOverflowTap: azConfig.layoutOverflowTap !== false,
          keyboardFocusMotion: azConfig.keyboardFocusMotion !== false,
          keyboardAuditScope,
          analyzerOptions,
        })
      : []),
    ...(Array.isArray(cellAnalyzers) ? cellAnalyzers : []),
  ];
  const effectiveRunAnalyzers = [
    ...(analyzersEnabled
      ? createDefaultRunAnalyzers({
          lighthouse: azConfig.lighthouse !== false,
          pixelDiff: azConfig.pixelDiff !== false,
          skipLighthouse,
          updateBaselines,
          analyzerOptions,
        })
      : []),
    ...(analyzersEnabled && !skipSlopAudit && azConfig.slopDensity !== false
      ? [createSlopDensityRunAnalyzer({ analyzerOptions })]
      : []),
    ...(Array.isArray(runAnalyzers) ? runAnalyzers : []),
  ];

  let activeDriver = 'static-fallback';
  let browserStatus = 'skipped-no-tool';
  let cellResults = [];

  if (skipBrowser) {
    activeDriver = 'skip-browser';
    browserStatus = 'skipped-browser';
    cellResults = await runStaticMatrix({
      cells: plan.cells,
      htmlContent,
      isUrl,
      scriptRes,
      runDir: runPaths.runDir,
      runRelDir: runPaths.runRelDir,
      artifactRoot: runPaths.artifactRoot,
      stopDir: runPaths.stopDir,
      browserStatus,
      activeDriver,
      env,
      cellAnalyzers: effectiveCellAnalyzers,
    });
  } else if (!scriptRes.valid) {
    activeDriver = 'vm-script-gate';
    browserStatus = 'failed-inline-script';
    cellResults = await runStaticMatrix({
      cells: plan.cells,
      htmlContent,
      isUrl,
      scriptRes,
      runDir: runPaths.runDir,
      runRelDir: runPaths.runRelDir,
      artifactRoot: runPaths.artifactRoot,
      stopDir: runPaths.stopDir,
      browserStatus,
      activeDriver,
      env,
      cellAnalyzers: effectiveCellAnalyzers,
    });
  } else if (normalizedDriver !== 'cdp' && pwInfo.available) {
    activeDriver = pwInfo.name || 'playwright';
    browserStatus = 'captured';
    cellResults = await runPlaywrightMatrix({
      pw: pwInfo.mod,
      cells: plan.cells,
      runDir: runPaths.runDir,
      runRelDir: runPaths.runRelDir,
      artifactRoot: runPaths.artifactRoot,
      stopDir: runPaths.stopDir,
      env,
      timeoutMs,
      cellAnalyzers: effectiveCellAnalyzers,
    });
  } else if (chromeBin) {
    activeDriver = 'headless-chrome-cdp';
    browserStatus = 'captured';
    cellResults = await runCdpMatrix({
      chromeBin,
      cells: plan.cells,
      runDir: runPaths.runDir,
      runRelDir: runPaths.runRelDir,
      artifactRoot: runPaths.artifactRoot,
      stopDir: runPaths.stopDir,
      env,
      timeoutMs,
      cellAnalyzers: effectiveCellAnalyzers,
    });
  } else {
    activeDriver = 'static-fallback';
    browserStatus = 'skipped-no-tool';
    cellResults = await runStaticMatrix({
      cells: plan.cells,
      htmlContent,
      isUrl,
      scriptRes,
      runDir: runPaths.runDir,
      runRelDir: runPaths.runRelDir,
      artifactRoot: runPaths.artifactRoot,
      stopDir: runPaths.stopDir,
      browserStatus,
      activeDriver,
      env,
      cellAnalyzers: effectiveCellAnalyzers,
    });
  }

  const analyzersSummary = aggregateCellAnalyzers(cellResults);
  for (const hook of effectiveRunAnalyzers) {
    if (typeof hook === 'function') {
      const out = await hook({
        driver: activeDriver,
        browserStatus,
        plan,
        cellResults,
        htmlContent,
        isUrl,
        baseUrl,
        runPaths,
        env,
        timeoutMs,
      });
      if (isPlainObject(out) && out.name) {
        analyzersSummary[out.name] = out;
      }
    }
  }

  const analyzerFailed = Object.values(analyzersSummary).some((a) => isPlainObject(a) && a.pass === false);
  const passedCells = cellResults.filter((c) => c.pass).length;
  const failedCells = cellResults.length - passedCells;
  const capturedScreenshots = cellResults.filter((c) => c.screenshotStatus === 'captured').length;
  const skippedScreenshots = cellResults.length - capturedScreenshots;
  const errorCount = cellResults.reduce((sum, c) => sum + c.errors.length, 0);
  const warningCount = cellResults.reduce((sum, c) => sum + c.warnings.length, 0);
  const contrastFailures = cellResults.reduce((sum, c) => sum + c.contrastFailures, 0);
  const overflowCells = cellResults.filter((c) => c.overflowPx > 0).length;
  const strayOverlays = cellResults.reduce((sum, c) => sum + c.strayOverlays, 0);
  const overallPass = scriptRes.valid && failedCells === 0 && !analyzerFailed;

  const targetLabel = formatSafeTargetLabel(effectiveTarget, isUrl, resolvedRoot, resolvedFile);
  const fullReport = {
    schemaVersion: SCHEMA_VERSION,
    runId: runPaths.runId,
    generatedAt: new Date().toISOString(),
    ok: overallPass,
    pass: overallPass,
    driver: activeDriver,
    browserStatus,
    targetKind: isUrl ? 'url' : 'file',
    targetLabel,
    ...(worktreePortBase !== null ? { worktreePortBase } : {}),
    artifactDir: runPaths.runRelDir,
    reportPath: runPaths.reportRelPath,
    matrix: {
      total: plan.total,
      states: plan.states,
      viewports: plan.viewports.map((v) => v.id),
      themes: plan.themes,
      captured: capturedScreenshots,
      passed: passedCells,
      failed: failedCells,
      skippedScreenshots,
    },
    viewports: plan.viewports.map((v) => ({
      id: v.id,
      datasetId: v.datasetId,
      width: v.width,
      height: v.height,
      dpr: v.dpr,
      safeArea: v.safeArea,
    })),
    scripts: {
      checked: scriptRes.scriptsChecked,
      valid: scriptRes.valid,
      errorCount: scriptRes.errors.length,
      errors: scriptRes.errors,
    },
    counts: {
      errors: errorCount,
      warnings: warningCount,
      contrastFailures,
      overflowCells,
      strayOverlays,
    },
    analyzers: scrubValue(analyzersSummary),
    cells: scrubValue(cellResults),
  };

  writeArtifactFile(
    runPaths.reportAbsPath,
    JSON.stringify(fullReport, null, 2) + '\n',
    'live-glass report.json',
    runPaths.stopDir
  );

  const compactSummary = {
    schemaVersion: SCHEMA_VERSION,
    runId: runPaths.runId,
    ok: overallPass,
    pass: overallPass,
    driver: activeDriver,
    browserStatus,
    targetKind: fullReport.targetKind,
    targetLabel,
    ...(worktreePortBase !== null ? { worktreePortBase } : {}),
    artifactDir: runPaths.runRelDir,
    reportPath: runPaths.reportRelPath,
    matrix: fullReport.matrix,
    viewports: fullReport.viewports,
    scripts: {
      checked: scriptRes.scriptsChecked,
      valid: scriptRes.valid,
      errorCount: scriptRes.errors.length,
    },
    counts: fullReport.counts,
    analyzers: fullReport.analyzers,
    cells: cellResults.map(buildCompactCellEntry),
    topFindings: collectTopFindings(cellResults, analyzersSummary),
    truncated: false,
  };

  return {
    ...compactSummary,
    fullReport,
  };
}

function parseCsvArg(raw, label) {
  const items = String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) {
    throw makeError('INVALID_ARGS', `Option ${label} requires a non-empty comma-separated list`);
  }
  return items;
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    target: '',
    html: '',
    url: '',
    artifactDir: DEFAULT_ARTIFACT_DIR,
    runId: '',
    states: [...DEFAULT_STATES],
    viewports: [...DEFAULT_VIEWPORTS],
    themes: [...DEFAULT_THEMES],
    stateDriver: 'auto',
    driver: 'auto',
    root: process.cwd(),
    skipBrowser: false,
    analyzers: true,
    skipLighthouse: false,
    skipSlopAudit: false,
    updateBaselines: true,
    keyboardAuditScope: 'representative',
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
    } else if (a === '--skip-browser') {
      opts.skipBrowser = true;
    } else if (a === '--no-analyzers') {
      opts.analyzers = false;
    } else if (a === '--skip-lighthouse') {
      opts.skipLighthouse = true;
    } else if (a === '--skip-slop-audit') {
      opts.skipSlopAudit = true;
    } else if (a === '--no-create-baselines') {
      opts.updateBaselines = false;
    } else if (a === '--keyboard-scope') {
      const val = String(readVal('--keyboard-scope', i)).trim().toLowerCase();
      if (val !== 'representative' && val !== 'all') {
        throw makeError('INVALID_ARGS', 'Invalid --keyboard-scope: expected representative or all');
      }
      opts.keyboardAuditScope = val;
      i += 1;
    } else if (a.startsWith('--keyboard-scope=')) {
      const val = a.slice('--keyboard-scope='.length).trim().toLowerCase();
      if (val !== 'representative' && val !== 'all') {
        throw makeError('INVALID_ARGS', 'Invalid --keyboard-scope: expected representative or all');
      }
      opts.keyboardAuditScope = val;
    } else if (a === '--html' || a === '--file') {
      opts.html = readVal(a, i);
      i += 1;
    } else if (a.startsWith('--html=')) {
      opts.html = a.slice('--html='.length);
    } else if (a.startsWith('--file=')) {
      opts.html = a.slice('--file='.length);
    } else if (a === '--url') {
      opts.url = readVal('--url', i);
      i += 1;
    } else if (a.startsWith('--url=')) {
      opts.url = a.slice('--url='.length);
    } else if (a === '--out-dir' || a === '--artifact-dir') {
      opts.artifactDir = readVal(a, i);
      i += 1;
    } else if (a.startsWith('--out-dir=')) {
      opts.artifactDir = a.slice('--out-dir='.length);
    } else if (a.startsWith('--artifact-dir=')) {
      opts.artifactDir = a.slice('--artifact-dir='.length);
    } else if (a === '--run-id') {
      opts.runId = readVal('--run-id', i);
      i += 1;
    } else if (a.startsWith('--run-id=')) {
      opts.runId = a.slice('--run-id='.length);
    } else if (a === '--states') {
      opts.states = parseCsvArg(readVal('--states', i), '--states');
      i += 1;
    } else if (a.startsWith('--states=')) {
      opts.states = parseCsvArg(a.slice('--states='.length), '--states');
    } else if (a === '--viewports') {
      opts.viewports = parseCsvArg(readVal('--viewports', i), '--viewports');
      i += 1;
    } else if (a.startsWith('--viewports=')) {
      opts.viewports = parseCsvArg(a.slice('--viewports='.length), '--viewports');
    } else if (a === '--themes') {
      opts.themes = parseCsvArg(readVal('--themes', i), '--themes');
      i += 1;
    } else if (a.startsWith('--themes=')) {
      opts.themes = parseCsvArg(a.slice('--themes='.length), '--themes');
    } else if (a === '--state-driver') {
      opts.stateDriver = readVal('--state-driver', i);
      i += 1;
    } else if (a.startsWith('--state-driver=')) {
      opts.stateDriver = a.slice('--state-driver='.length);
    } else if (a === '--driver') {
      opts.driver = readVal('--driver', i);
      i += 1;
    } else if (a.startsWith('--driver=')) {
      opts.driver = a.slice('--driver='.length);
    } else if (a === '--root') {
      opts.root = readVal('--root', i);
      i += 1;
    } else if (a.startsWith('--root=')) {
      opts.root = a.slice('--root='.length);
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
    'Hipster Deterministic Local Live-Glass Verification Engine',
    '',
    'Usage: node engine/live-glass.js [target] [options]',
    '',
    'Options:',
    '  --html, --file <path>      Local HTML file to verify across the matrix',
    '  --url <url>                Loopback or URL target to verify (enforces CREW_PORT_BASE)',
    '  --out-dir <dir>            Artifact base directory (default: .local/live-glass)',
    '  --run-id <id>              Deterministic run folder under <out-dir>',
    '  --states <csv>             Comma-separated states (default: empty,loading,partial,populated,error)',
    '  --viewports <csv>          Comma-separated viewports (default: desktop,mobile)',
    '  --themes <csv>             Comma-separated color schemes (default: light,dark)',
    '  --state-driver <mode>      auto | query | hash | hook (default: auto)',
    '  --driver <mode>            auto | playwright | cdp (default: auto)',
    '  --root <dir>               Workspace root for path containment',
    '  --skip-browser             Run inline script + static audits without launching Chrome',
    '  --no-analyzers             Skip built-in Phase 2 analyzers',
    '  --skip-lighthouse          Skip Lighthouse even when a URL target is verified',
    '  --skip-slop-audit          Skip AI-slop, density, and truncation escape-hatch gate',
    '  --no-create-baselines      Do not auto-create missing baseline PNGs during pixel diff',
    '  --keyboard-scope <mode>    representative | all (default: representative)',
    '  --json                     Emit bounded JSON proof summary (<= 8192 UTF-8 bytes)',
    '  --format <json|toon>       Output format: json or toon (<= 8192 bytes)',
    '  --toon                     Shorthand for --format toon',
    '  -h, --help                 Show this help text',
  ].join('\n'));
}

function formatTextSummary(proof) {
  const azSummary = Object.entries(isPlainObject(proof.analyzers) ? proof.analyzers : {})
    .map(([k, v]) => `${k}=${v && v.pass === false ? 'fail' : (v && v.status) || 'ok'}`)
    .join(', ');
  const lines = [
    `Live-Glass Run ${proof.runId}: ${proof.pass ? 'PASS' : 'FAIL'} (driver=${proof.driver}, status=${proof.browserStatus})`,
    `Target: ${proof.targetLabel} | Matrix: ${proof.matrix.passed}/${proof.matrix.total} passed, ${proof.matrix.captured} captured`,
    `Scripts: ${proof.scripts.checked} checked (${proof.scripts.valid ? 'valid' : `${proof.scripts.errorCount} error(s)`}) | Warnings: ${proof.counts.warnings}`,
    ...(azSummary ? [`Analyzers: ${azSummary}`] : []),
    `Artifacts: ${proof.reportPath}`,
  ];
  for (const f of Array.isArray(proof.topFindings) ? proof.topFindings.slice(0, 6) : []) {
    lines.push(`- [${f.severity}:${f.kind}] ${f.cell}: ${f.message}`);
  }
  return fitLinesByBinarySearch(lines, MAX_STDOUT_BYTES, 2);
}

async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    console.error(`[hipster-live-glass] ${scrubString(err.message, 200)}`);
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
    result = await runLiveGlassVerification(opts);
  } catch (err) {
    const code = (err && err.code) ? err.code : 'LIVE_GLASS_ERROR';
    const isUsage = code === 'INVALID_ARGS' || code === 'INVALID_RUN_ID';
    const msg = scrubString((err && err.message) || String(err), 220);
    if (opts.outputFormat === 'json') {
      const errPayload = { schemaVersion: SCHEMA_VERSION, ok: false, pass: false, code, error: msg };
      const { json } = fitProofWithinBudget(errPayload, MAX_STDOUT_BYTES - 1);
      process.stdout.write(json + '\n');
    } else if (opts.outputFormat === 'toon') {
      const errPayload = { schemaVersion: SCHEMA_VERSION, ok: false, pass: false, code, error: msg };
      const { toon } = fitProofToonWithinBudget(errPayload, MAX_STDOUT_BYTES - 1);
      process.stdout.write(toon + '\n');
    } else {
      console.error(`[hipster-live-glass:${code}] ${msg}`);
    }
    process.exit(isUsage ? 2 : 1);
    return;
  }

  const { fullReport, ...stdoutProof } = result;
  void fullReport;

  if (opts.outputFormat === 'json') {
    const { json } = fitProofWithinBudget(stdoutProof, MAX_STDOUT_BYTES - 1);
    process.stdout.write(json + '\n');
  } else if (opts.outputFormat === 'toon') {
    const { toon } = fitProofToonWithinBudget(stdoutProof, MAX_STDOUT_BYTES - 1);
    process.stdout.write(toon + '\n');
  } else {
    console.log(formatTextSummary(stdoutProof));
  }
  process.exit(stdoutProof.pass ? 0 : 1);
}

if (require.main === module) {
  main();
}

module.exports = {
  SCHEMA_VERSION,
  DEFAULT_ARTIFACT_DIR,
  DEFAULT_STATES,
  DEFAULT_VIEWPORTS,
  DEFAULT_THEMES,
  VALID_STATE_DRIVERS,
  VALID_DRIVERS,
  MOBILE_USER_AGENT,
  REQUIRED_CHROME_KEYCHAIN_ARGS,
  DEFAULT_LIGHTHOUSE_CHROME_FLAGS,
  assertChromeKeychainArgs,
  assertChromeFlagsString,
  buildPlaywrightLaunchArgs,
  buildCdpChromeArgs,
  assertWorktreeTargetAllowed,
  allocateLoopbackPort,
  resolveViewportSpecs,
  buildStateTargetUrl,
  buildStateHookScript,
  planVerificationMatrix,
  sanitizeRunId,
  resolveArtifactRunDir,
  writeArtifactFile,
  tryLoadPlaywright,
  fitProofWithinBudget,
  fitProofToonWithinBudget,
  runLiveGlassVerification,
  runSlopDensityAudit,
  parseCliArgs,
  main,
};

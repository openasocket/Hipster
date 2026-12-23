#!/usr/bin/env node
'use strict';
// Deterministic Local Live-Glass Analyzers (`engine/glass-analyzers.js`).
// Provides 5 bounded analyzers for `engine/live-glass.js`:
//   1. Accessibility (`axe-core` in-page or `LIVE_GLASS_AUDIT_SCRIPT` + static fallback)
//   2. Performance & Best Practices (`lighthouse` via shell:false + mandatory keychain flags)
//   3. Layout-Overflow & Tap-Target Audit (`scrollWidth <= innerWidth`, `>= 44x44px` targets)
//   4. Pixel Diff (`odiff` / `pixelmatch` against `.local/live-glass/baselines/`)
//   5. Keyboard Navigation, Focus-Trap & Reduced-Motion Audit (`Tab`/`Shift+Tab`, `Escape`, `▸`/`▾`, `prefers-reduced-motion`)

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  HEADLESS_CHROME_KEYCHAIN_ARGS,
  LIVE_GLASS_AUDIT_SCRIPT,
  auditStaticHtmlUxAndA11y,
  checkWorktreeUrlPortIsolation,
} = require('../hooks/glass');
const {
  isPlainObject,
  makeSymlinkError,
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  writeAtomicNoFollow,
  safeCopyFile,
} = require('../lib/fs-safe');
const {
  extractTagBlocks,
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
  scrubChildEnv,
  findExecutable,
} = require('../scripts/install-tools');
const {
  capToonPayload,
  resolveCliOutputFormat,
} = require('./toon-format');

const REQUIRED_CHROME_KEYCHAIN_ARGS = HEADLESS_CHROME_KEYCHAIN_ARGS;
const DEFAULT_LIGHTHOUSE_CHROME_FLAGS = '--headless=new --use-mock-keychain --password-store=basic';
const DEFAULT_LIGHTHOUSE_CATEGORIES = Object.freeze(['performance', 'accessibility', 'best-practices', 'seo']);
const DEFAULT_MIN_TAP_TARGET_PX = 44;
const DEFAULT_MAX_TAB_STOPS = 40;
const DEFAULT_PIXEL_DIFF_THRESHOLD = 0.1;
const DEFAULT_MAX_DIFF_PERCENT = 0.1;
const MAX_PNG_BYTES = 32 * 1024 * 1024;
const MAX_LIGHTHOUSE_JSON_BYTES = 16 * 1024 * 1024;
const READ_CHUNK_BYTES = 65536;
const SAFE_CELL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const IMPACT_ORDER = Object.freeze({
  critical: 4,
  serious: 3,
  moderate: 2,
  minor: 1,
  unknown: 0,
});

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

function assertSafeCellId(cellId, context = 'cell') {
  const raw = typeof cellId === 'string' ? cellId : '';
  if (!raw || raw.includes('\0') || raw.includes('/') || raw.includes('\\') || raw.includes('..') || !SAFE_CELL_ID_RE.test(raw)) {
    throw makeError(
      'INVALID_CELL_ID',
      `Refusing ${context}: invalid cell id "${scrubString(raw, 48)}"`,
      { isSecurityError: true }
    );
  }
  return raw;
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

function assertChromeFlagsString(flagsStr, context = 'lighthouse') {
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
  return tokens;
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

function readRegularBufferBoundedNoFollow(filePath, maxBytes, label = 'file', stopDir = null) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw makeError('INVALID_ARGS', `Invalid ${label}: expected non-empty path`);
  }
  const resolved = path.resolve(filePath);
  assertNoAncestorSymlinks(resolved, label, stopDir);

  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink()) {
    throw makeSymlinkError(`Refused symlink ${label}: ${resolved}`);
  }
  if (!st.isFile()) {
    throw makeError('INVALID_FILE', `Expected regular file for ${label}: ${resolved}`);
  }
  if (st.size > maxBytes) {
    throw makeError('FILE_TOO_LARGE', `Refused oversized ${label} (${st.size} bytes > ${maxBytes} max)`);
  }

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(resolved, flags);
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      throw makeSymlinkError(`Refused symlink ${label}: ${resolved}`);
    }
    throw err;
  }

  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) {
      throw makeError('INVALID_FILE', `Expected regular file for ${label}: ${resolved}`);
    }
    if (fst.size > maxBytes) {
      throw makeError('FILE_TOO_LARGE', `Refused oversized ${label} (${fst.size} bytes > ${maxBytes} max)`);
    }

    const chunkSize = Math.min(READ_CHUNK_BYTES, Math.floor(maxBytes) + 1);
    const buf = Buffer.allocUnsafe(chunkSize);
    const chunks = [];
    let total = 0;

    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        throw makeError('FILE_TOO_LARGE', `Refused oversized ${label} (> ${maxBytes} max bytes)`);
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    fs.closeSync(fd);
  }
}

function tryLoadAxeCore(options = {}) {
  if (options && options.disableAxe) {
    return { available: false, source: null, version: null };
  }
  if (options && typeof options.axeSource === 'string' && options.axeSource.trim()) {
    return { available: true, source: options.axeSource, version: options.axeVersion || 'injected' };
  }
  if (options && isPlainObject(options.axeModule) && typeof options.axeModule.source === 'string') {
    return { available: true, source: options.axeModule.source, version: options.axeModule.version || 'injected' };
  }
  try {
    const mod = require('axe-core');
    if (mod && typeof mod.source === 'string' && mod.source.trim()) {
      return { available: true, source: mod.source, version: mod.version || null };
    }
  } catch { /* not installed locally */ }
  return { available: false, source: null, version: null };
}

function tryLoadPixelmatch(options = {}) {
  if (options && options.disablePixelmatch) {
    return { available: false, pixelmatch: null, PNG: null };
  }
  const pmMod = options && options.pixelmatchModule ? options.pixelmatchModule : null;
  const pngMod = options && options.pngjsModule ? options.pngjsModule : null;
  if (pmMod && pngMod) {
    const pmFn = typeof pmMod === 'function' ? pmMod : pmMod.default;
    const PNG = pngMod.PNG || pngMod;
    if (typeof pmFn === 'function' && PNG && PNG.sync && typeof PNG.sync.read === 'function') {
      return { available: true, pixelmatch: pmFn, PNG };
    }
  }
  try {
    const rawPm = require('pixelmatch');
    const pmFn = typeof rawPm === 'function' ? rawPm : rawPm && rawPm.default;
    const rawPng = require('pngjs');
    const PNG = rawPng && rawPng.PNG;
    if (typeof pmFn === 'function' && PNG && PNG.sync && typeof PNG.sync.read === 'function') {
      return { available: true, pixelmatch: pmFn, PNG };
    }
  } catch { /* not installed locally */ }
  return { available: false, pixelmatch: null, PNG: null };
}

function getAriaApgPatterns(env = process.env) {
  const list = getCollection('aria-apg', env);
  const byId = new Map();
  for (const item of Array.isArray(list) ? list : []) {
    if (item && item.id) byId.set(String(item.id), item);
  }
  return { list: Array.isArray(list) ? list : [], byId };
}

async function evalInBrowser({ page = null, cdp = null, expression }) {
  if (page && typeof page.evaluate === 'function') {
    return page.evaluate(expression);
  }
  if (cdp && typeof cdp.send === 'function') {
    const res = await cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res && res.exceptionDetails) {
      const desc =
        (res.exceptionDetails.exception && res.exceptionDetails.exception.description) ||
        res.exceptionDetails.text ||
        'Browser evaluation exception';
      throw makeError('CDP_EVAL_ERROR', scrubString(desc, 180));
    }
    return res && res.result ? res.result.value : undefined;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// 1. Accessibility Analyzer (axe-core or LIVE_GLASS_AUDIT_SCRIPT + static)
// ---------------------------------------------------------------------------

function classifyStaticIssueImpact(kind) {
  const k = String(kind || '').toLowerCase();
  if (
    k === 'a11y-img-alt' ||
    k === 'hid-button-label' ||
    k === 'hid-input-label' ||
    k === 'stray-visible-overlay' ||
    k === 'wcag-contrast'
  ) {
    return 'serious';
  }
  if (
    k === 'hid-reduced-motion' ||
    k === 'mobile-viewport-meta' ||
    k === 'hid-heading-hierarchy' ||
    k === 'html-missing-title' ||
    k === 'html-empty-img-src'
  ) {
    return 'moderate';
  }
  return 'minor';
}

function emptyImpactCounts() {
  return {
    critical: 0,
    serious: 0,
    moderate: 0,
    minor: 0,
    unknown: 0,
    total: 0,
    nodes: 0,
  };
}

function summarizeAxeViolations(violations, maxItems = 8) {
  const counts = emptyImpactCounts();
  const normalized = [];

  for (const v of Array.isArray(violations) ? violations : []) {
    if (!v || typeof v !== 'object') continue;
    const rawImpact = String(v.impact || 'unknown').toLowerCase();
    const impact = Object.prototype.hasOwnProperty.call(counts, rawImpact) ? rawImpact : 'unknown';
    const nodeCount = Array.isArray(v.nodes) && v.nodes.length > 0 ? v.nodes.length : 1;

    counts[impact] += 1;
    counts.total += 1;
    counts.nodes += nodeCount;

    const firstTarget =
      Array.isArray(v.nodes) &&
      v.nodes[0] &&
      Array.isArray(v.nodes[0].target) &&
      v.nodes[0].target[0]
        ? String(v.nodes[0].target[0])
        : '';

    normalized.push({
      id: scrubString(v.id || 'axe-rule', 64),
      impact,
      nodes: nodeCount,
      target: scrubString(firstTarget, 80),
      message: scrubString(v.help || v.description || v.id || 'Accessibility violation', 140),
    });
  }

  normalized.sort((a, b) => (IMPACT_ORDER[b.impact] || 0) - (IMPACT_ORDER[a.impact] || 0) || b.nodes - a.nodes);
  return {
    counts,
    topViolations: normalized.slice(0, Math.max(1, maxItems)),
  };
}

async function runAxeAccessibilityAudit(options = {}) {
  const {
    page = null,
    cdp = null,
    html = '',
    cell = null,
    viewport = null,
    liveAudit = null,
    runDir = null,
    runRelDir = null,
    stopDir = null,
    maxItems = 8,
  } = options || {};

  const viewportId = (cell && cell.viewport && cell.viewport.id) || (viewport && viewport.id) || (typeof viewport === 'string' ? viewport : 'desktop');
  const axe = tryLoadAxeCore(options);
  const hasBrowser = Boolean((page && typeof page.evaluate === 'function') || (cdp && typeof cdp.send === 'function'));

  if (hasBrowser && axe.available) {
    try {
      if (page && typeof page.addScriptTag === 'function' && !options.forceEvaluateAxe) {
        await page.addScriptTag({ content: axe.source });
      } else {
        await evalInBrowser({
          page,
          cdp,
          expression: `(function(){ if (!window.axe) { ${axe.source} } })()`,
        });
      }

      const rawResult = await evalInBrowser({
        page,
        cdp,
        expression: `(async () => {
          if (!window.axe || typeof window.axe.run !== 'function') {
            return { error: 'axe.run unavailable' };
          }
          const res = await window.axe.run(document, { resultTypes: ['violations'] });
          return {
            violations: Array.isArray(res && res.violations) ? res.violations.map((v) => ({
              id: v.id,
              impact: v.impact || 'unknown',
              help: v.help || v.description || '',
              nodes: Array.isArray(v.nodes) ? v.nodes.slice(0, 20).map((n) => ({ target: n.target || [] })) : [],
            })) : [],
          };
        })()`,
      });

      if (rawResult && !rawResult.error) {
        const violations = Array.isArray(rawResult.violations) ? rawResult.violations : [];
        const { counts, topViolations } = summarizeAxeViolations(violations, maxItems);
        let artifact = null;
        if (runDir && cell && cell.id) {
          const safeCellId = assertSafeCellId(cell.id, 'axe report');
          const relArtifact = runRelDir
            ? `${String(runRelDir).replace(/\\/g, '/').replace(/(?<!\/)\/+$/, '')}/analyzers/axe-${safeCellId}.json`
            : `analyzers/axe-${safeCellId}.json`;
          const absArtifact = assertContainedPath(
            runDir,
            path.join(runDir, 'analyzers', `axe-${safeCellId}.json`),
            `axe report (${safeCellId})`
          );
          writeAtomicNoFollow(
            absArtifact,
            JSON.stringify({ cell: safeCellId, engine: 'axe-core', version: axe.version, counts, violations: scrubValue(violations) }, null, 2) + '\n',
            `axe report (${safeCellId})`,
            0o600,
            stopDir
          );
          artifact = relArtifact;
        }

        return {
          name: 'accessibility',
          status: 'ok',
          engine: 'axe-core',
          ...(axe.version ? { version: scrubString(axe.version, 32) } : {}),
          pass: counts.total === 0,
          counts,
          topViolations,
          artifact,
        };
      }
    } catch (err) {
      if (err && (err.isSecurityError || err.code === 'ESYMLINK' || err.code === 'INVALID_CELL_ID' || err.code === 'PATH_ESCAPE')) {
        throw err;
      }
      // Fall back cleanly to LIVE_GLASS_AUDIT_SCRIPT + static UX/a11y audit.
    }
  }

  let effectiveLiveAudit = liveAudit;
  if (!effectiveLiveAudit && hasBrowser) {
    try {
      effectiveLiveAudit = await evalInBrowser({ page, cdp, expression: LIVE_GLASS_AUDIT_SCRIPT });
    } catch {
      effectiveLiveAudit = null;
    }
  }

  const counts = emptyImpactCounts();
  const items = [];
  const pushItem = (id, impact, target, message) => {
    counts[impact] += 1;
    counts.total += 1;
    counts.nodes += 1;
    items.push({
      id: scrubString(id, 64),
      impact,
      nodes: 1,
      target: scrubString(target, 80),
      message: scrubString(message, 140),
    });
  };

  if (isPlainObject(effectiveLiveAudit)) {
    for (const cf of Array.isArray(effectiveLiveAudit.contrastFailures) ? effectiveLiveAudit.contrastFailures : []) {
      pushItem(
        'wcag-contrast',
        'serious',
        cf && cf.element ? cf.element : '',
        `Contrast ${(cf && cf.ratio) || '?'} < ${(cf && cf.required) || 4.5}:1${cf && cf.text ? ` (${cf.text})` : ''}`
      );
    }
    for (const ov of Array.isArray(effectiveLiveAudit.strayVisibleOverlays) ? effectiveLiveAudit.strayVisibleOverlays : []) {
      pushItem(
        'stray-visible-overlay',
        'serious',
        ov && ov.element ? ov.element : '',
        `Unintended visible overlay (${(ov && ov.width) || 0}x${(ov && ov.height) || 0})`
      );
    }
  }

  if (typeof html === 'string' && html.trim()) {
    const staticIssues = auditStaticHtmlUxAndA11y(html, viewportId);
    for (const issue of Array.isArray(staticIssues) ? staticIssues : []) {
      const kind = (issue && issue.kind) || 'static-a11y';
      const impact = classifyStaticIssueImpact(kind);
      pushItem(kind, impact, issue && issue.line ? `line:${issue.line}` : '', (issue && issue.message) || kind);
    }
  }

  items.sort((a, b) => (IMPACT_ORDER[b.impact] || 0) - (IMPACT_ORDER[a.impact] || 0));
  return {
    name: 'accessibility',
    status: 'fallback',
    engine: 'live-glass-fallback',
    pass: counts.critical === 0 && counts.serious === 0,
    counts,
    topViolations: items.slice(0, Math.max(1, maxItems)),
    artifact: null,
  };
}

// ---------------------------------------------------------------------------
// 2. Lighthouse Performance & Best Practices Analyzer
// ---------------------------------------------------------------------------

function buildLighthouseArgs({
  targetUrl,
  outputPath,
  preset = 'desktop',
  chromeFlags = DEFAULT_LIGHTHOUSE_CHROME_FLAGS,
  categories = DEFAULT_LIGHTHOUSE_CATEGORIES,
  extraArgs = [],
} = {}) {
  if (!targetUrl || typeof targetUrl !== 'string') {
    throw makeError('INVALID_ARGS', 'buildLighthouseArgs requires a non-empty targetUrl');
  }
  if (!outputPath || typeof outputPath !== 'string') {
    throw makeError('INVALID_ARGS', 'buildLighthouseArgs requires a non-empty outputPath');
  }

  assertChromeFlagsString(chromeFlags, 'lighthouse');

  const safePreset = String(preset || 'desktop').toLowerCase() === 'mobile' ? 'mobile' : 'desktop';
  const catList = (Array.isArray(categories) && categories.length > 0 ? categories : DEFAULT_LIGHTHOUSE_CATEGORIES)
    .map((c) => String(c || '').trim().toLowerCase())
    .filter(Boolean);

  const args = [
    targetUrl,
    '--output=json',
    `--output-path=${outputPath}`,
    '--quiet',
    `--chrome-flags=${chromeFlags}`,
    safePreset === 'desktop' ? '--preset=desktop' : '--form-factor=mobile',
    ...catList.map((c) => `--only-categories=${c}`),
  ];

  for (const extra of Array.isArray(extraArgs) ? extraArgs : []) {
    const val = String(extra || '').trim();
    if (!val) continue;
    if (/^--chrome-flags(?:=|$)/i.test(val)) {
      throw makeError(
        'CHROME_KEYCHAIN_FLAG_MISSING',
        'Refusing lighthouse extraArgs override of --chrome-flags; pass chromeFlags option instead',
        { isSecurityError: true }
      );
    }
    args.push(val);
  }

  const chromeFlagArgs = args.filter((a) => /^--chrome-flags(?:=|$)/i.test(a));
  if (chromeFlagArgs.length === 0) {
    assertChromeFlagsString('', 'lighthouse');
  }
  for (const flagArg of chromeFlagArgs) {
    assertChromeFlagsString(flagArg.slice('--chrome-flags='.length), 'lighthouse');
  }

  return args;
}

function toLighthouseScore(categoryObj) {
  if (!isPlainObject(categoryObj) || typeof categoryObj.score !== 'number' || !Number.isFinite(categoryObj.score)) {
    return null;
  }
  return Math.round(categoryObj.score * 100);
}

function toMetricNumber(auditObj, decimals = 0) {
  if (!isPlainObject(auditObj) || typeof auditObj.numericValue !== 'number' || !Number.isFinite(auditObj.numericValue)) {
    return null;
  }
  const factor = 10 ** decimals;
  return Math.round(auditObj.numericValue * factor) / factor;
}

function extractLighthouseSummary(lhr) {
  const cats = isPlainObject(lhr && lhr.categories) ? lhr.categories : {};
  const audits = isPlainObject(lhr && lhr.audits) ? lhr.audits : {};
  return {
    scores: {
      performance: toLighthouseScore(cats.performance),
      accessibility: toLighthouseScore(cats.accessibility),
      bestPractices: toLighthouseScore(cats['best-practices']),
      seo: toLighthouseScore(cats.seo),
    },
    webVitals: {
      lcpMs: toMetricNumber(audits['largest-contentful-paint'], 0),
      cls: toMetricNumber(audits['cumulative-layout-shift'], 4),
      inpMs: toMetricNumber(audits['interaction-to-next-paint'] || audits['experimental-interaction-to-next-paint'], 0),
      tbtMs: toMetricNumber(audits['total-blocking-time'], 0),
      fcpMs: toMetricNumber(audits['first-contentful-paint'], 0),
    },
  };
}

function runLighthouseAudit(options = {}) {
  const {
    targetUrl = '',
    runDir = null,
    runRelDir = null,
    stopDir = null,
    preset = 'desktop',
    chromeFlags = DEFAULT_LIGHTHOUSE_CHROME_FLAGS,
    categories = DEFAULT_LIGHTHOUSE_CATEGORIES,
    extraArgs = [],
    skipBrowser = false,
    allowFileUrl = false,
    allowExternalPort = false,
    disableLighthouse = false,
    minScores = null,
    timeoutMs = 45000,
    env = process.env,
    includeDefaultDirs = true,
  } = options || {};

  // Always enforce mandatory Chrome keychain suppression flags first (fail closed).
  assertChromeFlagsString(chromeFlags, 'lighthouse');

  const safePreset = String(preset || 'desktop').toLowerCase() === 'mobile' ? 'mobile' : 'desktop';
  const isHttp = /^https?:\/\//i.test(String(targetUrl || ''));
  if (isHttp && !allowExternalPort) {
    assertWorktreeTargetAllowed(targetUrl, env);
  }

  if (skipBrowser) {
    return {
      name: 'lighthouse',
      status: 'skipped-browser',
      pass: true,
      preset: safePreset,
      scores: null,
      webVitals: null,
      artifact: null,
      chromeFlags,
    };
  }

  if (!targetUrl || (!isHttp && !allowFileUrl)) {
    return {
      name: 'lighthouse',
      status: 'skipped-non-http',
      pass: true,
      preset: safePreset,
      scores: null,
      webVitals: null,
      artifact: null,
      chromeFlags,
    };
  }

  const lhBin = disableLighthouse
    ? null
    : (options.lighthouseBin || findExecutable('lighthouse', env, { includeDefaultDirs }));

  if (!lhBin) {
    return {
      name: 'lighthouse',
      status: 'skipped-no-tool',
      pass: true,
      preset: safePreset,
      scores: null,
      webVitals: null,
      artifact: null,
      chromeFlags,
    };
  }

  if (!runDir || typeof runDir !== 'string') {
    throw makeError('INVALID_ARGS', 'runLighthouseAudit requires runDir when executing lighthouse');
  }

  const filename = `lighthouse-${safePreset}.json`;
  const outputPath = path.join(runDir, filename);
  const relArtifact = runRelDir
    ? `${String(runRelDir).replace(/\\/g, '/').replace(/(?<!\/)\/+$/, '')}/${filename}`
    : filename;

  assertNoAncestorSymlinks(outputPath, 'lighthouse output', stopDir);
  assertNotSymlinkIfExists(outputPath, 'lighthouse output');
  fs.mkdirSync(path.dirname(outputPath), { recursive: true, mode: 0o700 });
  assertNoAncestorSymlinks(outputPath, 'lighthouse output', stopDir);

  const args = buildLighthouseArgs({
    targetUrl,
    outputPath,
    preset: safePreset,
    chromeFlags,
    categories,
    extraArgs,
  });

  const spawnFn = typeof options.spawnSync === 'function' ? options.spawnSync : spawnSync;
  const res = spawnFn(lhBin, args, {
    encoding: 'utf8',
    shell: false,
    env: scrubChildEnv(env),
    timeout: timeoutMs,
    maxBuffer: MAX_LIGHTHOUSE_JSON_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (res && res.error) {
    return {
      name: 'lighthouse',
      status: 'error',
      pass: false,
      preset: safePreset,
      scores: null,
      webVitals: null,
      artifact: null,
      chromeFlags,
      error: scrubString(res.error.message || String(res.error), 160),
    };
  }

  let rawJson = '';
  const outStat = assertNotSymlinkIfExists(outputPath, 'lighthouse output');
  if (outStat && outStat.isFile()) {
    rawJson = readRegularFileBounded(outputPath, MAX_LIGHTHOUSE_JSON_BYTES, 'lighthouse report', stopDir);
  } else if (res && typeof res.stdout === 'string' && res.stdout.trim().startsWith('{')) {
    rawJson = res.stdout;
    writeAtomicNoFollow(outputPath, rawJson.endsWith('\n') ? rawJson : rawJson + '\n', 'lighthouse report', 0o600, stopDir);
  }

  if (!rawJson || (res && res.status !== 0 && !rawJson.trim().startsWith('{'))) {
    return {
      name: 'lighthouse',
      status: 'error',
      pass: false,
      preset: safePreset,
      scores: null,
      webVitals: null,
      artifact: null,
      chromeFlags,
      error: scrubString((res && res.stderr) || `lighthouse exited ${res ? res.status : 'unknown'}`, 160),
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    return {
      name: 'lighthouse',
      status: 'error',
      pass: false,
      preset: safePreset,
      scores: null,
      webVitals: null,
      artifact: relArtifact,
      chromeFlags,
      error: scrubString(`Invalid Lighthouse JSON: ${err.message}`, 160),
    };
  }

  const { scores, webVitals } = extractLighthouseSummary(parsed);
  const failedThresholds = [];
  if (isPlainObject(minScores)) {
    for (const [key, minVal] of Object.entries(minScores)) {
      const numericMin = Number(minVal);
      if (!Number.isFinite(numericMin)) continue;
      if (scores[key] !== null && scores[key] !== undefined && scores[key] < numericMin) {
        failedThresholds.push(`${key}:${scores[key]}<${numericMin}`);
      }
    }
  }

  const exitOk = !res || res.status === 0;
  return {
    name: 'lighthouse',
    status: exitOk ? 'ok' : 'error',
    pass: exitOk && failedThresholds.length === 0,
    preset: safePreset,
    scores,
    webVitals,
    ...(failedThresholds.length > 0 ? { failedThresholds } : {}),
    artifact: relArtifact,
    chromeFlags,
  };
}

// ---------------------------------------------------------------------------
// 3. Layout-Overflow & Tap-Target Analyzer
// ---------------------------------------------------------------------------

function buildLayoutAndTapTargetAuditScript(minTapTargetPx = DEFAULT_MIN_TAP_TARGET_PX) {
  const minPx = Number.isFinite(Number(minTapTargetPx)) && Number(minTapTargetPx) > 0
    ? Number(minTapTargetPx)
    : DEFAULT_MIN_TAP_TARGET_PX;

  return `(() => {
    const minPx = ${minPx};
    const labelOf = (el) => {
      if (!el || !el.tagName) return 'el';
      const cls = typeof el.className === 'string' && el.className.trim()
        ? '.' + el.className.trim().split(/\\s+/)[0]
        : '';
      return el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + cls;
    };
    const measureOverflow = () => {
      const sw = Math.max(
        Math.ceil((document.documentElement && document.documentElement.scrollWidth) || 0),
        Math.ceil((document.body && document.body.scrollWidth) || 0)
      );
      const cw = Math.ceil((document.documentElement && document.documentElement.clientWidth) || 0);
      const wiw = Math.ceil(window.innerWidth || 0);
      const iw = (cw > 0 && wiw > 0) ? Math.min(cw, wiw) : (cw || wiw);
      return { scrollWidth: sw, innerWidth: iw, overflowPx: Math.max(0, sw - iw) };
    };
    const ih = Math.ceil((document.documentElement && document.documentElement.clientHeight) || 0) || Math.ceil(window.innerHeight || 0);

    const initialOverflow = measureOverflow();
    let maxOverflowPx = initialOverflow.overflowPx;
    const tabDrawerOverflows = [];

    const triggers = Array.from(document.querySelectorAll(
      '[role="tab"], nav button, .tab, .tabs button, [data-drawer-trigger], [aria-controls]'
    )).slice(0, 12);

    for (const trig of triggers) {
      try {
        const beforeExpanded = trig.getAttribute('aria-expanded');
        trig.click();
        const m = measureOverflow();
        if (m.overflowPx > maxOverflowPx) maxOverflowPx = m.overflowPx;
        if (m.overflowPx > 0) {
          tabDrawerOverflows.push({
            trigger: (trig.innerText || trig.getAttribute('aria-label') || labelOf(trig)).trim().slice(0, 40),
            overflowPx: m.overflowPx,
          });
        }
        if (beforeExpanded !== null && trig.getAttribute('aria-expanded') !== beforeExpanded) {
          trig.click();
        }
      } catch {}
    }

    const tapSelector = 'button, input:not([type="hidden"]), select, summary, [role="button"], [role="tab"], [role="menuitem"], nav a, a[role="button"]';
    const candidates = Array.from(document.querySelectorAll(tapSelector)).slice(0, 120);
    let tapTargetsChecked = 0;
    const undersized = [];

    for (const el of candidates) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0) continue;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      tapTargetsChecked += 1;
      const w = Math.round(r.width);
      const h = Math.round(r.height);
      if (w < minPx || h < minPx) {
        undersized.push({
          element: labelOf(el),
          label: (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim().slice(0, 32),
          width: w,
          height: h,
        });
      }
    }

    undersized.sort((a, b) => Math.min(a.width, a.height) - Math.min(b.width, b.height));
    return {
      viewport: { width: initialOverflow.innerWidth, height: ih },
      initialOverflowPx: initialOverflow.overflowPx,
      maxOverflowPx,
      tabDrawerOverflows: tabDrawerOverflows.slice(0, 6),
      tapTargetsChecked,
      undersizedTapTargetCount: undersized.length,
      undersizedTapTargets: undersized.slice(0, 8),
      minTapTargetPx: minPx,
    };
  })()`;
}

const LAYOUT_AND_TAP_TARGET_AUDIT_SCRIPT = buildLayoutAndTapTargetAuditScript(DEFAULT_MIN_TAP_TARGET_PX);

function auditStaticLayoutAndTapTargets(html, viewport, minTapTargetPx = DEFAULT_MIN_TAP_TARGET_PX) {
  const content = String(html || '');
  const vpId = (viewport && viewport.id) || (typeof viewport === 'string' ? viewport : 'desktop');
  const vpWidth = Number(viewport && viewport.width) || (vpId === 'mobile' ? 390 : 1440);
  const vpHeight = Number(viewport && viewport.height) || (vpId === 'mobile' ? 844 : 900);

  const staticOverflowRisks = [];
  const cssBodies = extractTagBlocks(content, 'style').map((b) => b.body || '');
  const combinedCss = cssBodies.join('\n');

  // Check fixed pixel widths in CSS blocks & inline styles exceeding viewport width without max-width: 100%
  const fixedWidthRe = /\b(?:min-width|width)\s*:\s*(\d+(?:\.\d+)?)px\b/gi;
  let wm;
  while ((wm = fixedWidthRe.exec(content)) !== null) {
    const px = Number(wm[1]);
    if (px > vpWidth) {
      const ctx = content.slice(Math.max(0, wm.index - 80), Math.min(content.length, wm.index + 120));
      if (!/max-width\s*:\s*100%/i.test(ctx)) {
        staticOverflowRisks.push({
          element: 'css-width',
          widthPx: px,
          viewportWidth: vpWidth,
          message: `Fixed width ${px}px exceeds ${vpId} viewport (${vpWidth}px) without max-width: 100%`,
        });
      }
    }
  }

  const undersized = [];
  const interactiveInlineRe = /<(button|a|input|select)\b([^<>]*)>/gi;
  let im;
  while ((im = interactiveInlineRe.exec(content)) !== null) {
    const tag = im[1].toLowerCase();
    const attrs = im[2] || '';
    if (tag === 'input' && /\btype\s*=\s*["']hidden["']/i.test(attrs)) continue;
    const styleMatch = /\bstyle\s*=\s*["']([^"']*)["']/i.exec(attrs);
    if (!styleMatch) continue;
    const st = styleMatch[1];
    const wMatch = /(?:^|;)\s*width\s*:\s*(\d+(?:\.\d+)?)px/i.exec(st);
    const hMatch = /(?:^|;)\s*height\s*:\s*(\d+(?:\.\d+)?)px/i.exec(st);
    const w = wMatch ? Number(wMatch[1]) : minTapTargetPx;
    const h = hMatch ? Number(hMatch[1]) : minTapTargetPx;
    if (w < minTapTargetPx || h < minTapTargetPx) {
      undersized.push({
        element: tag,
        label: '',
        width: Math.round(w),
        height: Math.round(h),
      });
    }
  }

  // Also check CSS rules targeting button / .btn / [role="button"] with explicit < 44px width/height
  const cssBtnRuleRe = /((?:button|\.btn|\[role=["']button["']\])[^{};]{0,256})\{([^}]{0,2048})\}/gi;
  let bm;
  while ((bm = cssBtnRuleRe.exec(combinedCss)) !== null) {
    const sel = bm[1].trim().slice(0, 48);
    const body = bm[2] || '';
    const wMatch = /(?:^|;)\s*width\s*:\s*(\d+(?:\.\d+)?)px/i.exec(body);
    const hMatch = /(?:^|;)\s*height\s*:\s*(\d+(?:\.\d+)?)px/i.exec(body);
    const w = wMatch ? Number(wMatch[1]) : minTapTargetPx;
    const h = hMatch ? Number(hMatch[1]) : minTapTargetPx;
    if (w < minTapTargetPx || h < minTapTargetPx) {
      undersized.push({
        element: scrubString(sel, 48),
        label: '',
        width: Math.round(w),
        height: Math.round(h),
      });
    }
  }

  const interactiveCount = (content.match(/<(?:button|select|summary)\b|<input\b(?![^<>]*type\s*=\s*["']hidden["'])|role\s*=\s*["'](?:button|tab|menuitem)["']/gi) || []).length;
  const maxOverflowPx = staticOverflowRisks.reduce((mx, r) => Math.max(mx, Math.max(0, r.widthPx - vpWidth)), 0);

  return {
    viewport: { id: vpId, width: vpWidth, height: vpHeight },
    initialOverflowPx: maxOverflowPx,
    maxOverflowPx,
    tabDrawerOverflows: [],
    tapTargetsChecked: interactiveCount,
    undersizedTapTargetCount: undersized.length,
    undersizedTapTargets: undersized.slice(0, 8),
    staticOverflowRisks: staticOverflowRisks.slice(0, 6),
    minTapTargetPx,
  };
}

async function runLayoutAndTapTargetAudit(options = {}) {
  const {
    page = null,
    cdp = null,
    html = '',
    cell = null,
    viewport = null,
    minTapTargetPx = DEFAULT_MIN_TAP_TARGET_PX,
    maxIssues = 8,
  } = options || {};

  const vpObj = (cell && cell.viewport) || (isPlainObject(viewport) ? viewport : { id: typeof viewport === 'string' ? viewport : 'desktop' });
  const hasBrowser = Boolean((page && typeof page.evaluate === 'function') || (cdp && typeof cdp.send === 'function'));

  if (hasBrowser) {
    const expr = buildLayoutAndTapTargetAuditScript(minTapTargetPx);
    const measured = await evalInBrowser({ page, cdp, expression: expr });
    if (isPlainObject(measured)) {
      const maxOverflowPx = Number(measured.maxOverflowPx) || 0;
      const undersizedCount = Number(measured.undersizedTapTargetCount) || 0;
      const undersizedList = Array.isArray(measured.undersizedTapTargets)
        ? measured.undersizedTapTargets.slice(0, maxIssues).map((t) => ({
            element: scrubString(t.element || '', 64),
            label: scrubString(t.label || '', 32),
            width: Number(t.width) || 0,
            height: Number(t.height) || 0,
          }))
        : [];
      return {
        name: 'layout-overflow-tap',
        status: 'ok',
        pass: maxOverflowPx === 0 && undersizedCount === 0,
        viewport: {
          id: vpObj.id || 'desktop',
          width: Number(measured.viewport && measured.viewport.width) || Number(vpObj.width) || 1440,
          height: Number(measured.viewport && measured.viewport.height) || Number(vpObj.height) || 900,
        },
        initialOverflowPx: Number(measured.initialOverflowPx) || 0,
        maxOverflowPx,
        tabDrawerOverflows: Array.isArray(measured.tabDrawerOverflows) ? scrubValue(measured.tabDrawerOverflows.slice(0, 6)) : [],
        tapTargetsChecked: Number(measured.tapTargetsChecked) || 0,
        undersizedTapTargetCount: undersizedCount,
        undersizedTapTargets: undersizedList,
        minTapTargetPx: Number(measured.minTapTargetPx) || minTapTargetPx,
      };
    }
  }

  const staticRes = auditStaticLayoutAndTapTargets(html, vpObj, minTapTargetPx);
  return {
    name: 'layout-overflow-tap',
    status: 'fallback',
    pass: staticRes.staticOverflowRisks.length === 0 && staticRes.undersizedTapTargetCount === 0,
    viewport: staticRes.viewport,
    initialOverflowPx: staticRes.initialOverflowPx,
    maxOverflowPx: staticRes.maxOverflowPx,
    tabDrawerOverflows: staticRes.tabDrawerOverflows,
    tapTargetsChecked: staticRes.tapTargetsChecked,
    undersizedTapTargetCount: staticRes.undersizedTapTargetCount,
    undersizedTapTargets: staticRes.undersizedTapTargets.slice(0, maxIssues),
    staticOverflowRisks: staticRes.staticOverflowRisks,
    minTapTargetPx: staticRes.minTapTargetPx,
  };
}

// ---------------------------------------------------------------------------
// 4. Pixel Diff Analyzer (odiff / pixelmatch against baselines)
// ---------------------------------------------------------------------------

function parseOdiffOutput(stdout, stderr) {
  const text = `${String(stdout || '')}\n${String(stderr || '')}`;
  const pctMatch = /(?<!\d)(\d+(?:\.\d+)?)\s*%/.exec(text);
  const pxMatch = /(?:diff\s*pixels?|different\s*pixels?|pixels?\s*different)\s*[:=]?\s*(\d+)/i.exec(text)
    || /(?<!\d)(\d+)\s+pixels?\b/i.exec(text);
  return {
    diffPercent: pctMatch ? Number(pctMatch[1]) : null,
    diffPixels: pxMatch ? Number(pxMatch[1]) : null,
  };
}

function runPixelDiffAudit(options = {}) {
  const {
    cellResults = [],
    runPaths = null,
    runDir = runPaths ? runPaths.runDir : null,
    runRelDir = runPaths ? runPaths.runRelDir : null,
    artifactRoot = runPaths ? runPaths.artifactRoot : null,
    stopDir = runPaths ? runPaths.stopDir : null,
    baselinesDir = artifactRoot ? path.join(artifactRoot, 'baselines') : null,
    threshold = DEFAULT_PIXEL_DIFF_THRESHOLD,
    maxDiffPercent = DEFAULT_MAX_DIFF_PERCENT,
    updateBaselines = true,
    disableOdiff = false,
    timeoutMs = 15000,
    maxItems = 8,
    env = process.env,
    includeDefaultDirs = true,
  } = options || {};

  if (!runDir || !baselinesDir) {
    throw makeError('INVALID_ARGS', 'runPixelDiffAudit requires runPaths or both runDir and baselinesDir');
  }

  const resolvedBaselinesDir = path.resolve(baselinesDir);
  const diffsDir = path.join(runDir, 'diffs');

  // Symlink containment checks up front (fail closed with ESYMLINK).
  assertNoAncestorSymlinks(resolvedBaselinesDir, 'live-glass baselines dir', stopDir);
  const baseDirStat = assertNotSymlinkIfExists(resolvedBaselinesDir, 'live-glass baselines dir');
  if (baseDirStat && !baseDirStat.isDirectory()) {
    throw makeError('INVALID_ARTIFACT_DIR', 'live-glass baselines path exists and is not a directory');
  }

  assertNoAncestorSymlinks(diffsDir, 'live-glass diffs dir', stopDir);
  const diffsDirStat = assertNotSymlinkIfExists(diffsDir, 'live-glass diffs dir');
  if (diffsDirStat && !diffsDirStat.isDirectory()) {
    throw makeError('INVALID_ARTIFACT_DIR', 'live-glass diffs path exists and is not a directory');
  }

  const resolvedRunDir = path.resolve(runDir);
  const captured = [];
  for (const cell of Array.isArray(cellResults) ? cellResults : []) {
    if (!cell || cell.screenshotStatus !== 'captured') continue;
    const safeCellId = assertSafeCellId(cell.id, 'pixel-diff');
    const shotAbs = assertContainedPath(
      resolvedRunDir,
      cell.screenshotAbs || path.join(resolvedRunDir, 'screenshots', `${safeCellId}.png`),
      `screenshot (${safeCellId})`
    );
    assertNoAncestorSymlinks(shotAbs, `screenshot (${safeCellId})`, stopDir);
    const shotStat = assertNotSymlinkIfExists(shotAbs, `screenshot (${safeCellId})`);
    if (shotStat && shotStat.isFile()) {
      captured.push({ id: safeCellId, shotAbs });
    }
  }

  if (captured.length === 0) {
    return {
      name: 'pixel-diff',
      status: 'skipped-no-screenshots',
      tool: null,
      pass: true,
      compared: 0,
      created: 0,
      matched: 0,
      mismatched: 0,
      skipped: 0,
      diffs: [],
    };
  }

  const odiffBin = disableOdiff
    ? null
    : (options.odiffBin || findExecutable('odiff', env, { includeDefaultDirs }));
  const pmInfo = odiffBin ? { available: false, pixelmatch: null, PNG: null } : tryLoadPixelmatch(options);
  const activeTool = odiffBin ? 'odiff' : (pmInfo.available ? 'pixelmatch' : null);
  const spawnFn = typeof options.spawnSync === 'function' ? options.spawnSync : spawnSync;
  const cleanEnv = scrubChildEnv(env);

  let compared = 0;
  let created = 0;
  let matched = 0;
  let mismatched = 0;
  let skipped = 0;
  let skippedNoTool = 0;
  const diffs = [];

  for (const entry of captured) {
    const baselineAbs = assertContainedPath(
      resolvedBaselinesDir,
      path.join(resolvedBaselinesDir, `${entry.id}.png`),
      `baseline (${entry.id})`
    );
    const diffAbs = assertContainedPath(
      diffsDir,
      path.join(diffsDir, `${entry.id}.diff.png`),
      `diff (${entry.id})`
    );
    const diffRel = runRelDir
      ? `${String(runRelDir).replace(/\\/g, '/').replace(/(?<!\/)\/+$/, '')}/diffs/${entry.id}.diff.png`
      : `diffs/${entry.id}.diff.png`;

    assertNoAncestorSymlinks(entry.shotAbs, `screenshot (${entry.id})`, stopDir);
    assertNotSymlinkIfExists(entry.shotAbs, `screenshot (${entry.id})`);
    assertNoAncestorSymlinks(baselineAbs, `baseline (${entry.id})`, stopDir);
    const baselineStat = assertNotSymlinkIfExists(baselineAbs, `baseline (${entry.id})`);
    assertNoAncestorSymlinks(diffAbs, `diff (${entry.id})`, stopDir);
    assertNotSymlinkIfExists(diffAbs, `diff (${entry.id})`);

    if (!baselineStat) {
      if (updateBaselines !== false) {
        fs.mkdirSync(resolvedBaselinesDir, { recursive: true, mode: 0o700 });
        assertNoAncestorSymlinks(baselineAbs, `baseline (${entry.id})`, stopDir);
        safeCopyFile(entry.shotAbs, baselineAbs, MAX_PNG_BYTES, `baseline (${entry.id})`, 0o600, stopDir);
        created += 1;
        diffs.push({ cell: entry.id, status: 'baseline-created', diffPixels: 0, diffPercent: 0, diffImage: null });
      } else {
        skipped += 1;
      }
      continue;
    }

    if (odiffBin) {
      fs.mkdirSync(diffsDir, { recursive: true, mode: 0o700 });
      assertNoAncestorSymlinks(diffAbs, `diff (${entry.id})`, stopDir);
      const res = spawnFn(
        odiffBin,
        [baselineAbs, entry.shotAbs, diffAbs, '--threshold', String(threshold)],
        {
          encoding: 'utf8',
          shell: false,
          env: cleanEnv,
          timeout: timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );

      compared += 1;
      if (res && res.error) {
        mismatched += 1;
        diffs.push({
          cell: entry.id,
          status: 'error',
          diffPixels: null,
          diffPercent: null,
          diffImage: null,
          message: scrubString(res.error.message || String(res.error), 120),
        });
        continue;
      }

      const exitCode = res ? res.status : 1;
      if (exitCode === 0) {
        matched += 1;
        continue;
      }

      const hasDiffFile = Boolean(assertNotSymlinkIfExists(diffAbs, `diff (${entry.id})`));
      if (exitCode === 21) {
        mismatched += 1;
        diffs.push({
          cell: entry.id,
          status: 'layout-mismatch',
          diffPixels: null,
          diffPercent: 100,
          diffImage: hasDiffFile ? diffRel : null,
        });
        continue;
      }

      const parsed = parseOdiffOutput(res && res.stdout, res && res.stderr);
      const withinTolerance = parsed.diffPercent !== null && parsed.diffPercent <= maxDiffPercent;
      if (withinTolerance) {
        matched += 1;
      } else {
        mismatched += 1;
        diffs.push({
          cell: entry.id,
          status: 'diff-detected',
          diffPixels: parsed.diffPixels,
          diffPercent: parsed.diffPercent,
          diffImage: hasDiffFile ? diffRel : null,
        });
      }
      continue;
    }

    if (pmInfo.available) {
      compared += 1;
      const baseBuf = readRegularBufferBoundedNoFollow(baselineAbs, MAX_PNG_BYTES, `baseline (${entry.id})`, stopDir);
      const curBuf = readRegularBufferBoundedNoFollow(entry.shotAbs, MAX_PNG_BYTES, `screenshot (${entry.id})`, stopDir);
      const basePng = pmInfo.PNG.sync.read(baseBuf);
      const curPng = pmInfo.PNG.sync.read(curBuf);

      if (basePng.width !== curPng.width || basePng.height !== curPng.height) {
        mismatched += 1;
        diffs.push({
          cell: entry.id,
          status: 'layout-mismatch',
          diffPixels: null,
          diffPercent: 100,
          diffImage: null,
          message: `Dimension mismatch ${basePng.width}x${basePng.height} vs ${curPng.width}x${curPng.height}`,
        });
        continue;
      }

      const diffPng = new pmInfo.PNG({ width: basePng.width, height: basePng.height });
      const diffPixels = pmInfo.pixelmatch(
        basePng.data,
        curPng.data,
        diffPng.data,
        basePng.width,
        basePng.height,
        { threshold }
      );
      const totalPixels = basePng.width * basePng.height;
      const diffPercent = totalPixels > 0 ? +((diffPixels / totalPixels) * 100).toFixed(4) : 0;
      let diffImage = null;

      if (diffPixels > 0) {
        fs.mkdirSync(diffsDir, { recursive: true, mode: 0o700 });
        assertNoAncestorSymlinks(diffAbs, `diff (${entry.id})`, stopDir);
        writeAtomicNoFollow(diffAbs, pmInfo.PNG.sync.write(diffPng), `diff (${entry.id})`, 0o600, stopDir);
        diffImage = diffRel;
      }

      if (diffPercent > maxDiffPercent) {
        mismatched += 1;
        diffs.push({
          cell: entry.id,
          status: 'diff-detected',
          diffPixels,
          diffPercent,
          diffImage,
        });
      } else {
        matched += 1;
      }
      continue;
    }

    skipped += 1;
    skippedNoTool += 1;
  }

  let status = 'ok';
  if (mismatched > 0) {
    status = 'diff-detected';
  } else if (created > 0 && compared === 0 && skippedNoTool === 0) {
    status = 'baseline-created';
  } else if (skippedNoTool > 0 && compared === 0 && created === 0) {
    status = 'skipped-no-tool';
  }

  return {
    name: 'pixel-diff',
    status,
    tool: activeTool,
    pass: mismatched === 0,
    compared,
    created,
    matched,
    mismatched,
    skipped,
    diffs: diffs.slice(0, Math.max(1, maxItems)),
  };
}

// ---------------------------------------------------------------------------
// 5. Keyboard Navigation, Focus-Trap & Reduced-Motion Audit
// ---------------------------------------------------------------------------

function extractReducedMotionBlocks(cssText) {
  const src = String(cssText || '');
  const headRe = /@media\s*\([^()]{0,256}prefers-reduced-motion\s*:\s*reduce[^()]{0,256}\)\s*\{/gi;
  const blocks = [];
  let m;
  while ((m = headRe.exec(src)) !== null) {
    let idx = m.index + m[0].length;
    const bodyStart = idx;
    let depth = 1;
    let inString = null;
    let inComment = false;
    while (idx < src.length && depth > 0) {
      const ch = src[idx];
      const next = src[idx + 1];
      if (inComment) {
        if (ch === '*' && next === '/') {
          inComment = false;
          idx += 2;
          continue;
        }
        idx += 1;
        continue;
      }
      if (inString) {
        if (ch === '\\') {
          idx += 2;
          continue;
        }
        if (ch === inString) {
          inString = null;
        }
        idx += 1;
        continue;
      }
      if (ch === '/' && next === '*') {
        inComment = true;
        idx += 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inString = ch;
        idx += 1;
        continue;
      }
      if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          blocks.push(src.slice(bodyStart, idx));
          break;
        }
      }
      idx += 1;
    }
  }
  return blocks;
}

function hasBlurRefocusHandler(src) {
  const lower = String(src || '').toLowerCase();
  if (!lower.includes('.focus')) return false;
  for (const stmt of lower.split(/[;{}]/)) {
    const bIdx = stmt.search(/\b(?:blur|focusout)\b/);
    if (bIdx === -1) continue;
    const fIdx = stmt.indexOf('.focus', bIdx);
    if (fIdx !== -1 && /^\s*\(/.test(stmt.slice(fIdx + 6))) return true;
  }
  return false;
}

function auditStaticKeyboardFocusAndMotion(html, env = process.env, { maxStops = DEFAULT_MAX_TAB_STOPS, maxIssues = 10 } = {}) {
  const content = String(html || '');
  const { list: apgPatterns } = getAriaApgPatterns(env);
  const apgChecked = apgPatterns
    .map((p) => p && p.id)
    .filter((id) => ['apg-dialog-modal', 'apg-disclosure', 'apg-popover-tooltip', 'apg-menu-button', 'apg-tabs'].includes(id));

  const issues = [];
  const pushIssue = (kind, apgId, message) => {
    issues.push({
      kind,
      apgId: apgId || null,
      message: scrubString(message, 150),
    });
  };

  // Extract CSS from <style> blocks + inline style attributes
  const cssText = extractTagBlocks(content, 'style').map((b) => b.body || '').join('\n');

  const interactiveMatches = content.match(
    /<(?:button|select|textarea|summary)\b|<a\b[^<>]*\bhref\s*=|<input\b(?![^<>]*type\s*=\s*["']hidden["'])|\btabindex\s*=\s*["']?-?\d+/gi
  ) || [];
  const tabStopsEstimated = Math.min(maxStops, interactiveMatches.length);

  // 1. :focus-visible check
  let focusVisiblePass = true;
  if (interactiveMatches.length > 0) {
    const focusVisibleRuleRe = /:focus-visible\b[^{};]{0,256}\{([^}]{0,4096})\}/gi;
    const focusVisibleBodies = [];
    let m;
    while ((m = focusVisibleRuleRe.exec(cssText)) !== null) {
      focusVisibleBodies.push(m[1] || '');
    }
    const focusOutlineNone = /:focus(?!-visible)\b[^{};]{0,256}\{[^}]{0,2048}\boutline\s*:\s*(?:none|0)\b/i.test(cssText);

    if (focusVisibleBodies.length === 0) {
      focusVisiblePass = false;
      pushIssue(
        'missing-focus-visible',
        'wcag-2.4.11-focus-not-obscured',
        focusOutlineNone
          ? ':focus removes outline without defining a visible :focus-visible indicator'
          : 'Interactive controls lack an explicit :focus-visible outline or ring rule'
      );
    } else {
      const hasSuppressed = focusVisibleBodies.some(
        (b) => /\boutline\s*:\s*(?:none|0)\b/i.test(b) && !/\b(?:box-shadow|border)\s*:/i.test(b)
      );
      if (hasSuppressed) {
        focusVisiblePass = false;
        pushIssue(
          'focus-visible-suppressed',
          'wcag-2.4.11-focus-not-obscured',
          ':focus-visible suppresses outline without replacement box-shadow or border'
        );
      }
    }
  }

  // 2. Focus trap & Escape dismissal checks
  let focusTrapPass = true;
  let escapeDismissPass = true;
  const hasBlurRefocusTrap = /\bonblur\s*=\s*["'][^"']*\.focus\s*\(/i.test(content)
    || hasBlurRefocusHandler(content);
  if (hasBlurRefocusTrap) {
    focusTrapPass = false;
    pushIssue(
      'unescaped-focus-trap',
      'apg-dialog-modal',
      'Blur/focusout handler forces .focus() back, creating an inescapable keyboard focus trap'
    );
  }

  const interceptsTab = /key\s*===?\s*['"]Tab['"][\s\S]{0,160}preventDefault\s*\(/i.test(content);
  const handlesEscape = /['"]Escape['"]|keyCode\s*===?\s*27\b|\.close\s*\(/i.test(content);
  if (interceptsTab && !handlesEscape) {
    focusTrapPass = false;
    escapeDismissPass = false;
    pushIssue(
      'unescaped-focus-trap',
      'apg-dialog-modal',
      'Custom Tab key interception lacks Escape dismissal handler'
    );
  }

  const hasModalMarkup = /<dialog\b[^<>]*\bopen\b|\brole\s*=\s*["']dialog["']|\baria-modal\s*=\s*["']true["']/i.test(content);
  if (hasModalMarkup && !handlesEscape) {
    escapeDismissPass = false;
    pushIssue(
      'modal-missing-escape',
      'apg-dialog-modal',
      'Modal/dialog markup lacks Escape dismissal and focus restoration handling'
    );
  }

  // 3. Inline truncation expanders (▸/▾, aria-expanded)
  let expandersPass = true;
  let expandersChecked = 0;
  const idSet = new Set();
  const idRe = /\bid\s*=\s*["']([^"']+)["']/gi;
  let idm;
  while ((idm = idRe.exec(content)) !== null) idSet.add(idm[1]);

  for (const btnBlock of extractTagBlocks(content, 'button')) {
    const attrs = btnBlock.attrs || '';
    const inner = String(btnBlock.body || '');
    const isExpander = /[▸▾]/.test(inner) || /\bdata-expander\b/i.test(attrs) || /\baria-expanded\s*=/i.test(attrs);
    if (!isExpander) continue;
    expandersChecked += 1;
    if (/[▸▾]/.test(inner) && !/\baria-expanded\s*=/i.test(attrs)) {
      expandersPass = false;
      pushIssue(
        'expander-missing-aria-expanded',
        'apg-disclosure',
        'Inline ▸/▾ expander button is missing aria-expanded state attribute'
      );
    }
    const ctrlMatch = /\baria-controls\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (ctrlMatch && !idSet.has(ctrlMatch[1])) {
      expandersPass = false;
      pushIssue(
        'expander-broken-aria-controls',
        'apg-disclosure',
        `Expander aria-controls="${scrubString(ctrlMatch[1], 32)}" targets a missing DOM id`
      );
    }
  }

  // 4. prefers-reduced-motion: reduce check
  let reducedMotionPass = true;
  const hasAnimations = /(?:@keyframes\b|\banimation(?:-duration)?\s*:(?!\s*none\b)|\btransition(?:-duration)?\s*:(?!\s*none\b))/i.test(content);
  if (hasAnimations) {
    const rmBlocks = extractReducedMotionBlocks(cssText);
    if (rmBlocks.length === 0) {
      reducedMotionPass = false;
      pushIssue(
        'missing-reduced-motion',
        'hid-reduced-motion',
        'CSS defines animations/transitions without @media (prefers-reduced-motion: reduce) collapse rules'
      );
    } else {
      const combinedRm = rmBlocks.join('\n');
      const collapses = /\banimation(?:-duration)?\s*:\s*(?:none|0(?:s|ms)?|0\.0+1m?s)\b/i.test(combinedRm)
        || /\btransition(?:-duration)?\s*:\s*(?:none|0(?:s|ms)?|0\.0+1m?s)\b/i.test(combinedRm);
      if (!collapses) {
        reducedMotionPass = false;
        pushIssue(
          'reduced-motion-not-collapsed',
          'hid-reduced-motion',
          '@media (prefers-reduced-motion: reduce) block does not collapse animation or transition durations'
        );
      }
    }
  }

  return {
    name: 'keyboard-focus-motion',
    status: 'fallback',
    mode: 'static',
    pass: issues.length === 0,
    tabStopsChecked: tabStopsEstimated,
    maxTabStops: maxStops,
    focusVisible: { checked: interactiveMatches.length, pass: focusVisiblePass },
    focusTrap: { pass: focusTrapPass },
    escapeDismiss: { tested: hasModalMarkup, pass: escapeDismissPass },
    expanders: { checked: expandersChecked, pass: expandersPass },
    reducedMotion: { hasMotionCss: hasAnimations, pass: reducedMotionPass },
    apgPatternsChecked: apgChecked,
    issueCount: issues.length,
    issues: issues.slice(0, Math.max(1, maxIssues)),
  };
}

async function pressBrowserKey({ page = null, cdp = null, key, shift = false }) {
  if (page && page.keyboard && typeof page.keyboard.press === 'function') {
    const combo = shift && key === 'Tab' ? 'Shift+Tab' : key;
    await page.keyboard.press(combo);
    return;
  }
  if (cdp && typeof cdp.send === 'function') {
    const modifiers = shift ? 8 : 0;
    const keyMap = {
      Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
      Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
    };
    const spec = keyMap[key] || { key, code: key, keyCode: 0 };
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.keyCode,
      nativeVirtualKeyCode: spec.keyCode,
      modifiers,
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.keyCode,
      nativeVirtualKeyCode: spec.keyCode,
      modifiers,
    });
  }
}

async function setReducedMotionEmulation({ page = null, cdp = null, reducedMotion = 'reduce' }) {
  if (page && typeof page.emulateMedia === 'function') {
    await page.emulateMedia({ reducedMotion });
    return true;
  }
  if (cdp && typeof cdp.send === 'function') {
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: reducedMotion }],
    });
    return true;
  }
  return false;
}

const ACTIVE_FOCUS_INSPECT_SCRIPT = `(() => {
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) {
    return { isBody: true, sig: 'body', hasIndicator: false, inModal: false };
  }
  const cs = getComputedStyle(el);
  let matchesFocusVisible = false;
  try { matchesFocusVisible = el.matches(':focus-visible'); } catch {}
  const outlineW = parseFloat(cs.outlineWidth) || 0;
  const hasOutline = cs.outlineStyle !== 'none' && outlineW >= 1;
  const hasShadow = cs.boxShadow && cs.boxShadow !== 'none';
  const sig = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + ':' + (el.getAttribute('name') || el.getAttribute('aria-label') || (el.innerText || '').trim().slice(0, 24));
  const inModal = Boolean(el.closest('[role="dialog"], dialog[open], [aria-modal="true"]'));
  return {
    isBody: false,
    sig,
    matchesFocusVisible,
    hasIndicator: hasOutline || Boolean(hasShadow),
    inModal,
  };
})()`;

async function runKeyboardFocusAndMotionAudit(options = {}) {
  const {
    page = null,
    cdp = null,
    html = '',
    env = process.env,
    maxTabStops = DEFAULT_MAX_TAB_STOPS,
    maxIssues = 10,
  } = options || {};

  const maxStops = Math.min(Math.max(1, Number(maxTabStops) || DEFAULT_MAX_TAB_STOPS), DEFAULT_MAX_TAB_STOPS);
  const hasBrowser = Boolean((page && typeof page.evaluate === 'function') || (cdp && typeof cdp.send === 'function'));

  if (!hasBrowser) {
    return auditStaticKeyboardFocusAndMotion(html, env, { maxStops, maxIssues });
  }

  const { list: apgPatterns } = getAriaApgPatterns(env);
  const apgChecked = apgPatterns
    .map((p) => p && p.id)
    .filter((id) => ['apg-dialog-modal', 'apg-disclosure', 'apg-popover-tooltip', 'apg-menu-button', 'apg-tabs'].includes(id));

  const issues = [];
  const pushIssue = (kind, apgId, message) => {
    issues.push({
      kind,
      apgId: apgId || null,
      message: scrubString(message, 150),
    });
  };

  // 1. Discover focusable count & check Tab / Shift+Tab traversal
  const focusPrep = await evalInBrowser({
    page,
    cdp,
    expression: `(() => {
      const sel = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
      const els = Array.from(document.querySelectorAll(sel)).filter((el) => {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      if (document.body && typeof document.body.focus === 'function') {
        try { document.activeElement && document.activeElement !== document.body && document.activeElement.blur(); } catch {}
      }
      return { focusableCount: els.length };
    })()`,
  });

  const focusableCount = Number(focusPrep && focusPrep.focusableCount) || 0;
  const plannedStops = focusableCount > 0 ? Math.min(maxStops, Math.max(4, focusableCount + 2)) : 0;
  const visited = [];
  let tabStopsChecked = 0;
  let missingFocusVisibleCount = 0;
  let focusTrapDetected = false;

  for (let i = 0; i < plannedStops; i += 1) {
    await pressBrowserKey({ page, cdp, key: 'Tab', shift: false });
    const info = await evalInBrowser({ page, cdp, expression: ACTIVE_FOCUS_INSPECT_SCRIPT });
    tabStopsChecked += 1;
    if (!info || info.isBody) continue;
    visited.push(info.sig);

    if (info.matchesFocusVisible && !info.hasIndicator) {
      missingFocusVisibleCount += 1;
    }

    if (
      visited.length >= 3 &&
      focusableCount > 1 &&
      !info.inModal &&
      visited[visited.length - 1] === visited[visited.length - 2] &&
      visited[visited.length - 2] === visited[visited.length - 3]
    ) {
      focusTrapDetected = true;
      break;
    }
  }

  // Exercise Shift+Tab reverse traversal
  const shiftStops = Math.min(4, visited.length);
  for (let i = 0; i < shiftStops; i += 1) {
    await pressBrowserKey({ page, cdp, key: 'Tab', shift: true });
  }

  if (missingFocusVisibleCount > 0) {
    pushIssue(
      'missing-focus-visible',
      'wcag-2.4.11-focus-not-obscured',
      `${missingFocusVisibleCount} keyboard-focused control(s) lack a visible :focus-visible outline or box-shadow`
    );
  }
  if (focusTrapDetected) {
    pushIssue(
      'unescaped-focus-trap',
      'apg-dialog-modal',
      'Tab traversal became stuck on the same non-modal element'
    );
  }

  // 2. Escape modal/popover dismissal + focus restoration
  const modalProbe = await evalInBrowser({
    page,
    cdp,
    expression: `(() => {
      const trig = document.querySelector('[data-modal-trigger], [data-popover-trigger], [aria-haspopup="dialog"], [aria-haspopup="menu"]');
      const isVisible = (el) => {
        if (!el || el.hasAttribute('hidden')) return false;
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0 && r.width > 0 && r.height > 0;
      };
      if (trig && typeof trig.click === 'function') {
        trig.setAttribute('data-hipster-escape-trig', '1');
        trig.focus();
        trig.click();
      }
      const openOverlay = Array.from(document.querySelectorAll('[role="dialog"], dialog[open], [aria-modal="true"], [role="menu"], .modal, .popover'))
        .find((el) => isVisible(el));
      if (openOverlay) openOverlay.setAttribute('data-hipster-escape-target', '1');
      return { tested: Boolean(openOverlay), hadTrigger: Boolean(trig) };
    })()`,
  });

  let escapeTested = Boolean(modalProbe && modalProbe.tested);
  let escapePass = true;
  if (escapeTested) {
    await pressBrowserKey({ page, cdp, key: 'Escape', shift: false });
    const afterEscape = await evalInBrowser({
      page,
      cdp,
      expression: `(() => {
        const target = document.querySelector('[data-hipster-escape-target="1"]');
        const trig = document.querySelector('[data-hipster-escape-trig="1"]');
        const stillOpen = (() => {
          if (!target || target.hasAttribute('hidden')) return false;
          const cs = getComputedStyle(target);
          const r = target.getBoundingClientRect();
          return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0 && r.width > 0 && r.height > 0;
        })();
        const focusRestored = trig ? (document.activeElement === trig) : true;
        if (target) target.removeAttribute('data-hipster-escape-target');
        if (trig) trig.removeAttribute('data-hipster-escape-trig');
        return { stillOpen, focusRestored };
      })()`,
    });
    if (afterEscape && (afterEscape.stillOpen || !afterEscape.focusRestored)) {
      escapePass = false;
      pushIssue(
        afterEscape.stillOpen ? 'escape-not-dismissed' : 'escape-focus-not-restored',
        'apg-dialog-modal',
        afterEscape.stillOpen
          ? 'Open dialog/popover did not dismiss on Escape'
          : 'Escape dismissed overlay but did not restore focus to trigger'
      );
    }
  }

  // 3. Inline truncation expanders (▸/▾, aria-expanded)
  const expanderRes = await evalInBrowser({
    page,
    cdp,
    expression: `(() => {
      const candidates = Array.from(document.querySelectorAll('button[aria-expanded], [role="button"][aria-expanded], [data-expander]')).slice(0, 8);
      for (const btn of Array.from(document.querySelectorAll('button'))) {
        if (candidates.length >= 8) break;
        if (/[▸▾]/.test(btn.textContent || '') && !candidates.includes(btn)) candidates.push(btn);
      }
      let checked = 0;
      const failures = [];
      for (const btn of candidates) {
        const cs = getComputedStyle(btn);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        checked += 1;
        const beforeExp = btn.getAttribute('aria-expanded');
        const beforeTxt = btn.textContent || '';
        try { btn.click(); } catch {}
        const afterExp = btn.getAttribute('aria-expanded');
        const afterTxt = btn.textContent || '';
        const sw = Math.max(Math.ceil(document.documentElement.scrollWidth || 0), Math.ceil((document.body && document.body.scrollWidth) || 0));
        const iw = Math.ceil(window.innerWidth || 0);
        const overflow = Math.max(0, sw - iw);
        const toggled = (beforeExp !== null && afterExp !== beforeExp)
          || ((beforeTxt.includes('▸') && afterTxt.includes('▾')) || (beforeTxt.includes('▾') && afterTxt.includes('▸')));
        if (!toggled) failures.push('Expander did not toggle aria-expanded or ▸/▾ state');
        if (overflow > 0) failures.push('Expander caused horizontal overflow of ' + overflow + 'px');
        try { btn.click(); } catch {}
      }
      return { checked, failures: failures.slice(0, 4) };
    })()`,
  });

  const expandersChecked = Number(expanderRes && expanderRes.checked) || 0;
  const expanderFailures = Array.isArray(expanderRes && expanderRes.failures) ? expanderRes.failures : [];
  for (const msg of expanderFailures) {
    pushIssue('expander-toggle-failed', 'apg-disclosure', msg);
  }

  // 4. prefers-reduced-motion: reduce check
  let reducedMotionPass = true;
  let hasMotionCss = false;
  try {
    await setReducedMotionEmulation({ page, cdp, reducedMotion: 'reduce' });
    const rmRes = await evalInBrowser({
      page,
      cdp,
      expression: `(() => {
        const parseMaxMs = (str) => {
          return String(str || '').split(',').reduce((mx, tok) => {
            const t = tok.trim();
            if (!t) return mx;
            const ms = t.endsWith('ms') ? parseFloat(t) : (t.endsWith('s') ? parseFloat(t) * 1000 : 0);
            return Number.isFinite(ms) ? Math.max(mx, ms) : mx;
          }, 0);
        };
        let animated = 0;
        let uncollapsed = 0;
        for (const el of Array.from(document.querySelectorAll('body *')).slice(0, 200)) {
          const cs = getComputedStyle(el);
          const animMs = parseMaxMs(cs.animationDuration);
          const transMs = parseMaxMs(cs.transitionDuration);
          if ((cs.animationName && cs.animationName !== 'none') || animMs > 0 || (cs.transitionProperty && cs.transitionProperty !== 'none' && transMs > 0)) {
            animated += 1;
          }
          if ((cs.animationName && cs.animationName !== 'none' && animMs > 10) || (cs.transitionProperty && cs.transitionProperty !== 'none' && transMs > 50)) {
            uncollapsed += 1;
          }
        }
        return { animated, uncollapsed };
      })()`,
    });
    hasMotionCss = Boolean(rmRes && rmRes.animated > 0);
    if (rmRes && rmRes.uncollapsed > 0) {
      reducedMotionPass = false;
      pushIssue(
        'reduced-motion-uncollapsed',
        'hid-reduced-motion',
        `${rmRes.uncollapsed} element(s) retained active animations/transitions under prefers-reduced-motion: reduce`
      );
    }
  } finally {
    try { await setReducedMotionEmulation({ page, cdp, reducedMotion: 'no-preference' }); } catch {}
  }

  return {
    name: 'keyboard-focus-motion',
    status: 'ok',
    mode: page ? 'playwright' : 'cdp',
    pass: issues.length === 0,
    tabStopsChecked,
    maxTabStops: maxStops,
    focusVisible: { checked: visited.length, pass: missingFocusVisibleCount === 0 },
    focusTrap: { pass: !focusTrapDetected },
    escapeDismiss: { tested: escapeTested, pass: escapePass },
    expanders: { checked: expandersChecked, pass: expanderFailures.length === 0 },
    reducedMotion: { hasMotionCss, pass: reducedMotionPass },
    apgPatternsChecked: apgChecked,
    issueCount: issues.length,
    issues: issues.slice(0, Math.max(1, maxIssues)),
  };
}

// ---------------------------------------------------------------------------
// Aggregation & Factory Hooks for `engine/live-glass.js`
// ---------------------------------------------------------------------------

function aggregateCellAnalyzers(cellResults = []) {
  const a11yCells = [];
  const layoutCells = [];
  const kbdCells = [];

  for (const cell of Array.isArray(cellResults) ? cellResults : []) {
    const az = isPlainObject(cell && cell.analyzers) ? cell.analyzers : {};
    if (isPlainObject(az.accessibility)) a11yCells.push({ cellId: cell.id, data: az.accessibility });
    if (isPlainObject(az.layoutOverflowTap)) layoutCells.push({ cellId: cell.id, data: az.layoutOverflowTap });
    if (isPlainObject(az.keyboardFocusMotion)) kbdCells.push({ cellId: cell.id, data: az.keyboardFocusMotion });
  }

  const summary = {};

  if (a11yCells.length > 0) {
    const counts = emptyImpactCounts();
    const seen = new Set();
    const topViolations = [];
    let engine = 'live-glass-fallback';
    let status = 'fallback';
    for (const item of a11yCells) {
      if (item.data.engine === 'axe-core') engine = 'axe-core';
      if (item.data.status === 'ok') status = 'ok';
      const c = item.data.counts || {};
      counts.critical += Number(c.critical) || 0;
      counts.serious += Number(c.serious) || 0;
      counts.moderate += Number(c.moderate) || 0;
      counts.minor += Number(c.minor) || 0;
      counts.unknown += Number(c.unknown) || 0;
      counts.total += Number(c.total) || 0;
      counts.nodes += Number(c.nodes) || 0;
      for (const v of Array.isArray(item.data.topViolations) ? item.data.topViolations : []) {
        const sig = `${v.id}:${v.message}`;
        if (seen.has(sig)) continue;
        seen.add(sig);
        topViolations.push({ ...v, cell: item.cellId });
      }
    }
    topViolations.sort((a, b) => (IMPACT_ORDER[b.impact] || 0) - (IMPACT_ORDER[a.impact] || 0));
    summary.accessibility = {
      status,
      engine,
      pass: a11yCells.every((c) => c.data.pass !== false),
      cellsChecked: a11yCells.length,
      counts,
      topViolations: topViolations.slice(0, 6),
    };
  }

  if (layoutCells.length > 0) {
    let maxOverflowPx = 0;
    let undersizedTotal = 0;
    const seenTargets = new Set();
    const topUndersized = [];
    for (const item of layoutCells) {
      maxOverflowPx = Math.max(maxOverflowPx, Number(item.data.maxOverflowPx) || 0);
      undersizedTotal += Number(item.data.undersizedTapTargetCount) || 0;
      for (const t of Array.isArray(item.data.undersizedTapTargets) ? item.data.undersizedTapTargets : []) {
        const sig = `${t.element}:${t.width}x${t.height}`;
        if (seenTargets.has(sig)) continue;
        seenTargets.add(sig);
        topUndersized.push({ ...t, cell: item.cellId });
      }
    }
    summary.layoutOverflowTap = {
      status: layoutCells.some((c) => c.data.status === 'ok') ? 'ok' : 'fallback',
      pass: layoutCells.every((c) => c.data.pass !== false),
      cellsChecked: layoutCells.length,
      maxOverflowPx,
      undersizedTapTargetCount: undersizedTotal,
      undersizedTapTargets: topUndersized.slice(0, 6),
    };
  }

  if (kbdCells.length > 0) {
    const seenIssues = new Set();
    const topIssues = [];
    let totalStops = 0;
    for (const item of kbdCells) {
      totalStops += Number(item.data.tabStopsChecked) || 0;
      for (const issue of Array.isArray(item.data.issues) ? item.data.issues : []) {
        const sig = `${issue.kind}:${issue.message}`;
        if (seenIssues.has(sig)) continue;
        seenIssues.add(sig);
        topIssues.push({ ...issue, cell: item.cellId });
      }
    }
    summary.keyboardFocusMotion = {
      status: kbdCells.some((c) => c.data.status === 'ok') ? 'ok' : 'fallback',
      pass: kbdCells.every((c) => c.data.pass !== false),
      cellsChecked: kbdCells.length,
      tabStopsChecked: totalStops,
      issueCount: kbdCells.reduce((s, c) => s + (Number(c.data.issueCount) || 0), 0),
      topIssues: topIssues.slice(0, 6),
    };
  }

  return summary;
}

function createDefaultCellAnalyzers(options = {}) {
  const {
    accessibility = true,
    layoutOverflowTap = true,
    keyboardFocusMotion = true,
    keyboardAuditScope = 'representative',
    analyzerOptions = {},
  } = options || {};

  const seenKeyboardScopes = new Set();
  const hooks = [];

  if (accessibility) {
    hooks.push(async (ctx) => {
      const res = await runAxeAccessibilityAudit({
        ...analyzerOptions,
        page: ctx.page || null,
        cdp: ctx.cdp || null,
        html: ctx.html || '',
        cell: ctx.cell,
        liveAudit: ctx.liveAudit || null,
        runDir: ctx.runDir,
        runRelDir: ctx.runRelDir,
        stopDir: ctx.stopDir,
        env: ctx.env,
      });
      return { ...res, name: 'accessibility' };
    });
  }

  if (layoutOverflowTap) {
    hooks.push(async (ctx) => {
      const res = await runLayoutAndTapTargetAudit({
        ...analyzerOptions,
        page: ctx.page || null,
        cdp: ctx.cdp || null,
        html: ctx.html || '',
        cell: ctx.cell,
      });
      return { ...res, name: 'layoutOverflowTap' };
    });
  }

  if (keyboardFocusMotion) {
    hooks.push(async (ctx) => {
      let scopeKey = null;
      if (keyboardAuditScope !== 'all' && ctx && ctx.cell) {
        const vpId = (ctx.cell.viewport && ctx.cell.viewport.id) || 'desktop';
        const isLive = Boolean(ctx.page || ctx.cdp);
        scopeKey = isLive ? `${vpId}:${ctx.cell.theme || 'light'}` : vpId;
        if (seenKeyboardScopes.has(scopeKey)) {
          return null;
        }
      }
      const res = await runKeyboardFocusAndMotionAudit({
        ...analyzerOptions,
        page: ctx.page || null,
        cdp: ctx.cdp || null,
        html: ctx.html || '',
        env: ctx.env,
      });
      if (scopeKey) {
        seenKeyboardScopes.add(scopeKey);
      }
      return { ...res, name: 'keyboardFocusMotion' };
    });
  }

  return hooks;
}

function createDefaultRunAnalyzers(options = {}) {
  const {
    lighthouse = true,
    pixelDiff = true,
    skipLighthouse = false,
    updateBaselines = true,
    analyzerOptions = {},
  } = options || {};

  const hooks = [];

  if (lighthouse) {
    hooks.push(async (ctx) => {
      const firstVp = (ctx.plan && Array.isArray(ctx.plan.viewports) && ctx.plan.viewports[0] && ctx.plan.viewports[0].id) || 'desktop';
      const res = runLighthouseAudit({
        ...analyzerOptions,
        targetUrl: ctx.isUrl ? ctx.baseUrl : '',
        runDir: ctx.runPaths.runDir,
        runRelDir: ctx.runPaths.runRelDir,
        stopDir: ctx.runPaths.stopDir,
        preset: firstVp === 'mobile' ? 'mobile' : 'desktop',
        skipBrowser: Boolean(skipLighthouse || ctx.driver === 'skip-browser'),
        timeoutMs: Math.max(Number(ctx.timeoutMs) || 15000, 30000),
        env: ctx.env,
      });
      return { ...res, name: 'lighthouse' };
    });
  }

  if (pixelDiff) {
    hooks.push(async (ctx) => {
      const res = runPixelDiffAudit({
        ...analyzerOptions,
        cellResults: ctx.cellResults,
        runPaths: ctx.runPaths,
        updateBaselines,
        timeoutMs: ctx.timeoutMs,
        env: ctx.env,
      });
      return { ...res, name: 'pixelDiff' };
    });
  }

  return hooks;
}

const VALID_STATIC_ANALYZERS = Object.freeze(['accessibility', 'layout', 'keyboard']);
const MAX_HTML_INPUT_BYTES = 4 * 1024 * 1024;

function fitAnalyzerResultWithinBudget(payload, maxBytes = MAX_STDOUT_BYTES - 1) {
  const safe = scrubValue(payload);
  const pretty = JSON.stringify(safe, null, 2);
  if (Buffer.byteLength(pretty, 'utf8') <= maxBytes) {
    return { json: pretty, bytes: Buffer.byteLength(pretty, 'utf8'), payload: safe };
  }

  const compact = JSON.stringify(safe);
  if (Buffer.byteLength(compact, 'utf8') <= maxBytes) {
    return { json: compact, bytes: Buffer.byteLength(compact, 'utf8'), payload: safe };
  }

  const clone = isPlainObject(safe)
    ? { ...safe, findings: Array.isArray(safe.findings) ? [...safe.findings] : [], truncated: true }
    : { ok: false, truncated: true, findings: [] };

  const fitted = fitArrayFieldByBinarySearch(
    clone,
    (obj) => obj.findings,
    (obj, arr) => {
      obj.findings = arr;
      obj.truncated = true;
    },
    maxBytes
  );
  if (fitted) return fitted;

  const minimal = {
    schemaVersion: 1,
    capability: 'glass-analyzers',
    ok: Boolean(safe && safe.ok),
    pass: Boolean(safe && safe.pass),
    ...(safe && safe.code ? { code: String(safe.code) } : {}),
    ...(safe && safe.target ? { target: scrubString(safe.target, 80) } : {}),
    ...(safe && safe.viewport ? { viewport: String(safe.viewport) } : {}),
    ...(safe && isPlainObject(safe.counts) ? { counts: safe.counts } : {}),
    findings: [],
    truncated: true,
  };
  let minJson = JSON.stringify(minimal);
  if (Buffer.byteLength(minJson, 'utf8') > maxBytes) {
    minJson = JSON.stringify({
      schemaVersion: 1,
      capability: 'glass-analyzers',
      ok: Boolean(safe && safe.ok),
      pass: Boolean(safe && safe.pass),
      truncated: true,
    });
  }
  return {
    json: minJson,
    bytes: Buffer.byteLength(minJson, 'utf8'),
    payload: JSON.parse(minJson),
  };
}

function fitAnalyzerResultToonWithinBudget(payload, maxBytes = MAX_STDOUT_BYTES - 1) {
  const safe = scrubValue(payload);
  const toon = capToonPayload(safe, maxBytes);
  return {
    toon,
    bytes: Buffer.byteLength(toon, 'utf8'),
    payload: safe,
  };
}

async function runStaticGlassAnalyzersFile(filePath, options = {}) {
  const {
    root = process.cwd(),
    viewport = 'desktop',
    analyzers = VALID_STATIC_ANALYZERS,
    maxItems = 64,
    minTapTargetPx = DEFAULT_MIN_TAP_TARGET_PX,
    env = process.env,
  } = options || {};

  const vpId = String(viewport || 'desktop').trim().toLowerCase();
  if (vpId !== 'desktop' && vpId !== 'mobile') {
    throw makeError('INVALID_ARGS', `Invalid --viewport "${scrubString(viewport, 32)}": expected desktop or mobile`);
  }
  const vpObj = vpId === 'mobile'
    ? { id: 'mobile', width: 390, height: 844 }
    : { id: 'desktop', width: 1440, height: 900 };

  const selectedList = Array.isArray(analyzers)
    ? analyzers.map((a) => String(a || '').trim().toLowerCase()).filter(Boolean)
    : VALID_STATIC_ANALYZERS;
  if (selectedList.length === 0) {
    throw makeError('INVALID_ARGS', '--analyzers requires at least one analyzer');
  }
  for (const name of selectedList) {
    if (!VALID_STATIC_ANALYZERS.includes(name)) {
      throw makeError('INVALID_ARGS', `Unknown analyzer "${scrubString(name, 32)}": expected ${VALID_STATIC_ANALYZERS.join(', ')}`);
    }
  }
  const selected = new Set(selectedList);

  const rootDir = path.resolve(root);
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

  const safeMaxItems = Number.isInteger(Number(maxItems)) && Number(maxItems) >= 1 ? Number(maxItems) : 64;
  const analyzersOut = {};
  const findings = [];

  let a11yRes = null;
  if (selected.has('accessibility')) {
    a11yRes = await runAxeAccessibilityAudit({
      html,
      viewport: vpObj,
      maxItems: safeMaxItems,
      env,
    });
    analyzersOut.accessibility = {
      status: a11yRes.status,
      engine: a11yRes.engine,
      pass: a11yRes.pass,
      total: a11yRes.counts.total,
    };
    for (const v of a11yRes.topViolations) {
      findings.push({
        analyzer: 'accessibility',
        severity: String(v.impact || 'moderate'),
        kind: String(v.id || 'a11y'),
        target: String(v.target || vpObj.id),
        message: String(v.message || ''),
      });
    }
  }

  let layoutRes = null;
  if (selected.has('layout')) {
    layoutRes = await runLayoutAndTapTargetAudit({
      html,
      viewport: vpObj,
      minTapTargetPx,
      maxIssues: safeMaxItems,
    });
    analyzersOut.layout = {
      status: layoutRes.status,
      pass: layoutRes.pass,
      maxOverflowPx: layoutRes.maxOverflowPx,
      undersizedTapTargetCount: layoutRes.undersizedTapTargetCount,
    };
    for (const r of Array.isArray(layoutRes.staticOverflowRisks) ? layoutRes.staticOverflowRisks : []) {
      findings.push({
        analyzer: 'layout',
        severity: 'serious',
        kind: 'layout-overflow',
        target: String(r.element || vpObj.id),
        message: String(r.message || ''),
      });
    }
    for (const t of Array.isArray(layoutRes.undersizedTapTargets) ? layoutRes.undersizedTapTargets : []) {
      findings.push({
        analyzer: 'layout',
        severity: 'serious',
        kind: 'undersized-tap-target',
        target: String(t.element || 'control'),
        message: `${t.width}x${t.height}px < ${layoutRes.minTapTargetPx}x${layoutRes.minTapTargetPx}px`,
      });
    }
  }

  let kbdRes = null;
  if (selected.has('keyboard')) {
    kbdRes = await runKeyboardFocusAndMotionAudit({
      html,
      env,
      maxIssues: safeMaxItems,
    });
    analyzersOut.keyboard = {
      status: kbdRes.status,
      pass: kbdRes.pass,
      tabStopsChecked: kbdRes.tabStopsChecked,
      issueCount: kbdRes.issueCount,
    };
    for (const iss of Array.isArray(kbdRes.issues) ? kbdRes.issues : []) {
      findings.push({
        analyzer: 'keyboard',
        severity: 'serious',
        kind: String(iss.kind || 'keyboard'),
        target: String(iss.apgId || 'document'),
        message: String(iss.message || ''),
      });
    }
  }

  const pass = Object.values(analyzersOut).every((a) => a.pass !== false);
  return {
    schemaVersion: 1,
    capability: 'glass-analyzers',
    ok: true,
    pass,
    target: scrubString(relTarget, 120) || 'inline.html',
    viewport: vpObj.id,
    counts: {
      accessibility: a11yRes ? a11yRes.counts.total : 0,
      overflowPx: layoutRes ? layoutRes.maxOverflowPx : 0,
      undersizedTapTargets: layoutRes ? layoutRes.undersizedTapTargetCount : 0,
      keyboardIssues: kbdRes ? kbdRes.issueCount : 0,
      total: findings.length,
    },
    analyzers: analyzersOut,
    findings,
    truncated: false,
  };
}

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
    viewport: 'desktop',
    analyzers: [...VALID_STATIC_ANALYZERS],
    maxItems: 64,
    minTapTargetPx: DEFAULT_MIN_TAP_TARGET_PX,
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

  const parseAnalyzersCsv = (raw) => {
    const val = String(raw || '').trim().toLowerCase();
    if (val === 'all') return [...VALID_STATIC_ANALYZERS];
    const parts = val.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0) {
      throw makeError('INVALID_ARGS', '--analyzers requires a comma-separated list or all');
    }
    return parts;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i] || '');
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
    } else if (a === '--viewport') {
      opts.viewport = readVal('--viewport', i);
      i += 1;
    } else if (a.startsWith('--viewport=')) {
      opts.viewport = a.slice('--viewport='.length);
    } else if (a === '--analyzers') {
      opts.analyzers = parseAnalyzersCsv(readVal('--analyzers', i));
      i += 1;
    } else if (a.startsWith('--analyzers=')) {
      opts.analyzers = parseAnalyzersCsv(a.slice('--analyzers='.length));
    } else if (a === '--max-items') {
      opts.maxItems = parsePositiveInt(readVal('--max-items', i), '--max-items');
      i += 1;
    } else if (a.startsWith('--max-items=')) {
      opts.maxItems = parsePositiveInt(a.slice('--max-items='.length), '--max-items');
    } else if (a === '--min-tap-px') {
      opts.minTapTargetPx = parsePositiveInt(readVal('--min-tap-px', i), '--min-tap-px');
      i += 1;
    } else if (a.startsWith('--min-tap-px=')) {
      opts.minTapTargetPx = parsePositiveInt(a.slice('--min-tap-px='.length), '--min-tap-px');
    } else if (a.startsWith('-')) {
      throw makeError('INVALID_ARGS', `Unknown option: ${scrubString(a, 48)}`);
    } else if (!opts.target) {
      opts.target = a;
    } else {
      throw makeError('INVALID_ARGS', `Unexpected positional argument: ${scrubString(a, 48)}`);
    }
  }

  const resolvedFmt = resolveCliOutputFormat({ format: opts.format, toon: opts.toon, json: opts.json });
  opts.outputFormat = resolvedFmt.mode;
  opts.json = resolvedFmt.mode === 'json';

  return opts;
}

function printUsage() {
  console.log([
    'Hipster Deterministic Local Live-Glass Analyzers',
    '',
    'Usage: node engine/glass-analyzers.js --html <file> [options]',
    '',
    'Options:',
    '  --html, --file <path>      Local HTML file to analyze (positional path also accepted)',
    '  --root <dir>               Workspace root for symlink/path containment',
    '  --viewport <desktop|mobile> Target static viewport (default: desktop)',
    '  --analyzers <csv|all>      accessibility,layout,keyboard or all (default: all)',
    '  --max-items <n>            Maximum items per analyzer (default: 64)',
    '  --min-tap-px <n>           Minimum tap target dimension in px (default: 44)',
    '  --json                     Emit bounded JSON summary (<= 8192 UTF-8 bytes)',
    '  --format <json|toon>       Output format: json or toon (<= 8192 bytes)',
    '  --toon                     Shorthand for --format toon',
    '  -h, --help                 Show this help text',
  ].join('\n'));
}

function formatTextSummary(report) {
  const lines = [
    `Glass Analyzers (${report.target}, viewport=${report.viewport}): ${report.pass ? 'PASS' : 'FAIL'}`,
    `Counts: accessibility=${report.counts.accessibility}, overflowPx=${report.counts.overflowPx}, undersizedTapTargets=${report.counts.undersizedTapTargets}, keyboardIssues=${report.counts.keyboardIssues} (total=${report.counts.total})`,
  ];
  for (const f of Array.isArray(report.findings) ? report.findings.slice(0, 8) : []) {
    lines.push(`- [${f.analyzer}:${f.kind}] ${f.target}: ${f.message}`);
  }
  return fitLinesByBinarySearch(lines, MAX_STDOUT_BYTES, 2);
}

async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    console.error(`[hipster-glass-analyzers] ${scrubString((err && err.message) || String(err), 200)}`);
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
      const { json } = fitAnalyzerResultWithinBudget(
        { schemaVersion: 1, capability: 'glass-analyzers', ok: false, pass: false, code: 'INVALID_ARGS', error: msg },
        MAX_STDOUT_BYTES - 1
      );
      process.stdout.write(json + '\n');
    } else if (opts.outputFormat === 'toon') {
      const { toon } = fitAnalyzerResultToonWithinBudget(
        { schemaVersion: 1, capability: 'glass-analyzers', ok: false, pass: false, code: 'INVALID_ARGS', error: msg },
        MAX_STDOUT_BYTES - 1
      );
      process.stdout.write(toon + '\n');
    } else {
      console.error(`[hipster-glass-analyzers:INVALID_ARGS] ${msg}`);
    }
    process.exit(2);
    return;
  }

  let report;
  try {
    report = await runStaticGlassAnalyzersFile(fileArg, {
      root: opts.root,
      viewport: opts.viewport,
      analyzers: opts.analyzers,
      maxItems: opts.maxItems,
      minTapTargetPx: opts.minTapTargetPx,
      env: process.env,
    });
  } catch (err) {
    const code = (err && err.code) ? err.code : 'GLASS_ANALYZERS_ERROR';
    const isUsage = code === 'INVALID_ARGS';
    const msg = scrubString((err && err.message) || String(err), 220);
    if (opts.outputFormat === 'json') {
      const { json } = fitAnalyzerResultWithinBudget(
        { schemaVersion: 1, capability: 'glass-analyzers', ok: false, pass: false, code, error: msg },
        MAX_STDOUT_BYTES - 1
      );
      process.stdout.write(json + '\n');
    } else if (opts.outputFormat === 'toon') {
      const { toon } = fitAnalyzerResultToonWithinBudget(
        { schemaVersion: 1, capability: 'glass-analyzers', ok: false, pass: false, code, error: msg },
        MAX_STDOUT_BYTES - 1
      );
      process.stdout.write(toon + '\n');
    } else {
      console.error(`[hipster-glass-analyzers:${code}] ${msg}`);
    }
    process.exit(isUsage ? 2 : 1);
    return;
  }

  if (opts.outputFormat === 'json') {
    const { json } = fitAnalyzerResultWithinBudget(report, MAX_STDOUT_BYTES - 1);
    process.stdout.write(json + '\n');
  } else if (opts.outputFormat === 'toon') {
    const { toon } = fitAnalyzerResultToonWithinBudget(report, MAX_STDOUT_BYTES - 1);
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
  MAX_STDOUT_BYTES,
  REQUIRED_CHROME_KEYCHAIN_ARGS,
  DEFAULT_LIGHTHOUSE_CHROME_FLAGS,
  DEFAULT_LIGHTHOUSE_CATEGORIES,
  DEFAULT_MIN_TAP_TARGET_PX,
  DEFAULT_MAX_TAB_STOPS,
  DEFAULT_PIXEL_DIFF_THRESHOLD,
  DEFAULT_MAX_DIFF_PERCENT,
  LAYOUT_AND_TAP_TARGET_AUDIT_SCRIPT,
  assertChromeFlagsString,
  assertWorktreeTargetAllowed,
  readRegularBufferBoundedNoFollow,
  tryLoadAxeCore,
  tryLoadPixelmatch,
  getAriaApgPatterns,
  buildLighthouseArgs,
  extractLighthouseSummary,
  buildLayoutAndTapTargetAuditScript,
  runAxeAccessibilityAudit,
  runLighthouseAudit,
  runLayoutAndTapTargetAudit,
  runPixelDiffAudit,
  runKeyboardFocusAndMotionAudit,
  aggregateCellAnalyzers,
  createDefaultCellAnalyzers,
  createDefaultRunAnalyzers,
  runStaticGlassAnalyzersFile,
  fitAnalyzerResultWithinBudget,
  fitAnalyzerResultToonWithinBudget,
  parseCliArgs,
  main,
};

'use strict';
// Single-owner UX/DX & Live-Glass store (.hipster.json), inline HTML <script> vm.Script compiler/verifier,
// zero-dependency Headless Chrome CDP Browser & Mobile Viewport verifier, Desktop CDP / native OS probe,
// environment capability detector, strict censorship guard, and 5-Character Crew interop.

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const http = require('http');
const { createHash } = require('crypto');
const { execFileSync, spawn, spawnSync } = require('child_process');
const { CREW_PIPELINE_ORDER, CREW_STORE_FILES, loadPersonaRegistry, getCrewConfigDir } = require('./ensemble');
const {
  normalizePersona,
  personaDisplayName,
  DEFAULT_PERSONA,
  configBase,
  readGuardStats,
  SENSITIVE_TEXT,
  findSensitiveMatch,
  sanitizeText,
  sanitizeStringList,
  atomicWriteFile,
  atomicWriteJson,
} = require('./lib');
const {
  resolveWinPathExts,
  readRegularFileBounded,
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  appendNoFollow,
  isPlainObject,
} = require('../lib/fs-safe');
const { extractTagBlocks, stripTagBlocks } = require('../lib/safe-scan');
const {
  isValidBrandSlug,
  normalizeBrandSlug,
  normalizeBrandMode,
  readBrandProfile,
  verifyArtifactFileAgainstBrand,
  formatBrandContext,
} = require('./brand');
const {
  DIAGRAM_TYPES,
  verifyDiagramContent,
  verifyDiagramFile,
  extractLegacyDiagram,
  extractLegacyDiagramFile,
  formatDiagramTypesSummary,
} = require('./diagram');
const {
  resolveRuntimeToolingPolicy,
  formatRuntimeToolingLine,
} = require('./tooling');

const CONTEXT_BUDGET = Number(process.env.HIPSTER_CONTEXT_CHARS || 1500);
const MAX_JSONL_LINE_BYTES = 4096;
const WORKTREE_PORT_SLOT_SIZE = 20;
const MAX_UX_REVIEW_ROUNDS = 3;

function resolveWorktreePortBase(env = process.env) {
  const raw = env && env.CREW_PORT_BASE !== undefined ? String(env.CREW_PORT_BASE).trim() : '';
  if (!/^\d+$/.test(raw)) return null;
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535 - (WORKTREE_PORT_SLOT_SIZE - 1)) {
    return null;
  }
  return port;
}

function checkWorktreeUrlPortIsolation(urlStr, env = process.env) {
  const portBase = resolveWorktreePortBase(env);
  if (portBase === null) return { ok: true, portBase: null, targetPort: null };
  let parsed;
  try {
    parsed = new URL(String(urlStr || ''));
  } catch {
    return { ok: true, portBase, targetPort: null };
  }
  const host = String(parsed.hostname || '').toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (!isLoopback) return { ok: true, portBase, targetPort: null };
  const targetPort = parsed.port
    ? Number(parsed.port)
    : (parsed.protocol === 'https:' ? 443 : 80);
  const maxPort = portBase + WORKTREE_PORT_SLOT_SIZE - 1;
  if (targetPort < portBase || targetPort > maxPort) {
    return {
      ok: false,
      portBase,
      maxPort,
      targetPort,
      message: `Worktree port isolation violation: loopback target port ${targetPort} is outside allocated CREW_PORT_BASE range ${portBase}-${maxPort}. Bind and target http://127.0.0.1:${portBase} instead of a fixed shared port.`,
    };
  }
  return { ok: true, portBase, maxPort, targetPort };
}

const ALLOWED_SURFACES = new Set(['website', 'app', 'hybrid', 'cli']);
const ALLOWED_POLARITIES = new Set(['light', 'dark', 'adaptive', 'chromatic']);

// Sibling 13-Persona Crew Universe repo-local stores and shared PM intake queue.
const CREW_PEER_FILES = Object.freeze(
  CREW_PIPELINE_ORDER.reduce((acc, id) => {
    if (id !== 'hipster') acc[id] = CREW_STORE_FILES[id];
    return acc;
  }, {})
);
const RAINMAKER_INBOX_FILE = '.rainmaker-inbox.jsonl';

const ALLOWED_GLASS_STATUS = new Set([
  'armed',
  'verified-live-dom',
  'verified-live-mobile',
  'verified-live-desktop',
  'verified-live-cli',
  'verified-vm-script',
  'verified-diagram',
  'needs-verification',
  'failed',
]);

const ALLOWED_PROOF_STATUS = new Set(['passed', 'failed', 'pending']);

const ALLOWED_HIPSTER_JSON_KEYS = new Set([
  'shared',
  'persona',
  'activeFlow',
  'glassStatus',
  'brand',
  'brandMode',
  'designInvariants',
  'frictionRemoved',
  'liveProofs',
]);

const DEFAULT_INVARIANTS = [
  'Primary insight and next action are unmistakable within 5 seconds on cold start',
  'Every truncated table cell or preview provides hover tooltip and 1-click inline expansion (▸/▾)',
  'All 5 UI states (empty, loading, partial, populated, error) are finished with actionable human copy',
  'Every generated or inline HTML <script> block compiles cleanly via new vm.Script()',
];

function sanitizeLiveProofs(list, maxItems = 16) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const flow = sanitizeText(String(raw.flow || ''), 160);
    if (!flow) continue;
    const surface = sanitizeText(String(raw.surface || 'vm.Script'), 80) || 'vm.Script';
    const statusRaw = String(raw.status || 'passed').trim().toLowerCase();
    const status = ALLOWED_PROOF_STATUS.has(statusRaw) ? statusRaw : 'passed';
    const proof = { flow, surface, status };
    if (Number.isInteger(raw.exitCode)) proof.exitCode = raw.exitCode;
    out.push(proof);
    if (out.length >= maxItems) break;
  }
  return out;
}

function sanitizeProjectConfig(cfg = {}) {
  const persona = normalizePersona(cfg.persona) || DEFAULT_PERSONA;
  const rawStatus = String(cfg.glassStatus || 'armed').trim().toLowerCase();
  const glassStatus = ALLOWED_GLASS_STATUS.has(rawStatus) ? rawStatus : 'armed';
  const designInvariants = sanitizeStringList(
    Array.isArray(cfg.designInvariants) && cfg.designInvariants.length > 0
      ? cfg.designInvariants
      : DEFAULT_INVARIANTS
  );
  const frictionRemoved = sanitizeStringList(cfg.frictionRemoved);
  const liveProofs = sanitizeLiveProofs(cfg.liveProofs);

  const brand = cfg.brand ? normalizeBrandSlug(cfg.brand) : '';
  const brandMode = brand ? normalizeBrandMode(cfg.brandMode, 'strict') : 'off';

  const result = {
    shared: cfg.shared !== false,
    persona,
    activeFlow: sanitizeText(cfg.activeFlow || '5-second hierarchy + 5 interaction states + live-glass vm.Script gate', 180),
    glassStatus,
    designInvariants,
    frictionRemoved,
    liveProofs,
  };
  if (brand) {
    result.brand = brand;
    result.brandMode = brandMode;
  }
  return result;
}

function checkHipsterJson(text) {
  const raw = String(text || '');
  if (raw.includes('\r')) {
    return 'CRLF (\\r) line endings are forbidden in .hipster.json — use LF-only (\\n)';
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 'invalid JSON in .hipster.json';
  }
  const hit = findSensitiveMatch(raw);
  if (hit) {
    return `sensitive ${hit.kind} (${hit.view} view) in .hipster.json. Store only sanitized UX/DX invariants, relative paths, and live-glass proofs`;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return '.hipster.json must be a JSON object';
  }
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_HIPSTER_JSON_KEYS.has(key)) {
      return `disallowed key "${key}" in .hipster.json (store corporate brand palettes, fonts, logos, and sources locally in ~/.config/hipster/brands/<slug>.json via /hipster brand ingest)`;
    }
  }
  if (parsed.brand !== undefined && parsed.brand !== '' && !isValidBrandSlug(parsed.brand)) {
    return `invalid brand slug "${String(parsed.brand).slice(0, 32)}" in .hipster.json (use lowercase alphanumeric and hyphens only)`;
  }
  if (parsed.brandMode !== undefined && !['strict', 'flexible', 'off'].includes(String(parsed.brandMode).toLowerCase())) {
    return 'invalid brandMode in .hipster.json (must be strict, flexible, or off)';
  }
  return null;
}

function checkCrewStoreJson(rawText, fileName = '') {
  const raw = String(rawText || '');
  if (raw.includes('\r')) {
    return 'CRLF (\\r) line endings are forbidden — use LF-only (\\n)';
  }
  const s = raw.trim();
  if (!s) return 'empty crew store file';
  const hit = findSensitiveMatch(s);
  if (hit) {
    return `contains sensitive ${hit.kind} (${hit.view} view) — URLs, internal hostnames, IPs, emails, secrets, and absolute local paths are forbidden`;
  }
  if (String(fileName).endsWith('.jsonl')) {
    const lines = s.split('\n').map((l) => l.trim()).filter(Boolean);
    for (let i = 0; i < lines.length; i++) {
      const bytes = Buffer.byteLength(lines[i] + '\n', 'utf8');
      if (bytes >= MAX_JSONL_LINE_BYTES) {
        return `JSONL line ${i + 1} is ${bytes} bytes (must be strictly < ${MAX_JSONL_LINE_BYTES} bytes)`;
      }
      let row;
      try { row = JSON.parse(lines[i]); } catch { return `invalid JSONL on line ${i + 1}`; }
      if (!row || typeof row !== 'object' || Array.isArray(row)) return `line ${i + 1} must be a JSON object`;
    }
    return null;
  }
  let parsed;
  try { parsed = JSON.parse(s); } catch { return 'invalid JSON'; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'root must be a JSON object';
  return null;
}

// ---------------------------------------------------------------------------
// Tier 0: Inline HTML <script> vm.Script syntax compiler
// ---------------------------------------------------------------------------

function verifyHtmlInlineScripts(htmlContent, fileName = 'inline.html') {
  const html = String(htmlContent || '');
  const nonJsTypes = new Set([
    'application/json',
    'application/ld+json',
    'importmap',
    'speculationrules',
    'text/template',
    'text/html',
    'text/plain',
    'text/markdown',
    'x-shader/x-vertex',
    'x-shader/x-fragment',
  ]);

  let scriptsChecked = 0;
  const errors = [];
  let lineCursor = 0;
  let lineCount = 1;
  const lineAtPos = (idx) => {
    for (let k = lineCursor; k < idx && k < html.length; k += 1) {
      if (html.charCodeAt(k) === 10) lineCount += 1;
    }
    lineCursor = Math.max(lineCursor, idx);
    return lineCount;
  };

  for (const block of extractTagBlocks(html, 'script')) {
    const attrs = block.attrs;
    const body = block.body;

    const typeMatch = /\btype\s*=\s*(?:["']([^"']*)["']|([^\s>]+))/i.exec(attrs);
    const rawType = typeMatch ? String(typeMatch[1] || typeMatch[2] || '').trim().toLowerCase() : '';
    if (rawType && nonJsTypes.has(rawType)) continue;
    if (rawType && rawType !== 'text/javascript' && rawType !== 'application/javascript' && rawType !== 'module' && !rawType.endsWith('/javascript')) {
      continue;
    }

    const hasSrc = /\bsrc\s*=\s*(?:["'][^"']+["']|[^\s>]+)/i.test(attrs);
    if (hasSrc && !body.trim()) continue;
    if (!body.trim()) continue;

    scriptsChecked += 1;
    const startLine = lineAtPos(block.openTagEnd);

    let compileSource = body;
    if (rawType === 'module') {
      compileSource = body
        .replace(/^[ \t]*import[ \t]+(?![ \t])[\s\S]{0,1024}?from[ \t]+['"][^'"]+['"][ \t]*;?/gm, (s) => '\n'.repeat((s.match(/\n/g) || []).length))
        .replace(/^[ \t]*import[ \t]+['"][^'"]+['"][ \t]*;?/gm, '')
        .replace(/^[ \t]*export[ \t]+default[ \t]+/gm, '')
        .replace(/^[ \t]*export[ \t]+(?=(?:async[ \t]+)?function\b|const\b|let\b|var\b|class\b)/gm, '')
        .replace(/^[ \t]*export[ \t]*\{[^}]{0,4096}\}[ \t]*;?/gm, (s) => '\n'.repeat((s.match(/\n/g) || []).length));
    }

    try {
      new vm.Script(compileSource, {
        filename: fileName,
        lineOffset: startLine - 1,
      });
    } catch (err) {
      let errLine = startLine;
      const stackStr = String((err && err.stack) || '');
      const lineMatch = stackStr.match(new RegExp(`${path.basename(fileName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:(\\d+)`));
      if (lineMatch) {
        errLine = Number(lineMatch[1]) || startLine;
      }
      errors.push({
        scriptIndex: scriptsChecked,
        line: errLine,
        message: String((err && err.message) || 'SyntaxError in inline <script>'),
      });
    }
  }

  return {
    valid: errors.length === 0,
    scriptsChecked,
    errors,
  };
}

function listHtmlFiles(root = process.cwd()) {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], {
      cwd: root, encoding: 'utf8', timeout: 2000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const tracked = out.split('\0').filter((f) => /\.(?:html|htm)$/i.test(f));
    if (tracked.length > 0) return tracked;
  } catch { /* fallback to directory walk */ }

  const out = [];
  const skip = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', '.next', '.worktrees']);
  const seenDirs = new Set();
  const deadline = Date.now() + 5000;
  (function walk(dir, depth) {
    if (depth > 5 || out.length >= 200 || Date.now() > deadline) return;
    try {
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return;
      if (st.ino) {
        const key = `${st.dev}:${st.ino}`;
        if (seenDirs.has(key)) return;
        seenDirs.add(key);
      }
    } catch { return; }
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= 200 || Date.now() > deadline) break;
      if (e.isSymbolicLink() || skip.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && /\.(?:html|htm)$/i.test(e.name)) {
        out.push(path.relative(root, full).split(path.sep).join('/'));
      }
    }
  })(root, 0);
  return out;
}

function verifyFileOrDirScripts(targetPath, root = process.cwd()) {
  const resolved = targetPath ? path.resolve(root, targetPath) : root;
  const files = [];
  try {
    const st = assertNotSymlinkIfExists(resolved, 'HTML target');
    if (!st) throw new Error('Target path not found');
    if (st.isFile()) {
      files.push({ abs: resolved, rel: path.relative(root, resolved).split(path.sep).join('/') || path.basename(resolved) });
    } else if (st.isDirectory()) {
      for (const rel of listHtmlFiles(resolved)) {
        files.push({ abs: path.join(resolved, rel), rel });
      }
    }
  } catch {
    return { valid: false, filesChecked: 0, scriptsChecked: 0, errors: [{ file: String(targetPath), line: 1, message: 'Target path not found' }] };
  }

  let totalScripts = 0;
  const allErrors = [];
  for (const f of files) {
    let content = '';
    try { content = readRegularFileBounded(f.abs, 1024 * 1024, f.rel || 'HTML file', root); } catch { continue; }
    const res = verifyHtmlInlineScripts(content, f.rel);
    totalScripts += res.scriptsChecked;
    for (const err of res.errors) {
      allErrors.push({ file: f.rel, ...err });
    }
  }

  return {
    valid: allErrors.length === 0,
    filesChecked: files.length,
    scriptsChecked: totalScripts,
    errors: allErrors,
  };
}

// ---------------------------------------------------------------------------
// Tier 1 & 2: Cross-Platform Environment & Live-Glass Tooling Discovery
// (Browser CDP/MCP, Mobile Viewport/iOS simctl/Android adb, Desktop CDP/Native)
// ---------------------------------------------------------------------------

const BROWSER_PATH_BINARIES = Object.freeze([
  'google-chrome',
  'google-chrome-stable',
  'chromium',
  'chromium-browser',
  'microsoft-edge',
  'brave-browser',
  'chrome',
]);

const TOOLING_PATH_BINARIES = Object.freeze([
  'npx',
  'xcrun',
  'adb',
  'osascript',
  'screencapture',
  'xdotool',
  'playwright',
  'lighthouse',
  'svgo',
  'odiff',
  'vhs',
  'asciinema',
  'pdftoppm',
  'soffice',
  'libreoffice',
  'crew',
]);

function buildPathSearchDirs(env = process.env) {
  const isWin = process.platform === 'win32';
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const pathSep = isWin ? ';' : ':';
  const rawDirs = String(env.PATH || '').split(pathSep).filter(Boolean);
  const pf = env.PROGRAMFILES || 'C:\\Program Files';
  const pf86 = env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
  const extraDirs = isWin
    ? [
        path.join(home, 'scoop', 'shims'),
        path.join(home, 'AppData', 'Roaming', 'npm'),
        path.join(home, '.local', 'bin'),
        path.join(home, 'AppData', 'Local', 'Android', 'Sdk', 'platform-tools'),
        path.join(pf, 'LibreOffice', 'program'),
        path.join(pf86, 'LibreOffice', 'program'),
      ]
    : [
        path.join(home, '.local', 'bin'),
        path.join(home, 'Library', 'Android', 'sdk', 'platform-tools'),
        path.join(home, 'Android', 'Sdk', 'platform-tools'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/usr/bin',
        '/usr/sbin',
        ...(process.platform === 'darwin' ? ['/Applications/LibreOffice.app/Contents/MacOS'] : []),
      ];
  return [...new Set([...rawDirs, ...extraDirs])];
}

// Single-pass directory scan keeps multi-binary discovery <10ms on clean PATHs
// even when PATH contains non-existent or slow automounted directories.
function findExecutablesOnPath(binaryNames, env = process.env) {
  const names = Array.isArray(binaryNames) ? binaryNames.filter(Boolean) : [];
  const found = {};
  if (names.length === 0) return found;

  const isWin = process.platform === 'win32';
  const searchDirs = buildPathSearchDirs(env);
  const exts = isWin ? resolveWinPathExts(env) : [''];
  const remaining = new Set(names);

  for (const dir of searchDirs) {
    if (remaining.size === 0) break;
    let dirMap = null;
    let dirSet = null;
    try {
      const entries = fs.readdirSync(dir);
      if (isWin) {
        dirMap = new Map();
        for (const entry of entries) {
          const lower = entry.toLowerCase();
          if (!dirMap.has(lower)) dirMap.set(lower, entry);
        }
      } else {
        dirSet = new Set(entries);
      }
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) continue;
    }

    for (const binaryName of [...remaining]) {
      for (const ext of exts) {
        const targetName = isWin ? `${binaryName}${ext}` : binaryName;
        let resolvedName = targetName;
        if (isWin && dirMap) {
          const actual = dirMap.get(targetName.toLowerCase());
          if (!actual) continue;
          resolvedName = actual;
        } else if (!isWin && dirSet && !dirSet.has(targetName)) {
          continue;
        }
        const candidate = path.join(dir, resolvedName);
        try {
          const st = fs.statSync(candidate);
          if (!st.isFile()) continue;
          if (!isWin) {
            fs.accessSync(candidate, fs.constants.X_OK);
          }
          found[binaryName] = candidate;
          remaining.delete(binaryName);
          break;
        } catch {}
      }
    }
  }
  return found;
}

function findExecutableOnPath(binaryName, env = process.env) {
  if (!binaryName) return null;
  return findExecutablesOnPath([binaryName], env)[binaryName] || null;
}

function findBrowserBinary(env = process.env) {
  if (env.HIPSTER_CHROME_BIN && fs.existsSync(env.HIPSTER_CHROME_BIN)) {
    return env.HIPSTER_CHROME_BIN;
  }
  const home = env.HOME || env.USERPROFILE || os.homedir();
  if (process.platform === 'darwin') {
    const macCandidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ];
    for (const c of macCandidates) {
      if (fs.existsSync(c)) return c;
    }
  } else if (process.platform === 'win32') {
    const pf = env.PROGRAMFILES || 'C:\\Program Files';
    const pf86 = env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const localApp = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const winCandidates = [
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ];
    for (const c of winCandidates) {
      if (fs.existsSync(c)) return c;
    }
  }
  const bins = findExecutablesOnPath(BROWSER_PATH_BINARIES, env);
  for (const binName of BROWSER_PATH_BINARIES) {
    if (bins[binName]) return bins[binName];
  }
  return null;
}

function detectSyncedDataset(datasetId = 'wcag-apca-aria', env = process.env) {
  try {
    const safeId = String(datasetId || 'wcag-apca-aria').trim() || 'wcag-apca-aria';
    const currentPath = path.join(getCrewConfigDir(env), 'datasets', safeId, 'current.json');
    assertNoAncestorSymlinks(currentPath, `${safeId} dataset`);
    const st = assertNotSymlinkIfExists(currentPath, `${safeId} dataset pointer`);
    return Boolean(st && st.isFile() && st.size > 0);
  } catch {
    return false;
  }
}

function detectGlassTooling(env = process.env) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const chromeBin = findBrowserBinary(env);
  const bins = findExecutablesOnPath(TOOLING_PATH_BINARIES, env);
  const npxBin = bins.npx || null;
  const agyDevtoolsPlugin = fs.existsSync(path.join(home, '.gemini', 'config', 'plugins', 'chrome-devtools-plugin'));

  // Mobile tooling (fast filesystem check first so hooks stay < 10ms)
  const xcrunBin = process.platform === 'darwin' ? (bins.xcrun || null) : null;
  let iosSimctlReady = false;
  if (process.platform === 'darwin') {
    if (fs.existsSync('/Applications/Xcode.app/Contents/Developer/usr/bin/simctl') || fs.existsSync('/Library/Developer/CommandLineTools/usr/bin/simctl')) {
      iosSimctlReady = true;
    } else if (xcrunBin) {
      try {
        const res = spawnSync(xcrunBin, ['--find', 'simctl'], { stdio: 'ignore', timeout: 400 });
        iosSimctlReady = res.status === 0;
      } catch {}
    }
  }
  const adbBin = bins.adb || null;

  // Desktop tooling
  const osascriptBin = process.platform === 'darwin' ? (bins.osascript || null) : null;
  const screencaptureBin = process.platform === 'darwin' ? (bins.screencapture || null) : null;
  const xdotoolBin = process.platform === 'linux' ? (bins.xdotool || null) : null;
  const maestroCli = fs.existsSync('/Applications/Maestro.app/Contents/Resources/maestro-cli.js')
    ? '/Applications/Maestro.app/Contents/Resources/maestro-cli.js'
    : null;

  return {
    platform: process.platform,
    arch: os.arch(),
    nodeVersion: process.version,
    browser: {
      vmScript: true,
      chromeBinary: chromeBin ? path.basename(chromeBin) : null,
      headlessCdp: Boolean(chromeBin),
      chromeDevtoolsMcp: Boolean(npxBin || agyDevtoolsPlugin),
      maestroBrowser: Boolean(maestroCli),
      playwright: Boolean(bins.playwright),
      lighthouse: Boolean(bins.lighthouse),
    },
    mobile: {
      mobileWebCdp: Boolean(chromeBin),
      viewports: ['iPhone-15-Pro (390x844 @3x touch)', 'Pixel-8 (412x915 @2.6x touch)'],
      iosSimctl: iosSimctlReady,
      androidAdb: Boolean(adbBin),
    },
    desktop: {
      electronCdp: true,
      macosAccessibility: Boolean(osascriptBin && screencaptureBin),
      linuxX11: Boolean(xdotoolBin),
      windowsUia: process.platform === 'win32',
    },
    tools: {
      playwright: Boolean(bins.playwright),
      lighthouse: Boolean(bins.lighthouse),
      svgo: Boolean(bins.svgo),
      odiff: Boolean(bins.odiff),
      vhs: Boolean(bins.vhs),
      asciinema: Boolean(bins.asciinema),
      pdftoppm: Boolean(bins.pdftoppm),
      soffice: Boolean(bins.soffice || bins.libreoffice),
      crew: Boolean(bins.crew),
    },
    datasets: {
      wcagApcaAria: detectSyncedDataset('wcag-apca-aria', env),
    },
  };
}

function environmentManifestPath(env = process.env) {
  return path.join(configBase(env), 'hipster', 'environment.json');
}

function writeEnvironmentManifest(env = process.env, extras = {}) {
  const manifest = detectGlassTooling(env);
  if (extras && extras.toolingIntegration) {
    manifest.toolingIntegration = extras.toolingIntegration;
  }
  try {
    const fp = environmentManifestPath(env);
    fs.mkdirSync(path.dirname(fp), { recursive: true, mode: 0o700 });
    atomicWriteJson(fp, manifest, 0o600);
  } catch { /* best-effort */ }
  return manifest;
}

function readEnvironmentManifest(env = process.env) {
  try {
    const fp = environmentManifestPath(env);
    if (fs.existsSync(fp)) {
      return JSON.parse(readRegularFileBounded(fp, 256 * 1024, 'environment.json'));
    }
  } catch {}
  return detectGlassTooling(env);
}

function formatToolingSummaryLine(env = process.env) {
  let t = readEnvironmentManifest(env);
  if (!t || typeof t !== 'object' || !t.tools || !t.datasets) {
    const live = detectGlassTooling(env);
    t = {
      ...(t && typeof t === 'object' ? t : {}),
      browser: (t && t.browser) || live.browser,
      mobile: (t && t.mobile) || live.mobile,
      desktop: (t && t.desktop) || live.desktop,
      tools: (t && t.tools) || live.tools,
      datasets: (t && t.datasets) || live.datasets,
    };
  }
  const browserParts = ['vm.Script'];
  if (t.browser && t.browser.headlessCdp) browserParts.push('Headless-CDP');
  if (t.browser && t.browser.chromeDevtoolsMcp) browserParts.push('chrome-devtools-mcp');
  const mobileParts = [];
  if (t.mobile && t.mobile.mobileWebCdp) mobileParts.push('Mobile-CDP(390x844)');
  if (t.mobile && t.mobile.iosSimctl) mobileParts.push('iOS-simctl');
  if (t.mobile && t.mobile.androidAdb) mobileParts.push('Android-adb');
  const desktopParts = ['Electron-CDP'];
  if (t.desktop && t.desktop.macosAccessibility) desktopParts.push('macOS-AX/screencapture');
  if (t.desktop && t.desktop.linuxX11) desktopParts.push('Linux-X11');
  if (t.desktop && t.desktop.windowsUia) desktopParts.push('Win-UIA');
  const toolParts = [];
  if (t.tools) {
    for (const name of ['playwright', 'lighthouse', 'svgo', 'odiff', 'vhs', 'asciinema', 'pdftoppm', 'soffice', 'crew']) {
      if (t.tools[name]) toolParts.push(name);
    }
  }
  const extraParts = [];
  if (toolParts.length > 0) extraParts.push(`tools: ${toolParts.join('+')}`);
  if (t.datasets && t.datasets.wcagApcaAria) extraParts.push('datasets: wcag-apca-aria');
  const suffix = extraParts.length > 0 ? ` | ${extraParts.join(' | ')}` : '';
  return `Live-Glass Tooling [browser: ${browserParts.join('+')} | mobile: ${mobileParts.join('+') || 'viewport-only'} | desktop: ${desktopParts.join('+')}${suffix}]`;
}

// ---------------------------------------------------------------------------
// Recursive Alpha-Composited WCAG 2.1 Contrast & Stray Overlay Audit Helpers
// ---------------------------------------------------------------------------

const NAMED_CSS_COLORS = Object.freeze({
  transparent: { r: 0, g: 0, b: 0, a: 0 },
  black: { r: 0, g: 0, b: 0, a: 1 },
  white: { r: 255, g: 255, b: 255, a: 1 },
  red: { r: 255, g: 0, b: 0, a: 1 },
  green: { r: 0, g: 128, b: 0, a: 1 },
  blue: { r: 0, g: 0, b: 255, a: 1 },
  gray: { r: 128, g: 128, b: 128, a: 1 },
  grey: { r: 128, g: 128, b: 128, a: 1 },
  yellow: { r: 255, g: 255, b: 0, a: 1 },
  cyan: { r: 0, g: 255, b: 255, a: 1 },
  magenta: { r: 255, g: 0, b: 255, a: 1 },
  orange: { r: 255, g: 165, b: 0, a: 1 },
  purple: { r: 128, g: 0, b: 128, a: 1 },
  rebeccapurple: { r: 102, g: 51, b: 153, a: 1 },
  silver: { r: 192, g: 192, b: 192, a: 1 },
  navy: { r: 0, g: 0, b: 128, a: 1 },
  teal: { r: 0, g: 128, b: 128, a: 1 },
});

function clampByte(v) {
  return Math.min(255, Math.max(0, Number(v) || 0));
}

function srgbChannelToLinear(c255) {
  const s = clampByte(c255) / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function linearChannelToSrgb255(lin) {
  const c = Math.min(1, Math.max(0, Number(lin) || 0));
  const s = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.min(255, Math.max(0, s * 255));
}

function parseCssNumberOrPercent(token, percentScale = 1) {
  const t = String(token || '').trim().toLowerCase();
  if (!t) return null;
  if (t === 'none') return 0;
  if (t.endsWith('%')) {
    const n = parseFloat(t.slice(0, -1));
    return Number.isFinite(n) ? (n / 100) * percentScale : null;
  }
  const n = parseFloat(t);
  return Number.isFinite(n) ? n : null;
}

function parseCssAlpha(token) {
  if (token === undefined || token === null || token === '') return 1;
  const t = String(token).trim().toLowerCase();
  if (t === 'none') return 0;
  const val = t.endsWith('%') ? parseFloat(t.slice(0, -1)) / 100 : parseFloat(t);
  return Number.isFinite(val) ? Math.min(1, Math.max(0, val)) : null;
}

function parseCssAngleDeg(token) {
  const t = String(token || '').trim().toLowerCase();
  if (!t) return null;
  if (t === 'none') return 0;
  const m = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)(deg|rad|grad|turn)?$/i.exec(t);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return null;
  const unit = (m[2] || 'deg').toLowerCase();
  if (unit === 'deg') return ((n % 360) + 360) % 360;
  if (unit === 'rad') return (((n * 180) / Math.PI) % 360 + 360) % 360;
  if (unit === 'grad') return ((n * 0.9) % 360 + 360) % 360;
  if (unit === 'turn') return ((n * 360) % 360 + 360) % 360;
  return null;
}

function oklabToSrgbRgba(L, a, b, alpha = 1) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  const linR = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const linG = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const linB = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
  return {
    r: linearChannelToSrgb255(linR),
    g: linearChannelToSrgb255(linG),
    b: linearChannelToSrgb255(linB),
    a: Math.min(1, Math.max(0, Number(alpha) || 0)),
  };
}

function srgbToOklab(rgba) {
  const r = srgbChannelToLinear(rgba.r);
  const g = srgbChannelToLinear(rgba.g);
  const b = srgbChannelToLinear(rgba.b);
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);
  return {
    L: 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
    a: 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
    b: 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_,
  };
}

function srgbToOklch(rgba) {
  const lab = srgbToOklab(rgba);
  const C = Math.hypot(lab.a, lab.b);
  const H = C < 1e-6 ? 0 : (((Math.atan2(lab.b, lab.a) * 180) / Math.PI) + 360) % 360;
  return { L: lab.L, C, H, achromatic: C < 1e-6 };
}

function splitTopLevelCssArgs(inner, sep = ',') {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === sep) {
      parts.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(inner.slice(start).trim());
  return parts;
}

function splitWhitespaceRespectingParens(str) {
  const tokens = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '(') {
      depth += 1;
      cur += ch;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (depth === 0 && /\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function parseColorMixStop(rawStop, depth) {
  const tokens = splitWhitespaceRespectingParens(String(rawStop || '').trim());
  if (tokens.length === 0 || tokens.length > 2) return null;
  if (tokens.length === 1) {
    const color = parseCssColorInternal(tokens[0], depth + 1);
    return color ? { color, pct: null } : null;
  }
  const pctRe = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))%$/;
  if (pctRe.test(tokens[1])) {
    const color = parseCssColorInternal(tokens[0], depth + 1);
    const pct = parseFloat(tokens[1]);
    return color && Number.isFinite(pct) && pct >= 0 && pct <= 100 ? { color, pct } : null;
  }
  if (pctRe.test(tokens[0])) {
    const color = parseCssColorInternal(tokens[1], depth + 1);
    const pct = parseFloat(tokens[0]);
    return color && Number.isFinite(pct) && pct >= 0 && pct <= 100 ? { color, pct } : null;
  }
  return null;
}

function interpolateHueDeg(h1, h2, w2, method = 'shorter') {
  let a = ((h1 % 360) + 360) % 360;
  let b = ((h2 % 360) + 360) % 360;
  let diff = b - a;
  if (method === 'shorter') {
    if (diff > 180) a += 360;
    else if (diff < -180) b += 360;
  } else if (method === 'longer') {
    if (diff > 0 && diff < 180) a += 360;
    else if (diff >= -180 && diff <= 0) b += 360;
  } else if (method === 'increasing') {
    if (b < a) b += 360;
  } else if (method === 'decreasing') {
    if (a < b) a += 360;
  }
  return (((a + (b - a) * w2) % 360) + 360) % 360;
}

function parseColorMix(inner, depth) {
  const args = splitTopLevelCssArgs(inner, ',');
  if (args.length !== 3) return null;

  const spaceMatch = /^in\s+(srgb|srgb-linear|oklab|oklch)(?:\s+(shorter|longer|increasing|decreasing)\s+hue)?$/i.exec(args[0]);
  if (!spaceMatch) return null;
  const space = spaceMatch[1].toLowerCase();
  const hueMethod = (spaceMatch[2] || 'shorter').toLowerCase();

  const stop1 = parseColorMixStop(args[1], depth);
  const stop2 = parseColorMixStop(args[2], depth);
  if (!stop1 || !stop2) return null;

  let p1 = stop1.pct;
  let p2 = stop2.pct;
  if (p1 === null && p2 === null) {
    p1 = 50;
    p2 = 50;
  } else if (p1 === null) {
    p1 = 100 - p2;
  } else if (p2 === null) {
    p2 = 100 - p1;
  }
  if (p1 < 0 || p2 < 0) return null;
  const sum = p1 + p2;
  if (sum <= 0) return null;

  let alphaMult = 1;
  if (sum < 100) {
    alphaMult = sum / 100;
  }
  const w1 = p1 / sum;
  const w2 = p2 / sum;
  const a1 = stop1.color.a;
  const a2 = stop2.color.a;
  const interpAlpha = a1 * w1 + a2 * w2;
  const outAlpha = Math.min(1, Math.max(0, interpAlpha * alphaMult));

  if (space === 'srgb' || space === 'srgb-linear') {
    const toSpace = space === 'srgb-linear' ? srgbChannelToLinear : (v) => clampByte(v) / 255;
    const fromSpace = space === 'srgb-linear' ? linearChannelToSrgb255 : (v) => Math.min(255, Math.max(0, v * 255));
    const mixChan = (c1, c2) => {
      const premul = toSpace(c1) * a1 * w1 + toSpace(c2) * a2 * w2;
      return fromSpace(interpAlpha > 0 ? premul / interpAlpha : 0);
    };
    return {
      r: mixChan(stop1.color.r, stop2.color.r),
      g: mixChan(stop1.color.g, stop2.color.g),
      b: mixChan(stop1.color.b, stop2.color.b),
      a: outAlpha,
    };
  }

  if (space === 'oklab') {
    const lab1 = srgbToOklab(stop1.color);
    const lab2 = srgbToOklab(stop2.color);
    const L = interpAlpha > 0 ? (lab1.L * a1 * w1 + lab2.L * a2 * w2) / interpAlpha : 0;
    const a = interpAlpha > 0 ? (lab1.a * a1 * w1 + lab2.a * a2 * w2) / interpAlpha : 0;
    const b = interpAlpha > 0 ? (lab1.b * a1 * w1 + lab2.b * a2 * w2) / interpAlpha : 0;
    return oklabToSrgbRgba(L, a, b, outAlpha);
  }

  // space === 'oklch'
  const lch1 = srgbToOklch(stop1.color);
  const lch2 = srgbToOklch(stop2.color);
  const L = interpAlpha > 0 ? (lch1.L * a1 * w1 + lch2.L * a2 * w2) / interpAlpha : 0;
  const C = interpAlpha > 0 ? (lch1.C * a1 * w1 + lch2.C * a2 * w2) / interpAlpha : 0;
  let H = 0;
  if (lch1.achromatic && lch2.achromatic) H = 0;
  else if (lch1.achromatic) H = lch2.H;
  else if (lch2.achromatic) H = lch1.H;
  else H = interpolateHueDeg(lch1.H, lch2.H, w2, hueMethod);
  const rad = (H * Math.PI) / 180;
  return oklabToSrgbRgba(L, C * Math.cos(rad), C * Math.sin(rad), outAlpha);
}

function parseHslColor(inner) {
  const slashParts = splitTopLevelCssArgs(inner, '/');
  if (slashParts.length > 2) return null;
  let alphaTok;
  let coords;
  if (slashParts.length === 2) {
    alphaTok = slashParts[1];
    coords = splitWhitespaceRespectingParens(slashParts[0]);
  } else if (inner.includes(',')) {
    const commaParts = splitTopLevelCssArgs(inner, ',');
    if (commaParts.length !== 3 && commaParts.length !== 4) return null;
    coords = commaParts.slice(0, 3);
    alphaTok = commaParts[3];
  } else {
    coords = splitWhitespaceRespectingParens(inner);
  }
  if (!coords || coords.length !== 3) return null;
  const h = parseCssAngleDeg(coords[0]);
  const sPct = parseCssNumberOrPercent(coords[1], 100);
  const lPct = parseCssNumberOrPercent(coords[2], 100);
  const a = parseCssAlpha(alphaTok);
  if (h === null || sPct === null || lPct === null || a === null) return null;
  const sat = Math.min(1, Math.max(0, sPct / 100));
  const lig = Math.min(1, Math.max(0, lPct / 100));
  const k = (n) => (n + h / 30) % 12;
  const amp = sat * Math.min(lig, 1 - lig);
  const fn = (n) => lig - amp * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return { r: fn(0) * 255, g: fn(8) * 255, b: fn(4) * 255, a };
}

function parseCssColorInternal(input, depth = 0) {
  if (depth > 8) return null;
  const s = String(input || '').trim();
  if (!s) return null;
  const lower = s.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(NAMED_CSS_COLORS, lower)) {
    return { ...NAMED_CSS_COLORS[lower] };
  }
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (/^[0-9a-f]{3}$/i.test(hex)) {
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
        a: 1,
      };
    }
    if (/^[0-9a-f]{4}$/i.test(hex)) {
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
        a: parseInt(hex[3] + hex[3], 16) / 255,
      };
    }
    if (/^[0-9a-f]{6}$/i.test(hex)) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        a: 1,
      };
    }
    if (/^[0-9a-f]{8}$/i.test(hex)) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        a: parseInt(hex.slice(6, 8), 16) / 255,
      };
    }
    return null;
  }

  const fnMatch = /^([a-z-]+)\(([\s\S]+)\)$/i.exec(s);
  if (!fnMatch) return null;
  const fnName = fnMatch[1].toLowerCase();
  const inner = fnMatch[2].trim();

  if (fnName === 'rgb' || fnName === 'rgba') {
    const m = s.match(/^rgba?\(\s*([\d.]+%?)\s*[,\s]\s*([\d.]+%?)\s*[,\s]\s*([\d.]+%?)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i);
    if (!m) return null;
    const r = parseCssNumberOrPercent(m[1], 255);
    const g = parseCssNumberOrPercent(m[2], 255);
    const b = parseCssNumberOrPercent(m[3], 255);
    const a = parseCssAlpha(m[4]);
    if (r === null || g === null || b === null || a === null) return null;
    return { r: clampByte(r), g: clampByte(g), b: clampByte(b), a };
  }

  if (fnName === 'hsl' || fnName === 'hsla') {
    return parseHslColor(inner);
  }

  if (fnName === 'oklab' || fnName === 'oklch') {
    const slashParts = splitTopLevelCssArgs(inner, '/');
    if (slashParts.length > 2) return null;
    const coords = splitWhitespaceRespectingParens(slashParts[0]);
    if (coords.length !== 3) return null;
    const L = parseCssNumberOrPercent(coords[0], 1);
    const alpha = parseCssAlpha(slashParts[1]);
    if (L === null || alpha === null) return null;
    if (fnName === 'oklab') {
      const a = parseCssNumberOrPercent(coords[1], 0.4);
      const b = parseCssNumberOrPercent(coords[2], 0.4);
      if (a === null || b === null) return null;
      return oklabToSrgbRgba(Math.min(1, Math.max(0, L)), a, b, alpha);
    }
    const C = parseCssNumberOrPercent(coords[1], 0.4);
    const H = parseCssAngleDeg(coords[2]);
    if (C === null || C < 0 || H === null) return null;
    const rad = (H * Math.PI) / 180;
    return oklabToSrgbRgba(Math.min(1, Math.max(0, L)), C * Math.cos(rad), C * Math.sin(rad), alpha);
  }

  if (fnName === 'color-mix') {
    return parseColorMix(inner, depth);
  }

  return null;
}

function parseCssColor(input) {
  return parseCssColorInternal(input, 0);
}

// Porter-Duff source-over: out = fg * alpha + bg * (1 - alpha) for opaque bg.
function compositeRgbaOver(fg, bg) {
  const fa = Math.min(1, Math.max(0, Number(fg && fg.a) || 0));
  const ba = Math.min(1, Math.max(0, Number(bg && bg.a) || 0));
  const outA = fa + ba * (1 - fa);
  if (outA <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: (fg.r * fa + bg.r * ba * (1 - fa)) / outA,
    g: (fg.g * fa + bg.g * ba * (1 - fa)) / outA,
    b: (fg.b * fa + bg.b * ba * (1 - fa)) / outA,
    a: outA,
  };
}

function compositeBackgroundChain(layersTopDown, base = { r: 255, g: 255, b: 255, a: 1 }) {
  let acc = base;
  const list = Array.isArray(layersTopDown) ? layersTopDown : [];
  for (let i = list.length - 1; i >= 0; i--) {
    acc = compositeRgbaOver(list[i], acc);
  }
  return acc;
}

function relativeLuminance(rgba) {
  const lin = (v) => {
    const s = Math.min(255, Math.max(0, Number(v) || 0)) / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(rgba.r) + 0.7152 * lin(rgba.g) + 0.0722 * lin(rgba.b);
}

function computeContrastRatio(fgInput, bgInput) {
  const fg = typeof fgInput === 'string' ? parseCssColor(fgInput) : fgInput;
  const bg = typeof bgInput === 'string' ? parseCssColor(bgInput) : bgInput;
  if (!fg || !bg) return 0;
  const effFg = fg.a < 1 ? compositeRgbaOver(fg, bg) : fg;
  const l1 = relativeLuminance(effFg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

// Self-contained browser audit IIFE for chrome-devtools MCP `evaluate_script`:
// 1. Recursively alpha-composites translucent rgba() backgrounds over ancestor chains before WCAG AA contrast checks.
// 2. Asserts zero unintended visible overlays/modals/drawers on initial cold render.
// 3. Asserts scrollWidth <= innerWidth across the current view and every tab/nav view (especially 390x844 mobile).
const LIVE_GLASS_AUDIT_SCRIPT = `(() => {
  const parseRgba = (str) => {
    if (!str || str === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
    const m = String(str).match(/rgba?\\(\\s*([\\d.]+)\\s*[,\\s]\\s*([\\d.]+)\\s*[,\\s]\\s*([\\d.]+)(?:\\s*[,/]\\s*([\\d.]+%?))?\\s*\\)/i);
    if (!m) return null;
    const a = m[4] === undefined ? 1 : (m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]));
    return { r: +m[1], g: +m[2], b: +m[3], a: Number.isFinite(a) ? Math.min(1, Math.max(0, a)) : 1 };
  };
  const compositeOver = (fg, bg) => {
    const outA = fg.a + bg.a * (1 - fg.a);
    if (outA <= 0) return { r: 0, g: 0, b: 0, a: 0 };
    return {
      r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / outA,
      g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / outA,
      b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / outA,
      a: outA,
    };
  };
  const relLum = (c) => {
    const lin = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
    return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
  };
  const effectiveBg = (el) => {
    const layers = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const cs = getComputedStyle(cur);
      const bg = parseRgba(cs.backgroundColor);
      const op = Number.isFinite(parseFloat(cs.opacity)) ? Math.min(1, Math.max(0, parseFloat(cs.opacity))) : 1;
      if (bg && bg.a > 0) {
        layers.push({ r: bg.r, g: bg.g, b: bg.b, a: bg.a * op });
        if (bg.a * op >= 0.999) break;
      }
      cur = cur.parentElement;
    }
    let acc = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = layers.length - 1; i >= 0; i--) acc = compositeOver(layers[i], acc);
    return acc;
  };
  const labelOf = (el) => (el.tagName || 'el').toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\\s+/)[0] : '');
  const contrastFailures = [];
  for (const el of document.querySelectorAll('body *')) {
    if (['SCRIPT', 'STYLE', 'META', 'LINK', 'NOSCRIPT', 'SVG', 'PATH'].includes(el.tagName)) continue;
    const hasDirectText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent && n.textContent.trim().length > 0);
    if (!hasDirectText) continue;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    if (r.width <= 0 || r.height <= 0 || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0) continue;
    const fg = parseRgba(cs.color);
    if (!fg || fg.a <= 0) continue;
    const bg = effectiveBg(el);
    const effFg = fg.a < 1 ? compositeOver(fg, bg) : fg;
    const l1 = relLum(effFg);
    const l2 = relLum(bg);
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    const fs = parseFloat(cs.fontSize) || 14;
    const fw = parseInt(cs.fontWeight, 10) || 400;
    const min = (fs >= 24 || (fs >= 18.66 && fw >= 700)) ? 3.0 : 4.5;
    if (ratio + 0.005 < min) {
      contrastFailures.push({ element: labelOf(el), text: (el.innerText || '').trim().slice(0, 40), ratio: +ratio.toFixed(2), required: min });
    }
  }
  const strayVisibleOverlays = [];
  for (const ov of document.querySelectorAll('[role="dialog"], dialog, [aria-modal="true"], .modal, .drawer, .overlay, .backdrop, .popover')) {
    if (ov.hasAttribute('hidden') || ov.getAttribute('data-initial-visible') === 'true') continue;
    const cs = getComputedStyle(ov);
    const r = ov.getBoundingClientRect();
    if (cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0 && r.width > 0 && r.height > 0) {
      strayVisibleOverlays.push({ element: labelOf(ov), width: Math.round(r.width), height: Math.round(r.height), textLen: (ov.innerText || '').trim().length });
    }
  }
  const measureOverflow = () => {
    const sw = Math.max(Math.ceil(document.documentElement.scrollWidth || 0), Math.ceil((document.body && document.body.scrollWidth) || 0));
    const cw = Math.ceil((document.documentElement && document.documentElement.clientWidth) || 0);
    const wiw = Math.ceil(window.innerWidth || 0);
    const iw = (cw > 0 && wiw > 0) ? Math.min(cw, wiw) : (cw || wiw);
    return { scrollWidth: sw, innerWidth: iw, overflowPx: Math.max(0, sw - iw) };
  };
  const initialOverflow = measureOverflow();
  const tabOverflows = [];
  const tabs = Array.from(document.querySelectorAll('[role="tab"], nav button, .tab, .tabs button')).slice(0, 12);
  for (const tab of tabs) {
    try {
      tab.click();
      const m = measureOverflow();
      if (m.overflowPx > 0) tabOverflows.push({ tab: (tab.innerText || tab.getAttribute('aria-label') || labelOf(tab)).trim().slice(0, 40), ...m });
    } catch {}
  }
  return {
    viewport: { width: window.innerWidth, height: window.innerHeight },
    initialOverflow,
    tabOverflows,
    contrastFailures,
    strayVisibleOverlays,
    pass: initialOverflow.overflowPx === 0 && tabOverflows.length === 0 && contrastFailures.length === 0 && strayVisibleOverlays.length === 0,
  };
})()`;

// ---------------------------------------------------------------------------
// Zero-Dependency Headless Chrome DOM & Mobile Viewport Verifier
// ---------------------------------------------------------------------------

function auditStaticHtmlUxAndA11y(htmlContent, viewport = 'desktop') {
  const html = String(htmlContent || '');
  const issues = [];
  const lineOfFast = (() => {
    const nl = [];
    for (let i = 0; i < html.length; i += 1) {
      if (html.charCodeAt(i) === 10) nl.push(i);
    }
    return (idx) => {
      let lo = 0;
      let hi = nl.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (nl[mid] < idx) lo = mid + 1;
        else hi = mid;
      }
      return lo + 1;
    };
  })();

  // 1. Check <img> tags without alt attribute or with empty/missing src
  const imgRe = /<img\b([^<>]*)>/gi;
  let m;
  while ((m = imgRe.exec(html)) !== null) {
    const attrs = m[1] || '';
    const line = lineOfFast(m.index);
    if (!/\balt\s*=/i.test(attrs) && !/\brole\s*=\s*["']presentation["']/i.test(attrs) && !/\baria-hidden\s*=\s*["']true["']/i.test(attrs)) {
      issues.push({ kind: 'a11y-img-alt', line, message: '<img> missing alt attribute' });
    }
    const srcMatch = /\bsrc\s*=\s*(?:["']([^"']*)["']|([^\s>]+))/i.exec(attrs);
    const hasSrcset = /\bsrcset\s*=\s*["'][^"']+["']/i.test(attrs);
    const srcVal = srcMatch ? String(srcMatch[1] ?? srcMatch[2] ?? '').trim() : '';
    if (!hasSrcset && (!srcVal || srcVal === '#' || /^about:blank$/i.test(srcVal))) {
      issues.push({ kind: 'html-empty-img-src', line, message: '<img> has missing or empty src attribute' });
    }
  }

  // 2. In mobile viewport mode, check for responsive viewport meta tag on full HTML documents
  if (viewport === 'mobile' && /<head\b/i.test(html) && !/<meta\b[^<>]{0,512}name[ \t]*=[ \t]*["']viewport["']/i.test(html)) {
    issues.push({ kind: 'mobile-viewport-meta', line: 1, message: 'HTML <head> missing <meta name="viewport" content="width=device-width, initial-scale=1">' });
  }

  // 3. HID Recognition Over Recall & Screen-Reader Check: icon-only <button> without text or aria-label/title
  for (const b of extractTagBlocks(html, 'button')) {
    const attrs = b.attrs;
    const innerText = String(b.body || '').replace(/<[^<>]+>/g, '').trim();
    if (!innerText && !/\b(?:aria-label|aria-labelledby|title)\s*=/i.test(attrs)) {
      issues.push({ kind: 'hid-button-label', line: lineOfFast(b.startIndex), message: 'Icon-only <button> missing accessible label (aria-label or title)' });
    }
  }

  // 4. HID Form Ergonomics: interactive <input> missing accessible label (aria-label, aria-labelledby, title, or <label for>)
  const labelFors = new Set();
  const labelForRe = /<label\b[^<>]{0,512}\bfor[ \t]*=[ \t]*["']([^"']+)["']/gi;
  while ((m = labelForRe.exec(html)) !== null) labelFors.add(m[1]);
  const inputRe = /<input\b([^<>]*)>/gi;
  while ((m = inputRe.exec(html)) !== null) {
    const attrs = m[1] || '';
    const typeMatch = /\btype\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const inputType = typeMatch ? typeMatch[1].toLowerCase() : 'text';
    if (['hidden', 'submit', 'button', 'reset', 'image'].includes(inputType)) continue;
    const idMatch = /\bid\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const hasForLabel = idMatch && labelFors.has(idMatch[1]);
    if (!hasForLabel && !/\b(?:aria-label|aria-labelledby|title)\s*=/i.test(attrs)) {
      issues.push({ kind: 'hid-input-label', line: lineOfFast(m.index), message: `<input type="${inputType}"> missing <label for> or aria-label` });
    }
  }

  // 5. HID Motion Comfort: CSS animations/transitions without prefers-reduced-motion media query
  if (/(?:@keyframes\b|\banimation\s*:|\btransition\s*:)/i.test(html) && !/prefers-reduced-motion/i.test(html)) {
    issues.push({ kind: 'hid-reduced-motion', line: 1, message: 'CSS defines animations/transitions without a @media (prefers-reduced-motion: reduce) fallback' });
  }

  // 6. Document & Website Structural Hierarchy: <title> and single clear <h1> on full HTML documents
  if (/<head\b/i.test(html)) {
    const titleBlocks = extractTagBlocks(html, 'title');
    if (titleBlocks.length === 0 || !String(titleBlocks[0].body || '').trim()) {
      issues.push({ kind: 'html-missing-title', line: 1, message: 'HTML <head> missing a non-empty <title> element' });
    }
  }
  if (/<head\b/i.test(html) && /<body\b/i.test(html)) {
    const h1Matches = html.match(/<h1\b[^<>]*>/gi) || [];
    if (h1Matches.length === 0) {
      issues.push({ kind: 'hid-heading-hierarchy', line: 1, message: 'Full HTML document missing primary <h1> landmark heading' });
    } else if (h1Matches.length > 1) {
      issues.push({ kind: 'hid-heading-hierarchy', line: 1, message: `HTML document defines ${h1Matches.length} <h1> elements; isolate one primary <h1> per page` });
    }
  }

  // 7. Anti-"AI Slop" Placeholder & Boilerplate Copy Check (visible text only)
  const visibleText = stripTagBlocks(html, ['script', 'style', 'noscript'], { replacement: ' ' })
    .replace(/<[^<>]+>/g, ' ');
  const slopPatterns = [
    { re: /\blorem\s+ipsum\b/i, label: 'Lorem ipsum placeholder text' },
    { re: /\bdolor\s+sit\s+amet\b/i, label: 'Latin placeholder copy' },
    { re: /\[\s*your\s+(?:company|brand|product|tagline|name)\b[^\[\]\n]{0,128}\]/i, label: 'Unfilled template bracket placeholder' },
    { re: /\b(?:elevate\s+your\s+workflow|unleash\s+the\s+power\s+of\s+ai|insert\s+tagline\s+here)\b/i, label: 'Generic AI-slop filler copy' },
  ];
  for (const sp of slopPatterns) {
    if (sp.re.test(visibleText)) {
      issues.push({ kind: 'ai-slop-placeholder', line: 1, message: `${sp.label} detected in rendered page copy` });
      break;
    }
  }

  // 8. Stray Visible Modal/Overlay Check on initial cold render
  const dialogTagRe = /<dialog\b([^<>]*)>/gi;
  while ((m = dialogTagRe.exec(html)) !== null) {
    const attrs = m[1] || '';
    if (!/\bopen\b/i.test(attrs)) continue;
    if (!/\bhidden\b/i.test(attrs) && !/\bdata-initial-visible\s*=\s*["']true["']/i.test(attrs)) {
      issues.push({ kind: 'stray-visible-overlay', line: lineOfFast(m.index), message: '<dialog open> renders an unintended modal on initial load' });
    }
  }
  const openTagRe = /<([a-z0-9-]+)\b([^<>]*)>/gi;
  const dialogTagsToScan = new Set();
  const dialogCandidates = [];
  while ((m = openTagRe.exec(html)) !== null) {
    const attrs = m[2] || '';
    if (/\b(?:role\s*=\s*["']dialog["']|aria-modal\s*=\s*["']true["'])/i.test(attrs)) {
      const tagLower = m[1].toLowerCase();
      dialogTagsToScan.add(tagLower);
      dialogCandidates.push({ tagLower, startIndex: m.index, attrs });
    }
  }
  if (dialogTagsToScan.size > 0) {
    const blocksByPos = new Map();
    for (const blk of extractTagBlocks(html, Array.from(dialogTagsToScan))) {
      blocksByPos.set(blk.startIndex, blk);
    }
    for (const cand of dialogCandidates) {
      const blk = blocksByPos.get(cand.startIndex);
      if (!blk) continue;
      const attrs = cand.attrs;
      const inner = String(blk.body || '').replace(/<[^<>]+>/g, '').trim();
      const explicitlyHidden =
        /\bhidden\b/i.test(attrs) ||
        /\baria-hidden\s*=\s*["']true["']/i.test(attrs) ||
        /\bstyle\s*=\s*["'][^"']*display\s*:\s*none/i.test(attrs) ||
        /\bclass\s*=\s*["'][^"']*\b(?:hidden|is-hidden|d-none|sr-only|closed)\b/i.test(attrs);
      const explicitlyVisible = /\bstyle\s*=\s*["'][^"']*display\s*:\s*(?:block|flex|grid)/i.test(attrs);
      if (!explicitlyHidden && (explicitlyVisible || !inner) && !/\bdata-initial-visible\s*=\s*["']true["']/i.test(attrs)) {
        issues.push({
          kind: 'stray-visible-overlay',
          line: lineOfFast(cand.startIndex),
          message: 'Modal/dialog container appears visible or empty on initial render without hidden state',
        });
      }
    }
  }

  return issues;
}

function auditLocalHtmlImageAssets(htmlContent, htmlFilePath) {
  const html = String(htmlContent || '');
  const baseDir = path.dirname(htmlFilePath);
  const issues = [];
  const imgRe = /<img\b([^<>]*)>/gi;
  let m;
  while ((m = imgRe.exec(html)) !== null) {
    const attrs = m[1] || '';
    const srcMatch = /\bsrc\s*=\s*(?:["']([^"']*)["']|([^\s>]+))/i.exec(attrs);
    if (!srcMatch) continue;
    const rawSrc = String(srcMatch[1] ?? srcMatch[2] ?? '').trim();
    if (!rawSrc || rawSrc === '#' || /^(?:https?:|data:|blob:|\/\/|\/)/i.test(rawSrc)) continue;
    const cleanRel = rawSrc.split(/[?#]/)[0];
    if (!cleanRel) continue;
    const targetAsset = path.resolve(baseDir, cleanRel);
    if (!fs.existsSync(targetAsset)) {
      const line = html.slice(0, m.index).split('\n').length;
      issues.push({ kind: 'live-img-missing', line, message: `Broken local image asset: "${cleanRel}" not found relative to ${path.basename(htmlFilePath)}` });
    }
  }
  return issues;
}

const HEADLESS_CHROME_KEYCHAIN_ARGS = Object.freeze([
  '--use-mock-keychain',
  '--password-store=basic',
]);

function buildHeadlessChromeArgs(targetUrl, { profileDir, width = 1440, height = 900, viewport = 'desktop' } = {}) {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    ...HEADLESS_CHROME_KEYCHAIN_ARGS,
    `--user-data-dir=${profileDir}`,
    `--window-size=${width},${height}`,
    '--virtual-time-budget=1500',
    '--dump-dom',
    targetUrl,
  ];
  if (viewport === 'mobile') {
    args.splice(
      args.length - 2,
      0,
      '--user-agent=Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
    );
  }
  return args;
}

// Renders an HTML file or URL in Headless Chrome (desktop 1440x900 or mobile 390x844 viewport)
// and verifies inline <script> compilation, rendered DOM output, worktree CREW_PORT_BASE isolation, and UX/a11y checks.
function verifyLiveGlassSurface(targetPathOrUrl, options = {}) {
  const root = options.root || options.cwd || process.cwd();
  const env = options.env || process.env;
  const viewport = options.viewport === 'mobile' ? 'mobile' : 'desktop';
  const width = viewport === 'mobile' ? 390 : 1440;
  const height = viewport === 'mobile' ? 844 : 900;
  const worktreePortBase = resolveWorktreePortBase(env);

  let effectiveTarget = String(targetPathOrUrl || '').trim();
  if (!effectiveTarget && worktreePortBase !== null) {
    effectiveTarget = `http://127.0.0.1:${worktreePortBase}/`;
  }

  let isUrl = /^https?:\/\//i.test(effectiveTarget);
  let resolvedFile = null;
  let htmlContent = '';

  if (isUrl && !options.allowExternalPort) {
    const portCheck = checkWorktreeUrlPortIsolation(effectiveTarget, env);
    if (!portCheck.ok) {
      return {
        valid: false,
        exitCode: 1,
        surface: `${viewport}-glass`,
        viewport: `${width}x${height}`,
        worktreePortBase: portCheck.portBase,
        scriptsChecked: 0,
        domRendered: false,
        errors: [{ kind: 'worktree-port-mismatch', line: 1, message: portCheck.message }],
        warnings: [],
      };
    }
  }

  if (!isUrl) {
    resolvedFile = path.resolve(root, effectiveTarget);
    if (!effectiveTarget) {
      return {
        valid: false,
        exitCode: 1,
        surface: `${viewport}-glass`,
        viewport: `${width}x${height}`,
        ...(worktreePortBase !== null ? { worktreePortBase } : {}),
        scriptsChecked: 0,
        domRendered: false,
        errors: [{ line: 1, message: `File not found: ${targetPathOrUrl}` }],
        warnings: [],
      };
    }
    try {
      htmlContent = readRegularFileBounded(
        resolvedFile,
        1024 * 1024,
        path.basename(resolvedFile) || 'HTML file',
        root
      );
    } catch (err) {
      const msg = (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR' || /^Expected regular file/.test(err.message)))
        ? `File not found: ${targetPathOrUrl}`
        : (err && err.message ? err.message : `File not found: ${targetPathOrUrl}`);
      return {
        valid: false,
        exitCode: 1,
        surface: `${viewport}-glass`,
        viewport: `${width}x${height}`,
        ...(worktreePortBase !== null ? { worktreePortBase } : {}),
        scriptsChecked: 0,
        domRendered: false,
        errors: [{ line: 1, message: msg }],
        warnings: [],
      };
    }
  }

  const scriptRes = isUrl ? { valid: true, scriptsChecked: 0, errors: [] } : verifyHtmlInlineScripts(htmlContent, path.basename(resolvedFile));
  const uxWarnings = isUrl
    ? []
    : [
        ...auditStaticHtmlUxAndA11y(htmlContent, viewport),
        ...(options.skipAssetCheck ? [] : auditLocalHtmlImageAssets(htmlContent, resolvedFile)),
      ];

  if (!scriptRes.valid) {
    return {
      valid: false,
      exitCode: 1,
      surface: `${viewport}-vm.Script`,
      viewport: `${width}x${height}`,
      ...(worktreePortBase !== null ? { worktreePortBase } : {}),
      scriptsChecked: scriptRes.scriptsChecked,
      domRendered: false,
      errors: scriptRes.errors,
      warnings: uxWarnings,
    };
  }

  const chromeBin = findBrowserBinary(env);
  if (!chromeBin || options.skipBrowser) {
    return {
      valid: true,
      exitCode: 0,
      surface: `${viewport}-vm.Script`,
      viewport: `${width}x${height}`,
      ...(worktreePortBase !== null ? { worktreePortBase } : {}),
      scriptsChecked: scriptRes.scriptsChecked,
      domRendered: false,
      errors: [],
      warnings: uxWarnings,
    };
  }

  const targetUrl = isUrl ? effectiveTarget : `file://${resolvedFile}`;
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'hipster-chrome-'));
  try {
    const chromeArgs = buildHeadlessChromeArgs(targetUrl, {
      profileDir: tmpProfile,
      width,
      height,
      viewport,
    });
    const res = spawnSync(chromeBin, chromeArgs, {
      encoding: 'utf8',
      timeout: 12000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const dumpedDom = String(res.stdout || '').trim();
    const stderr = String(res.stderr || '');

    const runtimeErrors = [];
    // Detect uncaught JS errors emitted by Chrome headless console on stderr
    const consoleErrRe = /Uncaught (?:SyntaxError|ReferenceError|TypeError|Error):[^\n]+/g;
    let em;
    while ((em = consoleErrRe.exec(stderr)) !== null) {
      runtimeErrors.push({ line: 1, message: em[0].trim() });
    }

    const domRendered = dumpedDom.length > 0 && /<(?:html|body)\b/i.test(dumpedDom);
    const finalWarnings = isUrl && domRendered ? auditStaticHtmlUxAndA11y(dumpedDom, viewport) : uxWarnings;
    const valid = runtimeErrors.length === 0 && (domRendered || res.status === 0);
    return {
      valid,
      exitCode: typeof res.status === 'number' ? res.status : (valid ? 0 : 1),
      surface: `${viewport}-headless-chrome+vm.Script`,
      viewport: `${width}x${height}`,
      ...(worktreePortBase !== null ? { worktreePortBase } : {}),
      scriptsChecked: scriptRes.scriptsChecked,
      domRendered,
      domLength: dumpedDom.length,
      errors: runtimeErrors,
      warnings: finalWarnings,
    };
  } catch {
    return {
      valid: true,
      exitCode: 0,
      surface: `${viewport}-vm.Script`,
      viewport: `${width}x${height}`,
      ...(worktreePortBase !== null ? { worktreePortBase } : {}),
      scriptsChecked: scriptRes.scriptsChecked,
      domRendered: false,
      errors: [],
      warnings: uxWarnings,
    };
  } finally {
    try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch {}
  }
}

// Probes a loopback Electron / Chromium Desktop CDP port (defaults to CREW_PORT_BASE when set, else 9222) and lists live targets.
function probeDesktopCdpPort(port, timeoutMs = 1500, env = process.env) {
  return new Promise((resolve) => {
    const portBase = resolveWorktreePortBase(env);
    const hasExplicitPort = port !== undefined && port !== null && port !== '';
    const p = hasExplicitPort ? (Number(port) || 9222) : (portBase !== null ? portBase : 9222);
    if (portBase !== null && (p < portBase || p > portBase + WORKTREE_PORT_SLOT_SIZE - 1)) {
      resolve({
        reachable: false,
        port: p,
        worktreePortBase: portBase,
        portIsolated: false,
        error: `Worktree port isolation violation: desktop CDP port ${p} is outside allocated CREW_PORT_BASE range ${portBase}-${portBase + WORKTREE_PORT_SLOT_SIZE - 1}.`,
        targetCount: 0,
        targets: [],
      });
      return;
    }
    const baseMeta = portBase !== null ? { worktreePortBase: portBase, portIsolated: true } : {};
    const req = http.get({ host: '127.0.0.1', port: p, path: '/json/list', timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try {
          const targets = JSON.parse(body);
          if (Array.isArray(targets)) {
            resolve({
              reachable: true,
              port: p,
              ...baseMeta,
              targetCount: targets.length,
              targets: targets.slice(0, 8).map((t) => ({
                type: String(t.type || 'page'),
                title: sanitizeText(String(t.title || ''), 80),
              })),
            });
            return;
          }
        } catch {}
        resolve({ reachable: false, port: p, ...baseMeta, targetCount: 0, targets: [] });
      });
    });
    req.on('error', () => resolve({ reachable: false, port: p, ...baseMeta, targetCount: 0, targets: [] }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ reachable: false, port: p, ...baseMeta, targetCount: 0, targets: [] });
    });
  });
}

// ---------------------------------------------------------------------------
// Project Store (.hipster.json) & 5-Character Crew Interop
// ---------------------------------------------------------------------------

function localProjectFile(root = process.cwd(), env = process.env) {
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const key = createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 16);
  const name = path.basename(path.resolve(root)).replace(/[^\w.-]/g, '_') || 'project';
  return path.join(base, 'hipster', 'projects', `${name}-${key}.json`);
}

function sharedProjectFile(root = process.cwd()) {
  return path.join(root, '.hipster.json');
}

function setGitExclude(root, excluded) {
  try {
    const excludeFile = path.join(root, '.git', 'info', 'exclude');
    if (!fs.existsSync(path.dirname(excludeFile))) return;
    assertNoAncestorSymlinks(excludeFile, '.git/info/exclude', root);
    let current = '';
    try { current = readRegularFileBounded(excludeFile, 256 * 1024, '.git/info/exclude', root); } catch { /* empty */ }
    const lines = current.split('\n').filter((l) => l.trim() !== '.hipster.json');
    if (excluded) lines.push('.hipster.json');
    atomicWriteFile(excludeFile, lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n', 0o644);
  } catch { /* best-effort */ }
}

function readProjectConfig(root = process.cwd(), env = process.env) {
  const localFile = localProjectFile(root, env);
  const sharedFile = sharedProjectFile(root);
  try {
    if (fs.existsSync(localFile)) {
      const localCfg = sanitizeProjectConfig(JSON.parse(readRegularFileBounded(localFile, 256 * 1024, 'local .hipster.json')));
      if (localCfg.shared === false) return localCfg;
    }
  } catch { /* fall through */ }
  try {
    if (fs.existsSync(sharedFile)) {
      return sanitizeProjectConfig(JSON.parse(readRegularFileBounded(sharedFile, 256 * 1024, '.hipster.json', root)));
    }
  } catch { /* fall through */ }
  return null;
}

function syncPersonaAssets(root = process.cwd(), persona = DEFAULT_PERSONA) {
  const p = normalizePersona(persona) || DEFAULT_PERSONA;
  const assetsDir = path.join(root, 'assets');
  const heroSrc = path.join(assetsDir, `hero-${p}.png`);
  if (!fs.existsSync(heroSrc)) return false;
  const pairs = [
    [`hero-${p}.png`, 'hero.png'],
    [`logo-${p}.png`, 'logo.png'],
    [`logo-${p}-dark.png`, 'logo-dark.png'],
    [`badge-${p}.png`, 'badge.png'],
    [`badge-${p}.svg`, 'badge.svg'],
    [`badge-${p}-dark.png`, 'badge-dark.png'],
    [`badge-${p}-dark.svg`, 'badge-dark.svg'],
    [`seal-${p}.png`, 'seal.png'],
    [`seal-${p}.svg`, 'seal.svg'],
    [`seal-${p}-light.png`, 'seal-light.png'],
    [`seal-${p}-light.svg`, 'seal-light.svg'],
    [`seal-${p}-dark.png`, 'seal-dark.png'],
    [`seal-${p}-dark.svg`, 'seal-dark.svg'],
  ];
  for (const [srcName, dstName] of pairs) {
    const s = path.join(assetsDir, srcName);
    const d = path.join(assetsDir, dstName);
    try {
      if (fs.existsSync(s)) fs.copyFileSync(s, d);
    } catch {}
  }
  const favSrc = path.join(assetsDir, 'icons', `favicon-${p}.ico`);
  try {
    if (fs.existsSync(favSrc)) {
      fs.copyFileSync(favSrc, path.join(assetsDir, 'favicon.ico'));
      fs.copyFileSync(favSrc, path.join(root, 'favicon.ico'));
    }
  } catch {}
  return true;
}

function writeProjectConfig(root = process.cwd(), patch = {}, env = process.env) {
  const existing = readProjectConfig(root, env) || sanitizeProjectConfig({});
  const nextInvariants = patch.designInvariants !== undefined
    ? patch.designInvariants
    : (patch.addInvariant ? [...(existing.designInvariants || []), patch.addInvariant] : existing.designInvariants);
  const nextFriction = patch.frictionRemoved !== undefined
    ? patch.frictionRemoved
    : (patch.addFriction ? [...(existing.frictionRemoved || []), patch.addFriction] : existing.frictionRemoved);
  const nextProofs = patch.liveProofs !== undefined
    ? patch.liveProofs
    : (patch.addProof ? [...(existing.liveProofs || []), patch.addProof] : existing.liveProofs);

  const merged = sanitizeProjectConfig({
    shared: patch.shared !== undefined ? patch.shared : existing.shared,
    persona: patch.persona !== undefined ? patch.persona : existing.persona,
    activeFlow: patch.activeFlow !== undefined ? patch.activeFlow : existing.activeFlow,
    glassStatus: patch.glassStatus !== undefined ? patch.glassStatus : existing.glassStatus,
    brand: patch.brand !== undefined ? patch.brand : existing.brand,
    brandMode: patch.brandMode !== undefined ? patch.brandMode : existing.brandMode,
    designInvariants: nextInvariants,
    frictionRemoved: nextFriction,
    liveProofs: nextProofs,
  });

  const localFile = localProjectFile(root, env);
  const sharedFile = sharedProjectFile(root);

  if (merged.shared === false) {
    fs.mkdirSync(path.dirname(localFile), { recursive: true, mode: 0o700 });
    atomicWriteJson(localFile, merged, 0o600);
    try { if (fs.existsSync(sharedFile)) fs.unlinkSync(sharedFile); } catch { /* ignore */ }
    try {
      execFileSync('git', ['rm', '--cached', '-f', '.hipster.json'], { cwd: root, stdio: 'ignore', timeout: 1500 });
    } catch { /* not tracked */ }
    setGitExclude(root, true);
  } else {
    setGitExclude(root, false);
    atomicWriteJson(sharedFile, merged, 0o644);
    try { if (fs.existsSync(localFile)) fs.unlinkSync(localFile); } catch { /* ignore */ }
  }
  if (patch.persona !== undefined) {
    syncPersonaAssets(root, merged.persona);
  }
  return merged;
}

function readCrewPeerStores(root = process.cwd(), env = process.env) {
  const peers = {};
  const registry = loadPersonaRegistry(env);
  for (const desc of registry.personas) {
    if (desc.id === 'hipster') continue;
    const fp = path.join(root, desc.storeFile);
    try {
      const parsed = JSON.parse(readRegularFileBounded(fp, 256 * 1024, desc.storeFile, root));
      if (isPlainObject(parsed)) peers[desc.id] = parsed;
    } catch { /* ignore missing/malformed peer store */ }
  }
  const inboxPath = path.join(root, RAINMAKER_INBOX_FILE);
  let inboxPending = 0;
  try {
    const raw = readRegularFileBounded(inboxPath, 512 * 1024, RAINMAKER_INBOX_FILE, root);
    for (const line of raw.split('\n')) {
      const t = line.trim();
      if (!t.startsWith('{')) continue;
      try {
        const item = JSON.parse(t);
        if (isPlainObject(item) && (!item.status || item.status === 'pending' || item.status === 'proposed')) {
          inboxPending++;
        }
      } catch {}
    }
  } catch {}
  return { peers, inboxPending };
}

function formatCrewContext(root = process.cwd(), env = process.env) {
  const { peers, inboxPending } = readCrewPeerStores(root, env);
  const parts = [];
  if (peers.headhoncho) {
    const hh = peers.headhoncho;
    const mode = sanitizeText(String(hh.mode || hh.posture || 'chief-of-staff'), 24);
    const decisions = Array.isArray(hh.decisions) ? hh.decisions.length : (Number(hh.decisionCount) || 0);
    parts.push(`HeadHoncho(Mike): mode=${mode} (${decisions} decisions)`);
  }
  if (peers.rainmaker) {
    const rm = peers.rainmaker;
    const outcome = sanitizeText(String(rm.activeOutcome || rm.northStar || 'active'), 60);
    const cut = sanitizeText(String(Array.isArray(rm.cutline) ? rm.cutline.slice(0, 2).join(', ') : (rm.cutline || '')), 50);
    parts.push(`RainMaker(Val): ${outcome}${cut ? ` [cut: ${cut}]` : ''}${inboxPending > 0 ? ` (${inboxPending} inbox)` : ''}`);
  } else if (inboxPending > 0) {
    parts.push(`RainMaker Inbox: ${inboxPending} pending proposal(s)`);
  }
  if (peers.propellerhead) {
    const ph = peers.propellerhead;
    const inv = sanitizeText(String(Array.isArray(ph.invariants) && ph.invariants[0] ? (ph.invariants[0].rule || ph.invariants[0]) : (ph.activeInvariant || '')), 60);
    const task = sanitizeText(String(ph.activeSlice || ph.rootMechanism || ''), 50);
    if (inv || task) parts.push(`PropellerHead(Danny): ${[inv && `inv:${inv}`, task && `focus:${task}`].filter(Boolean).join(' ')}`);
  }
  if (peers.neckbeard) {
    const nb = peers.neckbeard;
    const load = sanitizeText(String(nb.load || 'armed'), 50);
    parts.push(`NeckBeard(Larry): load:${load}`);
  }
  if (peers.edgelord) {
    const el = peers.edgelord;
    const rawOpen = el.openFaults ?? el.openBreaches ?? (Array.isArray(el.faults) ? el.faults.length : (Array.isArray(el.breaches) ? el.breaches.length : 0));
    const br = Number(rawOpen) || 0;
    parts.push(`EdgeLord(Ronnie): ${br} open breach(es)`);
  }
  if (peers.infrasmith) {
    const is = peers.infrasmith;
    const status = is.rollbackReady === false
      ? 'rollback=NO'
      : (is.rollbackReady === true ? 'rollback=OK' : sanitizeText(String(is.status || is.deployStatus || 'armed'), 24));
    parts.push(`InfraSmith(Zack): ${status}`);
  }
  if (peers.storyteller) {
    const st = peers.storyteller;
    const status = sanitizeText(String(st.status || st.activeCampaign || st.positioning || 'armed'), 28);
    parts.push(`StoryTeller(Nate): ${status}`);
  }
  if (peers.cloutchaser) {
    const cc = peers.cloutchaser;
    const status = cc.safeToPublish === false
      ? 'publish=HOLD'
      : sanitizeText(String(cc.status || cc.activeCampaign || (cc.safeToPublish === true ? 'publish=OK' : 'armed')), 28);
    parts.push(`CloutChaser(Vic): ${status}`);
  }
  if (peers.userchamp) {
    const uc = peers.userchamp;
    const status = uc.reproVerified === true
      ? 'repro=YES'
      : sanitizeText(String(uc.status || uc.activeQueue || 'armed'), 28);
    parts.push(`UserChamp(Ray): ${status}`);
  }
  if (peers.redline) {
    const rl = peers.redline;
    const status = sanitizeText(String(rl.policyStatus || rl.status || 'armed'), 24);
    parts.push(`RedLine(Jules): policy=${status}`);
  }
  if (peers.measureup) {
    const mu = peers.measureup;
    const status = sanitizeText(String(mu.marginStatus || mu.status || 'armed'), 24);
    parts.push(`MeasureUp(Dave): margin=${status}`);
  }
  if (peers.dealmaker) {
    const dm = peers.dealmaker;
    const status = sanitizeText(String(dm.pipelineStatus || dm.status || dm.activeCampaign || 'armed'), 28);
    parts.push(`DealMaker(Quinn): ${status}`);
  }
  return parts.length > 0 ? `Crew Peers [active] ${parts.join(' | ')}` : '';
}

function appendCrewInboxProposal(root = process.cwd(), proposal = {}) {
  const cleanSummary = sanitizeText(String(proposal.summary || proposal.title || ''), 160);
  if (!cleanSummary) return null;
  const personaKey = normalizePersona(proposal.persona) || 'samuel';
  const record = {
    id: sanitizeText(String(proposal.id || `hp-${Date.now().toString(36)}`), 32),
    timestampIso: new Date().toISOString(),
    from: 'hipster',
    persona: personaKey === 'samantha' ? 'Slick Sammy (Samantha)' : 'Slick Sammy (Samuel)',
    kind: ['ux-friction', 'dx-ergonomics', 'a11y-gap', 'glass-failure', 'state-missing'].includes(proposal.kind)
      ? proposal.kind
      : 'ux-friction',
    boundary: sanitizeText(String(proposal.boundary || ''), 80),
    ePatch: sanitizeText(String(proposal.ePatch || ''), 48),
    summary: cleanSummary,
    status: 'pending',
  };
  const fp = path.join(root, RAINMAKER_INBOX_FILE);
  appendNoFollow(fp, JSON.stringify(record) + '\n', RAINMAKER_INBOX_FILE, 0o600, root);
  return record;
}

// ---------------------------------------------------------------------------
// Local User Taste Profile (~/.config/hipster/taste-profile.json) & Anti-Rut
// ---------------------------------------------------------------------------

function tasteProfilePath(env = process.env) {
  if (env.HIPSTER_TASTE_PATH) return env.HIPSTER_TASTE_PATH;
  return path.join(configBase(env), 'hipster', 'taste-profile.json');
}

function sanitizeDirectionEntry(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const direction = sanitizeText(raw, 140);
    if (!direction) return null;
    return {
      direction,
      surface: 'website',
      motif: '',
      polarity: 'adaptive',
      typography: '',
      recordedAt: new Date().toISOString(),
    };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const direction = sanitizeText(String(raw.direction || ''), 140);
  if (!direction) return null;
  const surfaceRaw = String(raw.surface || 'website').trim().toLowerCase();
  const polarityRaw = String(raw.polarity || 'adaptive').trim().toLowerCase();
  return {
    direction,
    surface: ALLOWED_SURFACES.has(surfaceRaw) ? surfaceRaw : 'website',
    motif: sanitizeText(String(raw.motif || ''), 60),
    polarity: ALLOWED_POLARITIES.has(polarityRaw) ? polarityRaw : 'adaptive',
    typography: sanitizeText(String(raw.typography || ''), 80),
    recordedAt: sanitizeText(String(raw.recordedAt || new Date().toISOString()), 40),
  };
}

function parseDirectionRecordInput(rawText) {
  const parts = String(rawText || '').split('|').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const entry = {
    direction: parts[0],
    surface: 'website',
    motif: '',
    polarity: 'adaptive',
    typography: '',
  };
  for (const part of parts.slice(1)) {
    const kv = part.match(/^([a-zA-Z_-]+)\s*[:=]\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const val = kv[2].trim();
    if (key === 'surface') entry.surface = val.toLowerCase();
    else if (key === 'motif' || key === 'style') entry.motif = val;
    else if (key === 'polarity' || key === 'mode') entry.polarity = val.toLowerCase();
    else if (key === 'type' || key === 'typography' || key === 'font') entry.typography = val;
  }
  return sanitizeDirectionEntry(entry);
}

function sanitizeTasteProfile(raw = {}) {
  const recentRaw = Array.isArray(raw.recentDirections) ? raw.recentDirections : [];
  const recentDirections = [];
  for (const item of recentRaw) {
    const clean = sanitizeDirectionEntry(item);
    if (clean) recentDirections.push(clean);
  }
  return {
    version: 1,
    inclinations: sanitizeStringList(raw.inclinations, 20, 120),
    avoids: sanitizeStringList(raw.avoids, 20, 120),
    references: sanitizeStringList(raw.references, 16, 120),
    recentDirections: recentDirections.slice(-12),
    updatedAt: sanitizeText(String(raw.updatedAt || ''), 40) || new Date().toISOString(),
  };
}

function readTasteProfile(env = process.env) {
  const fp = tasteProfilePath(env);
  try {
    const parsed = JSON.parse(readRegularFileBounded(fp, 256 * 1024, 'taste-profile.json'));
    if (isPlainObject(parsed)) {
      return sanitizeTasteProfile(parsed);
    }
  } catch { /* fall back to empty profile */ }
  return sanitizeTasteProfile({});
}

function writeTasteProfile(patch = {}, env = process.env) {
  const fp = tasteProfilePath(env);
  const base = patch.reset ? sanitizeTasteProfile({}) : readTasteProfile(env);

  const removeCI = (arr, val) => {
    const needle = sanitizeText(String(val || ''), 120).toLowerCase();
    return arr.filter((x) => x.toLowerCase() !== needle);
  };

  let inclinations = patch.inclinations !== undefined ? patch.inclinations : [...base.inclinations];
  if (patch.addInclination) inclinations = [...inclinations, patch.addInclination];
  if (patch.removeInclination) inclinations = removeCI(inclinations, patch.removeInclination);

  let avoids = patch.avoids !== undefined ? patch.avoids : [...base.avoids];
  if (patch.addAvoid) avoids = [...avoids, patch.addAvoid];
  if (patch.removeAvoid) avoids = removeCI(avoids, patch.removeAvoid);

  let references = patch.references !== undefined ? patch.references : [...base.references];
  if (patch.addReference) references = [...references, patch.addReference];
  if (patch.removeReference) references = removeCI(references, patch.removeReference);

  let recentDirections = patch.recentDirections !== undefined ? patch.recentDirections : [...base.recentDirections];
  if (patch.recordDirection) {
    const entry = typeof patch.recordDirection === 'string'
      ? parseDirectionRecordInput(patch.recordDirection)
      : sanitizeDirectionEntry(patch.recordDirection);
    if (entry) recentDirections = [...recentDirections, entry];
  }

  const next = sanitizeTasteProfile({
    inclinations,
    avoids,
    references,
    recentDirections,
    updatedAt: new Date().toISOString(),
  });

  atomicWriteJson(fp, next, 0o600);
  return next;
}

function detectStylisticRut(profile = {}) {
  const recent = Array.isArray(profile.recentDirections) ? profile.recentDirections.slice(-4) : [];
  const repeatedMotifs = [];
  const repeatedTypography = [];
  const repeatedPolarities = [];

  if (recent.length >= 2) {
    const lastTwo = recent.slice(-2);
    const m0 = String(lastTwo[0].motif || '').trim().toLowerCase();
    const m1 = String(lastTwo[1].motif || '').trim().toLowerCase();
    if (m0 && m0 === m1) repeatedMotifs.push(lastTwo[1].motif);

    const t0 = String(lastTwo[0].typography || '').trim().toLowerCase();
    const t1 = String(lastTwo[1].typography || '').trim().toLowerCase();
    if (t0 && t0 === t1) repeatedTypography.push(lastTwo[1].typography);
  }

  if (recent.length >= 3) {
    const motifCounts = new Map();
    const typeCounts = new Map();
    for (const r of recent) {
      const m = String(r.motif || '').trim();
      if (m) motifCounts.set(m.toLowerCase(), (motifCounts.get(m.toLowerCase()) || 0) + 1);
      const t = String(r.typography || '').trim();
      if (t) typeCounts.set(t.toLowerCase(), (typeCounts.get(t.toLowerCase()) || 0) + 1);
    }
    for (const r of recent) {
      const m = String(r.motif || '').trim();
      if (m && (motifCounts.get(m.toLowerCase()) || 0) >= 3 && !repeatedMotifs.some((x) => x.toLowerCase() === m.toLowerCase())) {
        repeatedMotifs.push(m);
      }
      const t = String(r.typography || '').trim();
      if (t && (typeCounts.get(t.toLowerCase()) || 0) >= 3 && !repeatedTypography.some((x) => x.toLowerCase() === t.toLowerCase())) {
        repeatedTypography.push(t);
      }
    }

    const lastThreePol = recent.slice(-3).map((r) => String(r.polarity || '').trim().toLowerCase());
    if (lastThreePol[0] && lastThreePol[0] !== 'adaptive' && lastThreePol.every((p) => p === lastThreePol[0])) {
      repeatedPolarities.push(lastThreePol[0]);
    }
  }

  const rotateAwayFrom = [
    ...repeatedMotifs.map((m) => `motif:${m}`),
    ...repeatedTypography.map((t) => `type:${t}`),
    ...repeatedPolarities.map((p) => `polarity:${p}`),
  ];
  const inRut = rotateAwayFrom.length > 0;
  const warning = inRut
    ? `Repeated ${rotateAwayFrom.join(', ')} in recent designs — rotate motif, typography pairing, and layout cadence; offer 1 taste-aligned option + 1 fresh stretch option.`
    : '';
  return { inRut, repeatedMotifs, repeatedTypography, repeatedPolarities, rotateAwayFrom, warning };
}

function formatTasteContext(env = process.env) {
  const profile = readTasteProfile(env);
  const hasAny = profile.inclinations.length > 0
    || profile.avoids.length > 0
    || profile.references.length > 0
    || profile.recentDirections.length > 0;
  if (!hasAny) return '';

  const parts = [];
  if (profile.inclinations.length > 0) parts.push(`likes[${profile.inclinations.slice(0, 4).join(', ')}]`);
  if (profile.avoids.length > 0) parts.push(`avoids[${profile.avoids.slice(0, 4).join(', ')}]`);
  if (profile.references.length > 0) parts.push(`refs[${profile.references.slice(0, 3).join(', ')}] (synthesize, never clone)`);
  if (profile.recentDirections.length > 0) {
    const lastTwo = profile.recentDirections.slice(-2).map((d) => d.motif || d.direction);
    parts.push(`recent[${lastTwo.join(' -> ')}]`);
  }
  const lines = [`User Taste Profile: ${parts.join(' | ')}`];
  const rut = detectStylisticRut(profile);
  if (rut.inRut) lines.push(`Anti-Rut Guard: ${rut.warning}`);
  return lines.join('\n');
}

function formatTasteSummary(env = process.env) {
  const profile = readTasteProfile(env);
  const rut = detectStylisticRut(profile);
  const lines = [
    'Hipster User Taste Profile (Local — ~/.config/hipster/taste-profile.json)',
    '─'.repeat(72),
    `  Inclinations (${profile.inclinations.length}) : ${profile.inclinations.join(', ') || 'none recorded yet (/hipster taste like <cue>)'}`,
    `  Hard Avoids  (${profile.avoids.length}) : ${profile.avoids.join(', ') || 'none recorded yet (/hipster taste avoid <cue>)'}`,
    `  References   (${profile.references.length}) : ${profile.references.join(', ') || 'none recorded yet (/hipster taste ref <cue>)'}`,
    `  Recent Runs  (${profile.recentDirections.length}) : ${profile.recentDirections.slice(-4).map((d) => `${d.direction}${d.motif ? ` [${d.motif}/${d.polarity}]` : ''}`).join(' -> ') || 'none recorded yet (/hipster taste record <direction>)'}`,
    `  Anti-Rut Status  : ${rut.inRut ? `ROTATE (${rut.warning})` : 'Fresh — offer aligned options + 1 stretch direction on greenfield designs'}`,
    '─'.repeat(72),
  ];
  return lines.join('\n');
}

function formatProjectContext(root = process.cwd(), env = process.env, options = {}) {
  const cfg = readProjectConfig(root, env);
  const lines = [];
  if (cfg) {
    const mode = cfg.shared === false ? 'local' : '.hipster.json, shared';
    lines.push(`Hipster Store (${mode}) • Persona: ${personaDisplayName(cfg.persona)} • Glass: ${cfg.glassStatus}`);
    if (cfg.activeFlow) lines.push(`Active UX/DX Flow: ${cfg.activeFlow}`);
    if (Array.isArray(cfg.designInvariants) && cfg.designInvariants.length > 0) {
      lines.push(`Design Invariants [${cfg.designInvariants.length}]: ${cfg.designInvariants.slice(0, 3).join(' | ')}`);
    }
    if (Array.isArray(cfg.liveProofs) && cfg.liveProofs.length > 0) {
      const last = cfg.liveProofs[cfg.liveProofs.length - 1];
      lines.push(`Latest Glass Proof [${cfg.liveProofs.length} total]: ${last.flow} (${last.surface} -> ${last.status})`);
    }
  } else {
    lines.push('Hipster Store: uninitialized (/hipster verify | persona | brand | memory)');
  }
  if (cfg && cfg.brand) {
    const brandLine = formatBrandContext(cfg.brand, cfg.brandMode || 'strict', env);
    if (brandLine) lines.push(brandLine);
  }
  const tasteLine = formatTasteContext(env);
  if (tasteLine) lines.push(tasteLine);
  const portBase = resolveWorktreePortBase(env);
  if (portBase !== null) {
    lines.push(`Worktree Port Base: CREW_PORT_BASE=${portBase} (slot ${portBase}-${portBase + WORKTREE_PORT_SLOT_SIZE - 1}; bind live servers here, never :3000/:1420)`);
  }
  lines.push(formatToolingSummaryLine(env));
  lines.push(formatRuntimeToolingLine(root, env));
  if (options.includeCrew !== false) {
    const crew = formatCrewContext(root, env);
    if (crew) lines.push(crew);
  }
  return lines.join('\n').slice(0, CONTEXT_BUDGET);
}

function formatGainSummary(root = process.cwd(), env = process.env) {
  const cfg = readProjectConfig(root, env) || sanitizeProjectConfig({});
  const guard = readGuardStats(env);
  const htmlVerify = verifyFileOrDirScripts('', root);
  const toolingLine = formatToolingSummaryLine(env);
  const crew = formatCrewContext(root) || 'No sibling Crew stores active in this workspace';
  const taste = readTasteProfile(env);
  const rut = detectStylisticRut(taste);
  const tasteSummary = `${taste.inclinations.length} inclination(s), ${taste.avoids.length} avoid(s), ${taste.references.length} ref(s), ${taste.recentDirections.length} recent • ${rut.inRut ? 'ROTATE (' + rut.rotateAwayFrom.join(', ') + ')' : 'anti-rut fresh'}`;
  const brandSummary = cfg.brand
    ? `${cfg.brand} (${cfg.brandMode || 'strict'})`
    : 'unbound (flexible art direction + user taste active)';
  return [
    `Hipster (Slick Sammy) UX/DX & Live-Glass Scoreboard`,
    '─'.repeat(72),
    `  Persona & Store     : ${personaDisplayName(cfg.persona)} (${cfg.shared === false ? 'local store' : '.hipster.json shared'})`,
    `  Active Flow         : ${cfg.activeFlow}`,
    `  Glass Status        : ${cfg.glassStatus}`,
    `  Active Brand Kit    : ${brandSummary}`,
    `  Design Invariants   : ${cfg.designInvariants.length} active`,
    `  User Taste Profile  : ${tasteSummary}`,
    `  Friction Removed    : ${cfg.frictionRemoved.length} recorded item(s)`,
    `  Live-Glass Proofs   : ${cfg.liveProofs.length} proof(s) • HTML scan: ${htmlVerify.filesChecked} file(s), ${htmlVerify.scriptsChecked} inline <script>(s), ${htmlVerify.errors.length} error(s)`,
    `  PreToolUse Catches  : ${guard.total || 0} blocked write(s)`,
    `  Validation Stack    : ${toolingLine}`,
    `  5-Character Crew    : ${crew}`,
    '─'.repeat(72),
  ].join('\n');
}

module.exports = {
  verifyHtmlInlineScripts,
  verifyFileOrDirScripts,
  HEADLESS_CHROME_KEYCHAIN_ARGS,
  buildHeadlessChromeArgs,
  verifyLiveGlassSurface,
  auditStaticHtmlUxAndA11y,
  auditLocalHtmlImageAssets,
  parseCssColor,
  compositeRgbaOver,
  compositeBackgroundChain,
  relativeLuminance,
  computeContrastRatio,
  LIVE_GLASS_AUDIT_SCRIPT,
  resolveWorktreePortBase,
  checkWorktreeUrlPortIsolation,
  probeDesktopCdpPort,
  findExecutableOnPath,
  findExecutablesOnPath,
  findBrowserBinary,
  detectSyncedDataset,
  detectGlassTooling,
  writeEnvironmentManifest,
  readEnvironmentManifest,
  environmentManifestPath,
  formatToolingSummaryLine,
  resolveRuntimeToolingPolicy,
  formatRuntimeToolingLine,
  listHtmlFiles,
  sanitizeText,
  sanitizeProjectConfig,
  checkHipsterJson,
  checkCrewStoreJson,
  readProjectConfig,
  writeProjectConfig,
  syncPersonaAssets,
  localProjectFile,
  sharedProjectFile,
  tasteProfilePath,
  sanitizeTasteProfile,
  parseDirectionRecordInput,
  readTasteProfile,
  writeTasteProfile,
  detectStylisticRut,
  formatTasteContext,
  formatTasteSummary,
  readCrewPeerStores,
  formatCrewContext,
  appendCrewInboxProposal,
  formatProjectContext,
  formatGainSummary,
  DIAGRAM_TYPES,
  verifyDiagramContent,
  verifyDiagramFile,
  extractLegacyDiagram,
  extractLegacyDiagramFile,
  formatDiagramTypesSummary,
  CREW_PEER_FILES,
  RAINMAKER_INBOX_FILE,
  MAX_JSONL_LINE_BYTES,
  WORKTREE_PORT_SLOT_SIZE,
  MAX_UX_REVIEW_ROUNDS,
  ALLOWED_GLASS_STATUS,
  ALLOWED_SURFACES,
  ALLOWED_POLARITIES,
  DEFAULT_INVARIANTS,
};

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    if (args.includes('--gain')) {
      process.stdout.write(formatGainSummary(process.cwd()) + '\n');
    } else if (args.includes('--taste')) {
      process.stdout.write(formatTasteSummary(process.env) + '\n');
    } else if (args.includes('--tooling')) {
      process.stdout.write(JSON.stringify(detectGlassTooling(), null, 2) + '\n');
    } else if (args.includes('--audit-script')) {
      process.stdout.write(LIVE_GLASS_AUDIT_SCRIPT + '\n');
    } else if (args.includes('--verify-dom') || args.includes('--verify-mobile')) {
      const isMobile = args.includes('--verify-mobile');
      const target = args.find((a) => !a.startsWith('-')) || '';
      const res = verifyLiveGlassSurface(target, { viewport: isMobile ? 'mobile' : 'desktop', env: process.env });
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      process.exitCode = res.valid ? 0 : 1;
    } else if (args.includes('--verify-desktop')) {
      const portArg = args.find((a) => /^\d+$/.test(a));
      const res = await probeDesktopCdpPort(portArg ? Number(portArg) : undefined, 1500, process.env);
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      if (res.portIsolated === false) process.exitCode = 1;
    } else if (args.includes('--diagram-types')) {
      process.stdout.write(formatDiagramTypesSummary(process.cwd(), process.env) + '\n');
    } else if (args.includes('--import-diagram')) {
      const target = args.find((a) => !a.startsWith('-')) || '';
      const res = extractLegacyDiagramFile(target, process.cwd());
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      process.exitCode = res.valid ? 0 : 1;
    } else if (args.includes('--verify-diagram')) {
      const target = args.find((a) => !a.startsWith('-')) || '';
      const cfg = readProjectConfig(process.cwd(), process.env);
      const prof = cfg && cfg.brand ? readBrandProfile(cfg.brand, process.env) : null;
      const mode = (cfg && cfg.brandMode) || 'strict';
      const res = verifyDiagramFile(target, process.cwd(), {
        brandProfile: prof,
        brandMode: mode,
        verifyHtmlInlineScripts,
      });
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      process.exitCode = res.valid ? 0 : 1;
    } else if (args.includes('--verify-brand')) {
      const target = args.find((a) => !a.startsWith('-')) || '';
      const cfg = readProjectConfig(process.cwd(), process.env);
      const prof = cfg && cfg.brand ? readBrandProfile(cfg.brand, process.env) : null;
      const mode = (cfg && cfg.brandMode) || 'strict';
      const res = verifyArtifactFileAgainstBrand(target, prof, mode, process.cwd());
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      process.exitCode = res.valid ? 0 : 1;
    } else if (args.includes('--verify')) {
      const target = args.find((a) => !a.startsWith('-')) || '';
      if (/\.svg$/i.test(target)) {
        const cfg = readProjectConfig(process.cwd(), process.env);
        const prof = cfg && cfg.brand ? readBrandProfile(cfg.brand, process.env) : null;
        const mode = (cfg && cfg.brandMode) || 'strict';
        const res = verifyDiagramFile(target, process.cwd(), {
          brandProfile: prof,
          brandMode: mode,
          verifyHtmlInlineScripts,
        });
        process.stdout.write(JSON.stringify(res, null, 2) + '\n');
        process.exitCode = res.valid ? 0 : 1;
      } else if (/\.(?:pptx|potx|docx|dotx|pdf)$/i.test(target)) {
        const cfg = readProjectConfig(process.cwd(), process.env);
        const prof = cfg && cfg.brand ? readBrandProfile(cfg.brand, process.env) : null;
        const mode = (cfg && cfg.brandMode) || 'strict';
        const res = verifyArtifactFileAgainstBrand(target, prof, mode, process.cwd());
        process.stdout.write(JSON.stringify(res, null, 2) + '\n');
        process.exitCode = res.valid ? 0 : 1;
      } else {
        const res = verifyFileOrDirScripts(target, process.cwd());
        process.stdout.write(JSON.stringify(res, null, 2) + '\n');
        process.exitCode = res.valid ? 0 : 1;
      }
    } else {
      process.stdout.write(formatProjectContext(process.cwd()) + '\n');
    }
  })();
}

#!/usr/bin/env node
'use strict';
// Hipster Cross-Platform Local Tooling Installer (macOS / Linux / Windows).
// Explicit, user-invoked installer for optional graph, browser-a11y, visual-svg,
// cli-proof, and docs-visual binaries. Never invoked automatically by hooks or engine/.
// Security invariants:
//   - shell: false everywhere (strict argument arrays, zero shell-piped remote installers)
//   - scrubbed child environment (strips NODE_OPTIONS, LD_PRELOAD, DYLD_*, BASH_ENV, etc.)
//   - SHA-256 verified prebuilt GitHub release downloads (HTTPS allowlist + symlink-safe atomic writes)
//   - supports --check/--list, --dry-run, --category, --tools, --platform, --no-sudo, --fail-fast, --json

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  resolveWinPathExts,
  writeAtomicNoFollow,
} = require('../lib/fs-safe');
const { getHomeDir, getCrewConfigDir } = require('../hooks/ensemble');
const { readGraphOwner, FLASHMOB_OWNER } = require('../hooks/tooling');

const VALID_CATEGORIES = Object.freeze(new Set([
  'graph',
  'browser-a11y',
  'visual-svg',
  'cli-proof',
  'docs-visual',
  'all',
]));

const CREW_GRAPH_REPO_URL = 'https://github.com/openasocket/crew-graph';
const CREW_GRAPH_RELEASE_BASE_URL = `${CREW_GRAPH_REPO_URL}/releases/latest/download`;
const MIN_CREW_GRAPH_VERSION = '0.4.0';
const SEMVER_TOKEN_RE = /^v?(\d{1,5})\.(\d{1,5})\.(\d{1,5})(?:-([0-9A-Za-z.-]{1,32}))?$/;
const DEFAULT_VERSION_TIMEOUT_MS = 3000;
const ALLOWED_RELEASE_HOSTS = Object.freeze(new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]));
const MAX_CHECKSUMS_BYTES = 64 * 1024;
const MAX_RELEASE_ARCHIVE_BYTES = 16 * 1024 * 1024;
const MAX_RELEASE_BINARY_BYTES = 16 * 1024 * 1024;
const HEX_SHA256_RE = /^[a-f0-9]{64}$/i;
const SAFE_ASSET_NAME_RE = /^[A-Za-z0-9._-]+$/;

const CREW_GRAPH_RELEASE_TARGETS = Object.freeze({
  'darwin:arm64': Object.freeze({
    assetName: 'crew-graph-aarch64-apple-darwin.tar.gz',
    binaryName: 'crew-graph',
    archiveFormat: 'tar.gz',
  }),
  'darwin:x64': Object.freeze({
    assetName: 'crew-graph-x86_64-apple-darwin.tar.gz',
    binaryName: 'crew-graph',
    archiveFormat: 'tar.gz',
  }),
  'linux:x64': Object.freeze({
    assetName: 'crew-graph-x86_64-unknown-linux-gnu.tar.gz',
    binaryName: 'crew-graph',
    archiveFormat: 'tar.gz',
  }),
  'linux:arm64': Object.freeze({
    assetName: 'crew-graph-aarch64-unknown-linux-gnu.tar.gz',
    binaryName: 'crew-graph',
    archiveFormat: 'tar.gz',
  }),
  'win32:x64': Object.freeze({
    assetName: 'crew-graph-x86_64-pc-windows-msvc.zip',
    binaryName: 'crew-graph.exe',
    archiveFormat: 'zip',
  }),
});

const SCRUBBED_ENV_KEYS = Object.freeze(new Set([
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
]));

const TOOL_CATALOG = Object.freeze({
  'crew-graph': Object.freeze({
    category: 'graph',
    binaries: Object.freeze(['crew-graph']),
    minVersion: MIN_CREW_GRAPH_VERSION,
    description: 'Standalone pure-Rust 25-language code-graph builder (AGPL-3.0-only) producing .crew/graph.json',
    homepage: CREW_GRAPH_REPO_URL,
  }),
  playwright: Object.freeze({
    category: 'browser-a11y',
    binaries: Object.freeze(['playwright']),
    description: 'Playwright browser automation CLI for live-glass verification',
  }),
  'axe-core': Object.freeze({
    category: 'browser-a11y',
    binaries: Object.freeze(['axe']),
    packageName: 'axe-core',
    description: 'Deque axe-core WCAG accessibility rules engine and CLI',
  }),
  lighthouse: Object.freeze({
    category: 'browser-a11y',
    binaries: Object.freeze(['lighthouse']),
    description: 'Google Lighthouse performance and accessibility audit CLI',
  }),
  svgo: Object.freeze({
    category: 'visual-svg',
    binaries: Object.freeze(['svgo']),
    description: 'SVG Optimizer CLI for clean icon and diagram verification',
  }),
  odiff: Object.freeze({
    category: 'visual-svg',
    binaries: Object.freeze(['odiff']),
    description: 'Pixel-by-pixel visual regression diff CLI',
  }),
  vhs: Object.freeze({
    category: 'cli-proof',
    binaries: Object.freeze(['vhs']),
    description: 'Charmbracelet VHS scripted terminal proof recorder',
  }),
  asciinema: Object.freeze({
    category: 'cli-proof',
    binaries: Object.freeze(['asciinema']),
    description: 'Terminal session recorder for deterministic CLI proofs',
  }),
  poppler: Object.freeze({
    category: 'docs-visual',
    binaries: Object.freeze(['pdftoppm']),
    description: 'Poppler PDF utilities providing pdftoppm for PDF rasterization',
  }),
  libreoffice: Object.freeze({
    category: 'docs-visual',
    binaries: Object.freeze(['soffice', 'libreoffice']),
    description: 'LibreOffice headless converter providing soffice for PPTX/DOCX to PDF rendering',
  }),
});

// Each recipe strategy has:
//   manager: key in PACKAGE_MANAGER_BINARIES
//   args: argument array passed to the manager binary (shell: false)
//   needsRoot?: true when Linux system package manager requires root/sudo
//   note?: optional platform guidance
const TOOL_INSTALL_RECIPES = Object.freeze({
  'crew-graph': {
    homepage: CREW_GRAPH_REPO_URL,
    darwin: [
      {
        manager: 'cargo',
        args: ['install', '--git', `${CREW_GRAPH_REPO_URL}.git`, '--locked', 'crew-graph'],
        note: 'Cargo source fallback into ~/.cargo/bin; prebuilt SHA-256-verified binaries are preferred from https://github.com/openasocket/crew-graph/releases/latest.',
      },
    ],
    linux: [
      {
        manager: 'cargo',
        args: ['install', '--git', `${CREW_GRAPH_REPO_URL}.git`, '--locked', 'crew-graph'],
        note: 'Cargo source fallback into ~/.cargo/bin; prebuilt SHA-256-verified binaries are preferred from https://github.com/openasocket/crew-graph/releases/latest.',
      },
    ],
    win32: [
      {
        manager: 'cargo',
        args: ['install', '--git', `${CREW_GRAPH_REPO_URL}.git`, '--locked', 'crew-graph'],
        note: 'Cargo source fallback into %USERPROFILE%\\.cargo\\bin; prebuilt SHA-256-verified binaries are preferred from https://github.com/openasocket/crew-graph/releases/latest.',
      },
    ],
  },
  playwright: {
    homepage: 'https://playwright.dev/docs/intro',
    darwin: [
      { manager: 'npm', args: ['install', '-g', 'playwright'], note: 'Run `playwright install chromium` afterward to fetch Chromium.' },
    ],
    linux: [
      { manager: 'npm', args: ['install', '-g', 'playwright'], note: 'Run `playwright install chromium` afterward to fetch Chromium.' },
    ],
    win32: [
      { manager: 'npm', args: ['install', '-g', 'playwright'], note: 'Run `playwright install chromium` afterward to fetch Chromium.' },
    ],
  },
  'axe-core': {
    homepage: 'https://github.com/dequelabs/axe-core',
    darwin: [
      { manager: 'npm', args: ['install', '-g', 'axe-core', '@axe-core/cli'] },
    ],
    linux: [
      { manager: 'npm', args: ['install', '-g', 'axe-core', '@axe-core/cli'] },
    ],
    win32: [
      { manager: 'npm', args: ['install', '-g', 'axe-core', '@axe-core/cli'] },
    ],
  },
  lighthouse: {
    homepage: 'https://github.com/GoogleChrome/lighthouse',
    darwin: [
      { manager: 'npm', args: ['install', '-g', 'lighthouse'] },
      { manager: 'brew', args: ['install', 'lighthouse'] },
    ],
    linux: [
      { manager: 'npm', args: ['install', '-g', 'lighthouse'] },
      { manager: 'brew', args: ['install', 'lighthouse'] },
    ],
    win32: [
      { manager: 'npm', args: ['install', '-g', 'lighthouse'] },
    ],
  },
  svgo: {
    homepage: 'https://github.com/svg/svgo',
    darwin: [
      { manager: 'npm', args: ['install', '-g', 'svgo'] },
      { manager: 'brew', args: ['install', 'svgo'] },
    ],
    linux: [
      { manager: 'npm', args: ['install', '-g', 'svgo'] },
      { manager: 'brew', args: ['install', 'svgo'] },
    ],
    win32: [
      { manager: 'npm', args: ['install', '-g', 'svgo'] },
    ],
  },
  odiff: {
    homepage: 'https://github.com/dmtrKovalenko/odiff',
    darwin: [
      { manager: 'npm', args: ['install', '-g', 'odiff-bin'] },
      { manager: 'brew', args: ['install', 'odiff'] },
    ],
    linux: [
      { manager: 'npm', args: ['install', '-g', 'odiff-bin'] },
      { manager: 'brew', args: ['install', 'odiff'] },
    ],
    win32: [
      { manager: 'npm', args: ['install', '-g', 'odiff-bin'] },
    ],
  },
  vhs: {
    homepage: 'https://github.com/charmbracelet/vhs',
    darwin: [
      { manager: 'brew', args: ['install', 'vhs'] },
    ],
    linux: [
      { manager: 'brew', args: ['install', 'vhs'] },
      { manager: 'pacman', args: ['-S', '--noconfirm', 'vhs'], needsRoot: true },
      { manager: 'apt', args: ['install', '-y', 'vhs'], needsRoot: true },
      { manager: 'dnf', args: ['install', '-y', 'vhs'], needsRoot: true },
      { manager: 'snap', args: ['install', 'vhs'], needsRoot: true },
    ],
    win32: [
      { manager: 'winget', args: ['install', '--id', 'Charmbracelet.VHS', '-e', '--accept-package-agreements', '--accept-source-agreements'] },
      { manager: 'scoop', args: ['install', 'vhs'] },
      { manager: 'choco', args: ['install', 'vhs', '-y'] },
    ],
  },
  asciinema: {
    homepage: 'https://asciinema.org/docs/installation',
    darwin: [
      { manager: 'brew', args: ['install', 'asciinema'] },
    ],
    linux: [
      { manager: 'brew', args: ['install', 'asciinema'] },
      { manager: 'apt', args: ['install', '-y', 'asciinema'], needsRoot: true },
      { manager: 'dnf', args: ['install', '-y', 'asciinema'], needsRoot: true },
      { manager: 'pacman', args: ['-S', '--noconfirm', 'asciinema'], needsRoot: true },
      { manager: 'snap', args: ['install', 'asciinema', '--classic'], needsRoot: true },
    ],
    win32: [
      { manager: 'scoop', args: ['install', 'asciinema'], note: 'asciinema on Windows is recommended under WSL for full PTY recording.' },
      { manager: 'choco', args: ['install', 'asciinema', '-y'], note: 'asciinema on Windows is recommended under WSL for full PTY recording.' },
    ],
  },
  poppler: {
    homepage: 'https://poppler.freedesktop.org/',
    darwin: [
      { manager: 'brew', args: ['install', 'poppler'] },
    ],
    linux: [
      { manager: 'brew', args: ['install', 'poppler'] },
      { manager: 'apt', args: ['install', '-y', 'poppler-utils'], needsRoot: true },
      { manager: 'dnf', args: ['install', '-y', 'poppler-utils'], needsRoot: true },
      { manager: 'pacman', args: ['-S', '--noconfirm', 'poppler'], needsRoot: true },
    ],
    win32: [
      { manager: 'winget', args: ['install', '--id', 'oschwartz10612.Poppler', '-e', '--accept-package-agreements', '--accept-source-agreements'] },
      { manager: 'scoop', args: ['install', 'poppler'] },
      { manager: 'choco', args: ['install', 'poppler', '-y'] },
    ],
  },
  libreoffice: {
    homepage: 'https://www.libreoffice.org/download/',
    darwin: [
      { manager: 'brew', args: ['install', '--cask', 'libreoffice'] },
    ],
    linux: [
      { manager: 'apt', args: ['install', '-y', 'libreoffice'], needsRoot: true },
      { manager: 'dnf', args: ['install', '-y', 'libreoffice'], needsRoot: true },
      { manager: 'pacman', args: ['-S', '--noconfirm', 'libreoffice-fresh'], needsRoot: true },
      { manager: 'snap', args: ['install', 'libreoffice'], needsRoot: true },
    ],
    win32: [
      { manager: 'winget', args: ['install', '--id', 'TheDocumentFoundation.LibreOffice', '-e', '--accept-package-agreements', '--accept-source-agreements'] },
      { manager: 'scoop', args: ['install', 'extras/libreoffice'] },
      { manager: 'choco', args: ['install', 'libreoffice-fresh', '-y'] },
    ],
  },
});

const PACKAGE_MANAGER_BINARIES = Object.freeze({
  cargo: ['cargo'],
  brew: ['brew'],
  npm: ['npm'],
  apt: ['apt-get'],
  dnf: ['dnf'],
  pacman: ['pacman'],
  snap: ['snap'],
  winget: ['winget'],
  scoop: ['scoop'],
  choco: ['choco'],
  sudo: ['sudo'],
});

const LINUXBREW_BIN_DIR = ['', 'home', 'linuxbrew', '.linuxbrew', 'bin'].join('/');

function scrubChildEnv(env = process.env) {
  const clean = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (!SCRUBBED_ENV_KEYS.has(k.toUpperCase())) clean[k] = v;
  }
  return clean;
}

function isEnclaveBlocked(env = process.env, explicitEnclave = false) {
  if (explicitEnclave === true) return true;
  if (!env || typeof env !== 'object') return false;
  const enc = String(env.CREW_ENCLAVE || '').trim().toLowerCase();
  const noNet = String(env.CREW_NO_NETWORK || '').trim().toLowerCase();
  return enc === '1' || enc === 'true' || enc === 'yes' || noNet === '1' || noNet === 'true' || noNet === 'yes';
}

function parseSemverParts(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const m = trimmed.match(SEMVER_TOKEN_RE);
  if (!m) return null;
  const major = Number.parseInt(m[1], 10);
  const minor = Number.parseInt(m[2], 10);
  const patch = Number.parseInt(m[3], 10);
  const prerelease = m[4] || '';
  return {
    major,
    minor,
    patch,
    prerelease,
    normalized: `${major}.${minor}.${patch}${prerelease ? `-${prerelease}` : ''}`,
  };
}

function parseCrewGraphVersion(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const bounded = raw.slice(0, 512);
  for (const tok of bounded.split(/[\s,();]+/)) {
    if (!tok) continue;
    const parsed = parseSemverParts(tok);
    if (parsed) return parsed.normalized;
  }
  return null;
}

function compareSemver(a, b) {
  const pa = parseSemverParts(String(a || ''));
  const pb = parseSemverParts(String(b || ''));
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.prerelease === pb.prerelease) return 0;
  if (!pa.prerelease) return 1;
  if (!pb.prerelease) return -1;
  return pa.prerelease < pb.prerelease ? -1 : 1;
}

function getCrewGraphVersion(binPath, options = {}) {
  if (typeof binPath !== 'string' || !binPath.trim()) return null;
  const env = options.env || process.env;
  const spawnFn = typeof options.spawnFn === 'function' ? options.spawnFn : spawnSync;
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
    ? Math.min(options.timeoutMs, 10000)
    : DEFAULT_VERSION_TIMEOUT_MS;
  try {
    const res = spawnFn(binPath, ['--version'], {
      encoding: 'utf8',
      shell: false,
      env: scrubChildEnv(env),
      timeout: timeoutMs,
      maxBuffer: 16 * 1024,
    });
    if (!res || res.error || res.status !== 0) return null;
    return parseCrewGraphVersion(`${String(res.stdout || '')}\n${String(res.stderr || '')}`);
  } catch {
    return null;
  }
}

function findExecutable(binName, env = process.env, options = {}) {
  const platform = options.platform || process.platform;
  const isWin = platform === 'win32';
  const home = getHomeDir(env);
  const crewBinDir = path.join(getCrewConfigDir(env), 'bin');
  const pathSep = isWin ? ';' : ':';
  const rawDirs = String((env && env.PATH) || '').split(pathSep).filter(Boolean);
  let extraDirs = [];
  if (options.includeDefaultDirs !== false) {
    if (isWin) {
      extraDirs = [
        path.join(home, 'scoop', 'shims'),
        path.join(home, 'AppData', 'Roaming', 'npm'),
        path.join(home, '.local', 'bin'),
        path.join(home, '.cargo', 'bin'),
        crewBinDir,
      ];
    } else if (platform === 'darwin') {
      extraDirs = [
        '/opt/homebrew/bin',
        '/usr/local/bin',
        path.join(home, '.local', 'bin'),
        path.join(home, '.cargo', 'bin'),
        crewBinDir,
        '/Applications/LibreOffice.app/Contents/MacOS',
      ];
    } else {
      extraDirs = [
        '/usr/local/bin',
        LINUXBREW_BIN_DIR,
        path.join(home, '.local', 'bin'),
        path.join(home, '.cargo', 'bin'),
        crewBinDir,
      ];
    }
  }
  const dirs = [...new Set([...rawDirs, ...extraDirs])];
  const exts = isWin ? resolveWinPathExts(env) : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, isWin ? `${binName}${ext}` : binName);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (!isWin) fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch { /* next */ }
    }
  }
  return null;
}

function detectPackageManagers(env = process.env, options = {}) {
  const platform = options.platform || process.platform;
  const detected = {};
  for (const [mgr, bins] of Object.entries(PACKAGE_MANAGER_BINARIES)) {
    for (const bin of bins) {
      const found = findExecutable(bin, env, { platform, includeDefaultDirs: options.includeDefaultDirs });
      if (found) {
        detected[mgr] = found;
        break;
      }
    }
  }
  return detected;
}

function detectToolBinary(toolId, env = process.env, options = {}) {
  const spec = TOOL_CATALOG[toolId];
  if (!spec) return null;
  for (const bin of spec.binaries) {
    const found = findExecutable(bin, env, options);
    if (found) return found;
  }
  if (spec.packageName && options.includeDefaultDirs !== false) {
    const cwd = options.cwd || process.cwd();
    const pkgJson = path.join(cwd, 'node_modules', spec.packageName, 'package.json');
    try {
      const st = fs.statSync(pkgJson);
      if (st.isFile()) return pkgJson;
    } catch { /* not installed locally */ }
  }
  return null;
}

function normalizePlatform(rawPlatform) {
  const p = String(rawPlatform || process.platform).trim().toLowerCase();
  if (p === 'macos' || p === 'mac' || p === 'osx' || p === 'darwin') return 'darwin';
  if (p === 'linux') return 'linux';
  if (p === 'windows' || p === 'win' || p === 'win32') return 'win32';
  throw new Error(`Unsupported platform "${rawPlatform}". Expected darwin, linux, or win32.`);
}

function selectTargetTools({ tools = [], categories = [] } = {}) {
  const allIds = Object.keys(TOOL_CATALOG);
  if (tools.length > 0) {
    const unknown = tools.filter((id) => !TOOL_CATALOG[id]);
    if (unknown.length > 0) {
      throw new Error(`Unknown tool ID(s): ${unknown.join(', ')}. Valid IDs: ${allIds.join(', ')}`);
    }
    return [...new Set(tools)];
  }
  if (categories.length === 0) {
    return allIds;
  }
  const wantedCats = new Set();
  for (const cat of categories) {
    if (!VALID_CATEGORIES.has(cat)) {
      throw new Error(`Unknown category "${cat}". Valid categories: graph, browser-a11y, visual-svg, cli-proof, docs-visual, all`);
    }
    if (cat === 'all') {
      return allIds;
    }
    wantedCats.add(cat);
  }
  return allIds.filter((id) => wantedCats.has(TOOL_CATALOG[id].category));
}

function getCrewGraphReleaseAsset(platform = process.platform, arch = process.arch) {
  const plat = normalizePlatform(platform);
  const normArch = String(arch || process.arch).trim().toLowerCase();
  const key = `${plat}:${normArch}`;
  const spec = Object.prototype.hasOwnProperty.call(CREW_GRAPH_RELEASE_TARGETS, key)
    ? CREW_GRAPH_RELEASE_TARGETS[key]
    : null;
  if (!spec) return null;

  const checksumsName = 'SHA256SUMS.txt';
  const downloadUrl = `${CREW_GRAPH_RELEASE_BASE_URL}/${spec.assetName}`;
  const checksumsUrl = `${CREW_GRAPH_RELEASE_BASE_URL}/${checksumsName}`;
  return Object.freeze({
    platform: plat,
    arch: normArch,
    assetName: spec.assetName,
    binaryName: spec.binaryName,
    archiveFormat: spec.archiveFormat,
    checksumsName,
    downloadUrl,
    checksumsUrl,
  });
}

function parseSha256Sums(checksumsText, assetName) {
  if (typeof checksumsText !== 'string' || checksumsText.trim().length === 0) {
    throw new Error('Empty or invalid SHA256SUMS.txt content');
  }
  if (Buffer.byteLength(checksumsText, 'utf8') > MAX_CHECKSUMS_BYTES) {
    throw new Error(`Oversized SHA256SUMS.txt content (> ${MAX_CHECKSUMS_BYTES} bytes)`);
  }
  const targetAsset = String(assetName || '').trim();
  if (!targetAsset || !SAFE_ASSET_NAME_RE.test(targetAsset) || targetAsset.includes('..') || targetAsset === '.') {
    throw new Error(`Invalid release asset name for SHA-256 lookup: "${String(assetName)}"`);
  }

  let matchedHash = null;
  for (const rawLine of checksumsText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.match(/^([a-fA-F0-9]{64})\s+\*?(\S+)$/);
    if (!parts) continue;
    const hash = parts[1].toLowerCase();
    const entryFile = parts[2].replace(/^\.\//, '');
    if (entryFile.includes('/') || entryFile.includes('\\') || entryFile.includes('..')) {
      continue;
    }
    if (entryFile === targetAsset) {
      if (matchedHash && matchedHash !== hash) {
        throw new Error(`Conflicting SHA-256 entries in SHA256SUMS.txt for ${targetAsset}`);
      }
      matchedHash = hash;
    }
  }

  if (!matchedHash) {
    throw new Error(`Missing SHA-256 entry in SHA256SUMS.txt for ${targetAsset}`);
  }
  return matchedHash;
}

function verifyBinarySha256(binaryData, expectedOrChecksums, assetName = null) {
  let buf;
  if (Buffer.isBuffer(binaryData)) {
    buf = binaryData;
  } else if (binaryData instanceof Uint8Array) {
    buf = Buffer.from(binaryData);
  } else {
    throw new Error('Invalid payload for SHA-256 verification: expected Buffer or Uint8Array');
  }
  if (buf.length === 0) {
    throw new Error('Refusing empty payload during SHA-256 verification');
  }

  let expectedHex = '';
  const resolvedAsset = typeof assetName === 'string' && assetName.trim() ? assetName.trim() : null;
  if (typeof expectedOrChecksums === 'string') {
    const trimmed = expectedOrChecksums.trim();
    if (HEX_SHA256_RE.test(trimmed)) {
      expectedHex = trimmed.toLowerCase();
    } else if (resolvedAsset) {
      expectedHex = parseSha256Sums(expectedOrChecksums, resolvedAsset);
    } else {
      throw new Error('Missing expected SHA-256 digest or assetName');
    }
  } else {
    throw new Error('Invalid expected SHA-256 argument');
  }

  const actualHex = crypto.createHash('sha256').update(buf).digest('hex');
  if (actualHex !== expectedHex) {
    throw new Error(`SHA-256 mismatch for ${resolvedAsset || 'artifact'}: expected ${expectedHex}, got ${actualHex}`);
  }
  return actualHex;
}

function readTarString(buf, start, len) {
  const slice = buf.subarray(start, start + len);
  const zeroIdx = slice.indexOf(0);
  const end = zeroIdx === -1 ? slice.length : zeroIdx;
  return slice.subarray(0, end).toString('utf8').trim();
}

function extractBinaryFromTarGz(archiveBuf, binaryName, maxBinaryBytes = MAX_RELEASE_BINARY_BYTES) {
  const maxTarBytes = Math.max(maxBinaryBytes + 1024 * 1024, 4 * 1024 * 1024);
  const tarBuf = zlib.gunzipSync(archiveBuf, { maxOutputLength: maxTarBytes });
  let offset = 0;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const name = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 155);
    const fullName = (prefix ? `${prefix}/${name}` : name).replace(/\\/g, '/');
    const sizeRaw = readTarString(header, 124, 12);
    const size = sizeRaw ? parseInt(sizeRaw, 8) : 0;
    if (!Number.isFinite(size) || size < 0 || offset + 512 + size > tarBuf.length) {
      throw new Error('Malformed tar archive header in crew-graph release asset');
    }

    const typeByte = header[156];
    const isRegular = typeByte === 0 || typeByte === 0x30;
    const isLink = typeByte === 0x31 || typeByte === 0x32;
    const segments = fullName.split('/').filter(Boolean);
    if (segments.includes('..')) {
      throw new Error(`Refusing path-traversal tar entry: ${fullName}`);
    }
    const base = segments.length > 0 ? segments[segments.length - 1] : '';
    if (base === binaryName) {
      if (isLink || !isRegular) {
        throw new Error(`Refusing non-regular tar entry for ${binaryName}`);
      }
      if (size === 0 || size > maxBinaryBytes) {
        throw new Error(`Refusing invalid ${binaryName} binary size (${size} bytes)`);
      }
      return Buffer.from(tarBuf.subarray(offset + 512, offset + 512 + size));
    }

    const padded = Math.ceil(size / 512) * 512;
    offset += 512 + padded;
  }

  throw new Error(`Binary "${binaryName}" not found inside .tar.gz release archive`);
}

function extractBinaryFromZip(archiveBuf, binaryName, maxBinaryBytes = MAX_RELEASE_BINARY_BYTES) {
  if (archiveBuf.length < 22) {
    throw new Error('Malformed zip archive: too small');
  }
  const minEocdOffset = Math.max(0, archiveBuf.length - 65557);
  let eocdOffset = -1;
  for (let pos = archiveBuf.length - 22; pos >= minEocdOffset; pos -= 1) {
    if (archiveBuf.readUInt32LE(pos) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Malformed zip archive: End of Central Directory not found');
  }

  const totalEntries = archiveBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = archiveBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = archiveBuf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > archiveBuf.length) {
    throw new Error('Malformed zip archive: Central Directory out of bounds');
  }

  let ptr = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (ptr + 46 > archiveBuf.length || archiveBuf.readUInt32LE(ptr) !== 0x02014b4d) {
      throw new Error('Malformed zip archive: invalid Central Directory entry');
    }
    const method = archiveBuf.readUInt16LE(ptr + 10);
    const compSize = archiveBuf.readUInt32LE(ptr + 20);
    const uncompSize = archiveBuf.readUInt32LE(ptr + 24);
    const nameLen = archiveBuf.readUInt16LE(ptr + 28);
    const extraLen = archiveBuf.readUInt16LE(ptr + 30);
    const commentLen = archiveBuf.readUInt16LE(ptr + 32);
    const externalAttrs = archiveBuf.readUInt32LE(ptr + 38);
    const localHeaderOffset = archiveBuf.readUInt32LE(ptr + 42);

    if (ptr + 46 + nameLen + extraLen + commentLen > archiveBuf.length) {
      throw new Error('Malformed zip archive: truncated entry metadata');
    }
    const entryName = archiveBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8').replace(/\\/g, '/');
    ptr += 46 + nameLen + extraLen + commentLen;

    const segments = entryName.split('/').filter(Boolean);
    if (segments.includes('..')) {
      throw new Error(`Refusing path-traversal zip entry: ${entryName}`);
    }
    const base = segments.length > 0 ? segments[segments.length - 1] : '';
    if (base !== binaryName || entryName.endsWith('/')) continue;

    const unixFileType = (externalAttrs >>> 16) & 0o170000;
    if (unixFileType === 0o120000) {
      throw new Error(`Refusing symlink zip entry for ${binaryName}`);
    }
    if (uncompSize === 0 || uncompSize > maxBinaryBytes) {
      throw new Error(`Refusing invalid ${binaryName} zip entry size (${uncompSize} bytes)`);
    }
    if (localHeaderOffset + 30 > archiveBuf.length || archiveBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error('Malformed zip archive: invalid Local File Header');
    }
    const localNameLen = archiveBuf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = archiveBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > archiveBuf.length) {
      throw new Error('Malformed zip archive: compressed entry out of bounds');
    }
    const compData = archiveBuf.subarray(dataStart, dataStart + compSize);
    if (method === 0) {
      if (compData.length !== uncompSize) {
        throw new Error('Malformed zip archive: stored entry length mismatch');
      }
      return Buffer.from(compData);
    }
    if (method === 8) {
      const inflated = zlib.inflateRawSync(compData, { maxOutputLength: maxBinaryBytes });
      if (inflated.length !== uncompSize) {
        throw new Error('Malformed zip archive: deflated entry length mismatch');
      }
      return inflated;
    }
    throw new Error(`Unsupported zip compression method (${method}) for ${binaryName}`);
  }

  throw new Error(`Binary "${binaryName}" not found inside .zip release archive`);
}

function validateReleaseHttpsUrl(rawUrl) {
  const parsed = new URL(String(rawUrl || ''));
  if (parsed.protocol !== 'https:') {
    throw new Error(`Refusing non-HTTPS release URL: ${parsed.protocol}`);
  }
  if (!ALLOWED_RELEASE_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Refusing untrusted release host: ${parsed.hostname}`);
  }
  return parsed;
}

function fetchHttpsBuffer(urlStr, options = {}) {
  const maxBytes = Number(options.maxBytes) || MAX_RELEASE_ARCHIVE_BYTES;
  const maxRedirects = Number.isInteger(options.maxRedirects) ? options.maxRedirects : 5;
  const timeoutMs = Number(options.timeoutMs) || 30000;
  const httpsGet = options.httpsGetFn || https.get;

  return new Promise((resolve, reject) => {
    const step = (targetUrl, redirectsRemaining) => {
      let parsedUrl;
      try {
        parsedUrl = validateReleaseHttpsUrl(targetUrl);
      } catch (err) {
        reject(err);
        return;
      }

      let settled = false;
      const finishErr = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const finishOk = (buf) => {
        if (settled) return;
        settled = true;
        resolve(buf);
      };

      const req = httpsGet(
        parsedUrl,
        {
          headers: {
            'User-Agent': 'hipster-install-tools',
            Accept: 'application/octet-stream, text/plain, */*',
          },
          rejectUnauthorized: true,
          timeout: timeoutMs,
        },
        (res) => {
          const status = Number(res.statusCode || 0);
          if (status >= 300 && status < 400) {
            res.resume();
            if (redirectsRemaining <= 0) {
              finishErr(new Error(`Redirect error: exceeded maximum ${maxRedirects} redirects`));
              return;
            }
            const location = res.headers && res.headers.location;
            if (typeof location !== 'string' || !location.trim()) {
              finishErr(new Error(`Redirect error: HTTP ${status} missing Location header`));
              return;
            }
            let nextUrl;
            try {
              nextUrl = new URL(location, parsedUrl).toString();
              validateReleaseHttpsUrl(nextUrl);
            } catch (redirectErr) {
              finishErr(new Error(`Redirect error: ${redirectErr.message}`));
              return;
            }
            step(nextUrl, redirectsRemaining - 1);
            return;
          }

          if (status !== 200) {
            res.resume();
            finishErr(new Error(`HTTPS release download failed with HTTP ${status} for ${parsedUrl.pathname}`));
            return;
          }

          const chunks = [];
          let total = 0;
          res.on('data', (chunk) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > maxBytes) {
              req.destroy();
              finishErr(new Error(`Release download exceeded ${maxBytes} bytes limit`));
              return;
            }
            chunks.push(buf);
          });
          res.on('error', (err) => {
            finishErr(new Error(`TLS/HTTPS stream error: ${err.message}`));
          });
          res.on('end', () => {
            finishOk(Buffer.concat(chunks, total));
          });
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error(`HTTPS download timed out after ${timeoutMs}ms`));
      });
      req.on('error', (err) => {
        finishErr(err);
      });
    };

    step(urlStr, maxRedirects);
  });
}

async function installCrewGraphFromRelease(options = {}) {
  const env = options.env || process.env;
  if (isEnclaveBlocked(env, Boolean(options.enclave))) {
    throw new Error('Refusing network release download in CREW_ENCLAVE=1 / enclave offline mode');
  }

  const asset = getCrewGraphReleaseAsset(options.platform || process.platform, options.arch || process.arch);
  if (!asset) {
    throw new Error(`No prebuilt crew-graph release asset defined for ${options.platform || process.platform}/${options.arch || process.arch}`);
  }

  const fetchBufferFn = options.fetchBufferFn || fetchHttpsBuffer;
  const sumsBuf = await fetchBufferFn(asset.checksumsUrl, { maxBytes: MAX_CHECKSUMS_BYTES });
  const checksumsText = Buffer.isBuffer(sumsBuf) ? sumsBuf.toString('utf8') : String(sumsBuf || '');
  const archiveBuf = await fetchBufferFn(asset.downloadUrl, { maxBytes: MAX_RELEASE_ARCHIVE_BYTES });
  const archiveData = Buffer.isBuffer(archiveBuf) ? archiveBuf : Buffer.from(archiveBuf);
  const sha256 = verifyBinarySha256(archiveData, checksumsText, asset.assetName);

  const binaryBuf = asset.archiveFormat === 'zip'
    ? extractBinaryFromZip(archiveData, asset.binaryName)
    : extractBinaryFromTarGz(archiveData, asset.binaryName);

  const home = getHomeDir(env);
  const targetDir = path.resolve(options.installDir || path.join(home, '.local', 'bin'));
  const resolvedHome = path.resolve(home);
  const stopDir = (targetDir === resolvedHome || targetDir.startsWith(`${resolvedHome}${path.sep}`))
    ? resolvedHome
    : path.dirname(targetDir);

  assertNoAncestorSymlinks(targetDir, 'crew-graph install dir', stopDir);
  const dirStat = assertNotSymlinkIfExists(targetDir, 'crew-graph install dir');
  if (dirStat && !dirStat.isDirectory()) {
    throw new Error(`Refusing non-directory crew-graph install path: ${targetDir}`);
  }
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o755 });

  const destPath = path.join(targetDir, asset.binaryName);
  const mode = asset.platform === 'win32' ? 0o644 : 0o755;
  writeAtomicNoFollow(destPath, binaryBuf, 'crew-graph binary', mode, stopDir);

  return {
    ok: true,
    asset,
    sha256,
    installedPath: destPath,
    bytes: binaryBuf.length,
  };
}

function resolveInstallCommand(toolId, {
  platform = process.platform,
  arch = process.arch,
  managers = {},
  env = process.env,
  fromSource = false,
  noSudo = false,
  enclave = false,
  isRoot = (typeof process.getuid === 'function' ? process.getuid() === 0 : false),
} = {}) {
  const plat = normalizePlatform(platform);
  const recipe = TOOL_INSTALL_RECIPES[toolId];
  if (!recipe) return null;

  const enclaveBlocked = isEnclaveBlocked(env, Boolean(enclave));
  if (toolId === 'crew-graph' && !fromSource && !enclaveBlocked) {
    const asset = getCrewGraphReleaseAsset(plat, arch);
    if (asset) {
      return {
        manager: 'github-release',
        binary: 'github-release',
        args: [asset.downloadUrl, asset.checksumsUrl],
        display: `github-release (SHA-256 verified) ${asset.downloadUrl}`,
        note: `Downloads SHA-256-verified prebuilt ${asset.assetName} into ~/.local/bin (falls back to cargo if unavailable).`,
        homepage: recipe.homepage,
        asset,
      };
    }
  }

  const strategies = recipe[plat] || [];

  for (const strat of strategies) {
    const mgrBin = managers[strat.manager];
    if (!mgrBin) continue;

    if (strat.needsRoot && plat === 'linux' && !isRoot) {
      if (noSudo || !managers.sudo) continue;
      return {
        manager: strat.manager,
        binary: managers.sudo,
        args: [mgrBin, ...strat.args],
        display: `sudo ${path.basename(mgrBin)} ${strat.args.join(' ')}`,
        note: strat.note || null,
        homepage: recipe.homepage,
      };
    }

    return {
      manager: strat.manager,
      binary: mgrBin,
      args: [...strat.args],
      display: `${path.basename(mgrBin)} ${strat.args.join(' ')}`,
      note: strat.note || null,
      homepage: recipe.homepage,
    };
  }

  return {
    manager: null,
    binary: null,
    args: [],
    display: null,
    note: `No supported package manager found on PATH for ${toolId} on ${plat}. Install manually: ${recipe.homepage}`,
    homepage: recipe.homepage,
    suggestedManagers: [...new Set(strategies.map((s) => s.manager))],
  };
}

function buildInstallPlan(options = {}) {
  const env = options.env || process.env;
  const platform = normalizePlatform(options.platform || process.platform);
  const arch = options.arch || process.arch;
  const managers = options.managers || detectPackageManagers(env, {
    platform,
    includeDefaultDirs: options.includeDefaultDirs,
  });
  const selectedIds = selectTargetTools({
    tools: options.tools || [],
    categories: options.categories || [],
  });
  const noSudo = Boolean(options.noSudo);
  const upgrade = Boolean(options.upgrade);
  const enclave = isEnclaveBlocked(env, Boolean(options.enclave));
  const isRoot = typeof options.isRoot === 'boolean'
    ? options.isRoot
    : (typeof process.getuid === 'function' ? process.getuid() === 0 : false);

  let ownerInfo = { ownedByFlashmob: false, owner: null, tampered: false };
  try {
    const parsedOwner = readGraphOwner(env);
    ownerInfo = {
      ownedByFlashmob: Boolean(parsedOwner && parsedOwner.ownedByFlashmob),
      owner: parsedOwner && parsedOwner.owner ? parsedOwner.owner : null,
      tampered: false,
    };
  } catch (err) {
    if (err && err.code === 'ESYMLINK') {
      ownerInfo = { ownedByFlashmob: true, owner: FLASHMOB_OWNER, tampered: true };
    } else {
      throw err;
    }
  }

  const items = selectedIds.map((id) => {
    const spec = TOOL_CATALOG[id];
    const installedPath = options.skipDetectInstalled
      ? null
      : detectToolBinary(id, env, {
        platform,
        includeDefaultDirs: options.includeDefaultDirs,
        cwd: options.cwd,
      });
    const installedVersion =
      installedPath && id === 'crew-graph' && !options.skipVersionProbe
        ? getCrewGraphVersion(installedPath, { env, spawnFn: options.versionSpawnFn })
        : null;
    const minVersion = spec.minVersion || null;
    const outdated = Boolean(
      installedVersion && minVersion && compareSemver(installedVersion, minVersion) < 0
    );

    if (id === 'crew-graph' && ownerInfo.ownedByFlashmob) {
      let ownerNote;
      if (ownerInfo.tampered) {
        ownerNote = 'Refused symlinked $CREW_CONFIG_DIR/graph-owner.json; deferring graph tooling to crew-flashmob.';
      } else if (installedPath && outdated) {
        ownerNote = `Graph tooling is owned by crew-flashmob ($CREW_CONFIG_DIR/graph-owner.json); installed crew-graph v${installedVersion} is below v${minVersion} — run \`crew-flashmob graph upgrade\`.`;
      } else {
        ownerNote = 'Graph tooling is owned by crew-flashmob ($CREW_CONFIG_DIR/graph-owner.json); run `crew-flashmob graph build` or `crew-flashmob graph refresh`.';
      }
      return {
        id,
        category: spec.category,
        binaries: spec.binaries,
        installed: Boolean(installedPath),
        installedPath: installedPath || null,
        installedVersion,
        minVersion,
        outdated,
        action: installedPath ? 'already-installed' : 'managed-by-flashmob',
        managedBy: FLASHMOB_OWNER,
        graphOwner: FLASHMOB_OWNER,
        manager: null,
        binary: null,
        args: [],
        command: null,
        note: ownerNote,
        homepage: CREW_GRAPH_REPO_URL,
        suggestedManagers: [],
      };
    }

    const plan = resolveInstallCommand(id, {
      platform,
      arch,
      managers,
      env,
      fromSource: Boolean(options.fromSource),
      noSudo,
      enclave,
      isRoot,
    });
    const wantsUpgrade = Boolean(installedPath && upgrade);
    const effectiveArgs = plan
      ? (wantsUpgrade && plan.manager === 'cargo' && !plan.args.includes('--force')
          ? [...plan.args.slice(0, -1), '--force', plan.args[plan.args.length - 1]]
          : [...plan.args])
      : [];
    const effectiveCommand = plan && plan.display
      ? (wantsUpgrade && plan.manager === 'cargo' && !plan.args.includes('--force')
          ? `${path.basename(plan.binary || plan.manager)} ${effectiveArgs.join(' ')}`
          : plan.display)
      : null;

    let action;
    if (installedPath && !wantsUpgrade) {
      action = 'already-installed';
    } else if (enclave) {
      action = 'blocked-enclave';
    } else if (plan && plan.binary) {
      action = wantsUpgrade ? 'upgrade' : 'install';
    } else {
      action = 'manual-required';
    }

    return {
      id,
      category: spec.category,
      binaries: spec.binaries,
      installed: Boolean(installedPath),
      installedPath: installedPath || null,
      installedVersion,
      minVersion,
      outdated,
      action,
      manager: plan ? plan.manager : null,
      binary: plan ? plan.binary : null,
      args: effectiveArgs,
      command: effectiveCommand,
      note: action === 'blocked-enclave'
        ? `Remote install/upgrade of ${id} is blocked in enclave/no-network mode.`
        : (plan ? plan.note : null),
      homepage: plan ? plan.homepage : null,
      asset: plan && plan.asset ? plan.asset : undefined,
      suggestedManagers: (plan && plan.suggestedManagers) || [],
    };
  });

  return {
    platform,
    enclave,
    upgrade,
    managers: Object.keys(managers).sort(),
    graphOwner: ownerInfo.owner || 'hipster',
    ownedByFlashmob: ownerInfo.ownedByFlashmob,
    totalSelected: items.length,
    alreadyInstalled: items.filter((i) => i.installed && i.action === 'already-installed').length,
    outdatedCount: items.filter((i) => Boolean(i.outdated)).length,
    toInstall: items.filter((i) => i.action === 'install' || i.action === 'upgrade').length,
    blockedEnclave: items.filter((i) => i.action === 'blocked-enclave').length,
    managedByFlashmob: items.filter((i) => i.action === 'managed-by-flashmob').length,
    manualRequired: items.filter((i) => i.action === 'manual-required').length,
    items,
  };
}

function resolveWindowsSafeInvocation(binary, args, env = process.env, options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'win32' || typeof binary !== 'string') {
    return { binary, args };
  }
  const lower = binary.toLowerCase();
  if (!lower.endsWith('.cmd') && !lower.endsWith('.bat')) {
    return { binary, args };
  }
  // Prefer sibling .ps1 executed directly by pwsh/powershell (shell: false, avoids cmd.exe /c & CVE-2024-27980)
  const siblingPs1 = binary.slice(0, -4) + '.ps1';
  if (fs.existsSync(siblingPs1)) {
    const pwsh = findExecutable('pwsh', env, { platform }) || findExecutable('powershell', env, { platform }) || 'powershell.exe';
    return {
      binary: pwsh,
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', siblingPs1, ...args],
    };
  }
  return { binary, args };
}

function executeInstallPlan(plan, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const env = scrubChildEnv(options.env || process.env);
  const spawnFn = options.spawnFn || spawnSync;
  const failFast = Boolean(options.failFast);
  const timeoutMs = Math.max(10000, Number(options.timeoutMs) || 300000);
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

  const results = [];
  for (const item of plan.items) {
    if (item.action === 'already-installed') {
      const rec = { ...item, status: 'skipped-installed', ok: true };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }
    if (item.action === 'managed-by-flashmob') {
      const rec = { ...item, status: 'delegated-to-flashmob', ok: true };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }
    if (item.action === 'blocked-enclave') {
      const rec = { ...item, status: 'blocked-enclave', ok: false };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }
    if (item.action === 'manual-required' || !item.binary) {
      const rec = { ...item, status: 'manual-required', ok: false };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }
    if (dryRun) {
      const rec = { ...item, status: item.action === 'upgrade' ? 'would-upgrade' : 'would-install', ok: true };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }

    if (item.manager === 'github-release') {
      if (typeof options.installReleaseFn === 'function') {
        try {
          const out = options.installReleaseFn(item, { platform: plan.platform, env, timeoutMs });
          const rec = {
            ...item,
            status: 'installed',
            ok: true,
            installedPath: (out && out.installedPath) || item.installedPath || null,
            exitCode: 0,
            error: null,
          };
          results.push(rec);
          if (onProgress) onProgress(rec);
          continue;
        } catch (err) {
          const rec = {
            ...item,
            status: 'failed',
            ok: false,
            exitCode: 1,
            error: err && err.message ? String(err.message).slice(0, 400) : 'release install failed',
          };
          results.push(rec);
          if (onProgress) onProgress(rec);
          if (failFast) break;
          continue;
        }
      }

      const fetchArgs = [
        __filename,
        '--fetch-crew-graph',
        '--platform',
        plan.platform,
        '--arch',
        (item.asset && item.asset.arch) || process.arch,
      ];
      const res = spawnFn(process.execPath, fetchArgs, {
        env,
        encoding: 'utf8',
        timeout: timeoutMs,
        shell: false,
        stdio: options.inheritStdio ? 'inherit' : ['ignore', 'pipe', 'pipe'],
      });
      const ok = !res.error && res.status === 0;
      const rec = {
        ...item,
        status: ok ? 'installed' : 'failed',
        ok,
        exitCode: typeof res.status === 'number' ? res.status : -1,
        error: res.error ? res.error.message : (!ok ? String(res.stderr || res.stdout || '').trim().slice(0, 400) : null),
      };
      results.push(rec);
      if (onProgress) onProgress(rec);
      if (!ok && failFast) break;
      continue;
    }

    const inv = resolveWindowsSafeInvocation(item.binary, item.args, env, { platform: plan.platform });
    const res = spawnFn(inv.binary, inv.args, {
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      shell: false,
      stdio: options.inheritStdio ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    const ok = !res.error && res.status === 0;
    const rec = {
      ...item,
      status: ok ? 'installed' : 'failed',
      ok,
      exitCode: typeof res.status === 'number' ? res.status : -1,
      error: res.error ? res.error.message : (!ok ? String(res.stderr || res.stdout || '').trim().slice(0, 400) : null),
    };
    results.push(rec);
    if (onProgress) onProgress(rec);
    if (!ok && failFast) break;
  }

  const installedCount = results.filter((r) => r.status === 'installed').length;
  const failedCount = results.filter((r) => r.status === 'failed').length;
  const blockedEnclaveCount = results.filter((r) => r.status === 'blocked-enclave').length;
  const manualCount = results.filter((r) => r.status === 'manual-required').length;
  const delegatedCount = results.filter((r) => r.status === 'delegated-to-flashmob').length;
  return {
    platform: plan.platform,
    dryRun,
    enclave: Boolean(plan.enclave),
    upgrade: Boolean(plan.upgrade),
    managers: plan.managers,
    graphOwner: plan.graphOwner || 'hipster',
    ownedByFlashmob: Boolean(plan.ownedByFlashmob),
    summary: {
      total: plan.totalSelected,
      alreadyInstalled: plan.alreadyInstalled,
      installed: installedCount,
      wouldInstall: results.filter((r) => r.status === 'would-install').length,
      wouldUpgrade: results.filter((r) => r.status === 'would-upgrade').length,
      blockedEnclave: blockedEnclaveCount,
      delegatedToFlashmob: delegatedCount,
      failed: failedCount,
      manualRequired: manualCount,
    },
    results,
  };
}

function splitCsv(raw) {
  return String(raw || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function parseCliArgs(argv = []) {
  const opts = {
    dryRun: false,
    checkOnly: false,
    upgrade: false,
    enclave: false,
    json: false,
    noSudo: false,
    failFast: false,
    fromSource: false,
    fetchCrewGraph: false,
    help: false,
    platform: null,
    arch: null,
    categories: [],
    tools: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--check' || a === '--list') {
      opts.checkOnly = true;
      opts.dryRun = true;
    } else if (a === '--upgrade' || a === '--update') opts.upgrade = true;
    else if (a === '--enclave') opts.enclave = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--no-sudo') opts.noSudo = true;
    else if (a === '--fail-fast') opts.failFast = true;
    else if (a === '--from-source') opts.fromSource = true;
    else if (a === '--fetch-crew-graph') opts.fetchCrewGraph = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--platform') {
      if (!argv[i + 1]) throw new Error('Missing value for --platform');
      opts.platform = argv[++i];
    } else if (a.startsWith('--platform=')) {
      const val = a.slice('--platform='.length);
      if (!val) throw new Error('Missing value for --platform');
      opts.platform = val;
    } else if (a === '--arch') {
      if (!argv[i + 1]) throw new Error('Missing value for --arch');
      opts.arch = argv[++i];
    } else if (a.startsWith('--arch=')) {
      const val = a.slice('--arch='.length);
      if (!val) throw new Error('Missing value for --arch');
      opts.arch = val;
    } else if (a === '--category' || a === '--categories') {
      if (!argv[i + 1]) throw new Error(`Missing value for ${a}`);
      opts.categories.push(...splitCsv(argv[++i]));
    } else if (a.startsWith('--category=') || a.startsWith('--categories=')) {
      const val = a.slice(a.indexOf('=') + 1);
      if (!val) throw new Error(`Missing value for ${a.slice(0, a.indexOf('='))}`);
      opts.categories.push(...splitCsv(val));
    } else if (a === '--tool' || a === '--tools') {
      if (!argv[i + 1]) throw new Error(`Missing value for ${a}`);
      opts.tools.push(...splitCsv(argv[++i]));
    } else if (a.startsWith('--tool=') || a.startsWith('--tools=')) {
      const val = a.slice(a.indexOf('=') + 1);
      if (!val) throw new Error(`Missing value for ${a.slice(0, a.indexOf('='))}`);
      opts.tools.push(...splitCsv(val));
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  return opts;
}

function printUsage() {
  const count = Object.keys(TOOL_CATALOG).length;
  console.log([
    'Hipster Cross-Platform Local Tooling Installer (macOS / Linux / Windows)',
    '',
    'Usage: node scripts/install-tools.js [options]  (or: npm run install:tools -- [options])',
    '',
    'Options:',
    `  --check, --list                 Show installed vs. missing status for all ${count} tools`,
    '  --dry-run                       Preview exact install plan without installing anything',
    '  --upgrade, --update             Upgrade already-installed tools (e.g., crew-graph via release / cargo --force)',
    '  --enclave                       Hard-block remote downloads/installs (local check only)',
    '  --category <list>               Filter by category: graph,browser-a11y,visual-svg,cli-proof,docs-visual,all',
    '  --tools <id[,id...]>            Install specific tool IDs only (comma-separated)',
    '  --platform <darwin|linux|win32> Override OS target for --dry-run inspection',
    '  --arch <arm64|x64>              Override CPU arch for release/dry-run inspection',
    '  --from-source                   Prefer `cargo install` source build for crew-graph',
    '  --no-sudo                       Skip Linux root package managers (use user-space managers only)',
    '  --fail-fast                     Stop on first install failure (default: continue remaining tools)',
    '  --json                          Output machine-readable JSON summary',
    '  -h, --help                      Show this help text',
    '',
    `Supported tools (${count}):`,
    `  ${Object.keys(TOOL_CATALOG).join(', ')}`,
    '',
    'Note: Hipster NEVER auto-installs tools from hooks or engine/; this script is strictly opt-in.',
    '      When $CREW_CONFIG_DIR/graph-owner.json sets owner="crew-flashmob", graph tooling defers to `crew-flashmob`.',
  ].join('\n'));
}

async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    console.error(`[hipster-install-tools] ${err.message}`);
    process.exit(2);
  }
  if (opts.help) {
    printUsage();
    process.exit(0);
  }

  if (opts.fetchCrewGraph) {
    try {
      const result = await installCrewGraphFromRelease({
        platform: opts.platform || process.platform,
        arch: opts.arch || process.arch,
        enclave: opts.enclave,
        env: process.env,
      });
      if (opts.json) console.log(JSON.stringify(result, null, 2));
      else console.log(`[hipster-install-tools] Installed crew-graph (${result.sha256}) at ${result.installedPath}`);
      process.exit(0);
    } catch (err) {
      console.error(`[hipster-install-tools] ${err.message}`);
      process.exit(1);
    }
  }

  let plan;
  try {
    plan = buildInstallPlan({
      platform: opts.platform || process.platform,
      arch: opts.arch || process.arch,
      categories: opts.categories,
      tools: opts.tools,
      fromSource: opts.fromSource,
      upgrade: opts.upgrade,
      enclave: opts.enclave,
      noSudo: opts.noSudo,
    });
  } catch (err) {
    console.error(`[hipster-install-tools] ${err.message}`);
    process.exit(2);
  }

  if (!opts.json) {
    console.log(`Hipster Tooling Installer (${plan.platform}) — detected package managers: ${plan.managers.join(', ') || 'none'}`);
  }

  const report = executeInstallPlan(plan, {
    dryRun: opts.dryRun,
    failFast: opts.failFast,
    inheritStdio: !opts.json && !opts.dryRun,
    onProgress: (rec) => {
      if (opts.json) return;
      if (rec.status === 'skipped-installed') {
        const upgradeHint = rec.managedBy === FLASHMOB_OWNER
          ? 'crew-flashmob graph upgrade'
          : 'node scripts/install-tools.js --tools crew-graph --upgrade';
        const verSuffix = rec.installedVersion
          ? ` (v${rec.installedVersion}${rec.outdated ? `, OUTDATED < v${rec.minVersion}; run \`${upgradeHint}\`` : ''})`
          : '';
        console.log(`  [ok]      ${rec.id.padEnd(13)} (${rec.category.padEnd(12)}) already installed at ${rec.installedPath}${verSuffix}`);
      } else if (rec.status === 'delegated-to-flashmob') {
        console.log(`  [owner]   ${rec.id.padEnd(13)} (${rec.category.padEnd(12)}) ${rec.note}`);
      } else if (rec.status === 'would-install' || rec.status === 'would-upgrade') {
        console.log(`  [plan]    ${rec.id.padEnd(13)} (${rec.category.padEnd(12)}) -> ${rec.command}`);
      } else if (rec.status === 'blocked-enclave') {
        console.log(`  [enclave] ${rec.id.padEnd(13)} (${rec.category.padEnd(12)}) ${rec.note}`);
      } else if (rec.status === 'installed') {
        console.log(`  [added]   ${rec.id.padEnd(13)} (${rec.category.padEnd(12)}) installed via ${rec.manager}`);
      } else if (rec.status === 'manual-required') {
        console.log(`  [manual]  ${rec.id.padEnd(13)} (${rec.category.padEnd(12)}) ${rec.note}`);
      } else {
        console.log(`  [failed]  ${rec.id.padEnd(13)} (${rec.category.padEnd(12)}) ${rec.command} -> ${rec.error || `exit ${rec.exitCode}`}`);
      }
    },
  });

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const s = report.summary;
    console.log('');
    console.log(
      `Summary: total=${s.total} installed=${s.alreadyInstalled + s.installed} `
      + (opts.dryRun ? `wouldInstall=${s.wouldInstall} ` : `newlyInstalled=${s.installed} failed=${s.failed} `)
      + `delegated=${s.delegatedToFlashmob} manualRequired=${s.manualRequired}`
    );
    if (!opts.dryRun && s.installed > 0) {
      const hint = plan.platform === 'win32'
        ? 'Ensure %APPDATA%\\npm, %USERPROFILE%\\.local\\bin, %USERPROFILE%\\.cargo\\bin, and %USERPROFILE%\\scoop\\shims are on PATH.'
        : 'Ensure ~/.local/bin, ~/.cargo/bin, and your global npm bin directory are on PATH, then run `npm run tools:check` to verify.';
      console.log(`Tip: ${hint}`);
    }
  }

  if (!opts.dryRun && (report.summary.failed > 0 || report.summary.blockedEnclave > 0)) {
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[hipster-install-tools] ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  TOOL_CATALOG,
  TOOL_INSTALL_RECIPES,
  PACKAGE_MANAGER_BINARIES,
  VALID_CATEGORIES,
  SCRUBBED_ENV_KEYS,
  CREW_GRAPH_REPO_URL,
  CREW_GRAPH_RELEASE_BASE_URL,
  CREW_GRAPH_RELEASE_TARGETS,
  ALLOWED_RELEASE_HOSTS,
  MIN_CREW_GRAPH_VERSION,
  isEnclaveBlocked,
  parseSemverParts,
  parseCrewGraphVersion,
  compareSemver,
  getCrewGraphVersion,
  scrubChildEnv,
  findExecutable,
  detectPackageManagers,
  detectToolBinary,
  normalizePlatform,
  selectTargetTools,
  getCrewGraphReleaseAsset,
  parseSha256Sums,
  verifyBinarySha256,
  extractBinaryFromTarGz,
  extractBinaryFromZip,
  validateReleaseHttpsUrl,
  fetchHttpsBuffer,
  installCrewGraphFromRelease,
  resolveInstallCommand,
  resolveWindowsSafeInvocation,
  buildInstallPlan,
  executeInstallPlan,
  parseCliArgs,
};

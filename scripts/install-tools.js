#!/usr/bin/env node
'use strict';
// Hipster Cross-Platform Local Tooling Installer (macOS / Linux / Windows).
// Explicit, user-invoked installer for optional browser-a11y, visual-svg,
// cli-proof, and docs-visual binaries. Never invoked automatically by hooks or engine/.
// Security invariants:
//   - shell: false everywhere (strict argument arrays, zero shell-piped remote installers)
//   - scrubbed child environment (strips NODE_OPTIONS, LD_PRELOAD, DYLD_*, BASH_ENV, etc.)
//   - supports --check/--list, --dry-run, --category, --tools, --platform, --no-sudo, --fail-fast, --json

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { resolveWinPathExts } = require('../lib/fs-safe');
const { getHomeDir } = require('../hooks/ensemble');

const VALID_CATEGORIES = Object.freeze(new Set([
  'browser-a11y',
  'visual-svg',
  'cli-proof',
  'docs-visual',
  'all',
]));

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

function findExecutable(binName, env = process.env, options = {}) {
  const platform = options.platform || process.platform;
  const isWin = platform === 'win32';
  const home = getHomeDir(env);
  const pathSep = isWin ? ';' : ':';
  const rawDirs = String((env && env.PATH) || '').split(pathSep).filter(Boolean);
  let extraDirs = [];
  if (options.includeDefaultDirs !== false) {
    if (isWin) {
      extraDirs = [
        path.join(home, 'scoop', 'shims'),
        path.join(home, 'AppData', 'Roaming', 'npm'),
        path.join(home, '.local', 'bin'),
      ];
    } else if (platform === 'darwin') {
      extraDirs = [
        '/opt/homebrew/bin',
        '/usr/local/bin',
        path.join(home, '.local', 'bin'),
        '/Applications/LibreOffice.app/Contents/MacOS',
      ];
    } else {
      extraDirs = [
        '/usr/local/bin',
        LINUXBREW_BIN_DIR,
        path.join(home, '.local', 'bin'),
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
      throw new Error(`Unknown category "${cat}". Valid categories: browser-a11y, visual-svg, cli-proof, docs-visual, all`);
    }
    if (cat === 'all') {
      return allIds;
    }
    wantedCats.add(cat);
  }
  return allIds.filter((id) => wantedCats.has(TOOL_CATALOG[id].category));
}

function resolveInstallCommand(toolId, {
  platform = process.platform,
  managers = {},
  noSudo = false,
  isRoot = (typeof process.getuid === 'function' ? process.getuid() === 0 : false),
} = {}) {
  const plat = normalizePlatform(platform);
  const recipe = TOOL_INSTALL_RECIPES[toolId];
  if (!recipe) return null;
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
  const managers = options.managers || detectPackageManagers(env, {
    platform,
    includeDefaultDirs: options.includeDefaultDirs,
  });
  const selectedIds = selectTargetTools({
    tools: options.tools || [],
    categories: options.categories || [],
  });
  const noSudo = Boolean(options.noSudo);
  const isRoot = typeof options.isRoot === 'boolean'
    ? options.isRoot
    : (typeof process.getuid === 'function' ? process.getuid() === 0 : false);

  const items = selectedIds.map((id) => {
    const spec = TOOL_CATALOG[id];
    const installedPath = options.skipDetectInstalled
      ? null
      : detectToolBinary(id, env, {
        platform,
        includeDefaultDirs: options.includeDefaultDirs,
        cwd: options.cwd,
      });
    const plan = resolveInstallCommand(id, { platform, managers, noSudo, isRoot });
    return {
      id,
      category: spec.category,
      binaries: spec.binaries,
      installed: Boolean(installedPath),
      installedPath: installedPath || null,
      action: installedPath
        ? 'already-installed'
        : (plan && plan.binary ? 'install' : 'manual-required'),
      manager: plan ? plan.manager : null,
      binary: plan ? plan.binary : null,
      args: plan ? plan.args : [],
      command: plan ? plan.display : null,
      note: plan ? plan.note : null,
      homepage: plan ? plan.homepage : null,
      suggestedManagers: (plan && plan.suggestedManagers) || [],
    };
  });

  return {
    platform,
    managers: Object.keys(managers).sort(),
    totalSelected: items.length,
    alreadyInstalled: items.filter((i) => i.installed).length,
    toInstall: items.filter((i) => i.action === 'install').length,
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
    if (item.action === 'manual-required' || !item.binary) {
      const rec = { ...item, status: 'manual-required', ok: false };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }
    if (dryRun) {
      const rec = { ...item, status: 'would-install', ok: true };
      results.push(rec);
      if (onProgress) onProgress(rec);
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
  const manualCount = results.filter((r) => r.status === 'manual-required').length;
  return {
    platform: plan.platform,
    dryRun,
    managers: plan.managers,
    summary: {
      total: plan.totalSelected,
      alreadyInstalled: plan.alreadyInstalled,
      installed: installedCount,
      wouldInstall: results.filter((r) => r.status === 'would-install').length,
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
    json: false,
    noSudo: false,
    failFast: false,
    help: false,
    platform: null,
    categories: [],
    tools: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--check' || a === '--list') {
      opts.checkOnly = true;
      opts.dryRun = true;
    } else if (a === '--json') opts.json = true;
    else if (a === '--no-sudo') opts.noSudo = true;
    else if (a === '--fail-fast') opts.failFast = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--platform') {
      if (!argv[i + 1]) throw new Error('Missing value for --platform');
      opts.platform = argv[++i];
    } else if (a.startsWith('--platform=')) {
      const val = a.slice('--platform='.length);
      if (!val) throw new Error('Missing value for --platform');
      opts.platform = val;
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
  console.log([
    'Hipster Cross-Platform Local Tooling Installer (macOS / Linux / Windows)',
    '',
    'Usage: node scripts/install-tools.js [options]  (or: npm run install:tools -- [options])',
    '',
    'Options:',
    '  --check, --list                 Show installed vs. missing status for all 9 tools',
    '  --dry-run                       Preview exact install plan without installing anything',
    '  --category <list>               Filter by category: browser-a11y,visual-svg,cli-proof,docs-visual,all',
    '  --tools <id[,id...]>            Install specific tool IDs only (comma-separated)',
    '  --platform <darwin|linux|win32> Override OS target for --dry-run inspection',
    '  --no-sudo                       Skip Linux root package managers (use user-space managers only)',
    '  --fail-fast                     Stop on first install failure (default: continue remaining tools)',
    '  --json                          Output machine-readable JSON summary',
    '  -h, --help                      Show this help text',
    '',
    'Supported tools (9):',
    `  ${Object.keys(TOOL_CATALOG).join(', ')}`,
    '',
    'Note: Hipster NEVER auto-installs tools from hooks or engine/; this script is strictly opt-in.',
  ].join('\n'));
}

function main(argv = process.argv.slice(2)) {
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

  let plan;
  try {
    plan = buildInstallPlan({
      platform: opts.platform || process.platform,
      categories: opts.categories,
      tools: opts.tools,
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
        console.log(`  [ok]      ${rec.id.padEnd(13)} (${rec.category.padEnd(12)}) already installed at ${rec.installedPath}`);
      } else if (rec.status === 'would-install') {
        console.log(`  [plan]    ${rec.id.padEnd(13)} (${rec.category.padEnd(12)}) -> ${rec.command}`);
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
      + `manualRequired=${s.manualRequired}`
    );
    if (!opts.dryRun && s.installed > 0) {
      const hint = plan.platform === 'win32'
        ? 'Ensure %APPDATA%\\npm, %USERPROFILE%\\.local\\bin, and %USERPROFILE%\\scoop\\shims are on PATH.'
        : 'Ensure ~/.local/bin and your global npm bin directory are on PATH, then run `npm run tools:check` to verify.';
      console.log(`Tip: ${hint}`);
    }
  }

  if (!opts.dryRun && report.summary.failed > 0) {
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  TOOL_CATALOG,
  TOOL_INSTALL_RECIPES,
  PACKAGE_MANAGER_BINARIES,
  VALID_CATEGORIES,
  SCRUBBED_ENV_KEYS,
  scrubChildEnv,
  findExecutable,
  detectPackageManagers,
  detectToolBinary,
  normalizePlatform,
  selectTargetTools,
  resolveInstallCommand,
  resolveWindowsSafeInvocation,
  buildInstallPlan,
  executeInstallPlan,
  parseCliArgs,
};

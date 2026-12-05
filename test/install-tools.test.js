'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const INSTALL_TOOLS_PATH = path.join(ROOT, 'scripts', 'install-tools.js');

const {
  TOOL_CATALOG,
  TOOL_INSTALL_RECIPES,
  PACKAGE_MANAGER_BINARIES,
  VALID_CATEGORIES,
  SCRUBBED_ENV_KEYS,
  scrubChildEnv,
  resolveInstallCommand,
  resolveWindowsSafeInvocation,
  buildInstallPlan,
  executeInstallPlan,
} = require('../scripts/install-tools');

const CATEGORY_EXPECTED_TOOLS = Object.freeze({
  'browser-a11y': ['playwright', 'axe-core', 'lighthouse'],
  'visual-svg': ['svgo', 'odiff'],
  'cli-proof': ['vhs', 'asciinema'],
  'docs-visual': ['poppler', 'libreoffice'],
  all: ['playwright', 'axe-core', 'lighthouse', 'svgo', 'odiff', 'vhs', 'asciinema', 'poppler', 'libreoffice'],
});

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

function makeTmpDir(prefix = 'hp-install-tools-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function createSentinelShims(binDir, markerFile) {
  const isWin = process.platform === 'win32';
  const names = ['npm', 'brew', 'apt-get', 'dnf', 'pacman', 'snap', 'sudo', 'winget', 'scoop', 'choco'];
  for (const name of names) {
    if (isWin) {
      const cmdPath = path.join(binDir, `${name}.cmd`);
      fs.writeFileSync(
        cmdPath,
        `@echo off\r\necho invoked %~n0>>"${markerFile}"\r\nexit /b 99\r\n`,
        'utf8'
      );
    } else {
      const shPath = path.join(binDir, name);
      fs.writeFileSync(
        shPath,
        `#!/bin/sh\necho "${name}" >> "${markerFile}"\nexit 99\n`,
        { encoding: 'utf8', mode: 0o755 }
      );
      fs.chmodSync(shPath, 0o755);
    }
  }
}

function runInstallToolsCli(args, env) {
  return spawnSync(process.execPath, [INSTALL_TOOLS_PATH, ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 15000,
    shell: false,
  });
}

test('unit: --dry-run buildInstallPlan & executeInstallPlan across darwin|linux|win32 and all categories never spawn installers', () => {
  const mockedManagersByPlatform = {
    darwin: { brew: '/opt/homebrew/bin/brew', npm: '/usr/local/bin/npm' },
    linux: { brew: '/usr/local/bin/brew', apt: '/usr/bin/apt-get', sudo: '/usr/bin/sudo', npm: '/usr/bin/npm' },
    win32: {
      winget: 'C:\\Windows\\System32\\winget.exe',
      scoop: 'C:\\scoop\\shims\\scoop.cmd',
      npm: 'C:\\nodejs\\npm.cmd',
    },
  };

  for (const platform of ['darwin', 'linux', 'win32']) {
    for (const [category, expectedTools] of Object.entries(CATEGORY_EXPECTED_TOOLS)) {
      let spawnCount = 0;
      const spawnFn = () => {
        spawnCount += 1;
        return { status: 0 };
      };

      const plan = buildInstallPlan({
        platform,
        categories: [category],
        managers: mockedManagersByPlatform[platform],
        skipDetectInstalled: true,
        isRoot: false,
      });

      assert.strictEqual(plan.platform, platform);
      assert.strictEqual(plan.totalSelected, expectedTools.length);
      assert.deepStrictEqual(plan.items.map((item) => item.id), expectedTools);

      const report = executeInstallPlan(plan, { dryRun: true, spawnFn });
      assert.strictEqual(spawnCount, 0, `${platform}/${category} dry-run must never call spawnFn`);
      assert.strictEqual(report.dryRun, true);
      assert.strictEqual(report.summary.installed, 0);
      assert.strictEqual(report.summary.failed, 0);
      assert.strictEqual(report.summary.wouldInstall, expectedTools.length);

      for (const rec of report.results) {
        assert.strictEqual(rec.status, 'would-install');
        assert.strictEqual(rec.ok, true);
        assert.ok(Array.isArray(rec.args) && rec.args.length > 0, `${platform}/${rec.id} must use argv array`);
      }
    }
  }
});

test('CLI: --check --json and --dry-run --json across darwin|linux|win32 never invoke package managers', () => {
  const tmpRoot = makeTmpDir('hp-install-cli-');
  try {
    const fakeHome = path.join(tmpRoot, 'home');
    const fakeBin = path.join(tmpRoot, 'bin');
    const markerFile = path.join(tmpRoot, 'mutated.marker');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(fakeBin, { recursive: true });
    createSentinelShims(fakeBin, markerFile);

    const isolatedEnv = {
      PATH: fakeBin,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
      SystemRoot: process.env.SystemRoot || '',
    };

    for (const platform of ['darwin', 'linux', 'win32']) {
      const checkRes = runInstallToolsCli(['--check', '--platform', platform, '--json'], isolatedEnv);
      assert.strictEqual(checkRes.status, 0, `--check --platform ${platform} failed: ${checkRes.stderr}`);
      const checkJson = JSON.parse(checkRes.stdout);
      assert.strictEqual(checkJson.platform, platform);
      assert.strictEqual(checkJson.dryRun, true);
      assert.strictEqual(checkJson.summary.total, 9);
      assert.strictEqual(checkJson.summary.installed, 0);
      assert.strictEqual(checkJson.summary.failed, 0);

      for (const [category, expectedTools] of Object.entries(CATEGORY_EXPECTED_TOOLS)) {
        if (category === 'all') continue;
        const dryRes = runInstallToolsCli(
          ['--dry-run', '--platform', platform, '--category', category, '--json'],
          isolatedEnv
        );
        assert.strictEqual(dryRes.status, 0, `--dry-run ${platform}/${category} failed: ${dryRes.stderr}`);
        const dryJson = JSON.parse(dryRes.stdout);
        assert.strictEqual(dryJson.platform, platform);
        assert.strictEqual(dryJson.dryRun, true);
        assert.strictEqual(dryJson.summary.installed, 0);
        assert.strictEqual(dryJson.summary.failed, 0);
        assert.deepStrictEqual(dryJson.results.map((r) => r.id), expectedTools);
        for (const rec of dryJson.results) {
          assert.ok(
            ['skipped-installed', 'would-install', 'manual-required'].includes(rec.status),
            `Unexpected status ${rec.status} for ${platform}/${rec.id}`
          );
        }
      }
    }

    assert.strictEqual(fs.existsSync(markerFile), false, 'Sentinel shims must never be executed during --check or --dry-run');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('static & runtime: shell: false enforced everywhere, zero curl|sh or wget|sh patterns, and safe Windows .ps1 shim resolution', () => {
  const source = fs.readFileSync(INSTALL_TOOLS_PATH, 'utf8');
  assert.strictEqual(/shell\s*:\s*true/i.test(source), false, 'install-tools.js must never enable shell: true');
  assert.match(source, /shell\s*:\s*false/, 'install-tools.js must explicitly pass shell: false');
  assert.strictEqual(/\b(?:execSync|exec)\s*\(/.test(source), false, 'install-tools.js must never call exec or execSync');
  assert.strictEqual(
    /\b(?:curl|wget)\b[^\n]*\|\s*(?:sh|bash|zsh)\b/i.test(source),
    false,
    'install-tools.js must never contain curl|sh or wget|sh patterns'
  );

  for (const [toolId, recipe] of Object.entries(TOOL_INSTALL_RECIPES)) {
    assert.ok(TOOL_CATALOG[toolId], `Recipe tool ${toolId} must exist in TOOL_CATALOG`);
    for (const platform of ['darwin', 'linux', 'win32']) {
      const strategies = recipe[platform];
      assert.ok(Array.isArray(strategies) && strategies.length > 0, `${toolId}/${platform} must define recipes`);
      for (const strat of strategies) {
        assert.ok(PACKAGE_MANAGER_BINARIES[strat.manager], `Unknown manager ${strat.manager} in ${toolId}/${platform}`);
        assert.ok(Array.isArray(strat.args) && strat.args.length > 0, `${toolId}/${platform} args must be non-empty array`);
        for (const arg of strat.args) {
          assert.strictEqual(typeof arg, 'string');
          assert.ok(arg.length > 0);
          assert.strictEqual(/\b(?:curl|wget)\b/i.test(arg), false, `Disallowed downloader token in ${toolId}: ${arg}`);
          assert.strictEqual(/[|;&`]|(?:\$\()/.test(arg), false, `Disallowed shell metachar in ${toolId}: ${arg}`);
        }
      }
    }
  }

  const capturedCalls = [];
  const plan = buildInstallPlan({
    platform: 'darwin',
    tools: ['svgo'],
    managers: { npm: '/usr/local/bin/npm' },
    skipDetectInstalled: true,
  });

  const report = executeInstallPlan(plan, {
    dryRun: false,
    env: { PATH: '/usr/local/bin', HOME: '/tmp/hipster-test' },
    spawnFn: (binary, args, opts) => {
      capturedCalls.push({ binary, args, opts });
      return { status: 0, stdout: '', stderr: '' };
    },
  });

  assert.strictEqual(report.summary.installed, 1);
  assert.strictEqual(capturedCalls.length, 1);
  assert.strictEqual(capturedCalls[0].binary, '/usr/local/bin/npm');
  assert.deepStrictEqual(capturedCalls[0].args, ['install', '-g', 'svgo']);
  assert.strictEqual(capturedCalls[0].opts.shell, false);

  const tmpRoot = makeTmpDir('hp-win-shim-');
  try {
    const winBinDir = path.join(tmpRoot, 'winbin');
    fs.mkdirSync(winBinDir, { recursive: true });
    const cmdPath = path.join(winBinDir, 'npm.cmd');
    const ps1Path = path.join(winBinDir, 'npm.ps1');
    const pwshPath = path.join(winBinDir, 'pwsh.exe');

    fs.writeFileSync(cmdPath, '@echo off\r\n', 'utf8');
    fs.writeFileSync(ps1Path, 'Write-Output "ok"\n', 'utf8');
    fs.writeFileSync(pwshPath, '#!/bin/sh\nexit 0\n', { encoding: 'utf8', mode: 0o755 });
    if (process.platform !== 'win32') fs.chmodSync(pwshPath, 0o755);

    const inv = resolveWindowsSafeInvocation(
      cmdPath,
      ['install', '-g', 'svgo'],
      { PATH: winBinDir, PATHEXT: '.EXE;.CMD' },
      { platform: 'win32' }
    );
    assert.strictEqual(inv.binary, pwshPath);
    assert.deepStrictEqual(inv.args, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1Path, 'install', '-g', 'svgo']);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('scrubChildEnv drops all 10 dangerous env variables and case variants while preserving benign keys', () => {
  assert.strictEqual(SCRUBBED_ENV_KEYS.size, DANGEROUS_ENV_KEYS.length);
  for (const key of DANGEROUS_ENV_KEYS) {
    assert.ok(SCRUBBED_ENV_KEYS.has(key), `SCRUBBED_ENV_KEYS must include ${key}`);
  }

  const poisoned = {
    PATH: '/usr/local/bin:/usr/bin',
    HOME: '/tmp/home-user',
    LANG: 'en_US.UTF-8',
    NODE_OPTIONS: '--require /tmp/evil.js',
    LD_PRELOAD: '/tmp/evil.so',
    LD_LIBRARY_PATH: '/tmp/lib',
    DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
    DYLD_LIBRARY_PATH: '/tmp/dylib',
    BASH_ENV: '/tmp/bashenv',
    ENV: '/tmp/env',
    PROMPT_COMMAND: 'id',
    GIT_SSH_COMMAND: 'ssh -oProxyCommand=evil',
    GIT_EXEC_PATH: '/tmp/git-exec',
    node_options: '--inspect=0.0.0.0:9229',
    Ld_Preload: '/tmp/mixed.so',
  };
  const snapshot = { ...poisoned };
  const cleaned = scrubChildEnv(poisoned);

  assert.deepStrictEqual(poisoned, snapshot, 'scrubChildEnv must not mutate input env');
  assert.strictEqual(cleaned.PATH, poisoned.PATH);
  assert.strictEqual(cleaned.HOME, poisoned.HOME);
  assert.strictEqual(cleaned.LANG, poisoned.LANG);

  for (const key of [...DANGEROUS_ENV_KEYS, 'node_options', 'Ld_Preload']) {
    assert.strictEqual(Object.prototype.hasOwnProperty.call(cleaned, key), false, `${key} must be stripped`);
  }

  let receivedEnv = null;
  const plan = buildInstallPlan({
    platform: 'linux',
    tools: ['svgo'],
    managers: { npm: '/usr/bin/npm' },
    skipDetectInstalled: true,
  });
  executeInstallPlan(plan, {
    dryRun: false,
    env: poisoned,
    spawnFn: (_bin, _args, opts) => {
      receivedEnv = opts.env;
      return { status: 0, stdout: '', stderr: '' };
    },
  });

  assert.ok(receivedEnv && typeof receivedEnv === 'object');
  for (const key of [...DANGEROUS_ENV_KEYS, 'node_options', 'Ld_Preload']) {
    assert.strictEqual(Object.prototype.hasOwnProperty.call(receivedEnv, key), false, `spawned env must strip ${key}`);
  }
});

test('--no-sudo skips Linux root managers and unknown tool/category/platform/flag exit with code 2', () => {
  const libreWithSudo = resolveInstallCommand('libreoffice', {
    platform: 'linux',
    managers: { apt: '/usr/bin/apt-get', sudo: '/usr/bin/sudo' },
    noSudo: false,
    isRoot: false,
  });
  assert.strictEqual(libreWithSudo.manager, 'apt');
  assert.strictEqual(libreWithSudo.binary, '/usr/bin/sudo');
  assert.deepStrictEqual(libreWithSudo.args, ['/usr/bin/apt-get', 'install', '-y', 'libreoffice']);

  const libreNoSudo = resolveInstallCommand('libreoffice', {
    platform: 'linux',
    managers: { apt: '/usr/bin/apt-get', sudo: '/usr/bin/sudo' },
    noSudo: true,
    isRoot: false,
  });
  assert.strictEqual(libreNoSudo.manager, null);
  assert.strictEqual(libreNoSudo.binary, null);

  const vhsNoSudo = resolveInstallCommand('vhs', {
    platform: 'linux',
    managers: { brew: '/usr/local/bin/brew', apt: '/usr/bin/apt-get', sudo: '/usr/bin/sudo' },
    noSudo: true,
    isRoot: false,
  });
  assert.strictEqual(vhsNoSudo.manager, 'brew');
  assert.strictEqual(vhsNoSudo.binary, '/usr/local/bin/brew');
  assert.deepStrictEqual(vhsNoSudo.args, ['install', 'vhs']);

  const popplerPlan = buildInstallPlan({
    platform: 'linux',
    tools: ['poppler'],
    managers: { apt: '/usr/bin/apt-get', sudo: '/usr/bin/sudo' },
    noSudo: true,
    isRoot: false,
    skipDetectInstalled: true,
  });
  assert.strictEqual(popplerPlan.items[0].action, 'manual-required');
  assert.strictEqual(popplerPlan.items[0].binary, null);

  const tmpRoot = makeTmpDir('hp-nosudo-cli-');
  try {
    const fakeHome = path.join(tmpRoot, 'home');
    const fakeBin = path.join(tmpRoot, 'bin');
    const markerFile = path.join(tmpRoot, 'mutated.marker');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(fakeBin, { recursive: true });
    createSentinelShims(fakeBin, markerFile);

    const isolatedEnv = {
      PATH: fakeBin,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
      SystemRoot: process.env.SystemRoot || '',
    };

    const noSudoCli = runInstallToolsCli(
      ['--dry-run', '--platform', 'linux', '--no-sudo', '--tools', 'libreoffice', '--json'],
      isolatedEnv
    );
    assert.strictEqual(noSudoCli.status, 0, `--no-sudo CLI failed: ${noSudoCli.stderr}`);
    const parsedNoSudo = JSON.parse(noSudoCli.stdout);
    assert.strictEqual(parsedNoSudo.results.length, 1);
    if (!parsedNoSudo.results[0].installed) {
      assert.strictEqual(parsedNoSudo.results[0].status, 'manual-required');
      assert.strictEqual(parsedNoSudo.results[0].binary, null);
    }

    assert.ok(VALID_CATEGORIES.has('browser-a11y'));

    const unknownToolRes = runInstallToolsCli(['--dry-run', '--tools', 'nonexistent-tool', '--json'], isolatedEnv);
    assert.strictEqual(unknownToolRes.status, 2);
    assert.match(unknownToolRes.stderr, /Unknown tool/i);

    const unknownCatRes = runInstallToolsCli(['--dry-run', '--category', 'bogus-category', '--json'], isolatedEnv);
    assert.strictEqual(unknownCatRes.status, 2);
    assert.match(unknownCatRes.stderr, /Unknown category/i);

    const badPlatRes = runInstallToolsCli(['--dry-run', '--platform', 'solaris', '--json'], isolatedEnv);
    assert.strictEqual(badPlatRes.status, 2);

    const unknownFlagRes = runInstallToolsCli(['--definitely-not-a-flag'], isolatedEnv);
    assert.strictEqual(unknownFlagRes.status, 2);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const INSTALL_TOOLS_PATH = path.join(ROOT, 'scripts', 'install-tools.js');

const {
  TOOL_CATALOG,
  TOOL_INSTALL_RECIPES,
  PACKAGE_MANAGER_BINARIES,
  VALID_CATEGORIES,
  SCRUBBED_ENV_KEYS,
  CREW_GRAPH_RELEASE_BASE_URL,
  CREW_GRAPH_RELEASE_TARGETS,
  MIN_CREW_GRAPH_VERSION,
  isEnclaveBlocked,
  parseCrewGraphVersion,
  compareSemver,
  getCrewGraphVersion,
  scrubChildEnv,
  getCrewGraphReleaseAsset,
  parseSha256Sums,
  verifyBinarySha256,
  extractBinaryFromTarGz,
  installCrewGraphFromRelease,
  resolveInstallCommand,
  resolveWindowsSafeInvocation,
  buildInstallPlan,
  executeInstallPlan,
  parseCliArgs,
} = require('../scripts/install-tools');

const CATEGORY_EXPECTED_TOOLS = Object.freeze({
  graph: ['crew-graph'],
  'browser-a11y': ['playwright', 'axe-core', 'lighthouse'],
  'visual-svg': ['svgo', 'odiff'],
  'cli-proof': ['vhs', 'asciinema'],
  'docs-visual': ['poppler', 'libreoffice'],
  all: ['crew-graph', 'playwright', 'axe-core', 'lighthouse', 'svgo', 'odiff', 'vhs', 'asciinema', 'poppler', 'libreoffice'],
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
  const names = ['cargo', 'npm', 'brew', 'apt-get', 'dnf', 'pacman', 'snap', 'sudo', 'winget', 'scoop', 'choco'];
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
  const tmpSolo = makeTmpDir('hp-install-solo-');
  const soloEnv = {
    HOME: tmpSolo,
    USERPROFILE: tmpSolo,
    CREW_CONFIG_DIR: path.join(tmpSolo, '.config', 'crew'),
    PATH: '',
  };
  const mockedManagersByPlatform = {
    darwin: { cargo: '/usr/local/bin/cargo', brew: '/opt/homebrew/bin/brew', npm: '/usr/local/bin/npm' },
    linux: { cargo: '/usr/local/bin/cargo', brew: '/opt/homebrew/bin/brew', apt: '/usr/bin/apt-get', sudo: '/usr/bin/sudo', npm: '/usr/bin/npm' },
    win32: {
      cargo: ['C:', 'cargo', 'bin', 'cargo.exe'].join('\\'),
      winget: 'C:\\Windows\\System32\\winget.exe',
      scoop: 'C:\\scoop\\shims\\scoop.cmd',
      npm: 'C:\\nodejs\\npm.cmd',
    },
  };

  try {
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
          env: soloEnv,
          skipDetectInstalled: true,
          isRoot: false,
        });

      assert.strictEqual(plan.platform, platform);
      assert.strictEqual(plan.totalSelected, expectedTools.length);
      assert.deepStrictEqual(plan.items.map((item) => item.id), expectedTools);

        const report = executeInstallPlan(plan, { dryRun: true, env: soloEnv, spawnFn });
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
  } finally {
    fs.rmSync(tmpSolo, { recursive: true, force: true });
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
      CREW_CONFIG_DIR: path.join(fakeHome, '.config', 'crew'),
      PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
      SystemRoot: process.env.SystemRoot || '',
    };

    for (const platform of ['darwin', 'linux', 'win32']) {
      const checkRes = runInstallToolsCli(['--check', '--platform', platform, '--json'], isolatedEnv);
      assert.strictEqual(checkRes.status, 0, `--check --platform ${platform} failed: ${checkRes.stderr}`);
      const checkJson = JSON.parse(checkRes.stdout);
      assert.strictEqual(checkJson.platform, platform);
      assert.strictEqual(checkJson.dryRun, true);
      assert.strictEqual(checkJson.summary.total, 10);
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

function buildTarGzFixture(entryName, payloadBuf, typeChar = '0') {
  const header = Buffer.alloc(512, 0);
  Buffer.from(entryName, 'utf8').copy(header, 0, 0, 100);
  Buffer.from('0000755\0', 'ascii').copy(header, 100);
  Buffer.from('0000000\0', 'ascii').copy(header, 108);
  Buffer.from('0000000\0', 'ascii').copy(header, 116);
  Buffer.from(`${payloadBuf.length.toString(8).padStart(11, '0')}\0`, 'ascii').copy(header, 124);
  Buffer.from('00000000000\0', 'ascii').copy(header, 136);
  header.fill(0x20, 148, 156);
  header[156] = typeChar.charCodeAt(0);
  Buffer.from('ustar\0', 'ascii').copy(header, 257);
  Buffer.from('00', 'ascii').copy(header, 263);

  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(header, 148);

  const padLen = (512 - (payloadBuf.length % 512)) % 512;
  const tarBuf = Buffer.concat([header, payloadBuf, Buffer.alloc(padLen, 0), Buffer.alloc(1024, 0)]);
  return zlib.gzipSync(tarBuf);
}

test('crew-graph solo install: SHA-256 release targets, cargo fallback, archive extraction guards, and enclave refusal', async () => {
  const expectedTargets = [
    ['darwin', 'arm64', 'crew-graph-aarch64-apple-darwin.tar.gz', 'crew-graph'],
    ['darwin', 'x64', 'crew-graph-x86_64-apple-darwin.tar.gz', 'crew-graph'],
    ['linux', 'x64', 'crew-graph-x86_64-unknown-linux-gnu.tar.gz', 'crew-graph'],
    ['linux', 'arm64', 'crew-graph-aarch64-unknown-linux-gnu.tar.gz', 'crew-graph'],
    ['win32', 'x64', 'crew-graph-x86_64-pc-windows-msvc.zip', 'crew-graph.exe'],
  ];
  assert.strictEqual(Object.keys(CREW_GRAPH_RELEASE_TARGETS).length, 5);
  for (const [plat, arch, assetName, binName] of expectedTargets) {
    const asset = getCrewGraphReleaseAsset(plat, arch);
    assert.ok(asset, `Expected asset for ${plat}/${arch}`);
    assert.strictEqual(asset.assetName, assetName);
    assert.strictEqual(asset.binaryName, binName);
    assert.strictEqual(asset.downloadUrl, `${CREW_GRAPH_RELEASE_BASE_URL}/${assetName}`);
    assert.strictEqual(asset.checksumsUrl, `${CREW_GRAPH_RELEASE_BASE_URL}/SHA256SUMS.txt`);
  }

  const cargoCmd = resolveInstallCommand('crew-graph', {
    platform: 'darwin',
    arch: 'arm64',
    fromSource: true,
    managers: { cargo: '/usr/local/bin/cargo' },
  });
  assert.strictEqual(cargoCmd.manager, 'cargo');
  assert.deepStrictEqual(cargoCmd.args, [
    'install',
    '--git',
    'https://github.com/openasocket/crew-graph.git',
    '--locked',
    'crew-graph',
  ]);

  const tmpRoot = makeTmpDir('hp-cg-release-');
  try {
    const binPayload = Buffer.from('#!/bin/sh\necho crew-graph-ok\n', 'utf8');
    const tgzBuf = buildTarGzFixture('crew-graph', binPayload, '0');
    const digest = crypto.createHash('sha256').update(tgzBuf).digest('hex');
    const asset = getCrewGraphReleaseAsset('darwin', 'arm64');
    const sumsText = `${digest}  ${asset.assetName}\n`;

    assert.strictEqual(parseSha256Sums(sumsText, asset.assetName), digest);
    assert.strictEqual(verifyBinarySha256(tgzBuf, sumsText, asset.assetName), digest);

    const installed = await installCrewGraphFromRelease({
      platform: 'darwin',
      arch: 'arm64',
      env: { HOME: tmpRoot, USERPROFILE: tmpRoot },
      fetchBufferFn: async (url) => {
        if (url.endsWith('SHA256SUMS.txt')) return Buffer.from(sumsText, 'utf8');
        if (url.endsWith(asset.assetName)) return tgzBuf;
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    assert.strictEqual(installed.ok, true);
    assert.strictEqual(installed.sha256, digest);
    const destPath = path.join(tmpRoot, '.local', 'bin', 'crew-graph');
    assert.strictEqual(installed.installedPath, destPath);
    assert.strictEqual(fs.readFileSync(destPath, 'utf8'), binPayload.toString('utf8'));

    await assert.rejects(
      () => installCrewGraphFromRelease({
        platform: 'darwin',
        arch: 'arm64',
        env: { HOME: tmpRoot, USERPROFILE: tmpRoot },
        fetchBufferFn: async (url) => {
          if (url.endsWith('SHA256SUMS.txt')) return Buffer.from(`${'0'.repeat(64)}  ${asset.assetName}\n`, 'utf8');
          return tgzBuf;
        },
      }),
      /SHA-256 mismatch/
    );

    await assert.rejects(
      () => installCrewGraphFromRelease({
        platform: 'darwin',
        arch: 'arm64',
        env: { HOME: tmpRoot, CREW_ENCLAVE: '1' },
      }),
      /CREW_ENCLAVE=1/
    );

    const evilTraversalTgz = buildTarGzFixture('../crew-graph', binPayload, '0');
    assert.throws(() => extractBinaryFromTarGz(evilTraversalTgz, 'crew-graph'), /path-traversal/);
    const evilSymlinkTgz = buildTarGzFixture('crew-graph', binPayload, '2');
    assert.throws(() => extractBinaryFromTarGz(evilSymlinkTgz, 'crew-graph'), /non-regular/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('crew-graph defers cleanly to crew-flashmob when $CREW_CONFIG_DIR/graph-owner.json sets owner="crew-flashmob"', () => {
  const tmpRoot = makeTmpDir('hp-cg-defer-');
  try {
    const fakeHome = path.join(tmpRoot, 'home');
    const crewDir = path.join(tmpRoot, 'crew');
    const binDir = path.join(tmpRoot, 'bin');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(crewDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    fs.writeFileSync(
      path.join(crewDir, 'graph-owner.json'),
      JSON.stringify({ schemaVersion: 1, owner: 'crew-flashmob', version: '0.5.0' }),
      'utf8'
    );

    const env = {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      CREW_CONFIG_DIR: crewDir,
      PATH: binDir,
    };

    const plan = buildInstallPlan({
      platform: 'darwin',
      arch: 'arm64',
      tools: ['crew-graph'],
      env,
      includeDefaultDirs: false,
      skipDetectInstalled: true,
    });
    assert.strictEqual(plan.ownedByFlashmob, true);
    assert.strictEqual(plan.graphOwner, 'crew-flashmob');
    assert.strictEqual(plan.managedByFlashmob, 1);
    assert.strictEqual(plan.items[0].action, 'managed-by-flashmob');
    assert.strictEqual(plan.items[0].managedBy, 'crew-flashmob');
    assert.strictEqual(plan.items[0].binary, null);

    let spawnCount = 0;
    const report = executeInstallPlan(plan, {
      dryRun: false,
      env,
      spawnFn: () => {
        spawnCount += 1;
        return { status: 0 };
      },
    });
    assert.strictEqual(spawnCount, 0, 'delegated crew-graph must never spawn installer');
    assert.strictEqual(report.summary.delegatedToFlashmob, 1);
    assert.strictEqual(report.summary.failed, 0);
    assert.strictEqual(report.results[0].status, 'delegated-to-flashmob');
    assert.strictEqual(report.results[0].ok, true);

    const cliRes = runInstallToolsCli(['--check', '--tools', 'crew-graph', '--json'], env);
    assert.strictEqual(cliRes.status, 0, `CLI check failed: ${cliRes.stderr}`);
    const cliJson = JSON.parse(cliRes.stdout);
    assert.strictEqual(cliJson.ownedByFlashmob, true);
    assert.strictEqual(cliJson.summary.delegatedToFlashmob, 1);
    assert.strictEqual(cliJson.results[0].status, 'delegated-to-flashmob');
    assert.strictEqual(cliJson.results[0].managedBy, 'crew-flashmob');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('crew-graph offline version check (MIN_CREW_GRAPH_VERSION=0.4.0), --upgrade, --enclave hard-block, and flashmob deferral', () => {
  assert.strictEqual(MIN_CREW_GRAPH_VERSION, '0.4.0');
  assert.strictEqual(TOOL_CATALOG['crew-graph'].minVersion, '0.4.0');
  assert.strictEqual(parseCrewGraphVersion('crew-graph 0.3.0\n'), '0.3.0');
  assert.strictEqual(parseCrewGraphVersion('crew-graph v0.4.0-rc.1'), '0.4.0-rc.1');
  assert.strictEqual(compareSemver('0.3.0', '0.4.0'), -1);
  assert.strictEqual(compareSemver('0.4.0', '0.4.0'), 0);
  assert.strictEqual(compareSemver('0.5.0', '0.4.0'), 1);
  assert.strictEqual(isEnclaveBlocked({}, false), false);
  assert.strictEqual(isEnclaveBlocked({}, true), true);
  assert.strictEqual(isEnclaveBlocked({ CREW_ENCLAVE: '1' }, false), true);
  assert.strictEqual(isEnclaveBlocked({ CREW_NO_NETWORK: '1' }, false), true);

  const parsedFlags = parseCliArgs(['--tools', 'crew-graph', '--upgrade', '--enclave', '--dry-run', '--json']);
  assert.strictEqual(parsedFlags.upgrade, true);
  assert.strictEqual(parsedFlags.enclave, true);
  assert.strictEqual(parsedFlags.dryRun, true);
  assert.strictEqual(parsedFlags.json, true);

  const tmpRoot = makeTmpDir('hp-cg-version-');
  try {
    const fakeHome = path.join(tmpRoot, 'home');
    const crewDir = path.join(tmpRoot, 'crew');
    const binDir = path.join(tmpRoot, 'bin');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(crewDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const isWin = process.platform === 'win32';
    const cgPath = path.join(binDir, isWin ? 'crew-graph.cmd' : 'crew-graph');
    fs.writeFileSync(
      cgPath,
      isWin ? '@echo off\r\necho crew-graph 0.3.0\r\n' : '#!/bin/sh\necho "crew-graph 0.3.0"\n',
      'utf8'
    );
    if (!isWin) fs.chmodSync(cgPath, 0o755);

    const env = {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      CREW_CONFIG_DIR: crewDir,
      PATH: binDir,
    };

    // Offline version probe helper
    const spawnOld = () => ({ status: 0, stdout: 'crew-graph 0.3.0\n', stderr: '' });
    const spawnOk = () => ({ status: 0, stdout: 'crew-graph 0.4.0\n', stderr: '' });
    assert.strictEqual(getCrewGraphVersion(cgPath, { env, spawnFn: spawnOld }), '0.3.0');
    assert.strictEqual(getCrewGraphVersion(cgPath, { env, spawnFn: spawnOk }), '0.4.0');

    // Outdated 0.3.0 vs current 0.4.0
    const oldPlan = buildInstallPlan({
      platform: 'darwin',
      arch: 'arm64',
      tools: ['crew-graph'],
      env,
      managers: { cargo: '/usr/bin/cargo' },
      includeDefaultDirs: false,
      versionSpawnFn: spawnOld,
    });
    assert.strictEqual(oldPlan.items[0].installed, true);
    assert.strictEqual(oldPlan.items[0].installedVersion, '0.3.0');
    assert.strictEqual(oldPlan.items[0].minVersion, '0.4.0');
    assert.strictEqual(oldPlan.items[0].outdated, true);
    assert.strictEqual(oldPlan.items[0].action, 'already-installed');
    assert.strictEqual(oldPlan.outdatedCount, 1);

    const currentPlan = buildInstallPlan({
      platform: 'darwin',
      arch: 'arm64',
      tools: ['crew-graph'],
      env,
      managers: { cargo: '/usr/bin/cargo' },
      includeDefaultDirs: false,
      versionSpawnFn: spawnOk,
    });
    assert.strictEqual(currentPlan.items[0].installedVersion, '0.4.0');
    assert.strictEqual(currentPlan.items[0].outdated, false);
    assert.strictEqual(currentPlan.outdatedCount, 0);

    // --upgrade with fromSource adds --force to cargo args and reports would-upgrade on dry-run
    const upgradeSourcePlan = buildInstallPlan({
      platform: 'darwin',
      arch: 'arm64',
      tools: ['crew-graph'],
      fromSource: true,
      upgrade: true,
      env,
      managers: { cargo: '/usr/bin/cargo' },
      includeDefaultDirs: false,
      versionSpawnFn: spawnOld,
    });
    assert.strictEqual(upgradeSourcePlan.items[0].action, 'upgrade');
    assert.ok(upgradeSourcePlan.items[0].args.includes('--force'), 'cargo upgrade must pass --force');
    const drySource = executeInstallPlan(upgradeSourcePlan, { dryRun: true, env });
    assert.strictEqual(drySource.results[0].status, 'would-upgrade');
    assert.strictEqual(drySource.summary.wouldUpgrade, 1);

    // --upgrade without fromSource prefers github-release
    const upgradeReleasePlan = buildInstallPlan({
      platform: 'darwin',
      arch: 'arm64',
      tools: ['crew-graph'],
      upgrade: true,
      env,
      managers: { cargo: '/usr/bin/cargo' },
      includeDefaultDirs: false,
      versionSpawnFn: spawnOld,
    });
    assert.strictEqual(upgradeReleasePlan.items[0].action, 'upgrade');
    assert.strictEqual(upgradeReleasePlan.items[0].manager, 'github-release');

    // --enclave, CREW_ENCLAVE=1, and CREW_NO_NETWORK=1 hard-block upgrade with zero spawns
    for (const [label, extraEnv, enclaveFlag] of [
      ['--enclave', {}, true],
      ['CREW_ENCLAVE=1', { CREW_ENCLAVE: '1' }, false],
      ['CREW_NO_NETWORK=1', { CREW_NO_NETWORK: '1' }, false],
    ]) {
      let spawnCount = 0;
      const encPlan = buildInstallPlan({
        platform: 'darwin',
        arch: 'arm64',
        tools: ['crew-graph'],
        upgrade: true,
        enclave: enclaveFlag,
        env: { ...env, ...extraEnv },
        managers: { cargo: '/usr/bin/cargo' },
        includeDefaultDirs: false,
        versionSpawnFn: spawnOld,
      });
      assert.strictEqual(encPlan.enclave, true, `${label} must mark plan.enclave=true`);
      assert.strictEqual(encPlan.items[0].action, 'blocked-enclave', `${label} must block upgrade`);
      const encExec = executeInstallPlan(encPlan, {
        dryRun: false,
        env: { ...env, ...extraEnv },
        spawnFn: () => {
          spawnCount += 1;
          return { status: 0 };
        },
      });
      assert.strictEqual(spawnCount, 0, `${label} must never spawn installer`);
      assert.strictEqual(encExec.results[0].status, 'blocked-enclave');
      assert.strictEqual(encExec.results[0].ok, false);
      assert.strictEqual(encExec.summary.blockedEnclave, 1);
    }

    // Flashmob-owned outdated crew-graph still defers and hints `crew-flashmob graph upgrade`
    fs.writeFileSync(
      path.join(crewDir, 'graph-owner.json'),
      JSON.stringify({ schemaVersion: 1, owner: 'crew-flashmob', version: '0.5.0' }),
      'utf8'
    );
    let flashmobSpawnCount = 0;
    const fmPlan = buildInstallPlan({
      platform: 'darwin',
      arch: 'arm64',
      tools: ['crew-graph'],
      upgrade: true,
      env,
      managers: { cargo: '/usr/bin/cargo' },
      includeDefaultDirs: false,
      versionSpawnFn: spawnOld,
    });
    assert.strictEqual(fmPlan.ownedByFlashmob, true);
    assert.strictEqual(fmPlan.items[0].outdated, true);
    assert.strictEqual(fmPlan.items[0].installedVersion, '0.3.0');
    assert.strictEqual(fmPlan.items[0].action, 'already-installed');
    assert.strictEqual(fmPlan.items[0].managedBy, 'crew-flashmob');
    assert.ok(fmPlan.items[0].note.includes('crew-flashmob graph upgrade'));
    const fmExec = executeInstallPlan(fmPlan, {
      dryRun: false,
      env,
      spawnFn: () => {
        flashmobSpawnCount += 1;
        return { status: 0 };
      },
    });
    assert.strictEqual(flashmobSpawnCount, 0, 'flashmob-owned outdated crew-graph must never spawn installer');
    assert.strictEqual(fmExec.results[0].status, 'skipped-installed');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

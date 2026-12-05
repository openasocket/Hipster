'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
const {
  HEADLESS_CHROME_KEYCHAIN_ARGS,
  buildHeadlessChromeArgs,
  verifyLiveGlassSurface,
} = require('../hooks/glass');
const {
  CHROME_DEVTOOLS_MCP_KEYCHAIN_ARGS,
  CHROME_DEVTOOLS_MCP_ARGS,
  ensureChromeDevtoolsKeychainArgs,
  ensureJsonMcpServer,
  ensureCodexChromeDevtoolsToml,
  syncAllHarnesses,
} = require('../scripts/install-all');

function makeTmpDir(prefix = 'hp-keychain-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeStubBinDir(dir, names) {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of names) {
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(dir, `${name}.cmd`), '@echo off\r\nexit /b 0\r\n', 'utf8');
    } else {
      const target = path.join(dir, name);
      fs.writeFileSync(target, '#!/bin/sh\nexit 0\n', 'utf8');
      fs.chmodSync(target, 0o755);
    }
  }
}

test('.mcp.json passes --chrome-arg=--use-mock-keychain and --chrome-arg=--password-store=basic', () => {
  const mcp = JSON.parse(fs.readFileSync(path.join(ROOT, '.mcp.json'), 'utf8'));
  const srv = mcp && mcp.mcpServers && mcp.mcpServers['chrome-devtools'];
  assert.ok(srv && Array.isArray(srv.args), '.mcp.json must define mcpServers.chrome-devtools.args');
  assert.ok(srv.args.includes('chrome-devtools-mcp@latest'));
  assert.ok(srv.args.includes('--chrome-arg=--use-mock-keychain'), '.mcp.json missing --chrome-arg=--use-mock-keychain');
  assert.ok(srv.args.includes('--chrome-arg=--password-store=basic'), '.mcp.json missing --chrome-arg=--password-store=basic');
});

test('hooks/glass.js injects --use-mock-keychain and --password-store=basic into headless Chrome launches', () => {
  assert.deepStrictEqual(HEADLESS_CHROME_KEYCHAIN_ARGS, [
    '--use-mock-keychain',
    '--password-store=basic',
  ]);

  const desktopArgs = buildHeadlessChromeArgs('http://127.0.0.1:4100/', {
    profileDir: '/tmp/hp-prof',
    width: 1440,
    height: 900,
    viewport: 'desktop',
  });
  assert.ok(desktopArgs.includes('--headless=new'));
  assert.ok(desktopArgs.includes('--use-mock-keychain'));
  assert.ok(desktopArgs.includes('--password-store=basic'));
  assert.strictEqual(desktopArgs[desktopArgs.length - 2], '--dump-dom');
  assert.strictEqual(desktopArgs[desktopArgs.length - 1], 'http://127.0.0.1:4100/');

  const mobileArgs = buildHeadlessChromeArgs('http://127.0.0.1:4100/', {
    profileDir: '/tmp/hp-prof',
    width: 390,
    height: 844,
    viewport: 'mobile',
  });
  assert.ok(mobileArgs.includes('--headless=new'));
  assert.ok(mobileArgs.includes('--use-mock-keychain'));
  assert.ok(mobileArgs.includes('--password-store=basic'));
  assert.ok(mobileArgs.some((a) => a.startsWith('--user-agent=')));
  assert.strictEqual(mobileArgs[mobileArgs.length - 2], '--dump-dom');
  assert.strictEqual(mobileArgs[mobileArgs.length - 1], 'http://127.0.0.1:4100/');

  // Spawn verification with a mock HIPSTER_CHROME_BIN on POSIX
  if (process.platform !== 'win32') {
    const tmpDir = makeTmpDir('hp-glass-chrome-');
    try {
      const htmlFile = path.join(tmpDir, 'index.html');
      const argsLog = path.join(tmpDir, 'chrome-args.json');
      const fakeChrome = path.join(tmpDir, 'fake-chrome');
      fs.writeFileSync(
        htmlFile,
        '<!DOCTYPE html><html><head><title>Glass</title></head><body><h1>Hi</h1><script>const ok = 1;</script></body></html>\n',
        'utf8'
      );
      fs.writeFileSync(
        fakeChrome,
        [
          `#!${process.execPath}`,
          "'use strict';",
          "const fs = require('fs');",
          `fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)), 'utf8');`,
          "process.stdout.write('<!DOCTYPE html><html><body><h1>Hi</h1></body></html>');",
        ].join('\n') + '\n',
        'utf8'
      );
      fs.chmodSync(fakeChrome, 0o755);

      const res = verifyLiveGlassSurface('index.html', {
        root: tmpDir,
        viewport: 'desktop',
        env: { ...process.env, HIPSTER_CHROME_BIN: fakeChrome },
      });
      assert.strictEqual(res.valid, true);
      assert.strictEqual(res.domRendered, true);
      const spawnedArgs = JSON.parse(fs.readFileSync(argsLog, 'utf8'));
      assert.ok(spawnedArgs.includes('--headless=new'));
      assert.ok(spawnedArgs.includes('--use-mock-keychain'));
      assert.ok(spawnedArgs.includes('--password-store=basic'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('.opencode/plugins/hipster.mjs enforces Chrome keychain suppression on fresh and legacy configs', async () => {
  const ocMod = await import(pathToFileURL(path.join(ROOT, '.opencode', 'plugins', 'hipster.mjs')).href);
  const srv = await ocMod.default.server();

  // 1. Fresh config (when npx is available on PATH or via default env)
  const freshCfg = {};
  await srv.config(freshCfg);
  if (freshCfg.mcp && freshCfg.mcp['chrome-devtools']) {
    const cmd = freshCfg.mcp['chrome-devtools'].command;
    assert.ok(cmd.includes('--chrome-arg=--use-mock-keychain'));
    assert.ok(cmd.includes('--chrome-arg=--password-store=basic'));
  }

  // 2. Legacy existing chrome-devtools-mcp config missing keychain flags is upgraded in-place & idempotently
  const legacyCfg = {
    mcp: {
      'chrome-devtools': {
        type: 'local',
        command: ['npx', '-y', 'chrome-devtools-mcp@latest'],
        enabled: true,
      },
      custom: {
        type: 'local',
        command: ['node', 'other-mcp.js'],
        enabled: true,
      },
    },
  };
  await srv.config(legacyCfg);
  assert.deepStrictEqual(legacyCfg.mcp['chrome-devtools'].command, [
    'npx',
    '-y',
    'chrome-devtools-mcp@latest',
    '--chrome-arg=--use-mock-keychain',
    '--chrome-arg=--password-store=basic',
  ]);
  assert.deepStrictEqual(legacyCfg.mcp.custom.command, ['node', 'other-mcp.js']);

  // Second call stays idempotent
  await srv.config(legacyCfg);
  assert.deepStrictEqual(legacyCfg.mcp['chrome-devtools'].command, [
    'npx',
    '-y',
    'chrome-devtools-mcp@latest',
    '--chrome-arg=--use-mock-keychain',
    '--chrome-arg=--password-store=basic',
  ]);
});

test('scripts/install-all.js helpers enforce Chrome keychain args on JSON & Codex TOML configs', () => {
  assert.deepStrictEqual(CHROME_DEVTOOLS_MCP_KEYCHAIN_ARGS, [
    '--chrome-arg=--use-mock-keychain',
    '--chrome-arg=--password-store=basic',
  ]);
  assert.deepStrictEqual(CHROME_DEVTOOLS_MCP_ARGS, [
    '-y',
    'chrome-devtools-mcp@latest',
    '--chrome-arg=--use-mock-keychain',
    '--chrome-arg=--password-store=basic',
  ]);

  // ensureChromeDevtoolsKeychainArgs
  const upgraded = ensureChromeDevtoolsKeychainArgs(['-y', 'chrome-devtools-mcp@latest']);
  assert.strictEqual(upgraded.changed, true);
  assert.deepStrictEqual(upgraded.args, [...CHROME_DEVTOOLS_MCP_ARGS]);

  const partial = ensureChromeDevtoolsKeychainArgs(['-y', 'chrome-devtools-mcp@0.9.0', '--chrome-arg=--use-mock-keychain']);
  assert.strictEqual(partial.changed, true);
  assert.deepStrictEqual(partial.args, [
    '-y',
    'chrome-devtools-mcp@0.9.0',
    '--chrome-arg=--use-mock-keychain',
    '--chrome-arg=--password-store=basic',
  ]);

  const alreadySet = ensureChromeDevtoolsKeychainArgs([...CHROME_DEVTOOLS_MCP_ARGS]);
  assert.strictEqual(alreadySet.changed, false);

  const nonChrome = ensureChromeDevtoolsKeychainArgs(['-y', 'some-other-mcp@latest']);
  assert.strictEqual(nonChrome.changed, false);
  assert.deepStrictEqual(nonChrome.args, ['-y', 'some-other-mcp@latest']);

  // ensureCodexChromeDevtoolsToml: fresh append, single-line upgrade, multi-line upgrade, quoted table, idempotent
  const freshToml = ensureCodexChromeDevtoolsToml('[ui]\ntheme = "dark"\n', { createIfMissing: true });
  assert.strictEqual(freshToml.changed, true);
  assert.ok(freshToml.content.includes('[mcp_servers.chrome-devtools]'));
  assert.ok(freshToml.content.includes('--chrome-arg=--use-mock-keychain'));
  assert.ok(freshToml.content.includes('--chrome-arg=--password-store=basic'));
  assert.strictEqual(ensureCodexChromeDevtoolsToml(freshToml.content, { createIfMissing: true }).changed, false);

  const legacySingleLine = [
    '[mcp_servers.chrome-devtools]',
    'command = "npx"',
    'args = ["-y", "chrome-devtools-mcp@latest"]',
    '',
    '[other]',
    'keep = true',
    '',
  ].join('\n');
  const upgradedSingle = ensureCodexChromeDevtoolsToml(legacySingleLine, { createIfMissing: true });
  assert.strictEqual(upgradedSingle.changed, true);
  assert.ok(upgradedSingle.content.includes('--chrome-arg=--use-mock-keychain'));
  assert.ok(upgradedSingle.content.includes('--chrome-arg=--password-store=basic'));
  assert.ok(upgradedSingle.content.includes('[other]\nkeep = true'));
  assert.strictEqual(ensureCodexChromeDevtoolsToml(upgradedSingle.content, { createIfMissing: true }).changed, false);

  const legacyMultiLine = [
    '[mcp_servers."chrome-devtools"] # quoted table',
    'command = "npx"',
    'args = [',
    '  "-y", # yes',
    '  "chrome-devtools-mcp@latest",',
    ']',
    '',
  ].join('\n');
  const upgradedMulti = ensureCodexChromeDevtoolsToml(legacyMultiLine, { createIfMissing: true });
  assert.strictEqual(upgradedMulti.changed, true);
  assert.ok(upgradedMulti.content.includes('--chrome-arg=--use-mock-keychain'));
  assert.ok(upgradedMulti.content.includes('--chrome-arg=--password-store=basic'));
  assert.strictEqual(ensureCodexChromeDevtoolsToml(upgradedMulti.content, { createIfMissing: true }).changed, false);

  // ensureJsonMcpServer respects createIfMissing: false and upgrades existing legacy entries
  const tmpDir = makeTmpDir('hp-json-mcp-');
  try {
    const missingFile = path.join(tmpDir, 'missing.json');
    assert.strictEqual(
      ensureJsonMcpServer(missingFile, 'chrome-devtools', { command: 'npx', args: [...CHROME_DEVTOOLS_MCP_ARGS] }, tmpDir, { createIfMissing: false }),
      false
    );
    assert.strictEqual(fs.existsSync(missingFile), false);

    const legacyJson = path.join(tmpDir, 'legacy.json');
    fs.writeFileSync(
      legacyJson,
      JSON.stringify({
        theme: 'dark',
        mcpServers: {
          'chrome-devtools': { command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest'] },
          other: { command: 'node', args: ['other.js'] },
        },
      }, null, 2),
      'utf8'
    );
    assert.strictEqual(
      ensureJsonMcpServer(legacyJson, 'chrome-devtools', { command: 'npx', args: [...CHROME_DEVTOOLS_MCP_ARGS] }, tmpDir, { createIfMissing: false }),
      true
    );
    const updated = JSON.parse(fs.readFileSync(legacyJson, 'utf8'));
    assert.strictEqual(updated.theme, 'dark');
    assert.deepStrictEqual(updated.mcpServers.other, { command: 'node', args: ['other.js'] });
    assert.deepStrictEqual(updated.mcpServers['chrome-devtools'].args, [...CHROME_DEVTOOLS_MCP_ARGS]);
    assert.strictEqual(
      ensureJsonMcpServer(legacyJson, 'chrome-devtools', { command: 'npx', args: [...CHROME_DEVTOOLS_MCP_ARGS] }, tmpDir, { createIfMissing: false }),
      false
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('syncAllHarnesses wires and upgrades chrome-devtools-mcp keychain args across Claude, Codex, Antigravity, Gemini, and OpenCode', () => {
  const tmpRoot = makeTmpDir('hp-sync-keychain-');
  const tmpHome = path.join(tmpRoot, 'home');
  const binDir = path.join(tmpRoot, 'bin');
  const crewDir = path.join(tmpRoot, 'crew');
  const xdgDir = path.join(tmpRoot, 'xdg');

  try {
    fs.mkdirSync(tmpHome, { recursive: true });
    fs.mkdirSync(crewDir, { recursive: true });
    fs.mkdirSync(xdgDir, { recursive: true });
    makeStubBinDir(binDir, ['npx', 'claude', 'codex', 'agy', 'gemini', 'opencode']);

    // Pre-seed harness dirs + legacy configs lacking keychain flags
    fs.mkdirSync(path.join(tmpHome, '.claude', 'plugins', 'cache', 'hipster', 'hipster', '0.2.9'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.claude', 'plugins', 'cache', 'hipster', 'hipster', '0.2.9', '.mcp.json'),
      JSON.stringify({ mcpServers: { 'chrome-devtools': { command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest'] } } }, null, 2),
      'utf8'
    );

    fs.mkdirSync(path.join(tmpHome, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.codex', 'config.toml'),
      '[mcp_servers.chrome-devtools]\ncommand = "npx"\nargs = ["-y", "chrome-devtools-mcp@latest"]\n',
      'utf8'
    );

    fs.mkdirSync(path.join(tmpHome, '.gemini', 'config', 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.gemini', 'config', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { 'chrome-devtools': { command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest'] } } }, null, 2),
      'utf8'
    );
    fs.mkdirSync(path.join(tmpHome, '.gemini', 'antigravity'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.gemini', 'antigravity', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { 'chrome-devtools': { command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest'] } } }, null, 2),
      'utf8'
    );

    fs.mkdirSync(path.join(tmpHome, '.gemini', 'extensions'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.gemini', 'settings.json'),
      JSON.stringify({ mcpServers: { 'chrome-devtools': { command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest'] } } }, null, 2),
      'utf8'
    );

    fs.mkdirSync(path.join(tmpHome, '.config', 'opencode', 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.config', 'opencode', 'opencode.json'),
      JSON.stringify({ mcp: { 'chrome-devtools': { type: 'local', command: ['npx', '-y', 'chrome-devtools-mcp@latest'], enabled: true } } }, null, 2),
      'utf8'
    );

    const env = {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      XDG_CONFIG_HOME: xdgDir,
      CREW_CONFIG_DIR: crewDir,
      PATH: binDir,
      ...(process.platform === 'win32' ? { PATHEXT: '.CMD;.EXE;.BAT' } : {}),
    };

    const report = syncAllHarnesses({
      dryRun: false,
      env,
      harnesses: ['claude', 'codex', 'antigravity', 'gemini', 'opencode'],
    });
    for (const r of report.results) {
      assert.strictEqual(r.error, undefined, `${r.id} failed: ${r.error}`);
    }

    // 1. Claude: marketplace, current cache, and legacy 0.2.9 cache .mcp.json all have keychain flags
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    for (const rel of [
      path.join('.claude', 'plugins', 'marketplaces', 'hipster', '.mcp.json'),
      path.join('.claude', 'plugins', 'cache', 'hipster', 'hipster', pkg.version, '.mcp.json'),
      path.join('.claude', 'plugins', 'cache', 'hipster', 'hipster', '0.2.9', '.mcp.json'),
    ]) {
      const mcp = JSON.parse(fs.readFileSync(path.join(tmpHome, rel), 'utf8'));
      const args = mcp.mcpServers['chrome-devtools'].args;
      assert.ok(args.includes('--chrome-arg=--use-mock-keychain'), `${rel} missing --use-mock-keychain`);
      assert.ok(args.includes('--chrome-arg=--password-store=basic'), `${rel} missing --password-store=basic`);
    }

    // 2. Codex: .codex/config.toml upgraded
    const codexToml = fs.readFileSync(path.join(tmpHome, '.codex', 'config.toml'), 'utf8');
    assert.ok(codexToml.includes('--chrome-arg=--use-mock-keychain'));
    assert.ok(codexToml.includes('--chrome-arg=--password-store=basic'));

    // 3. Antigravity: .gemini/config/mcp_config.json & .gemini/antigravity/mcp_config.json upgraded
    const agyMcp = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
    assert.deepStrictEqual(agyMcp.mcpServers['chrome-devtools'].args, [...CHROME_DEVTOOLS_MCP_ARGS]);
    const agyAltMcp = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'antigravity', 'mcp_config.json'), 'utf8'));
    assert.deepStrictEqual(agyAltMcp.mcpServers['chrome-devtools'].args, [...CHROME_DEVTOOLS_MCP_ARGS]);

    // 4. Gemini CLI: .gemini/settings.json upgraded
    const geminiSettings = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'settings.json'), 'utf8'));
    assert.deepStrictEqual(geminiSettings.mcpServers['chrome-devtools'].args, [...CHROME_DEVTOOLS_MCP_ARGS]);

    // 5. OpenCode: synced hipster.mjs and upgraded opencode.json
    const ocPlugin = fs.readFileSync(path.join(tmpHome, '.config', 'opencode', 'plugins', 'hipster.mjs'), 'utf8');
    assert.ok(ocPlugin.includes('--chrome-arg=--use-mock-keychain'));
    assert.ok(ocPlugin.includes('--chrome-arg=--password-store=basic'));
    const ocJson = JSON.parse(fs.readFileSync(path.join(tmpHome, '.config', 'opencode', 'opencode.json'), 'utf8'));
    assert.deepStrictEqual(ocJson.mcp['chrome-devtools'].command, [
      'npx',
      '-y',
      'chrome-devtools-mcp@latest',
      '--chrome-arg=--use-mock-keychain',
      '--chrome-arg=--password-store=basic',
    ]);

    // 6. Second sync is idempotent (no duplicated flags)
    const secondReport = syncAllHarnesses({
      dryRun: false,
      env,
      harnesses: ['claude', 'codex', 'antigravity', 'gemini', 'opencode'],
    });
    for (const r of secondReport.results) {
      assert.strictEqual(r.error, undefined, `second sync ${r.id} failed: ${r.error}`);
    }
    const agyAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
    assert.deepStrictEqual(agyAfter.mcpServers['chrome-devtools'].args, [...CHROME_DEVTOOLS_MCP_ARGS]);
    const codexAfter = fs.readFileSync(path.join(tmpHome, '.codex', 'config.toml'), 'utf8');
    assert.strictEqual((codexAfter.match(/--use-mock-keychain/g) || []).length, 1);
    assert.strictEqual((codexAfter.match(/--password-store=basic/g) || []).length, 1);
    const agyAltAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'antigravity', 'mcp_config.json'), 'utf8'));
    assert.deepStrictEqual(agyAltAfter.mcpServers['chrome-devtools'].args, [...CHROME_DEVTOOLS_MCP_ARGS]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('hooks/guard.js blocks headless Chrome & chrome-devtools-mcp launches/configs missing macOS keychain suppression flags', () => {
  const { check, findChromeKeychainLeak } = require('../hooks/guard');
  const env = { ...process.env, HIPSTER_GUARD: '1' };

  // 1. Direct headless Chrome CLI launch missing both flags -> blocked
  const leak1 = check(
    'Bash',
    { command: '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --dump-dom http://127.0.0.1:4100/' },
    'full',
    { cwd: ROOT, env }
  );
  assert.match(leak1, /chrome-keychain gate/);
  assert.match(leak1, /--use-mock-keychain/);
  assert.match(leak1, /--password-store=basic/);

  // 2. Partial flag (--use-mock-keychain without --password-store=basic) -> blocked
  const leak2 = check(
    'Bash',
    { command: 'google-chrome --headless --use-mock-keychain --print-to-pdf=out.pdf index.html' },
    'full',
    { cwd: ROOT, env }
  );
  assert.match(leak2, /chrome-keychain gate/);
  assert.match(leak2, /--password-store=basic/);

  // 3. chrome-devtools-mcp CLI launch missing keychain args -> blocked
  const leak3 = check(
    'Bash',
    { command: 'npx -y chrome-devtools-mcp@latest' },
    'full',
    { cwd: ROOT, env }
  );
  assert.match(leak3, /chrome-keychain gate/);
  assert.match(leak3, /--chrome-arg=--use-mock-keychain/);
  assert.match(leak3, /--chrome-arg=--password-store=basic/);

  // 4. Compliant headless Chrome & chrome-devtools-mcp CLI launches -> allowed
  assert.strictEqual(
    check(
      'Bash',
      { command: '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --use-mock-keychain --password-store=basic --dump-dom http://127.0.0.1:4100/' },
      'full',
      { cwd: ROOT, env }
    ),
    null
  );
  assert.strictEqual(
    check(
      'Bash',
      { command: 'npx -y chrome-devtools-mcp@latest --chrome-arg=--use-mock-keychain --chrome-arg=--password-store=basic' },
      'full',
      { cwd: ROOT, env }
    ),
    null
  );

  // 5. Read/search commands mentioning --headless -> allowed (no false positives)
  for (const cmd of [
    'git grep -- "--headless"',
    'grep -n "--headless" hooks/glass.js',
    'echo "--headless=new"',
  ]) {
    assert.strictEqual(findChromeKeychainLeak('Bash', { command: cmd }), null, `expected no leak for: ${cmd}`);
  }

  // 6. Full Write to .mcp.json / mcp_config.json missing keychain args -> blocked; compliant -> allowed
  const badMcpJson = JSON.stringify({
    mcpServers: {
      'chrome-devtools': { command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest'] },
    },
  });
  const leak4 = check('Write', { file_path: '.mcp.json', content: badMcpJson }, 'full', { cwd: ROOT, env });
  assert.match(leak4, /chrome-keychain gate/);
  assert.match(
    check('Write', { file_path: '/tmp/mcp_config.json', content: badMcpJson }, 'full', { cwd: ROOT, env }),
    /chrome-keychain gate/
  );

  const goodMcpJson = JSON.stringify({
    mcpServers: {
      'chrome-devtools': {
        command: 'npx',
        args: ['-y', 'chrome-devtools-mcp@latest', '--chrome-arg=--use-mock-keychain', '--chrome-arg=--password-store=basic'],
      },
    },
  });
  assert.strictEqual(check('Write', { file_path: '.mcp.json', content: goodMcpJson }, 'full', { cwd: ROOT, env }), null);
});

test('UX/Verify skills and verifier agent document macOS Chrome Keychain suppression flags', () => {
  for (const rel of [
    'skills/hipster-ux/SKILL.md',
    'skills/hipster-verify/SKILL.md',
    'agents/hipster-verifier.md',
  ]) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(content.includes('--use-mock-keychain'), `${rel} must reference --use-mock-keychain`);
    assert.ok(content.includes('--password-store=basic'), `${rel} must reference --password-store=basic`);
  }
});

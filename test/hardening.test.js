'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  DARWIN_SYSTEM_SYMLINKS,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  readRegularFileBounded,
  writeAtomicNoFollow,
  appendNoFollow,
  safeCopyTree,
  resolveWinPathExts,
} = require('../lib/fs-safe');

const {
  findBinaryOnPath,
  validateWindowsShimPath,
  formatWindowsCmdShim,
  resolveCmdShim,
  buildSafeSpawnSpec,
  safeAutoPull,
  mergeGrokEnabledPluginsToml,
  registerPersonaPresence,
  syncAllHarnesses,
  parseCliArgs,
  formatUsage,
} = require('../scripts/install-all');

const { findCursorBinary, syncCursorHarness } = require('../scripts/cursor-sync');
const {
  findExecutableOnPath,
  appendCrewInboxProposal,
  readCrewPeerStores,
  readTasteProfile,
  verifyLiveGlassSurface,
  verifyFileOrDirScripts,
} = require('../hooks/glass');
const { findBinaryStrictOnPath } = require('../hooks/tooling');

function makeTmpDir(prefix = 'hp-hardening-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('Class 5: lib/fs-safe bounded reads, symlink tree rejection, DARWIN_SYSTEM_SYMLINKS, and atomic cleanup', () => {
  const tmpRoot = makeTmpDir('hp-fs-safe-');
  try {
    // 1. Bounded read succeeds within cap and fails closed over cap
    const sampleFile = path.join(tmpRoot, 'sample.txt');
    fs.writeFileSync(sampleFile, 'hello world', 'utf8');
    assert.strictEqual(readRegularFileBounded(sampleFile, 64, 'sample', tmpRoot), 'hello world');
    assert.throws(
      () => readRegularFileBounded(sampleFile, 5, 'sample', tmpRoot),
      /Refused oversized sample/
    );

    // 2. Non-regular file (directory) rejected
    assert.throws(
      () => readRegularFileBounded(tmpRoot, 64, 'sampleDir'),
      /Expected regular file/
    );

    if (process.platform !== 'win32') {
      // 3. Symlinked target, ancestor, and nested tree entry rejected
      const decoy = path.join(tmpRoot, 'decoy.txt');
      fs.writeFileSync(decoy, 'secret', 'utf8');

      const symFile = path.join(tmpRoot, 'sym.txt');
      fs.symlinkSync(decoy, symFile);
      assert.throws(() => readRegularFileBounded(symFile, 64, 'symFile', tmpRoot), (err) => {
        assert.strictEqual(err.code, 'ESYMLINK');
        assert.strictEqual(err.isSecurityError, true);
        assert.match(err.message, /Refused symlink symFile/);
        return true;
      });

      const symDir = path.join(tmpRoot, 'sym-dir');
      fs.symlinkSync(tmpRoot, symDir);
      assert.throws(() => assertNoAncestorSymlinks(path.join(symDir, 'nested', 'f.txt'), 'target', tmpRoot), (err) => {
        assert.strictEqual(err.code, 'ESYMLINK');
        assert.match(err.message, /Refused symlink/);
        return true;
      });

      const treeDest = path.join(tmpRoot, 'tree-dest');
      const treeSrc = path.join(tmpRoot, 'tree-src');
      fs.mkdirSync(path.join(treeDest, 'sub'), { recursive: true });
      fs.mkdirSync(treeSrc, { recursive: true });
      fs.writeFileSync(path.join(treeSrc, 'ok.txt'), 'ok', 'utf8');
      fs.symlinkSync(decoy, path.join(treeDest, 'sub', 'evil.txt'));

      assert.throws(() => assertNoSymlinksInTree(treeDest, 'tree-dest'), /Refused nested symlink in tree-dest/);
      assert.throws(() => safeCopyTree(treeSrc, treeDest, 'tree-dest', tmpRoot), /Refused nested symlink in tree-dest/);

      // 4. writeAtomicNoFollow refuses symlink target and leaks zero .tmp files
      const atomicTargetSym = path.join(tmpRoot, 'atomic-sym.json');
      fs.symlinkSync(decoy, atomicTargetSym);
      assert.throws(
        () => writeAtomicNoFollow(atomicTargetSym, '{"x":1}', 'atomic-sym', 0o600, tmpRoot),
        /Refused symlink atomic-sym/
      );
      assert.strictEqual(fs.readFileSync(decoy, 'utf8'), 'secret');
      const leftoverTmps = fs.readdirSync(tmpRoot).filter((f) => f.endsWith('.tmp'));
      assert.deepStrictEqual(leftoverTmps, []);

      // 5. DARWIN_SYSTEM_SYMLINKS skips intermediate /tmp or /var on darwin, never leaf
      if (process.platform === 'darwin') {
        assert.strictEqual(DARWIN_SYSTEM_SYMLINKS.has('/var'), true);
        assert.throws(() => assertNoAncestorSymlinks('/var', 'var-leaf'), /Refused symlink var-leaf/);
        assert.throws(() => assertNoAncestorSymlinks('/tmp', 'tmp-leaf'), /Refused symlink tmp-leaf/);
        // Intermediate /var under os.tmpdir() does not throw
        const uncanonicalTmp = path.join(os.tmpdir(), `hp-darwin-${process.pid}.txt`);
        assertNoAncestorSymlinks(uncanonicalTmp, 'uncanonical');
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Class 2: mergeGrokEnabledPluginsToml handles comments, multiline, quotes, and fails closed on invalid TOML', () => {
  // 1. [plugins] with inline comment + multiline array with comments containing ] and quoted ]
  const complexToml = [
    '[ui]',
    'theme = "dark"',
    '',
    '[plugins] # plugin config',
    'auto_update = true',
    'enabled = [',
    '  "alpha]beta", # trailing comment with ] bracket',
    "  'gamma',",
    ']',
    '',
    '[other]',
    'key = "value"',
    '',
  ].join('\n');

  const merged = mergeGrokEnabledPluginsToml(complexToml, 'hipster');
  assert.ok(merged.includes('[plugins] # plugin config'));
  assert.ok(merged.includes('auto_update = true'));
  assert.ok(merged.includes('[other]\nkey = "value"'));
  assert.ok(merged.includes('enabled = ["alpha]beta", "gamma", "hipster"]'));
  assert.strictEqual((merged.match(/^enabled\s*=/gm) || []).length, 1);

  // 2. Idempotent re-merge does not duplicate hipster
  const mergedAgain = mergeGrokEnabledPluginsToml(merged, 'hipster');
  assert.strictEqual(mergedAgain, merged);

  // 3. Array containing ["a"] on a line is not mistaken for a table header
  const bracketElemToml = [
    '[plugins]',
    'enabled = [',
    '  "first",',
    '  "second"',
    ']',
  ].join('\n');
  const mergedBracket = mergeGrokEnabledPluginsToml(bracketElemToml, 'hipster');
  assert.ok(mergedBracket.includes('enabled = ["first", "second", "hipster"]'));

  // 4. [plugins] without enabled = [...] inserts it before next table
  const noEnabledToml = '[plugins] # comment\nfoo = 1\n\n[next]\nbar = 2\n';
  const mergedNoEnabled = mergeGrokEnabledPluginsToml(noEnabledToml, 'hipster');
  assert.ok(mergedNoEnabled.includes('foo = 1\nenabled = ["hipster"]\n\n[next]'));

  // 5. Fail closed on invalid / non-array / unclosed / non-string enabled
  assert.throws(() => mergeGrokEnabledPluginsToml('[plugins]\nenabled = true\n', 'hipster'), /must be an array/);
  assert.throws(() => mergeGrokEnabledPluginsToml('[plugins]\nenabled = "hipster"\n', 'hipster'), /must be an array/);
  assert.throws(() => mergeGrokEnabledPluginsToml('[plugins]\nenabled = ["a", 123]\n', 'hipster'), /non-string element/);
  assert.throws(() => mergeGrokEnabledPluginsToml('[plugins]\nenabled = ["a"\n', 'hipster'), /Unclosed array/);
  assert.throws(() => mergeGrokEnabledPluginsToml('[plugins]\nenabled = ["a",\n[other]\nx = 1\n', 'hipster'), /non-string element/);

  // 6. [[array_of_tables]] after [plugins] ends [plugins] so [[mcp_servers]] enabled = true does not corrupt or throw
  const arrayTableToml = [
    '[plugins]',
    'enabled = ["alpha"]',
    '',
    '[[mcp_servers]]',
    'name = "chrome-devtools"',
    'enabled = true',
    '',
  ].join('\n');
  const mergedArrayTable = mergeGrokEnabledPluginsToml(arrayTableToml, 'hipster');
  assert.ok(mergedArrayTable.includes('enabled = ["alpha", "hipster"]'));
  assert.ok(mergedArrayTable.includes('[[mcp_servers]]\nname = "chrome-devtools"\nenabled = true'));
  assert.strictEqual(mergeGrokEnabledPluginsToml(mergedArrayTable, 'hipster'), mergedArrayTable);

  const arrayTableNoEnabledToml = [
    '[plugins]',
    'auto_update = true',
    '',
    '[[mcp_servers]]',
    'name = "chrome-devtools"',
    'enabled = true',
    '',
  ].join('\n');
  const mergedArrayTableInserted = mergeGrokEnabledPluginsToml(arrayTableNoEnabledToml, 'hipster');
  assert.ok(
    mergedArrayTableInserted.includes('[plugins]\nauto_update = true\nenabled = ["hipster"]\n\n[[mcp_servers]]\nname = "chrome-devtools"\nenabled = true')
  );
});

test('Class 4: Windows .cmd shim quoting, resolveCmdShim, buildSafeSpawnSpec, and .ps1 PATHEXT exclusion', () => {
  // 1. validateWindowsShimPath & formatWindowsCmdShim
  assert.strictEqual(validateWindowsShimPath('C:\\Users\\Sam\\cli.js', 'win32'), 'C:\\Users\\Sam\\cli.js');
  assert.strictEqual(
    formatWindowsCmdShim('C:\\Program Files\\Hipster\\cli.js', 'win32'),
    '@echo off\r\nnode "C:\\Program Files\\Hipster\\cli.js" %*\r\n'
  );
  assert.strictEqual(
    formatWindowsCmdShim('/opt/hipster/cli.js', 'linux'),
    '@echo off\r\nnode "/opt/hipster/cli.js" %*\r\n'
  );

  for (const bad of [
    '',
    '   ',
    'C:\\a"b\\cli.js',
    'C:\\a\r\\cli.js',
    'C:\\a\n\\cli.js',
    'C:\\a\0\\cli.js',
    'C:\\%PATH%\\cli.js',
    'C:\\trailing\\',
  ]) {
    assert.throws(() => validateWindowsShimPath(bad, 'win32'), /Invalid Windows shim target/);
  }
  assert.throws(() => validateWindowsShimPath('posix\\backslash.js', 'linux'), /backslash is forbidden on POSIX/);

  // 2. resolveWinPathExts drops .ps1 and unsafe extensions
  assert.deepStrictEqual(resolveWinPathExts({ PATHEXT: '.COM;.EXE;.PS1;.VBS;.CMD' }), ['.exe', '.cmd']);
  assert.deepStrictEqual(resolveWinPathExts({ PATHEXT: '.PS1;.VBS' }), ['.exe', '.cmd', '.bat']);
  assert.deepStrictEqual(resolveWinPathExts({}), ['.exe', '.cmd', '.bat']);

  // 3. resolveCmdShim & buildSafeSpawnSpec
  const tmpRoot = makeTmpDir('hp-shim-');
  try {
    const entryDir = path.join(tmpRoot, 'node_modules', 'demo');
    fs.mkdirSync(entryDir, { recursive: true });
    const entryJs = path.join(entryDir, 'cli.js');
    fs.writeFileSync(entryJs, 'console.log("ok");\n', 'utf8');

    const goodCmd = path.join(tmpRoot, 'demo.cmd');
    fs.writeFileSync(goodCmd, '@echo off\r\n"%dp0%\\node_modules\\demo\\cli.js" %*\r\n', 'utf8');
    assert.strictEqual(resolveCmdShim(goodCmd), entryJs);

    const spec = buildSafeSpawnSpec(goodCmd, ['--version']);
    assert.strictEqual(spec.command, process.execPath);
    assert.deepStrictEqual(spec.args, [entryJs, '--version']);
    assert.strictEqual(spec.shell, false);

    // Rejects .. traversal outside shim dir
    const escapeCmd = path.join(tmpRoot, 'escape.cmd');
    fs.writeFileSync(escapeCmd, '@echo off\r\n"%dp0%\\..\\outside.js" %*\r\n', 'utf8');
    assert.throws(() => resolveCmdShim(escapeCmd), /Refused escaped \.cmd\/\.bat shim entrypoint/);

    // Rejects arbitrary batch without contained JS entrypoint
    const rawBat = path.join(tmpRoot, 'evil.bat');
    fs.writeFileSync(rawBat, '@echo off\r\ncalc.exe\r\n', 'utf8');
    assert.throws(() => resolveCmdShim(rawBat), /without contained JS entrypoint/);

    // Rejects shell metacharacters & trailing dot/space/backslash in buildSafeSpawnSpec
    assert.throws(() => buildSafeSpawnSpec('claude&calc', ['--help']), /Refused unsafe characters/);
    assert.throws(() => buildSafeSpawnSpec('claude', ['--flag|evil']), /Refused unsafe characters/);
    assert.throws(() => buildSafeSpawnSpec('claude\0', []), /Refused unsafe characters/);
    assert.throws(() => buildSafeSpawnSpec('claude.cmd.', []), /Refused trailing/);
    assert.throws(() => buildSafeSpawnSpec('claude.cmd ', []), /Refused trailing/);
    assert.throws(() => buildSafeSpawnSpec('claude.cmd\\', []), /Refused trailing/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Class 1 & 6: Fresh-install config creation and per-harness error isolation without clobbering corrupt JSON', () => {
  const tmpRoot = makeTmpDir('hp-fresh-iso-');
  const tmpHome = path.join(tmpRoot, 'home');
  const binDir = path.join(tmpRoot, 'bin');
  const crewDir = path.join(tmpRoot, 'crew');
  const xdgDir = path.join(tmpRoot, 'xdg');

  try {
    fs.mkdirSync(tmpHome, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(crewDir, { recursive: true });
    fs.mkdirSync(xdgDir, { recursive: true });

    // Create empty fake harness directories (fresh install: NO config files inside yet)
    fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.grok'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.gemini', 'config', 'plugins'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.gemini', 'extensions'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.config', 'opencode'), { recursive: true });

    // Create fake npx executable so MCP server wiring triggers for Antigravity & Gemini
    if (process.platform !== 'win32') {
      const fakeNpx = path.join(binDir, 'npx');
      fs.writeFileSync(fakeNpx, '#!/bin/sh\nexit 0\n', 'utf8');
      fs.chmodSync(fakeNpx, 0o755);
    }

    const env = {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      XDG_CONFIG_HOME: xdgDir,
      CREW_CONFIG_DIR: crewDir,
      PATH: process.platform === 'win32' ? '' : binDir,
    };

    const freshReport = syncAllHarnesses({
      dryRun: false,
      env,
      harnesses: ['claude', 'codex', 'grok', 'antigravity', 'gemini', 'opencode'],
    });
    for (const r of freshReport.results) {
      assert.strictEqual(r.detected, true, `${r.id} should be detected`);
      assert.strictEqual(r.error, undefined, `${r.id} should not error: ${r.error}`);
    }

    // Verify fresh-install files were created
    assert.strictEqual(fs.existsSync(path.join(tmpHome, '.claude', 'settings.json')), true);
    assert.strictEqual(fs.existsSync(path.join(tmpHome, '.claude', 'plugins', 'installed_plugins.json')), true);
    assert.strictEqual(fs.existsSync(path.join(tmpHome, '.claude', 'plugins', 'known_marketplaces.json')), true);
    assert.strictEqual(fs.existsSync(path.join(tmpHome, '.codex', 'config.toml')), true);
    assert.strictEqual(fs.existsSync(path.join(tmpHome, '.grok', 'config.toml')), true);
    assert.strictEqual(fs.existsSync(path.join(tmpHome, '.grok', 'installed-plugins', 'registry.json')), true);
    assert.strictEqual(fs.existsSync(path.join(tmpHome, '.config', 'opencode', 'plugins', 'hipster.mjs')), true);
    if (process.platform !== 'win32') {
      assert.strictEqual(fs.existsSync(path.join(tmpHome, '.gemini', 'config', 'mcp_config.json')), true);
      assert.strictEqual(fs.existsSync(path.join(tmpHome, '.gemini', 'settings.json')), true);
    }

    // Corrupt Claude settings.json & Cursor hooks.json: must NOT be clobbered, and Codex must STILL succeed
    const corruptClaudeSettings = '{not-valid-json';
    fs.writeFileSync(path.join(tmpHome, '.claude', 'settings.json'), corruptClaudeSettings, 'utf8');
    fs.mkdirSync(path.join(tmpHome, '.cursor'), { recursive: true });
    const corruptCursorHooks = '{broken-cursor-hooks';
    fs.writeFileSync(path.join(tmpHome, '.cursor', 'hooks.json'), corruptCursorHooks, 'utf8');

    const isolatedReport = syncAllHarnesses({
      dryRun: false,
      env,
      harnesses: ['claude', 'codex', 'cursor'],
    });

    const claudeRes = isolatedReport.results.find((r) => r.id === 'claude');
    const codexRes = isolatedReport.results.find((r) => r.id === 'codex');
    const cursorRes = isolatedReport.results.find((r) => r.id === 'cursor');
    assert.ok(claudeRes && claudeRes.error, 'corrupt claude settings.json should report isolated error');
    assert.ok(cursorRes && cursorRes.error, 'corrupt cursor hooks.json should report isolated error');
    assert.ok(codexRes && !codexRes.error && codexRes.detected, 'codex must still succeed when claude/cursor fail');

    assert.strictEqual(fs.readFileSync(path.join(tmpHome, '.claude', 'settings.json'), 'utf8'), corruptClaudeSettings);
    assert.strictEqual(fs.readFileSync(path.join(tmpHome, '.cursor', 'hooks.json'), 'utf8'), corruptCursorHooks);
    assert.strictEqual(fs.existsSync(path.join(crewDir, 'registry', 'personas', 'hipster.json')), true);

    // Direct syncCursorHarness throws fail-closed on corrupt hooks.json
    const currentPkgVersion = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version;
    assert.throws(
      () => syncCursorHarness({ rootDir: path.join(__dirname, '..'), pluginId: 'hipster', version: currentPkgVersion, env, home: tmpHome }),
      SyntaxError
    );

    // Security/symlink errors MUST still throw out of syncAllHarnesses (never swallowed)
    if (process.platform !== 'win32') {
      const symTarget = path.join(tmpRoot, 'sym-target.json');
      fs.writeFileSync(symTarget, '{}', 'utf8');
      fs.rmSync(path.join(tmpHome, '.claude', 'settings.json'));
      fs.symlinkSync(symTarget, path.join(tmpHome, '.claude', 'settings.json'));
      assert.throws(
        () => syncAllHarnesses({ dryRun: false, env, harnesses: ['claude', 'codex'] }),
        /Refused symlink/
      );
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Class 7: safeAutoPull refuses non-main branch, dirty tree, and missing origin; --pull/--no-pull CLI parsing', () => {
  assert.strictEqual(parseCliArgs([]).autoPull, false);
  assert.strictEqual(parseCliArgs(['--pull']).autoPull, true);
  assert.strictEqual(parseCliArgs(['--no-pull']).autoPull, false);
  assert.match(formatUsage(), /--pull/);
  assert.match(formatUsage(), /--no-pull/);

  const tmpRepo = makeTmpDir('hp-git-pull-');
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  try {
    const git = (args) => {
      const res = spawnSync('git', args, { cwd: tmpRepo, env: gitEnv, encoding: 'utf8', shell: false });
      assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
      return res.stdout.trim();
    };

    git(['init', '-b', 'feature-branch']);
    fs.writeFileSync(path.join(tmpRepo, 'README.md'), 'hi\n', 'utf8');
    git(['add', 'README.md']);
    git(['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', 'commit', '-m', 'init']);

    // 1. Refuses non-main branch
    assert.throws(() => safeAutoPull({ repoDir: tmpRepo, env: process.env }), /expected "main"/);

    // 2. Refuses missing origin on main
    git(['checkout', '-b', 'main']);
    assert.throws(() => safeAutoPull({ repoDir: tmpRepo, env: process.env }), /missing "origin" remote/);

    // 3. Refuses dirty working tree
    git(['remote', 'add', 'origin', 'https://example.invalid/repo.git']);
    fs.writeFileSync(path.join(tmpRepo, 'dirty.txt'), 'untracked\n', 'utf8');
    assert.throws(() => safeAutoPull({ repoDir: tmpRepo, env: process.env }), /not clean/);

    // 4. dryRun skips cleanly
    assert.deepStrictEqual(safeAutoPull({ repoDir: tmpRepo, env: process.env, dryRun: true }), {
      ok: true,
      pulled: false,
      skipped: true,
      reason: 'dry-run',
    });
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('POSIX executable X_OK enforcement across findBinaryOnPath, findCursorBinary, findExecutableOnPath, and findBinaryStrictOnPath', () => {
  if (process.platform === 'win32') return;
  const tmpBin = makeTmpDir('hp-xok-');
  try {
    const probeName = `hp-xok-probe-${process.pid}`;
    const nonExecProbe = path.join(tmpBin, probeName);
    const nonExecCursor = path.join(tmpBin, 'cursor');
    for (const p of [nonExecProbe, nonExecCursor]) {
      fs.writeFileSync(p, '#!/bin/sh\nexit 0\n', 'utf8');
      fs.chmodSync(p, 0o644);
    }

    const env = { HOME: tmpBin, USERPROFILE: tmpBin, PATH: tmpBin };
    assert.strictEqual(findBinaryOnPath(probeName, env), null);
    assert.notStrictEqual(findCursorBinary(env), nonExecCursor);
    assert.strictEqual(findExecutableOnPath(probeName, env), null);
    assert.strictEqual(findBinaryStrictOnPath(probeName, env), null);

    for (const p of [nonExecProbe, nonExecCursor]) {
      fs.chmodSync(p, 0o755);
    }
    assert.strictEqual(findBinaryOnPath(probeName, env), nonExecProbe);
    assert.strictEqual(findCursorBinary(env), nonExecCursor);
    assert.strictEqual(findExecutableOnPath(probeName, env), nonExecProbe);
    assert.strictEqual(findBinaryStrictOnPath(probeName, env), nonExecProbe);
  } finally {
    fs.rmSync(tmpBin, { recursive: true, force: true });
  }
});

test('Must-fix 2 & Should-fix 3: appendNoFollow, symlinked presence.jsonl / .rainmaker-inbox.jsonl refusal, and bounded glass readers', () => {
  const tmpRoot = makeTmpDir('hp-append-safe-');
  try {
    // 1. appendNoFollow appends lines cleanly to a regular file
    const logPath = path.join(tmpRoot, 'nested', 'append.jsonl');
    appendNoFollow(logPath, '{"n":1}\n', 'append.jsonl', 0o600, tmpRoot);
    appendNoFollow(logPath, '{"n":2}\n', 'append.jsonl', 0o600, tmpRoot);
    assert.strictEqual(fs.readFileSync(logPath, 'utf8'), '{"n":1}\n{"n":2}\n');

    // Non-regular target (directory) fails closed
    const dirTarget = path.join(tmpRoot, 'dir-target');
    fs.mkdirSync(dirTarget, { recursive: true });
    assert.throws(() => appendNoFollow(dirTarget, 'x\n', 'dir-target', 0o600, tmpRoot));

    if (process.platform !== 'win32') {
      const decoy = path.join(tmpRoot, 'decoy.txt');
      fs.writeFileSync(decoy, 'do-not-touch\n', 'utf8');

      // 2. appendNoFollow refuses symlinked leaf and symlinked ancestor
      const symLeaf = path.join(tmpRoot, 'sym-leaf.jsonl');
      fs.symlinkSync(decoy, symLeaf);
      assert.throws(
        () => appendNoFollow(symLeaf, 'bad\n', 'sym-leaf', 0o600, tmpRoot),
        (err) => err && err.code === 'ESYMLINK' && err.isSecurityError === true
      );
      assert.strictEqual(fs.readFileSync(decoy, 'utf8'), 'do-not-touch\n');

      const symAnc = path.join(tmpRoot, 'sym-anc');
      fs.symlinkSync(tmpRoot, symAnc);
      assert.throws(
        () => appendNoFollow(path.join(symAnc, 'child.jsonl'), 'bad\n', 'child', 0o600, tmpRoot),
        /Refused symlink/
      );

      // 3. registerPersonaPresence refuses symlinked presence.jsonl fail-closed
      const fakeHome = path.join(tmpRoot, 'home');
      const crewDir = path.join(tmpRoot, 'crew');
      const registryDir = path.join(crewDir, 'registry');
      fs.mkdirSync(fakeHome, { recursive: true });
      fs.mkdirSync(registryDir, { recursive: true });
      const presencePath = path.join(registryDir, 'presence.jsonl');
      fs.symlinkSync(decoy, presencePath);

      assert.throws(
        () => registerPersonaPresence({
          dryRun: false,
          env: { HOME: fakeHome, USERPROFILE: fakeHome, CREW_CONFIG_DIR: crewDir },
        }),
        /Refused symlink presence\.jsonl/
      );
      assert.strictEqual(fs.readFileSync(decoy, 'utf8'), 'do-not-touch\n');

      // 4. appendCrewInboxProposal refuses symlinked .rainmaker-inbox.jsonl fail-closed
      const projectRoot = path.join(tmpRoot, 'proj');
      fs.mkdirSync(projectRoot, { recursive: true });
      fs.symlinkSync(decoy, path.join(projectRoot, '.rainmaker-inbox.jsonl'));
      assert.throws(
        () => appendCrewInboxProposal(projectRoot, { summary: 'Test proposal' }),
        /Refused symlink \.rainmaker-inbox\.jsonl/
      );
      assert.strictEqual(fs.readFileSync(decoy, 'utf8'), 'do-not-touch\n');

      // 5. hooks/glass.js bounded readers refuse/ignore symlinks and non-plain-object JSON safely
      fs.symlinkSync(decoy, path.join(projectRoot, '.rainmaker.json'));
      const peerRes = readCrewPeerStores(projectRoot, { HOME: fakeHome, CREW_CONFIG_DIR: crewDir });
      assert.strictEqual(peerRes.peers.rainmaker, undefined);
      assert.strictEqual(peerRes.inboxPending, 0);

      const tasteSym = path.join(tmpRoot, 'taste-sym.json');
      fs.symlinkSync(decoy, tasteSym);
      const fallbackTaste = readTasteProfile({ HIPSTER_TASTE_PATH: tasteSym });
      assert.deepStrictEqual(fallbackTaste.inclinations, []);

      const tasteArr = path.join(tmpRoot, 'taste-arr.json');
      fs.writeFileSync(tasteArr, '["not-an-object"]', 'utf8');
      assert.deepStrictEqual(readTasteProfile({ HIPSTER_TASTE_PATH: tasteArr }).inclinations, []);

      const symHtml = path.join(projectRoot, 'sym.html');
      fs.writeFileSync(path.join(tmpRoot, 'secret.html'), '<script>console.log(1);</script>', 'utf8');
      fs.symlinkSync(path.join(tmpRoot, 'secret.html'), symHtml);
      const glassRes = verifyLiveGlassSurface('sym.html', { cwd: projectRoot });
      assert.strictEqual(glassRes.valid, false);
      assert.match(glassRes.errors[0].message, /Refused symlink/);

      const scanRes = verifyFileOrDirScripts('sym.html', projectRoot);
      assert.strictEqual(scanRes.scriptsChecked, 0);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

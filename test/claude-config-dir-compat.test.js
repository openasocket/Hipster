'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

const {
  CLAUDE_DEFAULT_IMPORT_LINE,
  CLAUDE_BRIDGE_START,
  CLAUDE_BRIDGE_END,
  isClaudeProfileDirectory,
  discoverClaudeConfigRoots,
  hasClaudeDefaultImport,
  stripMarkedBridgeBlocksLinear,
  syncSecondaryClaudeMdHygiene,
  syncAllHarnesses,
  parseCliArgs,
  formatUsage,
} = require('../scripts/install-all');
const { claudeDir, claudeReadDirs } = require('../hooks/lib');
const { resolveClaudeReadRoots, detectCrewEnsemble } = require('../hooks/ensemble');

function makeTmpDir(prefix = 'hp-claude-compat-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeBaseEnv(home, extra = {}) {
  return {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    CREW_CONFIG_DIR: path.join(home, '.config', 'crew'),
    PATH: '',
    ...extra,
  };
}

test('1. discoverClaudeConfigRoots & syncAllHarnesses sync all valid non-symlink ~/.claude-* profiles when CLAUDE_CONFIG_DIR is unset', () => {
  const tmp = makeTmpDir('hp-multi-claude-');
  try {
    const defaultRoot = path.join(tmp, '.claude');
    const fycRoot = path.join(tmp, '.claude-fyc');
    const iquintRoot = path.join(tmp, '.claude-iquint');
    const emptyNonProfile = path.join(tmp, '.claude-empty');
    const decoyDir = path.join(tmp, 'decoy-dir');

    fs.mkdirSync(defaultRoot, { recursive: true });
    fs.writeFileSync(path.join(defaultRoot, 'settings.json'), '{}\n', 'utf8');
    fs.mkdirSync(fycRoot, { recursive: true });
    fs.writeFileSync(path.join(fycRoot, 'settings.json'), '{}\n', 'utf8');
    fs.mkdirSync(path.join(iquintRoot, 'plugins'), { recursive: true });
    fs.mkdirSync(emptyNonProfile, { recursive: true });
    fs.mkdirSync(decoyDir, { recursive: true });

    if (process.platform !== 'win32') {
      fs.symlinkSync(decoyDir, path.join(tmp, '.claude-evil'));
      assert.equal(isClaudeProfileDirectory(path.join(tmp, '.claude-evil')), false);
    }

    assert.equal(isClaudeProfileDirectory(emptyNonProfile), false);
    const env = makeBaseEnv(tmp);
    const discovered = discoverClaudeConfigRoots(tmp, env, null);
    assert.deepEqual(discovered, [defaultRoot, fycRoot, iquintRoot]);

    // Dry-run reports all 3 profiles and writes nothing
    const dryRes = syncAllHarnesses({ env, harnesses: ['claude'], dryRun: true });
    const dryClaude = dryRes.results.find((r) => r.id === 'claude');
    assert.ok(dryClaude && dryClaude.detected);
    assert.ok(dryClaude.action.includes('3 profiles'));
    assert.equal(fs.existsSync(path.join(fycRoot, 'plugins')), false);

    // Live sync updates all 3 profiles while leaving empty dir & symlink decoy untouched
    const liveRes = syncAllHarnesses({ env, harnesses: ['claude'] });
    const liveClaude = liveRes.results.find((r) => r.id === 'claude');
    assert.ok(liveClaude && liveClaude.detected);
    assert.deepEqual(liveClaude.profiles, [defaultRoot, fycRoot, iquintRoot]);
    assert.ok(liveClaude.action.includes('3 profiles'));

    for (const root of [defaultRoot, fycRoot, iquintRoot]) {
      const settings = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
      assert.equal(settings.enabledPlugins['hipster@hipster'], true);
      const installed = JSON.parse(fs.readFileSync(path.join(root, 'plugins', 'installed_plugins.json'), 'utf8'));
      assert.ok(Array.isArray(installed.plugins['hipster@hipster']));
      const known = JSON.parse(fs.readFileSync(path.join(root, 'plugins', 'known_marketplaces.json'), 'utf8'));
      assert.ok(known.hipster);
      const cachedSkill = path.join(root, 'plugins', 'cache', 'hipster', 'hipster', liveRes.version, 'skills', 'hipster', 'SKILL.md');
      assert.equal(fs.existsSync(cachedSkill), true);
    }

    assert.deepEqual(fs.readdirSync(emptyNonProfile), []);
    assert.deepEqual(fs.readdirSync(decoyDir), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('2. explicit CLAUDE_CONFIG_DIR targets ONLY that profile and leaves ~/.claude and sibling profiles untouched', () => {
  const tmp = makeTmpDir('hp-explicit-claude-');
  try {
    const defaultRoot = path.join(tmp, '.claude');
    const fycRoot = path.join(tmp, '.claude-fyc');
    const iquintRoot = path.join(tmp, '.claude-iquint');

    for (const r of [defaultRoot, fycRoot, iquintRoot]) {
      fs.mkdirSync(r, { recursive: true });
    }
    const defaultSentinel = '{"keep":"default"}\n';
    const iquintSentinel = '{"keep":"iquint"}\n';
    fs.writeFileSync(path.join(defaultRoot, 'settings.json'), defaultSentinel, 'utf8');
    fs.writeFileSync(path.join(fycRoot, 'settings.json'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(iquintRoot, 'settings.json'), iquintSentinel, 'utf8');

    const env = makeBaseEnv(tmp, { CLAUDE_CONFIG_DIR: fycRoot });
    assert.deepEqual(discoverClaudeConfigRoots(tmp, env, null), [fycRoot]);

    const res = syncAllHarnesses({ env, harnesses: ['claude'] });
    const claudeRes = res.results.find((r) => r.id === 'claude');
    assert.ok(claudeRes && claudeRes.detected);
    assert.deepEqual(claudeRes.profiles, [fycRoot]);

    const fycSettings = JSON.parse(fs.readFileSync(path.join(fycRoot, 'settings.json'), 'utf8'));
    assert.equal(fycSettings.enabledPlugins['hipster@hipster'], true);
    assert.equal(fs.readFileSync(path.join(defaultRoot, 'settings.json'), 'utf8'), defaultSentinel);
    assert.equal(fs.existsSync(path.join(defaultRoot, 'plugins')), false);
    assert.equal(fs.readFileSync(path.join(iquintRoot, 'settings.json'), 'utf8'), iquintSentinel);
    assert.equal(fs.existsSync(path.join(iquintRoot, 'plugins')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. fail-closed symlink rejection on explicit CLAUDE_CONFIG_DIR, default ~/.claude, and secondary CLAUDE.md', () => {
  if (process.platform === 'win32') return;
  const tmp = makeTmpDir('hp-claude-symlink-');
  try {
    const decoyDir = path.join(tmp, 'decoy-dir');
    const decoyFile = path.join(tmp, 'decoy-file.md');
    fs.mkdirSync(decoyDir, { recursive: true });
    fs.writeFileSync(decoyFile, 'untouched\n', 'utf8');

    // Explicit CLAUDE_CONFIG_DIR pointing to symlink throws ESYMLINK
    const symExplicit = path.join(tmp, '.claude-sym-explicit');
    fs.symlinkSync(decoyDir, symExplicit);
    assert.throws(
      () => syncAllHarnesses({ env: makeBaseEnv(tmp, { CLAUDE_CONFIG_DIR: symExplicit }), harnesses: ['claude'] }),
      (err) => err && err.code === 'ESYMLINK'
    );
    assert.deepEqual(fs.readdirSync(decoyDir), []);

    // Default ~/.claude symlink throws ESYMLINK
    const homeWithSymDefault = path.join(tmp, 'home-sym-default');
    fs.mkdirSync(homeWithSymDefault, { recursive: true });
    fs.symlinkSync(decoyDir, path.join(homeWithSymDefault, '.claude'));
    assert.throws(
      () => syncAllHarnesses({ env: makeBaseEnv(homeWithSymDefault), harnesses: ['claude'] }),
      (err) => err && err.code === 'ESYMLINK'
    );

    // Secondary CLAUDE.md symlink throws ESYMLINK and preserves decoy file
    const homeWithSymMd = path.join(tmp, 'home-sym-md');
    const defRoot = path.join(homeWithSymMd, '.claude');
    const secRoot = path.join(homeWithSymMd, '.claude-fyc');
    fs.mkdirSync(defRoot, { recursive: true });
    fs.mkdirSync(secRoot, { recursive: true });
    fs.writeFileSync(path.join(defRoot, 'settings.json'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(defRoot, 'CLAUDE.md'), '# Global\n', 'utf8');
    fs.writeFileSync(path.join(secRoot, 'settings.json'), '{}\n', 'utf8');
    fs.symlinkSync(decoyFile, path.join(secRoot, 'CLAUDE.md'));
    assert.throws(
      () => syncAllHarnesses({ env: makeBaseEnv(homeWithSymMd), harnesses: ['claude'] }),
      (err) => err && err.code === 'ESYMLINK'
    );
    assert.equal(fs.readFileSync(decoyFile, 'utf8'), 'untouched\n');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. secondary CLAUDE.md links @~/.claude/CLAUDE.md, strips duplicate bridge blocks, stays idempotent, and honors CREW_CLAUDE_NO_IMPORT=1', () => {
  const tmp = makeTmpDir('hp-claude-md-hygiene-');
  try {
    const defaultRoot = path.join(tmp, '.claude');
    const fycRoot = path.join(tmp, '.claude-fyc');
    fs.mkdirSync(defaultRoot, { recursive: true });
    fs.mkdirSync(fycRoot, { recursive: true });

    const primaryOriginal = [
      '## Global User Rule',
      'Keep replies direct.',
      '',
      CLAUDE_BRIDGE_START,
      'Crew standby bridge content.',
      CLAUDE_BRIDGE_END,
      '',
    ].join('\n');
    fs.writeFileSync(path.join(defaultRoot, 'settings.json'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(defaultRoot, 'CLAUDE.md'), primaryOriginal, 'utf8');

    const secondaryInitial = [
      'Profile specific instruction.',
      '',
      CLAUDE_BRIDGE_START,
      'Stale duplicate bridge content.',
      CLAUDE_BRIDGE_END,
      '',
    ].join('\n');
    fs.writeFileSync(path.join(fycRoot, 'settings.json'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(fycRoot, 'CLAUDE.md'), secondaryInitial, 'utf8');

    // Sync default + fyc via multi-profile discovery
    const env = makeBaseEnv(tmp);
    syncAllHarnesses({ env, harnesses: ['claude'] });

    // Primary CLAUDE.md stays completely unmodified (Hipster adds zero bloat)
    assert.equal(fs.readFileSync(path.join(defaultRoot, 'CLAUDE.md'), 'utf8'), primaryOriginal);

    // Secondary CLAUDE.md has @~/.claude/CLAUDE.md, preserves profile note, and stripped duplicate bridge
    const fycText = fs.readFileSync(path.join(fycRoot, 'CLAUDE.md'), 'utf8');
    assert.equal(hasClaudeDefaultImport(fycText, defaultRoot), true);
    assert.ok(fycText.startsWith(`${CLAUDE_DEFAULT_IMPORT_LINE}\n\nProfile specific instruction.`));
    assert.equal(fycText.includes(CLAUDE_BRIDGE_START), false);
    assert.equal(fycText.includes('Stale duplicate bridge content.'), false);

    // Second hygiene pass is strictly idempotent
    const secondPass = syncSecondaryClaudeMdHygiene(fycRoot, defaultRoot, tmp, env);
    assert.equal(secondPass.changed, false);
    assert.equal(fs.readFileSync(path.join(fycRoot, 'CLAUDE.md'), 'utf8'), fycText);

    // Strip helper leaves non-bridge text intact
    assert.equal(
      stripMarkedBridgeBlocksLinear('before\n<!-- crew-claude-bridge:start -->\nx\n<!-- crew-claude-bridge:end -->\nafter\n', CLAUDE_BRIDGE_START, CLAUDE_BRIDGE_END).trim(),
      'before\nafter'
    );

    // Opt-out via CREW_CLAUDE_NO_IMPORT=1 leaves secondary CLAUDE.md untouched (helper + full sync)
    const optOutRoot = path.join(tmp, '.claude-optout');
    fs.mkdirSync(optOutRoot, { recursive: true });
    const optOutInitial = 'Isolated profile only.\n';
    fs.writeFileSync(path.join(optOutRoot, 'settings.json'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(optOutRoot, 'CLAUDE.md'), optOutInitial, 'utf8');

    const optRes = syncSecondaryClaudeMdHygiene(optOutRoot, defaultRoot, tmp, { CREW_CLAUDE_NO_IMPORT: '1' });
    assert.equal(optRes.changed, false);
    assert.equal(fs.readFileSync(path.join(optOutRoot, 'CLAUDE.md'), 'utf8'), optOutInitial);

    syncAllHarnesses({
      env: makeBaseEnv(tmp, { CLAUDE_CONFIG_DIR: optOutRoot, CREW_CLAUDE_NO_IMPORT: '1' }),
      harnesses: ['claude'],
    });
    assert.equal(fs.readFileSync(path.join(optOutRoot, 'CLAUDE.md'), 'utf8'), optOutInitial);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. --no-hooks, CREW_MANAGED_INSTALL=1, and disable-model-invocation: true lazy-loading invariants', () => {
  assert.equal(parseCliArgs(['--no-hooks']).noHooks, true);
  assert.match(formatUsage(), /--no-hooks/);

  const tmp = makeTmpDir('hp-no-hooks-');
  try {
    const claudeRoot = path.join(tmp, '.claude');
    const cursorRoot = path.join(tmp, '.cursor');
    fs.mkdirSync(claudeRoot, { recursive: true });
    fs.mkdirSync(cursorRoot, { recursive: true });
    fs.writeFileSync(path.join(claudeRoot, 'settings.json'), JSON.stringify({ enabledPlugins: { 'hipster@hipster': true } }) + '\n', 'utf8');

    // Explicit --no-hooks (options.noHooks = true)
    const res1 = syncAllHarnesses({
      env: makeBaseEnv(tmp),
      harnesses: ['claude', 'cursor'],
      noHooks: true,
    });
    const settings1 = JSON.parse(fs.readFileSync(path.join(claudeRoot, 'settings.json'), 'utf8'));
    assert.equal(settings1.enabledPlugins['hipster@hipster'], false);
    assert.equal(fs.existsSync(path.join(cursorRoot, 'hooks.json')), false);

    // Cached SKILL.md preserves disable-model-invocation: true
    const cachedSkillPath = path.join(claudeRoot, 'plugins', 'cache', 'hipster', 'hipster', res1.version, 'skills', 'hipster', 'SKILL.md');
    const cachedSkill = fs.readFileSync(cachedSkillPath, 'utf8');
    assert.match(cachedSkill, /^disable-model-invocation:\s*true$/m);

    // CREW_MANAGED_INSTALL=1 also enforces managed --no-hooks mode
    fs.writeFileSync(path.join(claudeRoot, 'settings.json'), JSON.stringify({ enabledPlugins: { 'hipster@hipster': true } }) + '\n', 'utf8');
    syncAllHarnesses({
      env: makeBaseEnv(tmp, { CREW_MANAGED_INSTALL: '1' }),
      harnesses: ['claude', 'cursor'],
    });
    const settings2 = JSON.parse(fs.readFileSync(path.join(claudeRoot, 'settings.json'), 'utf8'));
    assert.equal(settings2.enabledPlugins['hipster@hipster'], false);
    assert.equal(fs.existsSync(path.join(cursorRoot, 'hooks.json')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('6. hooks/lib.js and hooks/ensemble.js resolve CLAUDE_CONFIG_DIR first with safe read-only fallback to ~/.claude', () => {
  const tmp = makeTmpDir('hp-hook-fallback-');
  try {
    const defaultRoot = path.join(tmp, '.claude');
    const secondaryRoot = path.join(tmp, '.claude-iquint');
    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(defaultRoot, 'plugins', 'cache', 'neckbeard'), { recursive: true });
    fs.mkdirSync(path.join(defaultRoot, 'plugins', 'cache', 'edgelord'), { recursive: true });
    fs.mkdirSync(path.join(secondaryRoot, 'plugins', 'cache', 'rainmaker'), { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });

    // Disable edgelord explicitly in secondary profile settings.json -> must NOT fall back to ~/.claude for edgelord
    fs.writeFileSync(
      path.join(secondaryRoot, 'settings.json'),
      JSON.stringify({ enabledPlugins: { 'edgelord@edgelord': false } }),
      'utf8'
    );

    const env = makeBaseEnv(tmp, {
      CLAUDE_CONFIG_DIR: secondaryRoot,
      CLAUDECODE: '1',
      CREW_HARNESS: 'claude',
    });

    assert.equal(claudeDir(env), secondaryRoot);
    assert.deepEqual(claudeReadDirs(env), [secondaryRoot, defaultRoot]);
    assert.deepEqual(resolveClaudeReadRoots(env), [secondaryRoot, defaultRoot]);

    const ens = detectCrewEnsemble('hipster', repoDir, env);
    assert.ok(ens.installedPeers.includes('rainmaker'), 'secondary profile plugin detected');
    assert.ok(ens.installedPeers.includes('neckbeard'), 'default ~/.claude plugin detected via safe fallback');
    assert.equal(ens.installedPeers.includes('edgelord'), false, 'explicit false in active profile blocks fallback');

    if (process.platform !== 'win32') {
      // Symlinked default ~/.claude must be skipped by read-only fallback
      const symHome = path.join(tmp, 'sym-home');
      const symSec = path.join(symHome, '.claude-fyc');
      fs.mkdirSync(path.join(symSec, 'plugins', 'cache', 'rainmaker'), { recursive: true });
      fs.symlinkSync(defaultRoot, path.join(symHome, '.claude'));
      const symEnv = makeBaseEnv(symHome, {
        CLAUDE_CONFIG_DIR: symSec,
        CLAUDECODE: '1',
        CREW_HARNESS: 'claude',
      });
      assert.deepEqual(claudeReadDirs(symEnv), [symSec]);
      assert.deepEqual(resolveClaudeReadRoots(symEnv), [symSec]);
      const symEns = detectCrewEnsemble('hipster', repoDir, symEnv);
      assert.equal(symEns.installedPeers.includes('neckbeard'), false);
      assert.ok(symEns.installedPeers.includes('rainmaker'));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('7. .github/workflows/ci.yml targets Node 24 LTS on primary job and includes Node 20/22/24 matrix', () => {
  const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(yml, /Setup Node\.js 24/);
  assert.match(yml, /node-version:\s*['"]24['"]/);
  assert.equal(/Setup Node\.js 22/.test(yml), false);
  assert.match(yml, /node-version:\s*\[\s*'20'\s*,\s*'22'\s*,\s*'24'\s*\]/);
});

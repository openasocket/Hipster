'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const INSTALLER_PATH = path.join(ROOT, 'scripts', 'install-all.js');

const {
  CANONICAL_HARNESSES,
  ALLOWED_HARNESSES,
  HARNESS_LABELS,
  parseHarnessList,
  normalizeSelectedHarnesses,
  parseCliArgs,
  formatUsage,
  formatSyncReport,
  syncAllHarnesses,
} = require('../scripts/install-all');

function makeTmpDir(prefix = 'hp-targets-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('crew-persona.json declares installerTargets with all 9 allowed harnesses including cursor', () => {
  const persona = JSON.parse(fs.readFileSync(path.join(ROOT, 'crew-persona.json'), 'utf8'));
  assert.deepStrictEqual(persona.installerTargets, {
    schemaVersion: 1,
    flag: '--harness',
    format: 'csv',
    harnesses: ['claude', 'codex', 'copilot', 'grok', 'antigravity', 'gemini', 'pi', 'opencode', 'cursor'],
  });
  assert.deepStrictEqual(persona.installerTargets.harnesses, [...ALLOWED_HARNESSES]);
  assert.deepStrictEqual([...ALLOWED_HARNESSES], [...CANONICAL_HARNESSES, 'cursor']);
  for (const id of ALLOWED_HARNESSES) {
    assert.ok(typeof HARNESS_LABELS[id] === 'string' && HARNESS_LABELS[id].trim().length > 0, `missing label for ${id}`);
  }
});

test('parseCliArgs and helpers support --harness/--harnesses CSV/repeatable and fail closed on invalid input', () => {
  assert.strictEqual(parseCliArgs([]).harnesses, null);
  assert.deepStrictEqual(parseCliArgs(['--harness', 'claude']).harnesses, ['claude']);
  assert.deepStrictEqual(parseCliArgs(['--harness=claude,codex']).harnesses, ['claude', 'codex']);
  assert.deepStrictEqual(parseCliArgs(['--harnesses', 'gemini,pi']).harnesses, ['gemini', 'pi']);
  assert.deepStrictEqual(parseCliArgs(['--harnesses=opencode']).harnesses, ['opencode']);
  assert.deepStrictEqual(
    parseCliArgs(['--harness', 'claude', '--harnesses', 'codex,cursor,claude']).harnesses,
    ['claude', 'codex', 'cursor']
  );
  assert.deepStrictEqual(parseHarnessList(' Claude , GEMINI '), ['claude', 'gemini']);
  assert.strictEqual(normalizeSelectedHarnesses(undefined), null);

  for (const badArgs of [
    ['--harness'],
    ['--harnesses'],
    ['--harness='],
    ['--harnesses='],
    ['--harness', ''],
    ['--harness', '   '],
    ['--harness', 'claude,'],
    ['--harness', ',claude'],
    ['--harness', 'bogus'],
    ['--harness=claude,bogus'],
    ['--harness', '--dry-run'],
  ]) {
    assert.throws(() => parseCliArgs(badArgs), /Invalid --harness(?:es)?/, `expected rejection for ${JSON.stringify(badArgs)}`);
  }

  assert.throws(() => normalizeSelectedHarnesses([]), /Invalid --harness/);
  assert.throws(() => normalizeSelectedHarnesses([123]), /Invalid --harness/);
  assert.match(formatUsage(), /--harness <id\[,id\.\.\.\]>/);
});

test('scripts/install-all.js --harness claude targets ONLY claude, leaves unselected harnesses untouched, rejects bogus, and strips installerTargets from drop-in JSON', () => {
  const tmpRoot = makeTmpDir('hp-target-e2e-');
  const tmpHome = path.join(tmpRoot, 'home');
  const claudeDir = path.join(tmpHome, '.claude');
  const codexDir = path.join(tmpHome, '.codex');
  const grokDir = path.join(tmpHome, '.grok');
  const agyPluginsDir = path.join(tmpHome, '.gemini', 'config', 'plugins');
  const geminiExtDir = path.join(tmpHome, '.gemini', 'extensions');
  const geminiMdPath = path.join(tmpHome, '.gemini', 'GEMINI.md');
  const openCodeDir = path.join(tmpHome, '.config', 'opencode');
  const piExtDir = path.join(tmpHome, '.pi', 'agent', 'extensions');
  const cursorDir = path.join(tmpHome, '.cursor');
  const crewDir = path.join(tmpRoot, 'crew-config');

  try {
    fs.mkdirSync(path.join(claudeDir, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins: {} }) + '\n');
    fs.writeFileSync(path.join(claudeDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: {} }) + '\n');

    fs.mkdirSync(codexDir, { recursive: true });
    const codexTomlSentinel = '# codex sentinel\n[plugins."other@other"]\nenabled = true\n';
    fs.writeFileSync(path.join(codexDir, 'config.toml'), codexTomlSentinel);

    fs.mkdirSync(path.join(grokDir, 'installed-plugins'), { recursive: true });
    const grokTomlSentinel = '# grok sentinel\n[plugins]\nenabled = ["other"]\n';
    fs.writeFileSync(path.join(grokDir, 'config.toml'), grokTomlSentinel);

    fs.mkdirSync(agyPluginsDir, { recursive: true });
    const geminiMdSentinel = '# user gemini sentinel\n';
    fs.writeFileSync(geminiMdPath, geminiMdSentinel);

    fs.mkdirSync(geminiExtDir, { recursive: true });
    fs.mkdirSync(openCodeDir, { recursive: true });
    fs.mkdirSync(piExtDir, { recursive: true });
    fs.mkdirSync(cursorDir, { recursive: true });
    const cursorHooksSentinel = JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: 'node "/keep.js"' }] } });
    fs.writeFileSync(path.join(cursorDir, 'hooks.json'), cursorHooksSentinel);

    const env = {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CLAUDE_CONFIG_DIR: claudeDir,
      CODEX_HOME: codexDir,
      CURSOR_CONFIG_DIR: cursorDir,
      XDG_CONFIG_HOME: path.join(tmpHome, '.config'),
      CREW_CONFIG_DIR: crewDir,
      PATH: '',
    };

    const res = spawnSync(process.execPath, [INSTALLER_PATH, '--harness', 'claude', '--json'], {
      encoding: 'utf8',
      env,
      timeout: 30000,
      shell: false,
    });
    assert.strictEqual(res.status, 0, `expected exit 0, got ${res.status}: ${res.stderr}`);

    const report = JSON.parse(res.stdout);
    assert.deepStrictEqual(report.selectedHarnesses, ['claude']);
    assert.strictEqual(report.results.length, 1);
    assert.strictEqual(report.results[0].id, 'claude');
    assert.strictEqual(report.results[0].harness, 'Claude Code');
    assert.strictEqual(report.results[0].detected, true);

    // Selected harness (claude) was synced
    const claudeSettings = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
    assert.strictEqual(claudeSettings.enabledPlugins['hipster@hipster'], true);

    // Every unselected harness directory/file remained completely untouched
    assert.strictEqual(fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8'), codexTomlSentinel);
    assert.strictEqual(fs.existsSync(path.join(codexDir, 'plugins')), false);
    assert.strictEqual(fs.readFileSync(path.join(grokDir, 'config.toml'), 'utf8'), grokTomlSentinel);
    assert.strictEqual(fs.existsSync(path.join(grokDir, 'installed-plugins', 'hipster-local')), false);
    assert.strictEqual(fs.readFileSync(geminiMdPath, 'utf8'), geminiMdSentinel);
    assert.strictEqual(fs.existsSync(path.join(agyPluginsDir, 'hipster')), false);
    assert.strictEqual(fs.existsSync(path.join(geminiExtDir, 'hipster')), false);
    assert.strictEqual(fs.existsSync(path.join(openCodeDir, 'plugins', 'hipster.mjs')), false);
    assert.strictEqual(fs.readFileSync(path.join(cursorDir, 'hooks.json'), 'utf8'), cursorHooksSentinel);
    assert.strictEqual(fs.existsSync(path.join(cursorDir, 'plugins')), false);
    assert.deepStrictEqual(fs.readdirSync(piExtDir), []);

    // Drop-in descriptor strips installerTargets while repo crew-persona.json keeps it
    const dropInPath = path.join(crewDir, 'registry', 'personas', 'hipster.json');
    assert.strictEqual(fs.existsSync(dropInPath), true);
    const dropIn = JSON.parse(fs.readFileSync(dropInPath, 'utf8'));
    assert.strictEqual(dropIn.id, 'hipster');
    assert.strictEqual('installerTargets' in dropIn, false);

    const repoPersona = JSON.parse(fs.readFileSync(path.join(ROOT, 'crew-persona.json'), 'utf8'));
    assert.ok(repoPersona.installerTargets && Array.isArray(repoPersona.installerTargets.harnesses));

    // Rejects invalid harness fail-closed with exit 1
    const badRes = spawnSync(process.execPath, [INSTALLER_PATH, '--harness', 'bogus'], {
      encoding: 'utf8',
      env,
      timeout: 8000,
      shell: false,
    });
    assert.strictEqual(badRes.status, 1);
    assert.match(badRes.stderr, /Invalid --harness: unknown harness "bogus"/);

    // Multi-target dry-run + cursor label check (never prints "undefined (cursor)")
    const multiDry = spawnSync(process.execPath, [INSTALLER_PATH, '--harnesses=claude,cursor', '--dry-run', '--json'], {
      encoding: 'utf8',
      env,
      timeout: 8000,
      shell: false,
    });
    assert.strictEqual(multiDry.status, 0, multiDry.stderr);
    const multiReport = JSON.parse(multiDry.stdout);
    assert.deepStrictEqual(multiReport.selectedHarnesses, ['claude', 'cursor']);
    assert.deepStrictEqual(
      multiReport.results.map((r) => ({ id: r.id, harness: r.harness })),
      [
        { id: 'claude', harness: 'Claude Code' },
        { id: 'cursor', harness: 'Cursor' },
      ]
    );
    const formattedMulti = formatSyncReport(multiReport);
    assert.ok(!formattedMulti.includes('undefined'), 'formatted sync report must never contain undefined');
    assert.match(formattedMulti, /2 \/ 2 selected agent harnesses detected \(claude, cursor\)/);

    // Direct API check for all 9 harnesses returning clean labels in dry-run
    const allDry = syncAllHarnesses({ dryRun: true, env, harnesses: [...ALLOWED_HARNESSES] });
    assert.strictEqual(allDry.results.length, ALLOWED_HARNESSES.length);
    for (const r of allDry.results) {
      assert.ok(r.id && ALLOWED_HARNESSES.includes(r.id));
      assert.strictEqual(r.harness, HARNESS_LABELS[r.id]);
    }
    const formattedAll = formatSyncReport(allDry);
    assert.ok(!formattedAll.includes('undefined'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

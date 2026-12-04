'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

const {
  parseCliArgs,
  formatUsage,
  formatSyncReport,
  syncAllHarnesses,
  normalizeAntigravityMode,
  resolveAntigravityMode,
  applyAntigravityPluginMode,
  syncAntigravityGlobalRule,
} = require('../scripts/install-all');

const { RULE_START_MARKER, RULE_END_MARKER } = require('../scripts/antigravity-mode');

function makeTmpDir(prefix = 'hp-agy-test-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('Antigravity mode CLI flag parsing, normalization, and usage documentation', () => {
  const defaults = parseCliArgs([]);
  assert.strictEqual(defaults.antigravityMode, undefined);

  assert.strictEqual(parseCliArgs(['--antigravity-skills']).antigravityMode, 'skills');
  assert.strictEqual(parseCliArgs(['--antigravity-agents']).antigravityMode, 'agents');
  assert.strictEqual(parseCliArgs(['--antigravity-mode=skills']).antigravityMode, 'skills');
  assert.strictEqual(parseCliArgs(['--antigravity-mode=agents']).antigravityMode, 'agents');
  assert.strictEqual(parseCliArgs(['--antigravity-mode=1x']).antigravityMode, 'skills');
  assert.strictEqual(parseCliArgs(['--antigravity-mode=4x']).antigravityMode, 'agents');
  assert.strictEqual(parseCliArgs(['--antigravity-mode=custom']).antigravityMode, 'agents');

  for (const alias of ['skills', 'skill', '1x', 'off', 'disabled', 'false', '0', ' 1X ']) {
    assert.strictEqual(normalizeAntigravityMode(alias), 'skills');
  }
  for (const alias of ['agents', 'agent', 'custom', '4x', 'on', 'enabled', 'true', '1', ' AGENTS ']) {
    assert.strictEqual(normalizeAntigravityMode(alias), 'agents');
  }
  assert.strictEqual(normalizeAntigravityMode(undefined), 'skills');
  assert.strictEqual(normalizeAntigravityMode(''), 'skills');

  assert.throws(
    () => normalizeAntigravityMode('', '--antigravity-mode', { requireValue: true }),
    /Invalid --antigravity-mode: expected skills or agents/
  );
  assert.throws(
    () => normalizeAntigravityMode('bogus', '--antigravity-mode'),
    /Invalid --antigravity-mode: expected skills or agents/
  );
  assert.throws(() => parseCliArgs(['--antigravity-mode=']), /Invalid --antigravity-mode: expected skills or agents/);
  assert.throws(() => parseCliArgs(['--antigravity-mode']), /Invalid --antigravity-mode: expected skills or agents/);
  assert.throws(() => parseCliArgs(['--antigravity-mode=invalid']), /Invalid --antigravity-mode: expected skills or agents/);

  const usage = formatUsage();
  assert.match(usage, /--antigravity-mode=<skills\|agents>/);
  assert.match(usage, /--antigravity-skills/);
  assert.match(usage, /--antigravity-agents/);

  const tmpHome = makeTmpDir('hp-agy-cli-');
  try {
    const cliEnv = {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      XDG_CONFIG_HOME: path.join(tmpHome, '.config'),
      CREW_CONFIG_DIR: path.join(tmpHome, 'crew'),
      PATH: '',
    };
    const okRes = spawnSync(
      process.execPath,
      [path.join(ROOT, 'scripts', 'install-all.js'), '--dry-run', '--json', '--antigravity-agents'],
      { encoding: 'utf8', env: cliEnv, timeout: 8000, shell: false }
    );
    assert.strictEqual(okRes.status, 0, `expected exit 0, got ${okRes.status}: ${okRes.stderr}`);
    const parsed = JSON.parse(okRes.stdout);
    assert.strictEqual(parsed.antigravityMode, 'agents');
    assert.strictEqual(fs.existsSync(path.join(tmpHome, '.gemini', 'GEMINI.md')), false);

    const badRes = spawnSync(
      process.execPath,
      [path.join(ROOT, 'scripts', 'install-all.js'), '--antigravity-mode=nope'],
      { encoding: 'utf8', env: cliEnv, timeout: 8000, shell: false }
    );
    assert.strictEqual(badRes.status, 1);
    assert.match(badRes.stderr, /Invalid --antigravity-mode: expected skills or agents/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('resolveAntigravityMode defaults to skills, honors CREW_ANTIGRAVITY_MODE, and prefers CLI option', () => {
  assert.strictEqual(resolveAntigravityMode({}, {}), 'skills');
  assert.strictEqual(resolveAntigravityMode({}, { CREW_ANTIGRAVITY_MODE: '' }), 'skills');
  assert.strictEqual(resolveAntigravityMode({}, { CREW_ANTIGRAVITY_MODE: 'agents' }), 'agents');
  assert.strictEqual(resolveAntigravityMode({}, { CREW_ANTIGRAVITY_MODE: '4x' }), 'agents');
  assert.strictEqual(resolveAntigravityMode({ antigravityMode: 'skills' }, { CREW_ANTIGRAVITY_MODE: 'agents' }), 'skills');
  assert.strictEqual(resolveAntigravityMode({ antigravityMode: '1x' }, { CREW_ANTIGRAVITY_MODE: 'agents' }), 'skills');
  assert.throws(
    () => resolveAntigravityMode({}, { CREW_ANTIGRAVITY_MODE: 'bad' }),
    /Invalid CREW_ANTIGRAVITY_MODE: expected skills or agents/
  );
});

test('syncAllHarnesses Antigravity round-trip (skills -> agents) with temp HOME', () => {
  const tmpHome = makeTmpDir('hp-agy-roundtrip-');
  try {
    const env = {
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      XDG_CONFIG_HOME: path.join(tmpHome, '.config'),
      CREW_CONFIG_DIR: path.join(tmpHome, '.config', 'crew'),
      PATH: '',
    };

    // 1. When Antigravity is NOT installed, GEMINI.md must NOT be touched.
    const noAgyReport = syncAllHarnesses({ dryRun: false, env });
    assert.strictEqual(noAgyReport.antigravityMode, 'skills');
    assert.strictEqual(fs.existsSync(path.join(tmpHome, '.gemini', 'GEMINI.md')), false);

    // 2. Provision Antigravity plugin dir + existing user GEMINI.md rules.
    const agyPluginsRoot = path.join(tmpHome, '.gemini', 'config', 'plugins');
    const agyPluginDir = path.join(agyPluginsRoot, 'hipster');
    const geminiMdPath = path.join(tmpHome, '.gemini', 'GEMINI.md');
    fs.mkdirSync(agyPluginsRoot, { recursive: true });
    const existingRule = '# User Global Rules\n\nAlways keep diffs minimal.\n';
    fs.writeFileSync(geminiMdPath, existingRule, 'utf8');

    // Dry-run reports mode without mutating files.
    const dryReport = syncAllHarnesses({ dryRun: true, env });
    const dryAgy = dryReport.results.find((r) => r.harness === 'Antigravity CLI');
    assert.ok(dryAgy && dryAgy.detected);
    assert.match(dryAgy.action, /mode=skills/);
    assert.strictEqual(fs.existsSync(agyPluginDir), false);
    assert.strictEqual(fs.readFileSync(geminiMdPath, 'utf8'), existingRule);
    assert.match(formatSyncReport(dryReport), /Antigravity Mode\s*: skills \(1x\) \(dry-run\)/);

    // 3. Real sync in default 'skills' mode: disables agents/ and inserts 1x rule block.
    const skillsReport = syncAllHarnesses({ dryRun: false, env });
    assert.strictEqual(skillsReport.antigravityMode, 'skills');
    assert.strictEqual(fs.existsSync(path.join(agyPluginDir, 'agents')), false);
    assert.strictEqual(fs.existsSync(path.join(agyPluginDir, 'agents.disabled', 'hipster.md')), true);
    assert.strictEqual(fs.existsSync(path.join(agyPluginDir, 'agents.disabled', 'hipster-verifier.md')), true);
    assert.strictEqual(fs.existsSync(path.join(agyPluginDir, 'skills', 'hipster', 'SKILL.md')), true);

    const rootManifestSkills = JSON.parse(fs.readFileSync(path.join(agyPluginDir, 'plugin.json'), 'utf8'));
    const cursorManifestSkills = JSON.parse(fs.readFileSync(path.join(agyPluginDir, '.cursor-plugin', 'plugin.json'), 'utf8'));
    assert.strictEqual('agents' in rootManifestSkills, false, 'skills mode must remove "agents" from plugin.json');
    assert.strictEqual('agents' in cursorManifestSkills, false, 'skills mode must remove "agents" from .cursor-plugin/plugin.json');

    const mdAfterSkills = fs.readFileSync(geminiMdPath, 'utf8');
    assert.ok(mdAfterSkills.includes('# User Global Rules'));
    assert.ok(mdAfterSkills.includes('Always keep diffs minimal.'));
    assert.ok(mdAfterSkills.includes(RULE_START_MARKER));
    assert.ok(mdAfterSkills.includes(RULE_END_MARKER));
    assert.match(mdAfterSkills, /define_subagent/);
    assert.match(mdAfterSkills, /--antigravity-mode=agents/);
    assert.match(formatSyncReport(skillsReport), /Antigravity Mode\s*: skills \(1x\)/);

    // Repo agents/*.md must NEVER be deleted.
    assert.strictEqual(fs.existsSync(path.join(ROOT, 'agents', 'hipster.md')), true);
    assert.strictEqual(fs.existsSync(path.join(ROOT, 'agents', 'hipster-verifier.md')), true);

    // 4. Reverse round-trip via antigravityMode: 'agents' restores agents/ and removes ONLY fenced block.
    const agentsReport = syncAllHarnesses({ dryRun: false, env, antigravityMode: 'agents' });
    assert.strictEqual(agentsReport.antigravityMode, 'agents');
    assert.strictEqual(fs.existsSync(path.join(agyPluginDir, 'agents', 'hipster.md')), true);
    assert.strictEqual(fs.existsSync(path.join(agyPluginDir, 'agents', 'hipster-verifier.md')), true);
    assert.strictEqual(fs.existsSync(path.join(agyPluginDir, 'agents.disabled')), false);

    const rootManifestAgents = JSON.parse(fs.readFileSync(path.join(agyPluginDir, 'plugin.json'), 'utf8'));
    const cursorManifestAgents = JSON.parse(fs.readFileSync(path.join(agyPluginDir, '.cursor-plugin', 'plugin.json'), 'utf8'));
    assert.strictEqual(rootManifestAgents.agents, './agents', 'agents mode must restore "agents": "./agents" in plugin.json');
    assert.strictEqual(cursorManifestAgents.agents, './agents', 'agents mode must restore "agents": "./agents" in .cursor-plugin/plugin.json');

    const mdAfterAgents = fs.readFileSync(geminiMdPath, 'utf8');
    assert.strictEqual(mdAfterAgents, existingRule);
    assert.strictEqual(mdAfterAgents.includes(RULE_START_MARKER), false);
    assert.strictEqual(mdAfterAgents.includes(RULE_END_MARKER), false);
    assert.match(formatSyncReport(agentsReport), /Antigravity Mode\s*: agents \(4x\)/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('fail-closed symlink rejection on pluginDir, agents, agents.disabled, .gemini, and GEMINI.md', () => {
  if (process.platform === 'win32') return;

  const tmpRoot = makeTmpDir('hp-agy-symlink-');
  try {
    const decoyDir = path.join(tmpRoot, 'decoy');
    const decoyFile = path.join(tmpRoot, 'decoy.md');
    fs.mkdirSync(decoyDir, { recursive: true });
    fs.writeFileSync(decoyFile, '# decoy\n', 'utf8');

    // 1. Symlinked agents directory rejected by applyAntigravityPluginMode and syncAllHarnesses
    const homeAgentsSym = path.join(tmpRoot, 'home-agents');
    const pluginAgentsSym = path.join(homeAgentsSym, '.gemini', 'config', 'plugins', 'hipster');
    fs.mkdirSync(pluginAgentsSym, { recursive: true });
    fs.symlinkSync(decoyDir, path.join(pluginAgentsSym, 'agents'));

    assert.throws(() => applyAntigravityPluginMode(pluginAgentsSym, 'skills'), /Refused symlink agents/);
    assert.throws(
      () =>
        syncAllHarnesses({
          dryRun: false,
          env: {
            HOME: homeAgentsSym,
            USERPROFILE: homeAgentsSym,
            XDG_CONFIG_HOME: path.join(homeAgentsSym, '.config'),
            CREW_CONFIG_DIR: path.join(homeAgentsSym, 'crew'),
            PATH: '',
          },
        }),
      /Refused symlink agents/
    );

    // 2. Symlinked agents.disabled and pluginDir rejected
    const pluginDisabledSym = path.join(tmpRoot, 'plugin-disabled-sym');
    fs.mkdirSync(pluginDisabledSym, { recursive: true });
    fs.symlinkSync(decoyDir, path.join(pluginDisabledSym, 'agents.disabled'));
    assert.throws(() => applyAntigravityPluginMode(pluginDisabledSym, 'agents'), /Refused symlink agents\.disabled/);

    const pluginRootSym = path.join(tmpRoot, 'plugin-root-sym');
    fs.symlinkSync(decoyDir, pluginRootSym);
    assert.throws(() => applyAntigravityPluginMode(pluginRootSym, 'skills'), /Refused symlink pluginDir/);

    // 3. Symlinked GEMINI.md rejected by syncAntigravityGlobalRule and syncAllHarnesses
    const homeMdSym = path.join(tmpRoot, 'home-md-sym');
    fs.mkdirSync(path.join(homeMdSym, '.gemini', 'config', 'plugins'), { recursive: true });
    fs.symlinkSync(decoyFile, path.join(homeMdSym, '.gemini', 'GEMINI.md'));

    assert.throws(() => syncAntigravityGlobalRule(homeMdSym, 'skills'), /Refused symlink GEMINI\.md/);
    assert.throws(
      () =>
        syncAllHarnesses({
          dryRun: false,
          env: {
            HOME: homeMdSym,
            USERPROFILE: homeMdSym,
            XDG_CONFIG_HOME: path.join(homeMdSym, '.config'),
            CREW_CONFIG_DIR: path.join(homeMdSym, 'crew'),
            PATH: '',
          },
        }),
      /Refused symlink GEMINI\.md/
    );
    assert.strictEqual(fs.readFileSync(decoyFile, 'utf8'), '# decoy\n');

    // 4. Symlinked .gemini directory rejected
    const homeGeminiSym = path.join(tmpRoot, 'home-gemini-sym');
    fs.mkdirSync(homeGeminiSym, { recursive: true });
    fs.symlinkSync(decoyDir, path.join(homeGeminiSym, '.gemini'));
    assert.throws(() => syncAntigravityGlobalRule(homeGeminiSym, 'skills'), /Refused symlink \.gemini/);

    // 5. Nested symlink inside agents.disabled/sub/evil rejected fail-closed
    const pluginNestedSym = path.join(tmpRoot, 'plugin-nested-sym');
    fs.mkdirSync(path.join(pluginNestedSym, 'agents.disabled', 'sub'), { recursive: true });
    fs.symlinkSync(decoyFile, path.join(pluginNestedSym, 'agents.disabled', 'sub', 'evil.md'));
    assert.throws(
      () => applyAntigravityPluginMode(pluginNestedSym, 'agents'),
      /Refused nested symlink in agents\.disabled/
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

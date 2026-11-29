'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

const {
  parseCliArgs,
  normalizeToolingMode,
  syncAllHarnesses,
} = require('../scripts/install-all');
const {
  hipsterConfigPath,
  resolveRuntimeToolingPolicy,
  formatShellCommand,
  formatRuntimeToolingLine,
} = require('../hooks/tooling');

function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function makeTmpDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeFakeExec(binDir, name) {
  fs.mkdirSync(binDir, { recursive: true });
  const isWin = process.platform === 'win32';
  const filePath = path.join(binDir, isWin ? `${name}.cmd` : name);
  fs.writeFileSync(filePath, isWin ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n', 'utf8');
  if (!isWin) fs.chmodSync(filePath, 0o755);
  return filePath;
}

function extractSection(markdown, heading) {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${escaped}\\r?\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm');
  const m = markdown.match(re);
  return m ? `${heading}\n${m[1]}`.trimEnd() : null;
}

test('(a) CLI flag parsing, normalization, and invalid-value rejection', () => {
  const defaults = parseCliArgs([]);
  assert.strictEqual(defaults.dryRun, false);
  assert.strictEqual(defaults.sloptimizeMode, undefined);
  assert.strictEqual(defaults.graphNavigationMode, undefined);

  const enabled = parseCliArgs(['--sloptimize', '--graph-nav=enabled', '--dry-run', '--no-pull']);
  assert.strictEqual(enabled.sloptimizeMode, 'enabled');
  assert.strictEqual(enabled.graphNavigationMode, 'enabled');
  assert.strictEqual(enabled.dryRun, true);

  const disabled = parseCliArgs(['--no-sloptimize', '--no-graph-nav']);
  assert.strictEqual(disabled.sloptimizeMode, 'disabled');
  assert.strictEqual(disabled.graphNavigationMode, 'disabled');

  const autoExplicit = parseCliArgs(['--sloptimize=auto', '--graph-nav=disabled']);
  assert.strictEqual(autoExplicit.sloptimizeMode, 'auto');
  assert.strictEqual(autoExplicit.graphNavigationMode, 'disabled');

  assert.strictEqual(normalizeToolingMode('on'), 'enabled');
  assert.strictEqual(normalizeToolingMode('off'), 'disabled');
  assert.strictEqual(normalizeToolingMode(''), 'auto');

  assert.throws(() => parseCliArgs(['--sloptimize=invalid']), /Invalid --sloptimize/);
  assert.throws(() => parseCliArgs(['--sloptimize=']), /Invalid --sloptimize/);
  assert.throws(() => parseCliArgs(['--graph-nav=bogus']), /Invalid --graph-nav/);
  assert.throws(() => parseCliArgs(['--graph-nav=']), /Invalid --graph-nav/);
  assert.throws(() => parseCliArgs(['--unknown-flag']), /Unknown option/);

  // Subprocess CLI verification: --dry-run --json writes nothing and exits 0; invalid flag exits 1.
  const tmpHome = makeTmpDir('hp-cli-home-');
  const crewDir = path.join(tmpHome, 'crew');
  try {
    const cliEnv = {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      XDG_CONFIG_HOME: path.join(tmpHome, '.config'),
      CREW_CONFIG_DIR: crewDir,
      PATH: '',
    };
    const okRes = spawnSync(
      process.execPath,
      [path.join(ROOT, 'scripts', 'install-all.js'), '--dry-run', '--json', '--sloptimize=disabled', '--graph-nav=enabled'],
      { encoding: 'utf8', env: cliEnv, timeout: 8000, shell: false }
    );
    assert.strictEqual(okRes.status, 0, `expected exit 0, got ${okRes.status}: ${okRes.stderr}`);
    const parsed = JSON.parse(okRes.stdout);
    assert.strictEqual(parsed.dryRun, true);
    assert.strictEqual(parsed.toolingIntegration.sloptimize, 'disabled');
    assert.strictEqual(parsed.toolingIntegration.graphNavigation, 'enabled');
    assert.strictEqual(fs.existsSync(hipsterConfigPath(cliEnv)), false, '--dry-run must not write config.json');

    const badRes = spawnSync(
      process.execPath,
      [path.join(ROOT, 'scripts', 'install-all.js'), '--sloptimize=invalid'],
      { encoding: 'utf8', env: cliEnv, timeout: 8000, shell: false }
    );
    assert.strictEqual(badRes.status, 1);
    assert.match(badRes.stderr, /Invalid --sloptimize/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('(b) CREW_SLOPTIMIZE_MODE and CREW_GRAPH_NAVIGATION_MODE env inheritance & persistence', () => {
  const tmpHome = makeTmpDir('hp-env-inh-');
  const crewDir = path.join(tmpHome, 'crew');
  const promptsDir = path.join(tmpHome, 'crew-prompts');
  try {
    fs.mkdirSync(promptsDir, { recursive: true });
    const slopPrompt = path.join(promptsDir, 'sloptimize.md');
    const graphPrompt = path.join(promptsDir, 'graph-navigation.md');
    fs.writeFileSync(slopPrompt, '# SlopTimize\n', 'utf8');
    fs.writeFileSync(graphPrompt, '# Graph Nav\n', 'utf8');

    const xdgDir = path.join(tmpHome, '.config');
    const baseCfgPath = path.join(xdgDir, 'hipster', 'config.json');
    fs.mkdirSync(path.dirname(baseCfgPath), { recursive: true });
    fs.writeFileSync(baseCfgPath, JSON.stringify({ defaultLevel: 'paranoid', defaultPersona: 'samantha' }), 'utf8');

    const env = {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      XDG_CONFIG_HOME: xdgDir,
      CREW_CONFIG_DIR: crewDir,
      PATH: '',
      CREW_SLOPTIMIZE_MODE: 'disabled',
      CREW_GRAPH_NAVIGATION_MODE: 'enabled',
      CREW_SLOPTIMIZE_PROMPT: slopPrompt,
      CREW_GRAPH_NAVIGATION_PROMPT: graphPrompt,
      ST_DISABLED: '1',
    };

    const report = syncAllHarnesses({ dryRun: false, env });
    assert.deepStrictEqual(report.toolingIntegration, {
      sloptimize: 'disabled',
      graphNavigation: 'enabled',
      sloptimizePromptPath: slopPrompt,
      graphNavigationPromptPath: graphPrompt,
    });

    const savedCfg = JSON.parse(fs.readFileSync(baseCfgPath, 'utf8'));
    assert.strictEqual(savedCfg.defaultLevel, 'paranoid', 'must preserve existing defaultLevel');
    assert.strictEqual(savedCfg.defaultPersona, 'samantha', 'must preserve existing defaultPersona');
    assert.deepStrictEqual(savedCfg.toolingIntegration, report.toolingIntegration);

    // Explicit CLI flags override inherited Crew env vars.
    const overrideReport = syncAllHarnesses({
      dryRun: false,
      env,
      sloptimizeMode: 'enabled',
      graphNavigationMode: 'disabled',
    });
    assert.strictEqual(overrideReport.toolingIntegration.sloptimize, 'enabled');
    assert.strictEqual(overrideReport.toolingIntegration.graphNavigation, 'disabled');

    // Fallback to $CREW_CONFIG_DIR/registry.json when standalone config & env vars are absent.
    const freshHome = makeTmpDir('hp-reg-fallback-');
    try {
      const regCrewDir = path.join(freshHome, 'crew');
      const binDir = path.join(freshHome, 'bin');
      makeFakeExec(binDir, 'st');
      fs.mkdirSync(regCrewDir, { recursive: true });
      fs.writeFileSync(
        path.join(regCrewDir, 'registry.json'),
        JSON.stringify({
          executiveModel: {
            sloptimizePromptPath: slopPrompt,
            graphNavigationPromptPath: graphPrompt,
            toolingIntegration: { sloptimize: 'enabled', graphNavigation: 'disabled' },
          },
        }),
        'utf8'
      );
      const regEnv = {
        HOME: freshHome,
        USERPROFILE: freshHome,
        XDG_CONFIG_HOME: path.join(freshHome, '.config'),
        CREW_CONFIG_DIR: regCrewDir,
        PATH: binDir,
      };
      const policy = resolveRuntimeToolingPolicy(freshHome, regEnv);
      assert.strictEqual(policy.sloptimize.mode, 'enabled');
      assert.strictEqual(policy.sloptimize.active, true);
      assert.strictEqual(policy.sloptimize.promptPath, slopPrompt);
      assert.strictEqual(policy.graphNavigation.mode, 'disabled');
      assert.strictEqual(policy.graphNavigation.active, false);
      assert.strictEqual(policy.graphNavigation.promptPath, null);
    } finally {
      fs.rmSync(freshHome, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('(c) environment-validated lazy-load for both sloptimize and graph-navigation + zero bloat', () => {
  const agents = readText('AGENTS.md');
  const skillBody = readText('skills/hipster/SKILL.md').replace(/^---[\s\S]*?---\s*/, '');
  assert.strictEqual(agents.trim(), skillBody.trim(), 'AGENTS.md and skills/hipster/SKILL.md body must stay identical');

  const section = extractSection(agents, '## Graph Navigation & SlopTimize (Standalone Lazy-Load)');
  assert.ok(section, 'AGENTS.md must contain ## Graph Navigation & SlopTimize (Standalone Lazy-Load)');

  const lines = section.split(/\r?\n/);
  assert.ok(lines.length <= 4, `section must be <= 4 lines, got ${lines.length}`);

  for (const required of [
    'SlopTimize',
    'command -v st',
    'ST_DISABLED=1',
    'sloptimize.md',
    '$CREW_SLOPTIMIZE_PROMPT',
    'executiveModel.sloptimizePromptPath',
    'command -v st rustygraphify',
    'test -f rustygraphify-out/graph.json',
    'st graph stats',
    'graph-navigation.md',
    '$CREW_GRAPH_NAVIGATION_PROMPT',
    'executiveModel.graphNavigationPromptPath',
    '$CREW_CONFIG_DIR/registry.json',
    'only when configured & active',
    'decks/docs/assets',
    'single-file edits',
    'literal search',
    'else skip cleanly to ordinary search/reads',
  ]) {
    assert.ok(section.includes(required), `lazy-load section missing "${required}"`);
  }

  const bloatMarkers = [
    '## 2. Tool Routing',
    'st rustygraphify query --graph',
    'st rustygraphify explain',
    'st rustygraphify scan --update',
    'st search --no-graph',
    '## 3. Scope, Verification & Refresh',
    '## 2. Everyday Usage',
    'st tee --key',
    'st proxy',
  ];

  const instructionFiles = [
    'AGENTS.md',
    '.github/copilot-instructions.md',
    ...fs.readdirSync(path.join(ROOT, 'agents')).filter((f) => f.endsWith('.md')).map((f) => path.join('agents', f)),
    ...fs.readdirSync(path.join(ROOT, 'rules')).filter((f) => f.endsWith('.mdc')).map((f) => path.join('rules', f)),
    ...fs.readdirSync(path.join(ROOT, 'skills'), { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(ROOT, 'skills', d.name, 'SKILL.md')))
      .map((d) => path.join('skills', d.name, 'SKILL.md')),
  ];

  for (const rel of instructionFiles) {
    const content = readText(rel);
    for (const marker of bloatMarkers) {
      assert.ok(!content.includes(marker), `${rel} must not inline full guide marker "${marker}"`);
    }
  }

  // Hermetic runtime lazy-load validation with isolated PATH & temp prompt files.
  const tmpRoot = makeTmpDir('hp-lazy-load-');
  const tmpRepo = path.join(tmpRoot, 'repo');
  const binDir = path.join(tmpRoot, 'bin');
  const promptsDir = path.join(tmpRoot, 'prompts');
  try {
    fs.mkdirSync(tmpRepo, { recursive: true });
    fs.mkdirSync(promptsDir, { recursive: true });
    const slopPrompt = path.join(promptsDir, 'sloptimize.md');
    const graphPrompt = path.join(promptsDir, 'graph-navigation.md');
    fs.writeFileSync(slopPrompt, '# SlopTimize Guide\n', 'utf8');
    fs.writeFileSync(graphPrompt, '# Graph Nav Guide\n', 'utf8');

    // 1. Empty PATH -> st absent, graph absent -> zero st prefix, null prompt paths.
    const emptyPathEnv = {
      HOME: tmpRoot,
      USERPROFILE: tmpRoot,
      XDG_CONFIG_HOME: path.join(tmpRoot, '.config'),
      CREW_CONFIG_DIR: path.join(tmpRoot, '.config', 'crew'),
      PATH: '',
      CREW_SLOPTIMIZE_PROMPT: slopPrompt,
      CREW_GRAPH_NAVIGATION_PROMPT: graphPrompt,
    };
    const absentPolicy = resolveRuntimeToolingPolicy(tmpRepo, emptyPathEnv);
    assert.strictEqual(absentPolicy.sloptimize.active, false);
    assert.strictEqual(absentPolicy.sloptimize.useStPrefix, false);
    assert.strictEqual(absentPolicy.sloptimize.promptPath, null);
    assert.strictEqual(absentPolicy.graphNavigation.active, false);
    assert.strictEqual(absentPolicy.graphNavigation.promptPath, null);
    assert.strictEqual(formatShellCommand('npm test', absentPolicy), 'npm test');

    // 2. st on PATH, no graph artifact -> st active, graph still inactive.
    makeFakeExec(binDir, 'st');
    makeFakeExec(binDir, 'rustygraphify');
    const withBinEnv = { ...emptyPathEnv, PATH: binDir };
    const noGraphPolicy = resolveRuntimeToolingPolicy(tmpRepo, withBinEnv);
    assert.strictEqual(noGraphPolicy.sloptimize.active, true);
    assert.strictEqual(noGraphPolicy.sloptimize.useStPrefix, true);
    assert.strictEqual(noGraphPolicy.sloptimize.promptPath, slopPrompt);
    assert.strictEqual(formatShellCommand('npm test', noGraphPolicy), 'st npm test');
    assert.strictEqual(formatShellCommand('st git status', noGraphPolicy), 'st git status');
    assert.strictEqual(noGraphPolicy.graphNavigation.active, false);
    assert.strictEqual(noGraphPolicy.graphNavigation.promptPath, null);

    // 3. Add rustygraphify-out/graph.json -> graphNavigation activates and surfaces promptPath.
    fs.mkdirSync(path.join(tmpRepo, 'rustygraphify-out'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'rustygraphify-out', 'graph.json'), '{}', 'utf8');
    const activeBothPolicy = resolveRuntimeToolingPolicy(tmpRepo, withBinEnv);
    assert.strictEqual(activeBothPolicy.graphNavigation.active, true);
    assert.strictEqual(activeBothPolicy.graphNavigation.promptPath, graphPrompt);

    // 4. Hermetic session-start.js token budget check (solo empty repo <= 1100 tokens).
    const sessionEnv = {
      ...process.env,
      HOME: tmpRoot,
      USERPROFILE: tmpRoot,
      XDG_CONFIG_HOME: path.join(tmpRoot, '.config'),
      CREW_CONFIG_DIR: path.join(tmpRoot, '.config', 'crew'),
      HIPSTER_STATE_DIR: path.join(tmpRoot, 'state'),
      CREW_SOLO_PERSONA: 'hipster',
      HIPSTER_LEVEL: 'full',
      PATH: binDir,
    };
    const res = spawnSync(process.execPath, [path.join(ROOT, 'hooks', 'session-start.js')], {
      input: JSON.stringify({ session_id: 'GRAPH-BUDGET-1', source: 'startup', cwd: tmpRepo }),
      encoding: 'utf8',
      env: sessionEnv,
      timeout: 8000,
      shell: false,
    });
    assert.strictEqual(res.status, 0, `session-start.js failed: ${res.stderr}`);
    const estTokens = Math.ceil(Buffer.byteLength(res.stdout, 'utf8') / 4);
    assert.ok(estTokens <= 1100, `solo session-start.js stdout must stay <= 1100 tokens, got ${estTokens}`);
    assert.ok(!res.stdout.includes('## 2. Everyday Usage'), 'session-start must not eagerly inline sloptimize.md');
    assert.ok(!res.stdout.includes('## 2. Tool Routing'), 'session-start must not eagerly inline graph-navigation.md');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('(d) clean opt-out via disabled mode and ST_DISABLED=1 emits zero st prefixing', () => {
  const tmpRoot = makeTmpDir('hp-optout-');
  const tmpRepo = path.join(tmpRoot, 'repo');
  const binDir = path.join(tmpRoot, 'bin');
  const promptsDir = path.join(tmpRoot, 'prompts');
  try {
    fs.mkdirSync(path.join(tmpRepo, 'rustygraphify-out'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'rustygraphify-out', 'graph.json'), '{}', 'utf8');
    fs.mkdirSync(promptsDir, { recursive: true });
    const slopPrompt = path.join(promptsDir, 'sloptimize.md');
    const graphPrompt = path.join(promptsDir, 'graph-navigation.md');
    fs.writeFileSync(slopPrompt, '# SlopTimize\n', 'utf8');
    fs.writeFileSync(graphPrompt, '# Graph Nav\n', 'utf8');
    makeFakeExec(binDir, 'st');
    makeFakeExec(binDir, 'rustygraphify');

    const baseEnv = {
      ...process.env,
      HOME: tmpRoot,
      USERPROFILE: tmpRoot,
      XDG_CONFIG_HOME: path.join(tmpRoot, '.config'),
      CREW_CONFIG_DIR: path.join(tmpRoot, '.config', 'crew'),
      HIPSTER_STATE_DIR: path.join(tmpRoot, 'state'),
      CREW_SOLO_PERSONA: 'hipster',
      HIPSTER_LEVEL: 'full',
      PATH: binDir,
      CREW_SLOPTIMIZE_PROMPT: slopPrompt,
      CREW_GRAPH_NAVIGATION_PROMPT: graphPrompt,
    };

    // 1. Persisted disabled mode via installer overrides available st / rustygraphify binaries.
    syncAllHarnesses({
      dryRun: false,
      env: baseEnv,
      sloptimizeMode: 'disabled',
      graphNavigationMode: 'disabled',
    });
    const persistedPolicy = resolveRuntimeToolingPolicy(tmpRepo, baseEnv);
    assert.strictEqual(persistedPolicy.sloptimize.active, false);
    assert.strictEqual(persistedPolicy.sloptimize.useStPrefix, false);
    assert.strictEqual(persistedPolicy.sloptimize.reason, 'disabled');
    assert.strictEqual(persistedPolicy.sloptimize.promptPath, null);
    assert.strictEqual(persistedPolicy.graphNavigation.active, false);
    assert.strictEqual(persistedPolicy.graphNavigation.reason, 'disabled');
    assert.strictEqual(persistedPolicy.graphNavigation.promptPath, null);
    assert.strictEqual(formatShellCommand('npm test', persistedPolicy), 'npm test');
    assert.match(formatRuntimeToolingLine(tmpRepo, baseEnv), /st:off\(disabled, no st prefix\) \| graph-nav:off\(disabled\)/);

    const sessPersisted = spawnSync(process.execPath, [path.join(ROOT, 'hooks', 'session-start.js')], {
      input: JSON.stringify({ session_id: 'OPTOUT-1', source: 'startup', cwd: tmpRepo }),
      encoding: 'utf8',
      env: baseEnv,
      timeout: 8000,
      shell: false,
    });
    assert.strictEqual(sessPersisted.status, 0);
    assert.match(sessPersisted.stdout, /st:off\(disabled, no st prefix\)/);

    // 2. ST_DISABLED=1 overrides even explicit CREW_SLOPTIMIZE_MODE=enabled.
    const stDisabledEnv = {
      ...baseEnv,
      CREW_SLOPTIMIZE_MODE: 'enabled',
      ST_DISABLED: '1',
    };
    const stDisabledPolicy = resolveRuntimeToolingPolicy(tmpRepo, stDisabledEnv);
    assert.strictEqual(stDisabledPolicy.sloptimize.active, false);
    assert.strictEqual(stDisabledPolicy.sloptimize.useStPrefix, false);
    assert.strictEqual(stDisabledPolicy.sloptimize.reason, 'ST_DISABLED=1');
    assert.strictEqual(stDisabledPolicy.sloptimize.promptPath, null);
    assert.strictEqual(formatShellCommand('git status', stDisabledPolicy), 'git status');

    const sessStDisabled = spawnSync(process.execPath, [path.join(ROOT, 'hooks', 'session-start.js')], {
      input: JSON.stringify({ session_id: 'OPTOUT-2', source: 'startup', cwd: tmpRepo }),
      encoding: 'utf8',
      env: stDisabledEnv,
      timeout: 8000,
      shell: false,
    });
    assert.strictEqual(sessStDisabled.status, 0);
    assert.match(sessStDisabled.stdout, /st:off\(ST_DISABLED=1, no st prefix\)/);
    const estTokens = Math.ceil(Buffer.byteLength(sessStDisabled.stdout, 'utf8') / 4);
    assert.ok(estTokens <= 1100, `session-start opt-out stdout must stay <= 1100 tokens, got ${estTokens}`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('(e) zero hardcoded local user paths across repo files and .gitignore protects /rustygraphify-out/', () => {
  const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(Boolean);
  const filesToScan = Array.from(
    new Set([...tracked, '.gitignore', 'hooks/tooling.js', 'scripts/install-all.js', 'AGENTS.md', 'README.md', 'skills/hipster/SKILL.md'])
  ).filter((rel) => {
    if (rel.startsWith('test/') || rel.startsWith('assets/')) return false;
    if (/\.(ico|png|icns|jpg|jpeg|gif|webp|woff2?)$/i.test(rel)) return false;
    return fs.existsSync(path.join(ROOT, rel));
  });

  const localUserPathRe = new RegExp('/' + '(?:Users|home)/[A-Za-z0-9_-]+');
  const workspaceHint = 'dev-' + 'shit';
  for (const rel of filesToScan) {
    const text = readText(rel);
    assert.ok(!localUserPathRe.test(text), `${rel} must not contain hardcoded local user home paths`);
    assert.ok(!text.includes(workspaceHint), `${rel} must not contain local workspace path hints`);
  }

  const gitignorePath = path.join(ROOT, '.gitignore');
  assert.strictEqual(fs.existsSync(gitignorePath), true, '.gitignore must exist');
  const lines = fs.readFileSync(gitignorePath, 'utf8').split(/\r?\n/).map((l) => l.trim());
  assert.ok(lines.includes('/rustygraphify-out/'), '.gitignore must include /rustygraphify-out/');

  const ignoreCheck = spawnSync('git', ['check-ignore', '-q', 'rustygraphify-out/graph.json'], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: false,
  });
  assert.strictEqual(ignoreCheck.status, 0, 'git check-ignore must ignore rustygraphify-out/graph.json');

  const brandJs = readText('hooks/brand.js');
  assert.match(brandJs, /SKIP_WALK_DIRS[\s\S]*?'rustygraphify-out'/, 'hooks/brand.js must skip rustygraphify-out');
});

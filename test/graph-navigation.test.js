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
  readGraphOwner,
  summarizeCodeGraph,
  inspectLocalCodeGraph,
  resolveGraphOwnership,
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
  assert.ok(lines.length <= 5, `section must be <= 5 lines, got ${lines.length}`);

  for (const required of [
    'SlopTimize',
    'command -v st',
    'ST_DISABLED=1',
    'sloptimize.md',
    '$CREW_SLOPTIMIZE_PROMPT',
    'executiveModel.sloptimizePromptPath',
    'command -v crew-graph',
    'CREW_GRAPH_NAVIGATION_MODE=disabled',
    'crew-flashmob graph build',
    'crew-graph build --json --owner hipster --respect-owner',
    '$CREW_CONFIG_DIR/graph-owner.json',
    'graph-navigation.md',
    '$CREW_GRAPH_NAVIGATION_PROMPT',
    'executiveModel.graphNavigationPromptPath',
    '$CREW_CONFIG_DIR/registry.json',
    'GRAPH-ABSENT: reason=<...>',
    'decks/docs/assets',
    'single-file edits',
    'literal search',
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

    // 2. st and crew-graph on PATH, no graph artifact -> st active, graph still inactive.
    makeFakeExec(binDir, 'st');
    makeFakeExec(binDir, 'crew-graph');
    const withBinEnv = { ...emptyPathEnv, PATH: binDir };
    const noGraphPolicy = resolveRuntimeToolingPolicy(tmpRepo, withBinEnv);
    assert.strictEqual(noGraphPolicy.sloptimize.active, true);
    assert.strictEqual(noGraphPolicy.sloptimize.useStPrefix, true);
    assert.strictEqual(noGraphPolicy.sloptimize.promptPath, slopPrompt);
    assert.strictEqual(formatShellCommand('npm test', noGraphPolicy), 'st npm test');
    assert.strictEqual(formatShellCommand('st git status', noGraphPolicy), 'st git status');
    assert.strictEqual(noGraphPolicy.graphNavigation.active, false);
    assert.strictEqual(noGraphPolicy.graphNavigation.needsBootstrap, true);
    assert.strictEqual(noGraphPolicy.graphNavigation.reason, 'bootstrap-needed');
    assert.strictEqual(noGraphPolicy.graphNavigation.promptPath, null);

    // 3. Add .crew/graph.json -> graphNavigation activates and surfaces promptPath.
    fs.mkdirSync(path.join(tmpRepo, '.crew'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, '.crew', 'graph.json'), JSON.stringify({
      schema: 'crew.code-graph.v1',
      owner: 'hipster',
      nodes: [{ id: 'a.js', file: 'a.js' }],
      edges: [],
    }), 'utf8');
    const activeBothPolicy = resolveRuntimeToolingPolicy(tmpRepo, withBinEnv);
    assert.strictEqual(activeBothPolicy.graphNavigation.active, true);
    assert.strictEqual(activeBothPolicy.graphNavigation.crewGraphInstalled, true);
    assert.strictEqual(activeBothPolicy.graphNavigation.graphPath, '.crew/graph.json');
    assert.strictEqual(activeBothPolicy.graphNavigation.canWriteGraph, true);
    assert.strictEqual(activeBothPolicy.graphNavigation.promptPath, graphPrompt);

    // 4. Hermetic session-start.js token budget check (solo empty repo <= 1250 tokens).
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
    assert.ok(estTokens <= 1250, `solo session-start.js stdout must stay <= 1250 tokens, got ${estTokens}`);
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
    fs.mkdirSync(path.join(tmpRepo, '.crew'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, '.crew', 'graph.json'), '{}', 'utf8');
    fs.mkdirSync(promptsDir, { recursive: true });
    const slopPrompt = path.join(promptsDir, 'sloptimize.md');
    const graphPrompt = path.join(promptsDir, 'graph-navigation.md');
    fs.writeFileSync(slopPrompt, '# SlopTimize\n', 'utf8');
    fs.writeFileSync(graphPrompt, '# Graph Nav\n', 'utf8');
    makeFakeExec(binDir, 'st');
    makeFakeExec(binDir, 'crew-graph');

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

    // 1. Persisted disabled mode via installer overrides available st / crew-graph binaries.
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
    assert.ok(estTokens <= 1250, `session-start opt-out stdout must stay <= 1250 tokens, got ${estTokens}`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('(e) zero hardcoded local user paths or private rustygraphify URLs and .gitignore protects graph outputs', () => {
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
  const privateRepoHint = 'openasocket/' + 'rustygraphify';
  for (const rel of filesToScan) {
    const text = readText(rel);
    assert.ok(!localUserPathRe.test(text), `${rel} must not contain hardcoded local user home paths`);
    assert.ok(!text.includes(workspaceHint), `${rel} must not contain local workspace path hints`);
    assert.ok(!text.toLowerCase().includes(privateRepoHint), `${rel} must not reference private ${privateRepoHint}`);
  }

  const gitignorePath = path.join(ROOT, '.gitignore');
  assert.strictEqual(fs.existsSync(gitignorePath), true, '.gitignore must exist');
  const lines = fs.readFileSync(gitignorePath, 'utf8').split(/\r?\n/).map((l) => l.trim());
  assert.ok(lines.includes('/.crew/graph.json'), '.gitignore must include /.crew/graph.json');
  assert.ok(lines.includes('/.propellerhead-graph/'), '.gitignore must include /.propellerhead-graph/');
  assert.ok(lines.includes('/rustygraphify-out/'), '.gitignore must include /rustygraphify-out/');

  for (const ignoredRel of ['.crew/graph.json', '.propellerhead-graph/graph.json', 'rustygraphify-out/graph.json']) {
    const ignoreCheck = spawnSync('git', ['check-ignore', '-q', ignoredRel], {
      cwd: ROOT,
      encoding: 'utf8',
      shell: false,
    });
    assert.strictEqual(ignoreCheck.status, 0, `git check-ignore must ignore ${ignoredRel}`);
  }

  const sparksCheck = spawnSync('git', ['check-ignore', '-q', '.crew/sparks.example.yaml'], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: false,
  });
  assert.notStrictEqual(sparksCheck.status, 0, 'git check-ignore must not ignore .crew/sparks.example.yaml');

  const brandJs = readText('hooks/brand.js');
  assert.match(brandJs, /SKIP_WALK_DIRS[\s\S]*?'\.crew'/, 'hooks/brand.js must skip .crew');
  assert.match(brandJs, /SKIP_WALK_DIRS[\s\S]*?'\.propellerhead-graph'/, 'hooks/brand.js must skip .propellerhead-graph');
  assert.match(brandJs, /SKIP_WALK_DIRS[\s\S]*?'rustygraphify-out'/, 'hooks/brand.js must skip rustygraphify-out');
});

test('(f) Option A graph precedence (.crew > .propellerhead-graph > rustygraphify-out), schema parsing, and CrewFlashMob ownership deferral', () => {
  const tmpRoot = makeTmpDir('hp-graph-owner-');
  const repoDir = path.join(tmpRoot, 'repo');
  const crewDir = path.join(tmpRoot, 'crew');
  const binDir = path.join(tmpRoot, 'bin');
  try {
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(crewDir, { recursive: true });
    makeFakeExec(binDir, 'crew-graph');

    const soloEnv = {
      HOME: tmpRoot,
      USERPROFILE: tmpRoot,
      XDG_CONFIG_HOME: path.join(tmpRoot, '.config'),
      CREW_CONFIG_DIR: crewDir,
      PATH: binDir,
    };

    // 1. Legacy rustygraphify-out fallback works read-only when primary stores are absent.
    fs.mkdirSync(path.join(repoDir, 'rustygraphify-out'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'rustygraphify-out', 'graph.json'),
      JSON.stringify({ nodes: [{ id: 'legacy.js' }], links: [{ source: 'legacy.js', target: 'other.js' }] }),
      'utf8'
    );
    const rustyOnly = inspectLocalCodeGraph(repoDir);
    assert.strictEqual(rustyOnly.present, true);
    assert.strictEqual(rustyOnly.path, 'rustygraphify-out/graph.json');
    assert.strictEqual(rustyOnly.source, 'rustygraphify');
    assert.strictEqual(rustyOnly.nodeCount, 1);
    assert.strictEqual(rustyOnly.edgeCount, 1);

    // 2. .propellerhead-graph/graph.json overrides rustygraphify-out/graph.json and parses propellerhead.code-graph.v1.
    fs.mkdirSync(path.join(repoDir, '.propellerhead-graph'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.propellerhead-graph', 'graph.json'),
      JSON.stringify({
        schema: 'propellerhead.code-graph.v1',
        nodes: [{ id: 'a.js', file: 'src/a.js' }, { id: 'b.js', file: 'src/b.js' }],
        edges: [{ from: 'src/a.js', to: 'src/b.js', relation: 'imports' }],
      }),
      'utf8'
    );
    const pgActive = inspectLocalCodeGraph(repoDir);
    assert.strictEqual(pgActive.path, '.propellerhead-graph/graph.json');
    assert.strictEqual(pgActive.source, 'propeller-graph');
    assert.strictEqual(pgActive.schema, 'propellerhead.code-graph.v1');
    assert.strictEqual(pgActive.fileCount, 2);
    assert.strictEqual(pgActive.fromToEdgeCount, 1);

    // 3. .crew/graph.json overrides both and parses crew.code-graph.v1 with summary + owner.
    fs.mkdirSync(path.join(repoDir, '.crew'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.crew', 'graph.json'),
      JSON.stringify({
        schema: 'crew.code-graph.v1',
        owner: 'hipster',
        summary: { nodeCount: 3, edgeCount: 2 },
        nodes: [
          { id: 'src/ui.js', file: 'src/ui.js' },
          { id: 'src/theme.js', file: 'src/theme.js' },
          { id: 'src/tokens.js', file: 'src/tokens.js' },
        ],
        edges: [
          { from: 'src/ui.js', to: 'src/theme.js', relation: 'imports' },
          { from: 'src/theme.js', to: 'src/tokens.js', relation: 'imports' },
        ],
      }),
      'utf8'
    );
    const cgActive = inspectLocalCodeGraph(repoDir);
    assert.strictEqual(cgActive.path, '.crew/graph.json');
    assert.strictEqual(cgActive.source, 'crew-graph');
    assert.strictEqual(cgActive.schema, 'crew.code-graph.v1');
    assert.strictEqual(cgActive.owner, 'hipster');
    assert.strictEqual(cgActive.nodeCount, 3);
    assert.strictEqual(cgActive.edgeCount, 2);
    assert.strictEqual(cgActive.fileCount, 3);
    assert.strictEqual(cgActive.fromToEdgeCount, 2);
    assert.deepStrictEqual(cgActive.summary, { nodeCount: 3, edgeCount: 2 });

    // Solo mode without graph-owner.json: Hipster can write using --owner hipster --respect-owner.
    const soloOwnership = resolveGraphOwnership(repoDir, soloEnv);
    assert.strictEqual(soloOwnership.ownedByFlashmob, false);
    assert.strictEqual(soloOwnership.canWrite, true);
    assert.strictEqual(soloOwnership.owner, 'hipster');
    assert.strictEqual(soloOwnership.buildCommand, 'crew-graph build --json --owner hipster --respect-owner');
    assert.deepStrictEqual(soloOwnership.buildArgs, ['build', '--json', '--owner', 'hipster', '--respect-owner']);

    // 4. CrewFlashMob claims $CREW_CONFIG_DIR/graph-owner.json -> Hipster yields writes!
    const ownerFile = path.join(crewDir, 'graph-owner.json');
    fs.writeFileSync(ownerFile, JSON.stringify({ schemaVersion: 1, owner: 'crew-flashmob', version: '0.5.0' }), 'utf8');
    const ownerInfo = readGraphOwner(soloEnv);
    assert.strictEqual(ownerInfo.exists, true);
    assert.strictEqual(ownerInfo.ownedByFlashmob, true);

    const flashmobOwnership = resolveGraphOwnership(repoDir, soloEnv);
    assert.strictEqual(flashmobOwnership.ownedByFlashmob, true);
    assert.strictEqual(flashmobOwnership.canWrite, false);
    assert.strictEqual(flashmobOwnership.owner, 'crew-flashmob');
    assert.strictEqual(flashmobOwnership.buildCommand, 'crew-flashmob graph refresh');
    assert.strictEqual(flashmobOwnership.buildArgs, null);

    const policyWithOwner = resolveRuntimeToolingPolicy(repoDir, soloEnv);
    assert.strictEqual(policyWithOwner.graphNavigation.active, true);
    assert.strictEqual(policyWithOwner.graphNavigation.ownedByFlashmob, true);
    assert.strictEqual(policyWithOwner.graphNavigation.canWriteGraph, false);
    assert.strictEqual(policyWithOwner.graphNavigation.recommendedCommand, 'crew-flashmob graph refresh');
    assert.match(formatRuntimeToolingLine(repoDir, soloEnv), /owner:crew-flashmob/);

    // 5. .crew/graph.json owner === "crew-flashmob" also forces deferral even without global graph-owner.json.
    fs.rmSync(ownerFile, { force: true });
    fs.writeFileSync(
      path.join(repoDir, '.crew', 'graph.json'),
      JSON.stringify({ schema: 'crew.code-graph.v1', owner: 'crew-flashmob', nodes: [], edges: [] }),
      'utf8'
    );
    const localClaim = resolveGraphOwnership(repoDir, soloEnv);
    assert.strictEqual(localClaim.ownedByFlashmob, true);
    assert.strictEqual(localClaim.canWrite, false);

    // 6. Fail-closed symlink rejection on $CREW_CONFIG_DIR/graph-owner.json and .crew/graph.json.
    if (process.platform !== 'win32') {
      const outside = path.join(tmpRoot, 'outside.json');
      fs.writeFileSync(outside, JSON.stringify({ schemaVersion: 1, owner: 'attacker' }), 'utf8');
      fs.symlinkSync(outside, ownerFile);
      assert.throws(() => readGraphOwner(soloEnv), (err) => err && err.code === 'ESYMLINK');
      const tamperedPolicy = resolveRuntimeToolingPolicy(repoDir, soloEnv);
      assert.strictEqual(tamperedPolicy.graphNavigation.active, false);
      assert.strictEqual(tamperedPolicy.graphNavigation.canWriteGraph, false);
      assert.strictEqual(tamperedPolicy.graphNavigation.reason, 'symlink-rejected');

      fs.rmSync(ownerFile, { force: true });
      const graphJsonPath = path.join(repoDir, '.crew', 'graph.json');
      fs.rmSync(graphJsonPath, { force: true });
      fs.symlinkSync(outside, graphJsonPath);
      assert.throws(() => inspectLocalCodeGraph(repoDir), (err) => err && err.code === 'ESYMLINK');
    }

    const normalized = summarizeCodeGraph({
      schema: 'crew.code-graph.v1',
      nodes: [{ id: 'x', file: 'src/x.ts' }],
      edges: [{ from: 'src/x.ts', to: 'src/y.ts' }],
    });
    assert.strictEqual(normalized.fileCount, 1);
    assert.strictEqual(normalized.fromToEdgeCount, 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('(g) standalone Micro-Spark hook in SKILL.md and AGENTS.md stays <= 480 B and preserves frontmatter budgets', () => {
  const skillRaw = readText('skills/hipster/SKILL.md');
  const agentsRaw = readText('AGENTS.md');
  const fm = skillRaw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(fm, 'skills/hipster/SKILL.md missing frontmatter');
  assert.match(fm[1], /^disable-model-invocation:\s*true$/m, 'disable-model-invocation: true must remain set');
  const descMatch = fm[1].match(/^description:\s*(.+)$/m);
  assert.ok(descMatch, 'skills/hipster/SKILL.md missing description');
  const descVal = descMatch[1].trim().replace(/^["']|["']$/g, '');
  assert.ok(Buffer.byteLength(descVal, 'utf8') <= 140, 'description must remain <= 140 UTF-8 bytes');
  assert.ok(Buffer.byteLength(skillRaw, 'utf8') <= 24576, 'SKILL.md must remain <= 24576 bytes');

  for (const [label, md] of [['skills/hipster/SKILL.md', skillRaw], ['AGENTS.md', agentsRaw]]) {
    const section = extractSection(md, '## Graph Navigation & SlopTimize (Standalone Lazy-Load)');
    assert.ok(section, `${label} missing lazy-load section`);
    const microLine = section.split(/\r?\n/).find((l) => l.startsWith('- **Micro-Spark:**'));
    assert.ok(microLine, `${label} missing - **Micro-Spark:** bullet`);
    assert.ok(
      Buffer.byteLength(microLine, 'utf8') <= 480,
      `${label} Micro-Spark bullet exceeds 480 bytes (${Buffer.byteLength(microLine, 'utf8')} B)`
    );
    assert.ok(
      Buffer.byteLength(`\n${microLine}`, 'utf8') <= 480,
      `${label} Micro-Spark bullet with newline exceeds 480 bytes (${Buffer.byteLength(`\n${microLine}`, 'utf8')} B)`
    );
    for (const token of [
      'CREW_MICROSPARK',
      'CREW_MICROSPARK_STANDALONE',
      '$CREW_CONFIG_DIR/microspark.json',
      'personas.hipster',
      'crew-flashmob microspark',
      'persona-contract',
      'toggle',
      '--persona hipster',
      '0-token skip',
      'W1/W2',
      'UX/workflow ideation',
      'onboarding friction',
      'UI interaction design',
      'zero-tool',
      'SPARK_HYPOTHESIS | id=SPK-## | breaks=A#|none | target= | hypothesis= | check=',
    ]) {
      assert.ok(microLine.includes(token), `${label} Micro-Spark bullet missing "${token}"`);
    }
  }
});

test('(h) crew-graph gate bootstraps missing .crew/graph.json without skip-before-build and emits GRAPH-ABSENT', () => {
  const skillsDir = path.join(ROOT, 'skills');
  const docTargets = ['AGENTS.md'];
  for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (ent.isDirectory() && fs.existsSync(path.join(skillsDir, ent.name, 'SKILL.md'))) {
      docTargets.push(path.join('skills', ent.name, 'SKILL.md'));
    }
  }

  let checkedCount = 0;
  for (const rel of docTargets) {
    const raw = readText(rel);
    if (!raw.includes('crew-graph')) continue;
    checkedCount += 1;
    assert.strictEqual(
      raw.includes('test -f .crew/graph.json'),
      false,
      `${rel} must not gate out crew-graph bootstrap behind test -f .crew/graph.json`
    );
    const cmdIdx = raw.indexOf('command -v crew-graph');
    const graphIdx = raw.indexOf('.crew/graph.json');
    assert.ok(cmdIdx >= 0, `${rel} must check command -v crew-graph`);
    assert.ok(graphIdx > cmdIdx, `${rel} must check command -v crew-graph before checking .crew/graph.json`);
    assert.ok(raw.includes('crew-flashmob graph build'), `${rel} must bootstrap via crew-flashmob graph build when owned`);
    assert.ok(raw.includes('crew-graph build --json --owner hipster --respect-owner'), `${rel} must bootstrap solo via crew-graph build`);
    assert.ok(raw.includes('GRAPH-ABSENT: reason=<...>'), `${rel} must document GRAPH-ABSENT: reason=<...> signaling`);
  }
  assert.ok(checkedCount >= 2, 'expected AGENTS.md and skills/hipster/SKILL.md to be checked');

  const skillRaw = readText('skills/hipster/SKILL.md');
  const fm = skillRaw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(fm, 'skills/hipster/SKILL.md missing frontmatter');
  assert.match(fm[1], /^disable-model-invocation:\s*true$/m, 'disable-model-invocation: true must remain set');
  const descMatch = fm[1].match(/^description:\s*(.+)$/m);
  assert.ok(descMatch, 'skills/hipster/SKILL.md missing description');
  const descVal = descMatch[1].trim().replace(/^["']|["']$/g, '');
  assert.ok(Buffer.byteLength(descVal, 'utf8') <= 140, 'description must remain <= 140 UTF-8 bytes');
  const graphLine = skillRaw.split(/\r?\n/).find((l) => l.startsWith('- **Graph Nav:**'));
  assert.ok(graphLine, 'skills/hipster/SKILL.md missing Graph Nav bullet');
  assert.ok(
    Buffer.byteLength(graphLine, 'utf8') <= 560,
    `skills/hipster/SKILL.md Graph Nav bullet exceeds 560 UTF-8 bytes (${Buffer.byteLength(graphLine, 'utf8')} B)`
  );

  const tmpRoot = makeTmpDir('hp-graph-bootstrap-');
  const repoDir = path.join(tmpRoot, 'repo');
  const crewDir = path.join(tmpRoot, 'crew');
  const binDir = path.join(tmpRoot, 'bin');
  try {
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(crewDir, { recursive: true });
    makeFakeExec(binDir, 'crew-graph');
    fs.writeFileSync(
      path.join(crewDir, 'graph-owner.json'),
      JSON.stringify({ schemaVersion: 1, owner: 'crew-flashmob', version: '0.5.0' }),
      'utf8'
    );
    const env = {
      HOME: tmpRoot,
      USERPROFILE: tmpRoot,
      XDG_CONFIG_HOME: path.join(tmpRoot, '.config'),
      CREW_CONFIG_DIR: crewDir,
      PATH: binDir,
    };

    // Missing .crew/graph.json under crew-flashmob ownership -> build
    const missingOwnership = resolveGraphOwnership(repoDir, env);
    assert.strictEqual(missingOwnership.ownedByFlashmob, true);
    assert.strictEqual(missingOwnership.localGraph.present, false);
    assert.strictEqual(missingOwnership.buildCommand, 'crew-flashmob graph build');

    // Present .crew/graph.json under crew-flashmob ownership -> refresh
    fs.mkdirSync(path.join(repoDir, '.crew'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.crew', 'graph.json'),
      JSON.stringify({ schema: 'crew.code-graph.v1', owner: 'crew-flashmob', nodes: [], edges: [] }),
      'utf8'
    );
    const presentOwnership = resolveGraphOwnership(repoDir, env);
    assert.strictEqual(presentOwnership.ownedByFlashmob, true);
    assert.strictEqual(presentOwnership.localGraph.present, true);
    assert.strictEqual(presentOwnership.buildCommand, 'crew-flashmob graph refresh');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

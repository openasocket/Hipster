'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

test('package.json files allowlist and npm pack --dry-run --json enforce packaging hygiene', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0, 'package.json must declare a non-empty files array');

  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const res = spawnSync(npmCmd, ['pack', '--dry-run', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
    shell: process.platform === 'win32',
  });
  assert.strictEqual(res.status, 0, `npm pack --dry-run --json failed: ${res.stderr}`);

  const parsed = JSON.parse(res.stdout);
  assert.ok(Array.isArray(parsed) && parsed.length > 0 && Array.isArray(parsed[0].files), 'expected npm pack --json files array');
  const packedPaths = parsed[0].files.map((entry) => String(entry.path || '').replace(/\\/g, '/'));
  const packedSet = new Set(packedPaths);

  const requiredFiles = [
    'package.json',
    'INSTALL.md',
    'crew-persona.json',
    'plugin.json',
    'scripts/install-all.js',
    'scripts/install-tools.js',
    'hooks/lib.js',
    'skills/hipster/SKILL.md',
    'assets/badge.svg',
    'assets/seal.svg',
    'assets/seal-light.svg',
    'assets/seal-dark.svg',
  ];
  if (fs.existsSync(path.join(ROOT, 'lib', 'fs-safe.js'))) {
    requiredFiles.push('lib/fs-safe.js');
  }
  requiredFiles.push('lib/auto-update.js');
  for (const rel of requiredFiles) {
    assert.ok(packedSet.has(rel), `npm pack output must include ${rel}`);
  }

  for (const packed of packedPaths) {
    assert.ok(!packed.toLowerCase().endsWith('.png'), `npm pack must omit PNG file: ${packed}`);
    assert.ok(!packed.startsWith('assets/options/'), `npm pack must omit assets/options/: ${packed}`);
    assert.ok(!packed.startsWith('assets/icons/'), `npm pack must omit assets/icons/: ${packed}`);
    assert.ok(!packed.includes('.iconset/'), `npm pack must omit .iconset/: ${packed}`);
    assert.ok(!packed.startsWith('test/'), `npm pack must omit test/: ${packed}`);
    assert.ok(!packed.startsWith('.maestro/'), `npm pack must omit .maestro/: ${packed}`);
    assert.ok(packed !== '.hipster.json', 'npm pack must omit .hipster.json');
    assert.ok(packed !== '.neckbeard.json', 'npm pack must omit .neckbeard.json');
    assert.ok(packed !== 'CLAUDE.md', 'npm pack must omit CLAUDE.md');
    assert.ok(packed !== '.crew/graph.json', 'npm pack must omit .crew/graph.json');
    assert.ok(!packed.startsWith('.propellerhead-graph/'), `npm pack must omit .propellerhead-graph/: ${packed}`);
    assert.ok(!packed.startsWith('rustygraphify-out/'), `npm pack must omit rustygraphify-out/: ${packed}`);
    assert.ok(!packed.startsWith('.crew/flashmob/'), `npm pack must omit .crew/flashmob/: ${packed}`);
    assert.ok(!packed.startsWith('.local/'), `npm pack must omit .local/: ${packed}`);
  }

  const ignoreFlashmob = spawnSync('git', ['check-ignore', '-q', '.crew/flashmob/plan.json'], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: false,
  });
  assert.strictEqual(ignoreFlashmob.status, 0, '.gitignore must ignore .crew/flashmob/');

  const ignoreLocal = spawnSync('git', ['check-ignore', '-q', '.local/live-glass/sample.png'], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: false,
  });
  assert.strictEqual(ignoreLocal.status, 0, '.gitignore must ignore .local/');
});

test('INSTALL.md exists, stays free of local/banned tokens, and documents all 9 harnesses + Crew Registry', () => {
  const installPath = path.join(ROOT, 'INSTALL.md');
  assert.strictEqual(fs.existsSync(installPath), true, 'INSTALL.md must exist');
  const content = fs.readFileSync(installPath, 'utf8');

  const localUserPathRe = new RegExp('/' + '(?:Users|home)/[A-Za-z0-9_-]+');
  assert.ok(!localUserPathRe.test(content), 'INSTALL.md must not contain local home directory paths');
  assert.ok(!content.includes('dev-' + 'shit'), 'INSTALL.md must not contain local workspace names');
  assert.ok(!content.includes('CLAUDE_PLUGIN_ROOT'), 'INSTALL.md must not reference CLAUDE_PLUGIN_ROOT');
  assert.ok(!content.includes('hookSpecificOutput'), 'INSTALL.md must not reference hookSpecificOutput');
  for (const preset of ['Gallery Daylight', 'Studio Espresso', 'Bauhaus AAA', 'Nordic Matcha']) {
    assert.ok(!content.includes(preset), `INSTALL.md must not mention banned preset theme ${preset}`);
  }

  for (const id of ['claude', 'codex', 'copilot', 'grok', 'antigravity', 'gemini', 'pi', 'opencode', 'cursor']) {
    assert.ok(new RegExp(`\\b${id}\\b`).test(content), `INSTALL.md must list harness id "${id}"`);
  }
  assert.ok(content.includes('registry/personas/hipster.json'), 'INSTALL.md must document Crew Registry descriptor path');
});

test('.github/workflows/ci.yml exists, uses read-only permissions, and runs npm test', () => {
  const ciPath = path.join(ROOT, '.github', 'workflows', 'ci.yml');
  assert.strictEqual(fs.existsSync(ciPath), true, '.github/workflows/ci.yml must exist');
  const yml = fs.readFileSync(ciPath, 'utf8');

  assert.match(yml, /^permissions:\s*(?:\n\s+contents:\s*read|\{\s*contents:\s*read\s*\})/m);
  assert.ok(!/:\s*write\b/i.test(yml), '.github/workflows/ci.yml must not grant write permissions');
  assert.match(yml, /\bnpm test\b/);
  assert.match(yml, /\bnpm pack --dry-run\b/);
  for (const osName of ['ubuntu-latest', 'macos-latest', 'windows-latest']) {
    assert.ok(yml.includes(osName), `.github/workflows/ci.yml must include ${osName}`);
  }
});

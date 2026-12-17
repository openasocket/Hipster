'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function makeTmpDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function extractSection(markdown, heading) {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${escaped}\\r?\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm');
  const m = markdown.match(re);
  return m ? `${heading}\n${m[1]}`.trimEnd() : null;
}

function getMicroSparkLine(rel) {
  const md = readText(rel);
  const section = extractSection(md, '## Graph Navigation & SlopTimize (Standalone Lazy-Load)');
  assert.ok(section, `${rel} missing ## Graph Navigation & SlopTimize (Standalone Lazy-Load)`);
  const line = section.split(/\r?\n/).find((l) => l.startsWith('- **Micro-Spark:**'));
  assert.ok(line, `${rel} missing - **Micro-Spark:** bullet`);
  return { md, section, line };
}

function runSessionStartHermetic(extraEnv = {}) {
  const tmpRoot = makeTmpDir('hp-microspark-');
  const tmpRepo = path.join(tmpRoot, 'repo');
  const crewConfigDir = path.join(tmpRoot, '.config', 'crew');
  const stateDir = path.join(tmpRoot, 'state');
  fs.mkdirSync(tmpRepo, { recursive: true });
  fs.mkdirSync(crewConfigDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  try {
    const env = {
      ...process.env,
      HOME: tmpRoot,
      USERPROFILE: tmpRoot,
      XDG_CONFIG_HOME: path.join(tmpRoot, '.config'),
      CREW_CONFIG_DIR: crewConfigDir,
      HIPSTER_STATE_DIR: stateDir,
      ...extraEnv,
    };
    delete env.CREW_SOLO_PERSONA;
    delete env.CREW_ENABLE;
    delete env.HIPSTER_LEVEL;

    return spawnSync(process.execPath, [path.join(ROOT, 'hooks', 'session-start.js')], {
      input: JSON.stringify({ session_id: 'MICROSPARK-STANDBY-1', source: 'startup', cwd: tmpRepo }),
      encoding: 'utf8',
      env,
      timeout: 8000,
      shell: false,
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

test('(a) Micro-Spark gate & zero-bloat skip conditions', () => {
  const skill = getMicroSparkLine('skills/hipster/SKILL.md');
  const agents = getMicroSparkLine('AGENTS.md');

  assert.strictEqual(
    skill.line,
    agents.line,
    'skills/hipster/SKILL.md and AGENTS.md must have identical - **Micro-Spark:** bullet'
  );

  for (const [label, line] of [['skills/hipster/SKILL.md', skill.line], ['AGENTS.md', agents.line]]) {
    for (const token of [
      'Gate:',
      'CREW_MICROSPARK',
      'CREW_MICROSPARK_STANDALONE',
      '!=off/0/false',
      '$CREW_CONFIG_DIR/microspark.json',
      'personas.hipster',
      '0-token skip if off/trivial/no CLI',
    ]) {
      assert.ok(line.includes(token), `${label} Micro-Spark gate missing "${token}"`);
    }
  }

  // Hermetic zero-bloat standby check with Micro-Spark disabled and default standalone standby.
  for (const [modeLabel, extraEnv] of [
    ['CREW_MICROSPARK=off', { CREW_MICROSPARK: 'off', CREW_MICROSPARK_STANDALONE: '0' }],
    ['default standalone standby', {}],
  ]) {
    const res = runSessionStartHermetic(extraEnv);
    assert.strictEqual(res.status, 0, `session-start.js (${modeLabel}) failed: ${res.stderr}`);
    assert.strictEqual(
      res.stdout,
      '',
      `session-start.js (${modeLabel}) must emit 0 stdout bytes in zero-bloat standby`
    );
  }
});

test('(b) Hipster standalone triggers (WHEN to use)', () => {
  for (const rel of ['skills/hipster/SKILL.md', 'AGENTS.md']) {
    const { line } = getMicroSparkLine(rel);
    for (const token of [
      'When(W1/W2):',
      'UX/workflow ideation',
      'onboarding friction',
      'UI interaction design',
      '(inevitable friction/zero-UI?)',
    ]) {
      assert.ok(line.includes(token), `${rel} Micro-Spark WHEN trigger missing "${token}"`);
    }
  }
});

test('(c) SPARK_HYPOTHESIS | wire format & toggle command (HOW to use)', () => {
  for (const rel of ['skills/hipster/SKILL.md', 'AGENTS.md']) {
    const { line } = getMicroSparkLine(rel);
    for (const token of [
      'crew-flashmob microspark persona-contract|toggle --persona hipster',
      'persona-contract',
      'toggle',
      '--persona hipster',
      'How: 1 zero-tool check',
      '1-3',
      'SPARK_HYPOTHESIS | id=SPK-## | breaks=A#|none | target= | hypothesis= | check=',
      'on gaps',
    ]) {
      assert.ok(line.includes(token), `${rel} Micro-Spark HOW/wire contract missing "${token}"`);
    }
  }
});

test('(d) Wave 1 & 2 eligibility without Wave 3 scope', () => {
  for (const rel of ['skills/hipster/SKILL.md', 'AGENTS.md']) {
    const { line } = getMicroSparkLine(rel);
    assert.ok(line.includes('When(W1/W2):'), `${rel} must scope triggers to When(W1/W2):`);
    assert.ok(line.includes('W1/W2'), `${rel} must explicitly name W1/W2`);
    assert.strictEqual(line.includes('W3'), false, `${rel} Micro-Spark must not expand to W3`);
    assert.strictEqual(/\bWave\s*3\b/i.test(line), false, `${rel} Micro-Spark must not reference Wave 3`);
  }
});

test('(e) SKILL.md byte budget, disable-model-invocation: true, and description <= 140 B', () => {
  const skill = getMicroSparkLine('skills/hipster/SKILL.md');
  const agents = getMicroSparkLine('AGENTS.md');

  const fm = skill.md.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(fm, 'skills/hipster/SKILL.md missing YAML frontmatter');
  assert.match(fm[1], /^disable-model-invocation:\s*true$/m, 'disable-model-invocation: true must be set');

  const descMatch = fm[1].match(/^description:\s*(.+)$/m);
  assert.ok(descMatch, 'skills/hipster/SKILL.md missing single-line description');
  const descVal = descMatch[1].trim().replace(/^["']|["']$/g, '');
  const descBytes = Buffer.byteLength(descVal, 'utf8');
  assert.ok(descBytes > 0, 'skills/hipster/SKILL.md description must be non-empty');
  assert.ok(descBytes <= 140, `skills/hipster/SKILL.md description exceeds 140 B (${descBytes} B)`);

  const skillBytes = Buffer.byteLength(skill.md, 'utf8');
  const agentsBytes = Buffer.byteLength(agents.md, 'utf8');
  assert.ok(skillBytes <= 24576, `skills/hipster/SKILL.md exceeds 24576 B (${skillBytes} B)`);
  assert.ok(agentsBytes <= 24576, `AGENTS.md exceeds 24576 B (${agentsBytes} B)`);

  const lineBytes = Buffer.byteLength(skill.line, 'utf8');
  const withNewlineBytes = Buffer.byteLength(`\n${skill.line}`, 'utf8');
  assert.ok(lineBytes <= 480, `Micro-Spark bullet exceeds 480 B (${lineBytes} B)`);
  assert.ok(withNewlineBytes <= 480, `Micro-Spark bullet with newline exceeds 480 B (${withNewlineBytes} B)`);
});

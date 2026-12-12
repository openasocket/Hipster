'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PITCH = 'Five-second human comprehension, zero-configuration DX ergonomics, finished interaction states, and live-glass browser/terminal verification before any feature ships.';

function p(rel) {
  return path.join(ROOT, rel);
}

function readText(rel) {
  return fs.readFileSync(p(rel), 'utf8');
}

function readJson(rel) {
  return JSON.parse(readText(rel));
}

test('hook file split and 8-harness adapter manifests', () => {
  assert.strictEqual(fs.existsSync(p('hooks/hooks.json')), false);
  assert.strictEqual(fs.existsSync(p('hooks/claude-hooks.json')), true);

  const pkg = readJson('package.json');
  const claudePlugin = readJson('.claude-plugin/plugin.json');
  const codexPlugin = readJson('.codex-plugin/plugin.json');
  const rootPlugin = readJson('plugin.json');
  assert.ok(Array.isArray(claudePlugin.hooks) && claudePlugin.hooks.some((h) => h.includes('hooks/claude-hooks.json')));
  assert.strictEqual('hooks' in codexPlugin, false, '.codex-plugin/plugin.json must not declare dead hooks');
  assert.strictEqual(fs.existsSync(p('skills/plugin.json')), false, 'stray skills/plugin.json must be absent');
  assert.strictEqual(rootPlugin.version, pkg.version);
  assert.strictEqual(rootPlugin.skills, './skills');
  assert.strictEqual(rootPlugin.agents, './agents');

  for (const manifest of ['plugin.json', '.github/plugin/plugin.json']) {
    assert.strictEqual('hooks' in readJson(manifest), false, `${manifest} must not have a hooks key`);
  }

  const grokMarketplace = readJson('.grok-plugin/marketplace.json');
  assert.strictEqual(grokMarketplace.plugins[0].source, './');

  const geminiExt = readJson('gemini-extension.json');
  assert.strictEqual(geminiExt.contextFileName, 'AGENTS.md');

  const mcpJson = readJson('.mcp.json');
  assert.ok(mcpJson.mcpServers && mcpJson.mcpServers['chrome-devtools'], '.mcp.json must declare chrome-devtools MCP server');

  // Version lockstep across all 9 versioned manifests, README badge, and SPEC.md
  for (const rel of [
    'plugin.json',
    'gemini-extension.json',
    'crew-persona.json',
    '.claude-plugin/plugin.json',
    '.codex-plugin/plugin.json',
    '.cursor-plugin/plugin.json',
    '.github/plugin/plugin.json',
  ]) {
    assert.strictEqual(readJson(rel).version, pkg.version, `${rel} version must match package.json (${pkg.version})`);
  }
  const cursorMarketplace = readJson('.cursor-plugin/marketplace.json');
  assert.strictEqual(
    cursorMarketplace.metadata && cursorMarketplace.metadata.version,
    pkg.version,
    `.cursor-plugin/marketplace.json metadata.version must match package.json (${pkg.version})`
  );
  const readme = readText('README.md');
  assert.ok(
    readme.includes(`version-v${pkg.version}%20%C2%B7%20AGPL--3.0`),
    `README.md version badge URL must match v${pkg.version}`
  );
  assert.ok(
    readme.includes(`alt="v${pkg.version} AGPL-3.0"`),
    `README.md version badge alt text must match v${pkg.version}`
  );
  assert.ok(
    readText('SPEC.md').includes(`"version": "${pkg.version}"`),
    `SPEC.md must match package.json version (${pkg.version})`
  );
});

test('repository layout matches SPEC.md target structure', () => {
  for (const required of [
    'AGENTS.md',
    'README.md',
    'SPEC.md',
    'CREW_PROTOCOL.md',
    'crew-persona.json',
    '.crew/sparks.example.yaml',
    'package.json',
    'plugin.json',
    'gemini-extension.json',
    '.mcp.json',
    '.claude-plugin/plugin.json',
    '.claude-plugin/marketplace.json',
    '.codex-plugin/plugin.json',
    '.github/copilot-instructions.md',
    '.github/plugin/plugin.json',
    '.grok-plugin/marketplace.json',
    '.opencode/plugins/hipster.mjs',
    'pi-extension/index.js',
    'pi-extension/package.json',
    'agents/hipster.md',
    'agents/hipster-verifier.md',
    'skills/hipster/SKILL.md',
    'skills/hipster/agents/openai.yaml',
    'skills/hipster-ux/SKILL.md',
    'skills/hipster-ux/agents/openai.yaml',
    'skills/hipster-dx/SKILL.md',
    'skills/hipster-dx/agents/openai.yaml',
    'skills/hipster-diagram/SKILL.md',
    'skills/hipster-diagram/agents/openai.yaml',
    'skills/hipster-verify/SKILL.md',
    'skills/hipster-verify/agents/openai.yaml',
    'skills/hipster-gain/SKILL.md',
    'skills/hipster-gain/agents/openai.yaml',
    'skills/hipster-memory/SKILL.md',
    'skills/hipster-memory/agents/openai.yaml',
    'hooks/claude-hooks.json',
    'hooks/ensemble.js',
    'hooks/lib.js',
    'hooks/memory.js',
    'hooks/brand.js',
    'hooks/diagram.js',
    'hooks/glass.js',
    'hooks/guard.js',
    'hooks/prompt.js',
    'hooks/session-start.js',
    'hooks/subagent-start.js',
    'scripts/install-all.js',
    'scripts/build-assets.py',
    'favicon.ico',
    'assets/hero.png',
    'assets/hero-samuel.png',
    'assets/hero-samantha.png',
    'assets/hero-dual.png',
    'assets/logo.png',
    'assets/logo-samuel.png',
    'assets/logo-samantha.png',
    'assets/logo-dark.png',
    'assets/logo-samuel-dark.png',
    'assets/logo-samantha-dark.png',
    'assets/badge.png',
    'assets/badge.svg',
    'assets/badge-samuel.svg',
    'assets/badge-samantha.svg',
    'assets/seal.png',
    'assets/seal.svg',
    'assets/seal-light.png',
    'assets/seal-light.svg',
    'assets/seal-dark.png',
    'assets/seal-dark.svg',
    'assets/seal-samuel.png',
    'assets/seal-samuel.svg',
    'assets/seal-samuel-light.png',
    'assets/seal-samuel-light.svg',
    'assets/seal-samuel-dark.png',
    'assets/seal-samuel-dark.svg',
    'assets/seal-samantha.png',
    'assets/seal-samantha.svg',
    'assets/seal-samantha-light.png',
    'assets/seal-samantha-light.svg',
    'assets/seal-samantha-dark.png',
    'assets/seal-samantha-dark.svg',
    'assets/favicon.ico',
    'assets/icons/icon-1024.png',
    'assets/icons/icon-samuel-1024.png',
    'assets/icons/icon-samantha-1024.png',
    'assets/icons/favicon-samuel.ico',
    'assets/icons/favicon-samantha.ico',
    'assets/icons/hipster.icns',
  ]) {
    assert.strictEqual(fs.existsSync(p(required)), true, `${required} must exist`);
  }
});

test('core ruleset parity, line limits, required gates, and forbidden terms', () => {
  const skillRaw = readText('skills/hipster/SKILL.md');
  const skillBody = skillRaw.replace(/^---[\s\S]*?---\s*/, '');
  const agents = readText('AGENTS.md');

  assert.ok(skillBody.trimEnd().split('\n').length <= 110, 'skill body after frontmatter must be <= 110 lines');
  assert.ok(agents.trimEnd().split('\n').length <= 110, 'AGENTS.md must be <= 110 lines');
  assert.strictEqual(skillBody.trim(), agents.trim(), 'skills/hipster/SKILL.md body and AGENTS.md must be identical');

  const requiredPhrases = [
    'Slick Sammy',
    'The 5-Second Test:',
    'Where Is the Friction or Blind Spot?',
    'Are All 5 States Finished?',
    'Did It Actually Render & Run on the Glass?',
    'Delete the step before styling the step:',
    'Reuse the house design system and tokens:',
    'Never truncate without an escape hatch:',
    'Replace system jargon with human outcomes:',
    'Verify on the real surface:',
    '- **Obvious:**',
    '- **Polished:**',
    '- **Live-Verified:**',
    '.hipster.json',
    '.rainmaker-inbox.jsonl',
    '[HIPSTER-VERIFIED',
    'No Preset Themes',
    'Anti-Rut',
    'Remove AI Slop',
    'Local Brand Systems',
    'CREW_PORT_BASE',
    'INV-LLM-07',
    'verbatim',
    'hipster-verifier',
    'Grounded Candor (Anti-Sycophancy)',
    'No filler praise:',
    'Evidence-only praise:',
    'compliment sandwiches',
    'social pressure',
  ];

  for (const phrase of requiredPhrases) {
    assert.ok(skillRaw.includes(phrase), `skills/hipster/SKILL.md missing: ${phrase}`);
    assert.ok(agents.includes(phrase), `AGENTS.md missing: ${phrase}`);
  }

  const verifySkill = readText('skills/hipster-verify/SKILL.md');
  const verifierAgent = readText('agents/hipster-verifier.md');
  for (const docPair of [
    ['skills/hipster-verify/SKILL.md', verifySkill],
    ['agents/hipster-verifier.md', verifierAgent],
  ]) {
    const [docName, content] = docPair;
    for (const reqPhrase of ['CREW_PORT_BASE', 'INV-LLM-07', '[CREW-PUSHBACK', 'different model family', 'Exit code']) {
      assert.ok(content.includes(reqPhrase), `${docName} missing operational upgrade phrase: ${reqPhrase}`);
    }
  }

  const forbidden = [
    'CLAUDE_PLUGIN_ROOT',
    'hookSpecificOutput',
  ];

  const bannedPresetThemes = [
    'Gallery Daylight',
    'Studio Espresso',
    'Bauhaus AAA',
    'Nordic Matcha',
  ];

  for (const file of [
    'skills/hipster/SKILL.md',
    'AGENTS.md',
    'skills/hipster-ux/SKILL.md',
    'skills/hipster-dx/SKILL.md',
    'skills/hipster-diagram/SKILL.md',
    'skills/hipster-verify/SKILL.md',
    'agents/hipster.md',
    'agents/hipster-verifier.md',
    'README.md',
  ]) {
    const content = readText(file);
    for (const term of forbidden) {
      assert.ok(!content.includes(term), `${file} must not contain "${term}"`);
    }
    for (const preset of bannedPresetThemes) {
      assert.ok(!content.includes(preset), `${file} must not prescribe canned preset theme "${preset}"`);
    }
  }
});

test('shared description pitch across manifests, README, and zero local paths', () => {
  assert.strictEqual(readJson('package.json').description, PITCH);
  assert.strictEqual(readJson('.claude-plugin/plugin.json').description, PITCH);
  const claudeMarketplace = readJson('.claude-plugin/marketplace.json');
  assert.strictEqual(claudeMarketplace.description, PITCH);
  assert.strictEqual(claudeMarketplace.plugins[0].description, PITCH);
  assert.strictEqual(readJson('.codex-plugin/plugin.json').description, PITCH);
  assert.strictEqual(readJson('.github/plugin/plugin.json').description, PITCH);
  assert.strictEqual(readJson('plugin.json').description, PITCH);
  assert.strictEqual(readJson('gemini-extension.json').description, PITCH);
  assert.strictEqual(readJson('.grok-plugin/marketplace.json').plugins[0].description, PITCH);

  const readme = readText('README.md');
  for (const s of [
    PITCH,
    'claude plugin marketplace add openasocket/Hipster',
    'claude plugin install hipster@hipster',
    'codex plugin marketplace add openasocket/Hipster',
    'codex plugin add hipster@hipster',
    'copilot plugin marketplace add openasocket/Hipster',
    'copilot plugin install hipster@hipster',
    'grok plugin install openasocket/Hipster --trust',
    'agy plugin install https://github.com/openasocket/Hipster',
    'gemini extensions install https://github.com/openasocket/Hipster',
    'node scripts/install-all.js',
  ]) {
    assert.ok(readme.includes(s), `README.md missing: ${s}`);
  }

  const localUserPathRe = new RegExp('/' + '(?:Users|home)/[A-Za-z0-9_-]+');
  for (const doc of ['README.md', 'AGENTS.md', 'SPEC.md', 'CREW_PROTOCOL.md', '.github/copilot-instructions.md']) {
    const text = readText(doc);
    assert.ok(!localUserPathRe.test(text), `${doc} must not contain local user home directory paths`);
    assert.ok(!text.includes('dev-' + 'shit'), `${doc} must not contain local workspace paths`);
  }

  const lib = readText('hooks/lib.js');
  assert.ok(lib.includes('Switch with /hipster, /sammy, $hipster, or @hipster, then lite, full, paranoid, or off.'));
});

test('fleet-wide commit trailer, structured commit body, and explicit release notes policy across instruction files', () => {
  const requiredTokens = [
    'Crew: Hipster',
    'plan.gitTrailer',
    'CREW_GIT_TRAILERS=0',
    '"gitTrailers": false',
    "## What's Changed",
    '**Full Changelog**',
    '--generate-notes',
  ];
  for (const rel of [
    'AGENTS.md',
    'skills/hipster/SKILL.md',
    'agents/hipster.md',
    'rules/hipster.mdc',
    '.github/copilot-instructions.md',
    'CREW_PROTOCOL.md',
  ]) {
    const content = readText(rel);
    for (const token of requiredTokens) {
      assert.ok(content.includes(token), `${rel} missing commit/release policy token: ${token}`);
    }
  }

  const skillsDir = p('skills');
  for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const skillPath = path.join(skillsDir, ent.name, 'SKILL.md');
    if (!fs.existsSync(skillPath)) continue;
    const raw = fs.readFileSync(skillPath, 'utf8');
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    assert.ok(fm, `${ent.name}/SKILL.md missing frontmatter`);
    assert.match(fm[1], /^disable-model-invocation:\s*true$/m, `${ent.name}/SKILL.md must keep disable-model-invocation: true`);
    const descMatch = fm[1].match(/^description:\s*(.+)$/m);
    assert.ok(descMatch, `${ent.name}/SKILL.md missing description`);
    const descVal = descMatch[1].trim().replace(/^["']|["']$/g, '');
    assert.ok(
      Buffer.byteLength(descVal, 'utf8') <= 140,
      `${ent.name}/SKILL.md description exceeds 140 UTF-8 bytes (${Buffer.byteLength(descVal, 'utf8')}B)`
    );
  }
});

test('agent turn caps align with CrewFlashMob v0.8.8 floors and contain no soft tool-call caps', () => {
  const CREW_FLASHMOB_HARD_MAX = 500;
  const CREW_FLASHMOB_VERIFIER_FLOOR = 350;

  const agentsDir = p('agents');
  const agentFiles = fs.readdirSync(agentsDir)
    .filter((name) => name.endsWith('.md'))
    .sort();
  assert.ok(agentFiles.includes('hipster.md'), 'agents/hipster.md must exist');
  assert.ok(agentFiles.includes('hipster-verifier.md'), 'agents/hipster-verifier.md must exist');

  for (const name of agentFiles) {
    const rel = `agents/${name}`;
    const raw = readText(rel);
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    assert.ok(fm, `${rel} missing YAML frontmatter`);

    const turnMatches = fm[1].match(/^(?:maxTurns|max_turns):.*$/gm) || [];
    assert.strictEqual(turnMatches.length, 1, `${rel} must declare maxTurns/max_turns exactly once`);

    const valMatch = turnMatches[0].match(/^(?:maxTurns|max_turns):\s*(\d+)\s*$/);
    assert.ok(valMatch, `${rel} maxTurns must be a positive integer (got: ${turnMatches[0]})`);
    const maxTurns = Number(valMatch[1]);

    const isReadOnlyVerifier =
      /^permissionMode:\s*plan\s*$/m.test(fm[1]) ||
      /^disallowedTools:.*\b(?:Write|Edit)\b/m.test(fm[1]) ||
      /-(?:auditor|verifier|reviewer)\.md$/.test(name);

    const floor = isReadOnlyVerifier ? CREW_FLASHMOB_VERIFIER_FLOOR : CREW_FLASHMOB_HARD_MAX;
    assert.ok(
      maxTurns >= floor,
      `${rel} maxTurns=${maxTurns} is below CrewFlashMob v0.8.8 floor (${floor})`
    );
  }

  const softCapRe = /\b(?:at most|max(?:imum)?|no more than|limit(?:ed)? to|<=)\s+\d+\s+(?:tool\s+calls?|turns?)\b/i;
  for (const name of agentFiles) {
    const rel = `agents/${name}`;
    assert.strictEqual(softCapRe.test(readText(rel)), false, `${rel} must not contain soft tool-call or turn caps`);
  }
  const skillsDir = p('skills');
  for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const rel = `skills/${ent.name}/SKILL.md`;
    if (!fs.existsSync(p(rel))) continue;
    assert.strictEqual(softCapRe.test(readText(rel)), false, `${rel} must not contain soft tool-call or turn caps`);
  }
});

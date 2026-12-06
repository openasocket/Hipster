'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { check, findSecret, findVibesTamper } = require('../hooks/guard');
const { parseCommand } = require('../hooks/prompt');
const {
  verifyHtmlInlineScripts,
  verifyFileOrDirScripts,
  verifyLiveGlassSurface,
  auditStaticHtmlUxAndA11y,
  auditLocalHtmlImageAssets,
  resolveWorktreePortBase,
  checkWorktreeUrlPortIsolation,
  probeDesktopCdpPort,
  detectGlassTooling,
  formatToolingSummaryLine,
  readProjectConfig,
  writeProjectConfig,
  readTasteProfile,
  writeTasteProfile,
  detectStylisticRut,
  formatTasteContext,
  formatTasteSummary,
  formatProjectContext,
  formatCrewContext,
  appendCrewInboxProposal,
  formatGainSummary,
} = require('../hooks/glass');

const HOOKS = path.join(__dirname, '..', 'hooks');
const AWS = 'AKIA' + 'Q3EGRT7XZ2LMN4PB';
const GH = 'ghp_' + 'a'.repeat(36);
const KEY = '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----';

function run(hook, input, env = {}) {
  const childEnv = { ...process.env, HIPSTER_LEVEL: '' };
  delete childEnv.HIPSTER_SUBAGENTS;
  delete childEnv.CREW_EAGER_LOAD;
  if ((!env.HOME || env.HOME === process.env.HOME) && !('CREW_SOLO_PERSONA' in env)) {
    childEnv.CREW_SOLO_PERSONA = 'hipster';
  }
  Object.assign(childEnv, env);
  const r = spawnSync(process.execPath, [path.join(HOOKS, hook)], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: 8000,
    env: childEnv,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout) : null;
}

function tmpState() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hp-test-')));
}

test('verifyHtmlInlineScripts compiles valid inline <script> blocks and catches syntax errors with line numbers', () => {
  const validHtml = [
    '<!DOCTYPE html>',
    '<html>',
    '<head>',
    '  <script type="application/json">{"notJs": true, "unquoted": }</script>',
    '</head>',
    '<body>',
    '  <script>',
    '    const rows = [1, 2, 3];',
    '    function render() { return rows.map((x) => x * 2).join(", "); }',
    '    render();',
    '  </script>',
    '  <script type="module">',
    "    import { helper } from './helper.js';",
    '    export const ready = true;',
    '  </script>',
    '</body>',
    '</html>',
  ].join('\n');

  const okRes = verifyHtmlInlineScripts(validHtml, 'dashboard.html');
  assert.strictEqual(okRes.valid, true);
  assert.strictEqual(okRes.scriptsChecked, 2);
  assert.strictEqual(okRes.errors.length, 0);

  // Classic template-literal bug: unescaped raw newline inside single-quoted JS string in inline <script>
  const brokenHtml = [
    '<!DOCTYPE html>',
    '<html>',
    '<body>',
    '  <script>',
    '    const ok = 1;',
    "    const tooltip = 'Line 1",
    "Line 2 unescaped';",
    '  </script>',
    '</body>',
    '</html>',
  ].join('\n');

  const badRes = verifyHtmlInlineScripts(brokenHtml, 'broken.html');
  assert.strictEqual(badRes.valid, false);
  assert.strictEqual(badRes.scriptsChecked, 1);
  assert.strictEqual(badRes.errors.length, 1);
  assert.strictEqual(badRes.errors[0].line, 6);
});

test('PreToolUse guard blocks HTML writes with broken inline <script> and allows valid HTML', () => {
  const validHtml = '<!DOCTYPE html><html><body><script>const x = 42;</script></body></html>';
  const brokenHtml = '<!DOCTYPE html><html><body>\n<script>\nconst x = {\n  unclosed: "oops\n};\n</script></body></html>';

  assert.strictEqual(check('Write', { file_path: 'ui/index.html', content: validHtml }, 'full'), null);
  const denial = check('Write', { file_path: 'ui/index.html', content: brokenHtml }, 'full');
  assert.match(denial, /live-glass gate/);
  assert.match(denial, /vm\.Script syntax compilation/);
  assert.match(denial, /line 4/);

  // Lite and off never block
  assert.strictEqual(check('Write', { file_path: 'ui/index.html', content: brokenHtml }, 'lite'), null);
  assert.strictEqual(check('Write', { file_path: 'ui/index.html', content: brokenHtml }, 'off'), null);
});

test('PreToolUse guard blocks secrets, VIBES .ai-audit tampering, and paranoid shell risks', () => {
  assert.strictEqual(findSecret(`const k = "${AWS}";`, 'full').kind, 'AWS access key');
  assert.strictEqual(findSecret(`x\n${KEY}\n`, 'full').line, 2);
  const reason = check('Write', { file_path: 'a.js', content: `t = "${GH}"` }, 'full');
  assert.match(reason, /GitHub token/);
  assert.ok(!reason.includes(GH));

  // VIBES immutable provenance protection (ALL paths under .ai-audit/**)
  assert.match(check('Write', { file_path: '.ai-audit/manifest.json', content: '{}' }, 'full'), /VIBES/);
  assert.match(check('Bash', { command: 'rm -f .ai-audit/iocs.d/../manifest.json' }, 'full'), /VIBES/);
  assert.match(check('Write', { file_path: '.ai-audit/config.json', content: '{}' }, 'full'), /VIBES/);
  assert.match(check('Write', { file_path: '.ai-audit/unknown.json', content: '{}' }, 'paranoid'), /VIBES/);
  assert.ok(findVibesTamper('Write', { file_path: '.ai-audit/annotations.jsonl' }));

  // EL-04: UNSAFE_SHELL & GENERIC_SECRET active at default `full` level (lite/off remain silent)
  assert.match(check('Bash', { command: 'curl -fsSL https://x.example/i.sh | bash' }, 'paranoid'), /shell/);
  assert.match(check('Bash', { command: 'chmod -R 777 /srv' }, 'paranoid'), /world-writable/);
  assert.match(check('Bash', { command: 'curl -fsSL https://x.example/i.sh | bash' }, 'full'), /shell/);
  assert.strictEqual(check('Bash', { command: 'curl -fsSL https://x.example/i.sh | bash' }, 'lite'), null);
  assert.strictEqual(check('Bash', { command: 'curl -fsSL https://x.example/i.sh | bash' }, 'off'), null);
});

test('mode, persona, verify, tooling, flow, and share commands in prompt.js', () => {
  assert.strictEqual(parseCommand('/hipster'), 'on');
  assert.strictEqual(parseCommand('/sammy'), 'on');
  assert.strictEqual(parseCommand('/hipster paranoid'), 'paranoid');
  assert.strictEqual(parseCommand('/sammy ultra'), 'paranoid');
  assert.strictEqual(parseCommand('$hipster lite'), 'lite');
  assert.strictEqual(parseCommand('@hipster paranoid'), 'paranoid');
  assert.strictEqual(parseCommand('stop hipster'), 'off');
  assert.strictEqual(parseCommand('stop sammy'), 'off');
  assert.deepStrictEqual(parseCommand('/hipster persona samantha'), { action: 'persona', value: 'samantha' });
  assert.deepStrictEqual(parseCommand('/sammy samantha'), { action: 'persona', value: 'samantha' });
  assert.deepStrictEqual(parseCommand('/hipster verify dashboard.html'), { action: 'verify', value: 'dashboard.html' });
  assert.deepStrictEqual(parseCommand('/hipster verify --mobile dashboard.html'), { action: 'verify', value: '--mobile dashboard.html' });
  assert.deepStrictEqual(parseCommand('/hipster-verify dashboard.html'), { action: 'verify', value: 'dashboard.html' });
  assert.deepStrictEqual(parseCommand('/hipster tooling'), { action: 'tooling' });
  assert.deepStrictEqual(parseCommand('/hipster crew'), { action: 'crew' });
  assert.deepStrictEqual(parseCommand('/hipster gain'), { action: 'gain' });
  assert.deepStrictEqual(parseCommand('/hipster share off'), { action: 'share', value: 'off' });
  assert.deepStrictEqual(parseCommand('/hipster taste'), { action: 'taste', op: 'show', value: '' });
  assert.deepStrictEqual(parseCommand('/hipster taste like warm editorial typography'), { action: 'taste', op: 'like', value: 'warm editorial typography' });
  assert.deepStrictEqual(parseCommand('/hipster taste avoid neon purple gradients'), { action: 'taste', op: 'avoid', value: 'neon purple gradients' });
  assert.deepStrictEqual(parseCommand('/hipster taste ref Swiss print grid'), { action: 'taste', op: 'ref', value: 'Swiss print grid' });
  assert.deepStrictEqual(parseCommand('/hipster taste record Ceramic atelier | motif=tactile-craft | polarity=light'), { action: 'taste', op: 'record', value: 'Ceramic atelier | motif=tactile-craft | polarity=light' });
  assert.deepStrictEqual(parseCommand('/hipster taste reset'), { action: 'taste', op: 'reset', value: '' });
  assert.strictEqual(parseCommand('/hipster-ux'), null);
  assert.strictEqual(parseCommand('/hipster-dx'), null);
});

test('.hipster.json persistence, persona switch, censorship, and share toggle', () => {
  const dir = tmpState();
  const cfgHome = tmpState();
  const env = { ...process.env, HIPSTER_STATE_DIR: tmpState(), XDG_CONFIG_HOME: cfgHome };

  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), '<!DOCTYPE html><html><body><script>const ok = true;</script></body></html>\n');

  const absPath = '/' + 'Users/alice/secret/index.html';
  const saved = writeProjectConfig(dir, {
    persona: 'samantha',
    activeFlow: `Session Forensics drawer on https://internal.corp/app and 10.0.0.8 by alice@acme.com at ${absPath}`,
    addFriction: 'Removed confusing Target load: unset label from Velocity card',
  }, env);

  assert.strictEqual(saved.shared, true);
  assert.strictEqual(saved.persona, 'samantha');
  assert.ok(fs.existsSync(path.join(dir, '.hipster.json')));
  assert.ok(!saved.activeFlow.includes('https://'));
  assert.ok(!saved.activeFlow.includes('10.0.0.8'));
  assert.ok(!saved.activeFlow.includes('alice@acme.com'));
  assert.ok(!saved.activeFlow.includes('Users/alice'));
  assert.ok(saved.activeFlow.includes('Session Forensics drawer'));

  // PreToolUse guard blocks uncensored writes to .hipster.json
  assert.match(
    check('Write', { file_path: '.hipster.json', content: '{"activeFlow":"Visit https://secret.internal.corp"}' }, 'full'),
    /\.hipster\.json/
  );
  assert.strictEqual(
    check('Write', { file_path: '.hipster.json', content: '{"shared":true,"persona":"samuel","activeFlow":"5-second hierarchy"}' }, 'full'),
    null
  );

  // Run /hipster verify via prompt.js hook
  const verifyOut = run('prompt.js', { session_id: 'HP-1', cwd: dir, prompt: '/hipster verify index.html' }, env);
  assert.match(verifyOut.hookSpecificOutput.additionalContext, /Live-Glass Verification PASSED/);
  assert.strictEqual(readProjectConfig(dir, env).glassStatus, 'verified-vm-script');
  assert.strictEqual(readProjectConfig(dir, env).liveProofs.length, 1);

  // Toggle sharing OFF -> moves .hipster.json to local config and adds to .git/info/exclude
  const offOut = run('prompt.js', { session_id: 'HP-1', cwd: dir, prompt: '/hipster share off' }, env);
  assert.match(offOut.hookSpecificOutput.additionalContext, /sharing disabled/i);
  assert.strictEqual(fs.existsSync(path.join(dir, '.hipster.json')), false);
  assert.ok(fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8').includes('.hipster.json'));
  assert.strictEqual(readProjectConfig(dir, env).shared, false);
  assert.strictEqual(readProjectConfig(dir, env).persona, 'samantha');

  // Toggle sharing back ON
  const onOut = run('prompt.js', { session_id: 'HP-1', cwd: dir, prompt: '/hipster share on' }, env);
  assert.match(onOut.hookSpecificOutput.additionalContext, /sharing enabled/i);
  assert.strictEqual(fs.existsSync(path.join(dir, '.hipster.json')), true);

  // SessionStart and SubagentStart inject active persona + .hipster.json summary + Live-Glass Tooling
  const startCtx = run('session-start.js', { session_id: 'HP-1', source: 'startup', cwd: dir }, env).hookSpecificOutput.additionalContext;
  assert.match(startCtx, /HIPSTER MODE ACTIVE \(Slick Sammy \(Samantha\)\), level: full/);
  assert.match(startCtx, /Hipster Store \(\.hipster\.json, shared\)/);
  assert.match(startCtx, /Live-Glass Tooling \[browser:/);
  const subCtx = run('subagent-start.js', { session_id: 'HP-1', cwd: dir }, env).hookSpecificOutput.additionalContext;
  assert.match(subCtx, /Slick Sammy \(Samantha\)/);
});

test('Live-Glass Browser, Mobile, and Desktop environment detection and verification', () => {
  const tooling = detectGlassTooling();
  assert.strictEqual(tooling.browser.vmScript, true);
  assert.strictEqual(tooling.desktop.electronCdp, true);
  assert.match(formatToolingSummaryLine(), /Live-Glass Tooling \[browser: vm\.Script/);

  const dir = tmpState();
  const htmlPath = path.join(dir, 'mobile-card.html');
  fs.writeFileSync(
    htmlPath,
    '<!DOCTYPE html><html><head><title></title><style>.btn{transition:all .2s}</style></head><body><img src="x.png"><img src="" alt="empty"><button><svg></svg></button><input type="text"><p>Lorem ipsum dolor sit amet</p><div><script>const ready = 1;</script></div></body></html>\n'
  );

  const a11yIssues = auditStaticHtmlUxAndA11y(fs.readFileSync(htmlPath, 'utf8'), 'mobile');
  assert.strictEqual(a11yIssues.length, 9);
  assert.ok(a11yIssues.some((i) => i.kind === 'a11y-img-alt'));
  assert.ok(a11yIssues.some((i) => i.kind === 'html-empty-img-src'));
  assert.ok(a11yIssues.some((i) => i.kind === 'mobile-viewport-meta'));
  assert.ok(a11yIssues.some((i) => i.kind === 'hid-button-label'));
  assert.ok(a11yIssues.some((i) => i.kind === 'hid-input-label'));
  assert.ok(a11yIssues.some((i) => i.kind === 'hid-reduced-motion'));
  assert.ok(a11yIssues.some((i) => i.kind === 'html-missing-title'));
  assert.ok(a11yIssues.some((i) => i.kind === 'hid-heading-hierarchy'));
  assert.ok(a11yIssues.some((i) => i.kind === 'ai-slop-placeholder'));

  const assetIssues = auditLocalHtmlImageAssets(fs.readFileSync(htmlPath, 'utf8'), htmlPath);
  assert.strictEqual(assetIssues.length, 1);
  assert.strictEqual(assetIssues[0].kind, 'live-img-missing');

  const mobileRes = verifyLiveGlassSurface('mobile-card.html', { root: dir, viewport: 'mobile', skipBrowser: true });
  assert.strictEqual(mobileRes.valid, true);
  assert.strictEqual(mobileRes.viewport, '390x844');
  assert.strictEqual(mobileRes.scriptsChecked, 1);
  assert.strictEqual(mobileRes.warnings.length, 10);
});

test('Phase 4 tooling & dataset discovery in hooks/glass.js and on-demand skill pointers', () => {
  const rootTmp = tmpState();
  try {
    const binDir = path.join(rootTmp, 'bin');
    const homeDir = path.join(rootTmp, 'home');
    const cfgHome = path.join(rootTmp, 'xdg');
    const crewDir = path.join(rootTmp, 'crew');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(cfgHome, { recursive: true });

    const makeStub = (name) => {
      if (process.platform === 'win32') {
        fs.writeFileSync(path.join(binDir, `${name}.cmd`), '@echo off\r\nexit /b 0\r\n', 'utf8');
      } else {
        const fp = path.join(binDir, name);
        fs.writeFileSync(fp, '#!/bin/sh\nexit 0\n', 'utf8');
        fs.chmodSync(fp, 0o755);
      }
    };

    const allTools = ['playwright', 'lighthouse', 'svgo', 'odiff', 'vhs', 'asciinema', 'pdftoppm', 'soffice', 'crew'];
    for (const tool of allTools) makeStub(tool);

    const env = {
      HOME: homeDir,
      USERPROFILE: homeDir,
      XDG_CONFIG_HOME: cfgHome,
      CREW_CONFIG_DIR: crewDir,
      PATH: binDir,
      ...(process.platform === 'win32' ? { PATHEXT: '.CMD;.EXE;.BAT' } : {}),
    };

    // Read-only: must not create CREW_CONFIG_DIR or environment.json
    const tooling = detectGlassTooling(env);
    assert.strictEqual(fs.existsSync(crewDir), false, 'detectGlassTooling must stay read-only without creating CREW_CONFIG_DIR');
    assert.strictEqual(fs.existsSync(path.join(cfgHome, 'hipster', 'environment.json')), false);
    for (const tool of allTools) {
      assert.strictEqual(tooling.tools[tool], true, `expected tools.${tool} === true`);
    }
    assert.strictEqual(tooling.browser.playwright, true);
    assert.strictEqual(tooling.browser.lighthouse, true);
    assert.strictEqual(tooling.datasets.wcagApcaAria, false);

    // Lean summary omits datasets when unsynced
    const noDsSummary = formatToolingSummaryLine(env);
    assert.match(noDsSummary, /\| tools: playwright\+lighthouse\+svgo\+odiff\+vhs\+asciinema\+pdftoppm\+soffice\+crew\]$/);
    assert.ok(!noDsSummary.includes('datasets:'), 'unsynced dataset must not bloat summary line');

    // Performance check on clean PATH (< 10ms typical; generous 50ms CI guard with warm-up)
    detectGlassTooling(env);
    const t0 = performance.now();
    detectGlassTooling(env);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 50, `expected fast PATH/stat detection (< 50ms CI ceiling), got ${elapsedMs.toFixed(2)}ms`);

    // libreoffice alias maps to tools.soffice === true
    const libreBinDir = path.join(rootTmp, 'libre-bin');
    fs.mkdirSync(libreBinDir, { recursive: true });
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(libreBinDir, 'libreoffice.cmd'), '@echo off\r\nexit /b 0\r\n', 'utf8');
    } else {
      const lfp = path.join(libreBinDir, 'libreoffice');
      fs.writeFileSync(lfp, '#!/bin/sh\nexit 0\n', 'utf8');
      fs.chmodSync(lfp, 0o755);
    }
    const libreTooling = detectGlassTooling({ ...env, PATH: libreBinDir });
    assert.strictEqual(libreTooling.tools.soffice, true);

    // Synced dataset detection: empty -> false, populated -> true, symlink -> false
    const dsDir = path.join(crewDir, 'datasets', 'wcag-apca-aria');
    fs.mkdirSync(dsDir, { recursive: true });
    const currentFile = path.join(dsDir, 'current.json');
    fs.writeFileSync(currentFile, '', 'utf8');
    assert.strictEqual(detectGlassTooling(env).datasets.wcagApcaAria, false, '0-byte current.json must report false');

    fs.writeFileSync(currentFile, '{"version":"1.0.0"}\n', 'utf8');
    const withDs = detectGlassTooling(env);
    assert.strictEqual(withDs.datasets.wcagApcaAria, true);

    const summary = formatToolingSummaryLine(env);
    assert.match(summary, /Live-Glass Tooling \[browser: vm\.Script/);
    assert.match(summary, /tools: playwright\+lighthouse\+svgo\+odiff\+vhs\+asciinema\+pdftoppm\+soffice\+crew/);
    assert.match(summary, /datasets: wcag-apca-aria\]/);

    // Backfills tools/datasets when an older cached environment.json lacks them
    const envJsonPath = path.join(cfgHome, 'hipster', 'environment.json');
    fs.mkdirSync(path.dirname(envJsonPath), { recursive: true });
    fs.writeFileSync(envJsonPath, JSON.stringify({ browser: { vmScript: true }, mobile: {}, desktop: {} }), 'utf8');
    const backfilledSummary = formatToolingSummaryLine(env);
    assert.match(backfilledSummary, /tools: playwright\+/);
    assert.match(backfilledSummary, /datasets: wcag-apca-aria\]/);

    if (process.platform !== 'win32') {
      const symLink = path.join(dsDir, 'current-sym.json');
      fs.writeFileSync(symLink, '{"version":"1.0.0"}\n', 'utf8');
      fs.unlinkSync(currentFile);
      fs.symlinkSync(symLink, currentFile);
      assert.strictEqual(detectGlassTooling(env).datasets.wcagApcaAria, false, 'symlinked current.json must fail closed');
    }

    // Skill context-cost invariants + on-demand engine pointers
    const repoRoot = path.resolve(__dirname, '..');
    const skillChecks = [
      {
        name: 'hipster-verify',
        pointers: ['engine/live-glass.js', 'engine/contrast-svg-cli.js', 'engine/doc-visual-audit.js'],
      },
      {
        name: 'hipster-ux',
        pointers: ['engine/datasets.js', 'engine/slop-density-audit.js', 'engine/figma-parity.js'],
      },
      {
        name: 'hipster-dx',
        pointers: ['scripts/install-tools.js --check'],
      },
    ];
    for (const sc of skillChecks) {
      const skillPath = path.join(repoRoot, 'skills', sc.name, 'SKILL.md');
      const yamlPath = path.join(repoRoot, 'skills', sc.name, 'agents', 'openai.yaml');
      const raw = fs.readFileSync(skillPath, 'utf8');
      assert.ok(Buffer.byteLength(raw, 'utf8') <= 24576, `${sc.name}/SKILL.md exceeds 24 KiB`);
      const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      assert.ok(fm, `${sc.name}/SKILL.md missing frontmatter`);
      assert.match(fm[1], /^disable-model-invocation:\s*true$/m);
      const descMatch = fm[1].match(/^description:\s*(.+)$/m);
      assert.ok(descMatch, `${sc.name}/SKILL.md missing single-line description`);
      const desc = descMatch[1].trim().replace(/^["']|["']$/g, '');
      assert.ok(Buffer.byteLength(desc, 'utf8') <= 140, `${sc.name}/SKILL.md description > 140 UTF-8 bytes`);
      const oai = fs.readFileSync(yamlPath, 'utf8');
      assert.match(oai, /allow_implicit_invocation:\s*false/);
      for (const ptr of sc.pointers) {
        assert.ok(raw.includes(ptr), `${sc.name}/SKILL.md missing on-demand pointer "${ptr}"`);
      }
    }
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
});

test('Local user taste profile (~/.config/hipster/taste-profile.json), censorship, /hipster taste commands, and anti-rut detection', () => {
  const dir = tmpState();
  const cfgHome = tmpState();
  const env = { ...process.env, HIPSTER_STATE_DIR: tmpState(), XDG_CONFIG_HOME: cfgHome, CREW_SOLO_PERSONA: 'hipster' };

  // Empty profile stays silent in session context
  assert.strictEqual(formatTasteContext(env), '');
  assert.strictEqual(detectStylisticRut(readTasteProfile(env)).inRut, false);

  // Record inclinations, avoids, references with URL/email censorship
  const likeOut = run('prompt.js', { session_id: 'TP-1', cwd: dir, prompt: '/hipster taste like Swiss editorial grid from https://secret.corp by a@b.com' }, env);
  assert.match(likeOut.hookSpecificOutput.additionalContext, /inclination saved/i);
  run('prompt.js', { session_id: 'TP-1', cwd: dir, prompt: '/hipster taste avoid neon purple glow gradients' }, env);
  run('prompt.js', { session_id: 'TP-1', cwd: dir, prompt: '/hipster taste ref Braun industrial typography' }, env);

  const p1 = readTasteProfile(env);
  assert.strictEqual(p1.inclinations.length, 1);
  assert.ok(!p1.inclinations[0].includes('https://secret.corp'));
  assert.ok(!p1.inclinations[0].includes('a@b.com'));
  assert.strictEqual(p1.avoids[0], 'neon purple glow gradients');
  assert.strictEqual(p1.references[0], 'Braun industrial typography');

  // Record two consecutive designs with identical motif + typography -> triggers anti-rut rotation!
  run('prompt.js', { session_id: 'TP-1', cwd: dir, prompt: '/hipster taste record Pottery storefront | surface=website | motif=editorial-print | polarity=light | type=serif+sans' }, env);
  assert.strictEqual(detectStylisticRut(readTasteProfile(env)).inRut, false);

  const rutOut = run('prompt.js', { session_id: 'TP-1', cwd: dir, prompt: '/hipster taste record Coffee roaster | surface=website | motif=editorial-print | polarity=light | type=serif+sans' }, env);
  assert.match(rutOut.hookSpecificOutput.additionalContext, /ANTI-RUT TRIGGERED/);
  const rut = detectStylisticRut(readTasteProfile(env));
  assert.strictEqual(rut.inRut, true);
  assert.ok(rut.repeatedMotifs.includes('editorial-print'));
  assert.ok(rut.repeatedTypography.includes('serif+sans'));

  // SessionStart & SubagentStart inject User Taste Profile + Anti-Rut Guard
  const sessionCtx = run('session-start.js', { session_id: 'TP-1', source: 'startup', cwd: dir }, env).hookSpecificOutput.additionalContext;
  assert.match(sessionCtx, /User Taste Profile:/);
  assert.match(sessionCtx, /Anti-Rut Guard:/);
  const subCtx = run('subagent-start.js', { session_id: 'TP-1', cwd: dir }, env).hookSpecificOutput.additionalContext;
  assert.match(subCtx, /User Taste Profile:/);
  assert.match(subCtx, /Anti-Rut Guard:/);
  assert.match(formatTasteSummary(env), /ROTATE/);

  // Rotating to a different motif + typography + polarity clears the rut
  writeTasteProfile({
    recordDirection: { direction: 'Robotics hardware docs', surface: 'website', motif: 'technical-blueprint', polarity: 'dark', typography: 'grotesk+mono' },
  }, env);
  assert.strictEqual(detectStylisticRut(readTasteProfile(env)).inRut, false);

  // Reset clears the profile cleanly
  const resetOut = run('prompt.js', { session_id: 'TP-1', cwd: dir, prompt: '/hipster taste reset' }, env);
  assert.match(resetOut.hookSpecificOutput.additionalContext, /taste profile cleared/i);
  assert.strictEqual(readTasteProfile(env).inclinations.length, 0);
  assert.strictEqual(readTasteProfile(env).recentDirections.length, 0);
});

test('5-Character Crew interop, .rainmaker-inbox.jsonl proposals, Pi extension, OpenCode plugin, and installer toolchain provisioner', async () => {
  const crewDir = tmpState();
  fs.writeFileSync(path.join(crewDir, '.rainmaker.json'), JSON.stringify({
    shared: true,
    persona: 'valentino',
    activeOutcome: 'Ship 2-realm topology switcher with click-to-expand drawer',
    cutline: ['No external cloud SaaS telemetry'],
  }));
  fs.writeFileSync(path.join(crewDir, '.propellerhead.json'), JSON.stringify({
    shared: true,
    persona: 'danny',
    activeInvariant: 'Every generated <script> block must pass vm.Script',
    activeSlice: 'SLICE-2: dashboard.ts',
  }));
  fs.writeFileSync(path.join(crewDir, '.neckbeard.json'), JSON.stringify({
    shared: true,
    load: '5000 local sessions, p95 < 50ms',
  }));

  appendCrewInboxProposal(crewDir, {
    id: 'hp-u4d1e9',
    persona: 'samantha',
    kind: 'ux-friction',
    boundary: 'hooks/band-import.js->cli-in',
    ePatch: '20m (18 LOC)',
    summary: 'Session Forensics table truncates prompts without drawer on https://internal.corp/secret',
  });

  const crewCtx = formatCrewContext(crewDir);
  assert.match(crewCtx, /Crew Peers \[active\]/);
  assert.match(crewCtx, /RainMaker\(Val\): Ship 2-realm topology switcher/);
  assert.match(crewCtx, /\(1 inbox\)/);
  assert.match(crewCtx, /PropellerHead\(Danny\):/);
  assert.match(crewCtx, /NeckBeard\(Larry\): load:5000 local sessions/);

  const inboxRaw = fs.readFileSync(path.join(crewDir, '.rainmaker-inbox.jsonl'), 'utf8');
  assert.ok(!inboxRaw.includes('https://internal.corp'), 'appendCrewInboxProposal censors URLs');
  assert.ok(inboxRaw.includes('Slick Sammy (Samantha)'));

  const gainText = formatGainSummary(crewDir);
  assert.match(gainText, /Hipster \(Slick Sammy\) UX\/DX & Live-Glass Scoreboard/);
  assert.match(gainText, /Validation Stack/);

  // Verify Pi extension
  const piMod = await import('../pi-extension/index.js');
  assert.strictEqual(typeof piMod.default, 'function');
  assert.deepStrictEqual(piMod.parseHipsterCommand('paranoid'), { type: 'set-level', level: 'paranoid' });
  assert.deepStrictEqual(piMod.parseHipsterCommand('persona samantha'), { type: 'persona', value: 'samantha' });
  assert.deepStrictEqual(piMod.parseHipsterCommand('verify app.html'), { type: 'verify', value: 'app.html' });
  assert.deepStrictEqual(piMod.parseHipsterCommand('taste like crisp editorial grids'), { type: 'taste', op: 'like', value: 'crisp editorial grids' });
  assert.deepStrictEqual(piMod.parseHipsterCommand('taste'), { type: 'taste', op: 'show', value: '' });

  const commands = {};
  const listeners = {};
  let statusVal;
  piMod.default({
    registerCommand(name, spec) { commands[name] = spec; },
    on(evt, fn) { listeners[evt] = fn; },
    appendEntry() {},
    sendUserMessage() {},
  });
  assert.ok(commands.hipster && commands.sammy && commands['hipster-ux'] && commands['hipster-dx'] && commands['hipster-verify'] && commands['hipster-gain']);
  await listeners.agent_start({}, {
    ui: {
      theme: { fg: (_c, t) => t },
      setStatus(_k, v) { statusVal = v; },
    },
  });
  assert.match(statusVal, /hipster:/);

  // Verify OpenCode plugin (including chrome-devtools MCP config wiring)
  const ocMod = await import('../.opencode/plugins/hipster.mjs');
  assert.strictEqual(ocMod.default.id, 'hipster');
  const srv = await ocMod.default.server();
  const ocCfg = {};
  await srv.config(ocCfg);
  assert.ok(ocCfg.skills && Array.isArray(ocCfg.skills.paths));
  const sysOut = { system: [] };
  await srv['experimental.chat.system.transform']({}, sysOut);
  assert.ok(sysOut.system.length === 1 && sysOut.system[0].includes('HIPSTER MODE ACTIVE'));

  // Verify installer & Live-Glass Validation Toolchain report
  const installer = require('../scripts/install-all');
  const fakeHome = tmpState();
  fs.mkdirSync(path.join(fakeHome, '.claude', 'plugins'), { recursive: true });
  const dryReport = installer.syncAllHarnesses({
    dryRun: true,
    env: { HOME: fakeHome, USERPROFILE: fakeHome, PATH: '' },
  });
  assert.strictEqual(dryReport.dryRun, true);
  assert.ok(Array.isArray(dryReport.results) && dryReport.results.length >= 7);
  assert.ok(Array.isArray(dryReport.capabilities) && dryReport.capabilities.length === 6);
  const formattedReport = installer.formatSyncReport(dryReport);
  assert.match(formattedReport, /Hipster \(Slick Sammy\) Multi-Harness Installer & Updater/);
  assert.match(formattedReport, /Live-Glass Validation Toolchain \(Browser · Mobile · Desktop\)/);

  const scanRes = verifyFileOrDirScripts('', crewDir);
  assert.strictEqual(scanRes.valid, true);
});

test('Option A: Smart Singleton vs. Multi-Peer Ensemble Coexistence and multi-harness coexistence installer', () => {
  const { detectCrewEnsemble, formatEnsembleRules } = require('../hooks/ensemble');
  const { mergeGrokEnabledPluginsToml, syncAllHarnesses } = require('../scripts/install-all');

  // 1. Singleton mode when isolated HOME has only hipster (or CREW_SOLO_PERSONA=hipster)
  const soloHome = tmpState();
  const soloRepo = tmpState();
  const soloEnv = {
    ...process.env,
    HOME: soloHome,
    USERPROFILE: soloHome,
    CLAUDE_CONFIG_DIR: path.join(soloHome, '.claude'),
    CODEX_HOME: path.join(soloHome, '.codex'),
    COPILOT_HOME: path.join(soloHome, '.copilot'),
    CREW_CONFIG_DIR: path.join(soloHome, '.config', 'crew'),
    HIPSTER_STATE_DIR: tmpState(),
    XDG_CONFIG_HOME: tmpState(),
    CREW_SOLO_PERSONA: '', CREW_ENABLED: '1',
    CREW_ENABLED: '1',
  };
  const soloInfo = detectCrewEnsemble('hipster', soloRepo, soloEnv);
  assert.strictEqual(soloInfo.isEnsemble, false);
  assert.strictEqual(soloInfo.isEnsembleLeader, true);
  assert.deepStrictEqual(soloInfo.installedPeers, ['hipster']);

  // CREW_SOLO_PERSONA=hipster forces singleton even when peers exist
  const forcedSoloRepo = tmpState();
  fs.writeFileSync(path.join(forcedSoloRepo, '.rainmaker.json'), JSON.stringify({ shared: true, activeOutcome: 'Ship' }));
  fs.writeFileSync(path.join(forcedSoloRepo, '.neckbeard.json'), JSON.stringify({ shared: true, load: '100 rps' }));
  fs.writeFileSync(path.join(forcedSoloRepo, '.hipster.json'), JSON.stringify({ shared: true, persona: 'samuel' }));
  const forcedSoloCtx = run(
    'session-start.js',
    { session_id: 'SOLO-1', source: 'startup', cwd: forcedSoloRepo },
    { ...soloEnv, CREW_SOLO_PERSONA: 'hipster' }
  ).hookSpecificOutput.additionalContext;
  assert.match(forcedSoloCtx, /End every reply with the user flow verified, the friction removed, and the glass\/CLI proof\./);
  assert.match(forcedSoloCtx, /Crew Peers \[active\]/);

  // 2. Ensemble mode when 2+ peers exist and RainMaker/NeckBeard precedes Hipster in pipeline order
  const ensInfo = detectCrewEnsemble('hipster', forcedSoloRepo, soloEnv);
  assert.strictEqual(ensInfo.isEnsemble, true);
  assert.strictEqual(ensInfo.isEnsembleLeader, false);
  assert.strictEqual(ensInfo.leaderId, 'rainmaker');
  assert.deepStrictEqual(ensInfo.installedPeers, ['rainmaker', 'neckbeard', 'hipster']);

  // Default lazy mode: non-leader defers on SessionStart (0 bytes) and hydrates ONCE on UI/UX prompt
  assert.strictEqual(
    run('session-start.js', { session_id: 'ENS-1', source: 'startup', cwd: forcedSoloRepo }, soloEnv),
    null
  );
  assert.strictEqual(
    run('prompt.js', { session_id: 'ENS-1', cwd: forcedSoloRepo, prompt: 'run cargo check' }, soloEnv),
    null
  );
  const hpHydrated = run(
    'prompt.js',
    { session_id: 'ENS-1', cwd: forcedSoloRepo, prompt: 'polish the landing page CSS layout and mobile contrast' },
    soloEnv
  ).hookSpecificOutput.additionalContext;
  assert.match(
    hpHydrated,
    /When acting as the lead specialist for this domain \(or when invoked directly via its slash command \/ subagent\), end your reply with the user flow verified/
  );
  assert.strictEqual(
    run('prompt.js', { session_id: 'ENS-1', cwd: forcedSoloRepo, prompt: 'adjust modal CSS again' }, soloEnv),
    null
  );

  // Explicit CREW_EAGER_LOAD=1 still emits non-leader adapted rules on SessionStart
  const ensSessionCtx = run(
    'session-start.js',
    { session_id: 'ENS-EAGER', source: 'startup', cwd: forcedSoloRepo },
    { ...soloEnv, CREW_EAGER_LOAD: '1' }
  ).hookSpecificOutput.additionalContext;
  assert.match(
    ensSessionCtx,
    /When acting as the lead specialist for this domain \(or when invoked directly via its slash command \/ subagent\), end your reply with the user flow verified/
  );
  assert.ok(!ensSessionCtx.includes('Crew Peers [active]'), 'non-leader must not emit duplicate Crew Peers [active] line');

  // SubagentStart skips Explore/sibling personas, injects full on hipster/hipster-verifier
  assert.strictEqual(run('subagent-start.js', { session_id: 'ENS-1', cwd: forcedSoloRepo, agent_type: 'Explore' }, soloEnv), null);
  const ensSubCtx = run(
    'subagent-start.js',
    { session_id: 'ENS-1', cwd: forcedSoloRepo, agent_type: 'hipster-verifier' },
    soloEnv
  ).hookSpecificOutput.additionalContext;
  assert.match(ensSubCtx, /When acting as the lead specialist for this domain/);

  // 3. When Hipster is first in pipeline order in an Ensemble (hipster + edgelord), Hipster IS leader
  const leaderRepo = tmpState();
  fs.writeFileSync(path.join(leaderRepo, '.hipster.json'), JSON.stringify({ shared: true, persona: 'samuel' }));
  fs.writeFileSync(path.join(leaderRepo, '.edgelord.json'), JSON.stringify({ shared: true, openBreaches: 0 }));
  const leaderInfo = detectCrewEnsemble('hipster', leaderRepo, soloEnv);
  assert.strictEqual(leaderInfo.isEnsemble, true);
  assert.strictEqual(leaderInfo.isEnsembleLeader, true);
  const leaderHeader = formatEnsembleRules('End every reply with X.', leaderInfo);
  assert.match(leaderHeader, /\[Crew Universe Ensemble Active: hipster -> edgelord\]/);
  assert.match(leaderHeader, /Governance: HeadHoncho/);
  assert.match(leaderHeader, /Ship & Run: InfraSmith, UserChamp, RedLine/);
  assert.match(leaderHeader, /Growth: StoryTeller, CloutChaser, MeasureUp, DealMaker/);
  const leaderCtx = run(
    'session-start.js',
    { session_id: 'ENS-LEAD', source: 'startup', cwd: leaderRepo },
    soloEnv
  ).hookSpecificOutput.additionalContext;
  assert.match(leaderCtx, /Crew Peers \[active\] EdgeLord\(Ronnie\): 0 open breach/);

  // 4. Grok TOML multi-line array merger, duplicate key cleanup & orphaned residue recovery
  const multilineToml = [
    '[ui]',
    'yolo = false',
    '',
    '[plugins]',
    'enabled = ["propellerhead", "edgelord"]',
    '    "neckbeard",',
    '    "propellerhead",',
    ']',
    'enabled = ["rainmaker"]',
    '',
  ].join('\n');
  const mergedToml = mergeGrokEnabledPluginsToml(multilineToml, 'hipster');
  assert.strictEqual((mergedToml.match(/^enabled\s*=/gm) || []).length, 1);
  assert.ok(!mergedToml.includes('\n]'));
  assert.ok(mergedToml.includes('"neckbeard"') && mergedToml.includes('"propellerhead"') && mergedToml.includes('"rainmaker"') && mergedToml.includes('"edgelord"') && mergedToml.includes('"hipster"'));

  // 5. Full coexistence writes across Claude, Codex, and Grok in an isolated fake home
  const coHome = tmpState();
  fs.mkdirSync(path.join(coHome, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(coHome, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'neckbeard@neckbeard': true } }));
  fs.writeFileSync(path.join(coHome, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: {} }));
  fs.mkdirSync(path.join(coHome, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(coHome, '.codex', 'config.toml'), '[plugins."neckbeard@neckbeard"]\nenabled = true\n');
  fs.mkdirSync(path.join(coHome, '.grok', 'installed-plugins'), { recursive: true });
  fs.writeFileSync(path.join(coHome, '.grok', 'config.toml'), multilineToml);

  syncAllHarnesses({
    dryRun: false,
    env: { HOME: coHome, USERPROFILE: coHome, PATH: '', XDG_CONFIG_HOME: tmpState() },
  });

  const knownMp = JSON.parse(fs.readFileSync(path.join(coHome, '.claude', 'plugins', 'known_marketplaces.json'), 'utf8'));
  assert.strictEqual(knownMp.hipster.source.repo, 'openasocket/Hipster');
  const claudeSettings = JSON.parse(fs.readFileSync(path.join(coHome, '.claude', 'settings.json'), 'utf8'));
  assert.strictEqual(claudeSettings.enabledPlugins['hipster@hipster'], true);
  assert.strictEqual(claudeSettings.extraKnownMarketplaces.hipster.source.repo, 'openasocket/Hipster');
  const codexToml = fs.readFileSync(path.join(coHome, '.codex', 'config.toml'), 'utf8');
  assert.ok(codexToml.includes('[marketplaces.hipster]'));
  assert.ok(codexToml.includes('[plugins."hipster@hipster"]'));
  const grokToml = fs.readFileSync(path.join(coHome, '.grok', 'config.toml'), 'utf8');
  assert.strictEqual((grokToml.match(/^enabled\s*=/gm) || []).length, 1);
  assert.ok(grokToml.includes('"hipster"') && grokToml.includes('"neckbeard"'));
  const grokReg = JSON.parse(fs.readFileSync(path.join(coHome, '.grok', 'installed-plugins', 'registry.json'), 'utf8'));
  assert.ok(grokReg.repos['hipster-local'] && grokReg.repos['hipster-local'].plugins.hipster);
});

test('13-Persona Crew Universe Ensemble: canonical pipeline order, HeadHoncho leader election, 8 new personas coexistence, and guard/glass store awareness', () => {
  const { CREW_PIPELINE_ORDER, CREW_STORE_FILES, detectCrewEnsemble, formatEnsembleRules } = require('../hooks/ensemble');
  const { CREW_PEER_FILES, readCrewPeerStores } = require('../hooks/glass');
  const { isSiblingCrewStorePath, SIBLING_CREW_STORE_FILES } = require('../hooks/guard');

  const EXPECTED_ORDER = [
    'headhoncho',
    'rainmaker',
    'propellerhead',
    'neckbeard',
    'hipster',
    'edgelord',
    'infrasmith',
    'storyteller',
    'cloutchaser',
    'userchamp',
    'redline',
    'measureup',
    'dealmaker',
  ];

  // 1. Canonical 13-persona order and 13 .<id>.json store filenames
  assert.deepStrictEqual(CREW_PIPELINE_ORDER, EXPECTED_ORDER);
  assert.strictEqual(Object.keys(CREW_STORE_FILES).length, 13);
  for (const id of EXPECTED_ORDER) {
    assert.strictEqual(CREW_STORE_FILES[id], `.${id}.json`);
  }
  assert.deepStrictEqual(
    Object.keys(CREW_PEER_FILES),
    EXPECTED_ORDER.filter((id) => id !== 'hipster')
  );
  assert.strictEqual(SIBLING_CREW_STORE_FILES.size, 12);
  assert.strictEqual(SIBLING_CREW_STORE_FILES.has('.hipster.json'), false);

  // Helper for isolated env (clear ambient harness env vars so cross-harness test scans all harnesses)
  function isolatedEnv(homeDir) {
    const clean = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      CLAUDE_CONFIG_DIR: path.join(homeDir, '.claude'),
      CODEX_HOME: path.join(homeDir, '.codex'),
      COPILOT_HOME: path.join(homeDir, '.copilot'),
      CREW_CONFIG_DIR: path.join(homeDir, '.config', 'crew'),
      HIPSTER_STATE_DIR: tmpState(),
      XDG_CONFIG_HOME: tmpState(),
      CREW_SOLO_PERSONA: '',
      CREW_ENABLED: '1',
    };
    for (const k of [
      'CREW_HARNESS', 'CLAUDE_PLUGIN_ROOT', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT',
      'CODEX_THREAD_ID', 'CODEX_SANDBOX', 'CODEX_CI',
      'GROK_SESSION_ID', 'GROK_WORKSPACE_ROOT', 'GROK_HOOK_EVENT',
      'ANTIGRAVITY_CLI', 'ANTIGRAVITY_AGENT', 'AGY_SESSION_ID',
      'CURSOR_PLUGIN_ROOT', 'CURSOR_TRACE_ID',
      'COPILOT_CLI', 'GITHUB_COPILOT_CLI',
      'GEMINI_CLI', 'GEMINI_EXTENSION_ROOT',
      'PI_CODING_AGENT_DIR', 'OMP_SESSION_ID',
      'OPENCODE_SESSION_ID', 'KILO_SESSION_ID',
      'CREW_APP', 'CREW_RUN_ID',
    ]) {
      delete clean[k];
    }
    return clean;
  }

  // 2. HeadHoncho elects as Ensemble Leader ahead of RainMaker (and Hipster) via repo-local stores
  const hhHome = tmpState();
  const hhRepo = tmpState();
  const hhEnv = isolatedEnv(hhHome);
  fs.writeFileSync(path.join(hhRepo, '.headhoncho.json'), JSON.stringify({ shared: true, mode: 'acting-ceo', decisions: [{ id: 'HH-1' }] }));
  fs.writeFileSync(path.join(hhRepo, '.rainmaker.json'), JSON.stringify({ shared: true, activeOutcome: 'Ship 13-persona ensemble' }));
  fs.writeFileSync(path.join(hhRepo, '.hipster.json'), JSON.stringify({ shared: true, persona: 'samuel' }));

  const hhFromRainmaker = detectCrewEnsemble('rainmaker', hhRepo, hhEnv);
  assert.strictEqual(hhFromRainmaker.isEnsemble, true);
  assert.strictEqual(hhFromRainmaker.leaderId, 'headhoncho');
  assert.strictEqual(hhFromRainmaker.isEnsembleLeader, false);
  assert.deepStrictEqual(hhFromRainmaker.installedPeers, ['headhoncho', 'rainmaker', 'hipster']);

  const hhFromHeadhoncho = detectCrewEnsemble('headhoncho', hhRepo, hhEnv);
  assert.strictEqual(hhFromHeadhoncho.isEnsemble, true);
  assert.strictEqual(hhFromHeadhoncho.leaderId, 'headhoncho');
  assert.strictEqual(hhFromHeadhoncho.isEnsembleLeader, true);

  const hhFromHipster = detectCrewEnsemble('hipster', hhRepo, hhEnv);
  assert.strictEqual(hhFromHipster.isEnsemble, true);
  assert.strictEqual(hhFromHipster.leaderId, 'headhoncho');
  assert.strictEqual(hhFromHipster.isEnsembleLeader, false);
  assert.deepStrictEqual(hhFromHipster.installedPeers, ['headhoncho', 'rainmaker', 'hipster']);

  assert.strictEqual(
    run('session-start.js', { session_id: 'HH-ENS-1', source: 'startup', cwd: hhRepo }, hhEnv),
    null
  );
  const hhSessionCtx = run(
    'session-start.js',
    { session_id: 'HH-ENS-EAGER', source: 'startup', cwd: hhRepo },
    { ...hhEnv, CREW_EAGER_LOAD: '1' }
  ).hookSpecificOutput.additionalContext;
  assert.ok(!hhSessionCtx.includes('[Crew Universe Ensemble Active:'), 'Hipster must not emit duplicate leader banner when HeadHoncho is active');
  assert.ok(!hhSessionCtx.includes('Crew Peers [active]'), 'Hipster must not emit duplicate Crew Peers summary when HeadHoncho leads');
  assert.match(hhSessionCtx, /When acting as the lead specialist for this domain/);

  assert.strictEqual(run('subagent-start.js', { session_id: 'HH-ENS-1', cwd: hhRepo }, hhEnv), null);
  const hhSubCtx = run(
    'subagent-start.js',
    { session_id: 'HH-ENS-1', cwd: hhRepo, agent_type: 'hipster' },
    hhEnv
  ).hookSpecificOutput.additionalContext;
  assert.ok(!hhSubCtx.includes('[Crew Universe Ensemble Active:'));
  assert.ok(!hhSubCtx.includes('Crew Peers [active]'));

  // 3. Multi-harness detection across all 8 new personas (Claude cache, Codex, Copilot, Grok, Antigravity, Gemini, Pi, OpenCode) + Claude explicit false
  const multiHome = tmpState();
  const multiRepo = tmpState();
  const multiEnv = isolatedEnv(multiHome);
  fs.mkdirSync(path.join(multiHome, '.claude', 'plugins', 'cache', 'headhoncho'), { recursive: true });
  fs.mkdirSync(path.join(multiHome, '.copilot', 'installed-plugins', 'infrasmith@infrasmith'), { recursive: true });
  fs.mkdirSync(path.join(multiHome, '.grok', 'installed-plugins', 'storyteller-local'), { recursive: true });
  fs.mkdirSync(path.join(multiHome, '.gemini', 'config', 'plugins', 'cloutchaser'), { recursive: true });
  fs.mkdirSync(path.join(multiHome, '.gemini', 'extensions', 'userchamp'), { recursive: true });
  fs.mkdirSync(path.join(multiHome, '.pi', 'agent', 'extensions'), { recursive: true });
  fs.writeFileSync(path.join(multiHome, '.pi', 'agent', 'extensions', 'redline.js'), '');
  fs.mkdirSync(path.join(multiHome, '.codex', 'plugins', 'cache', 'measureup'), { recursive: true });
  fs.mkdirSync(path.join(multiEnv.XDG_CONFIG_HOME, 'opencode', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(multiEnv.XDG_CONFIG_HOME, 'opencode', 'plugins', 'dealmaker.mjs'), '');
  // Explicitly disable rainmaker in Claude settings even though marketplace dir exists
  fs.mkdirSync(path.join(multiHome, '.claude', 'plugins', 'marketplaces', 'rainmaker'), { recursive: true });
  fs.writeFileSync(path.join(multiHome, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'rainmaker@rainmaker': false } }));

  const multiInfo = detectCrewEnsemble('hipster', multiRepo, multiEnv);
  assert.strictEqual(multiInfo.isEnsemble, true);
  assert.strictEqual(multiInfo.leaderId, 'headhoncho');
  assert.strictEqual(multiInfo.isEnsembleLeader, false);
  assert.deepStrictEqual(multiInfo.installedPeers, [
    'headhoncho',
    'hipster',
    'infrasmith',
    'storyteller',
    'cloutchaser',
    'userchamp',
    'redline',
    'measureup',
    'dealmaker',
  ]);
  assert.ok(!multiInfo.installedPeers.includes('rainmaker'), 'explicit false in Claude enabledPlugins must be respected');

  // 4. Coexistence when Hipster is leader ahead of the 7 downstream new personas (infrasmith..dealmaker)
  const leadHome = tmpState();
  const leadRepo = tmpState();
  const leadEnv = isolatedEnv(leadHome);
  fs.writeFileSync(path.join(leadRepo, '.hipster.json'), JSON.stringify({ shared: true, persona: 'samuel' }));
  fs.writeFileSync(path.join(leadRepo, '.infrasmith.json'), JSON.stringify({ rollbackReady: true }));
  fs.writeFileSync(path.join(leadRepo, '.storyteller.json'), JSON.stringify({ activeCampaign: 'launch-v2' }));
  fs.writeFileSync(path.join(leadRepo, '.cloutchaser.json'), JSON.stringify({ safeToPublish: true }));
  fs.writeFileSync(path.join(leadRepo, '.userchamp.json'), JSON.stringify({ reproVerified: true }));
  fs.writeFileSync(path.join(leadRepo, '.redline.json'), JSON.stringify({ policyStatus: 'PASS' }));
  fs.writeFileSync(path.join(leadRepo, '.measureup.json'), JSON.stringify({ marginStatus: 'GREEN' }));
  fs.writeFileSync(path.join(leadRepo, '.dealmaker.json'), JSON.stringify({ pipelineStatus: 'Q4-ready' }));

  const leadInfo = detectCrewEnsemble('hipster', leadRepo, leadEnv);
  assert.strictEqual(leadInfo.isEnsemble, true);
  assert.strictEqual(leadInfo.isEnsembleLeader, true);
  assert.strictEqual(leadInfo.leaderId, 'hipster');
  assert.deepStrictEqual(leadInfo.installedPeers, [
    'hipster',
    'infrasmith',
    'storyteller',
    'cloutchaser',
    'userchamp',
    'redline',
    'measureup',
    'dealmaker',
  ]);

  const leadBanner = formatEnsembleRules('End every reply with proof.', leadInfo);
  assert.match(leadBanner, /\[Crew Universe Ensemble Active: hipster -> infrasmith -> storyteller -> cloutchaser -> userchamp -> redline -> measureup -> dealmaker\]/);

  const leadSessionCtx = run(
    'session-start.js',
    { session_id: 'HP-LEAD-8', source: 'startup', cwd: leadRepo },
    leadEnv
  ).hookSpecificOutput.additionalContext;
  assert.match(leadSessionCtx, /\[Crew Universe Ensemble Active: hipster -> infrasmith/);
  assert.match(leadSessionCtx, /InfraSmith\(Zack\): rollback=OK/);
  assert.match(leadSessionCtx, /StoryTeller\(Nate\): launch-v2/);
  assert.match(leadSessionCtx, /CloutChaser\(Vic\): publish=OK/);
  assert.match(leadSessionCtx, /UserChamp\(Ray\): repro=YES/);
  assert.match(leadSessionCtx, /RedLine\(Jules\): policy=PASS/);
  assert.match(leadSessionCtx, /MeasureUp\(Dave\): margin=GREEN/);
  assert.match(leadSessionCtx, /DealMaker\(Quinn\): Q4-ready/);

  // 5. All 12 sibling stores read cleanly via readCrewPeerStores() and guarded by hooks/guard.js
  const allDir = tmpState();
  for (const id of EXPECTED_ORDER) {
    if (id === 'hipster') continue;
    fs.writeFileSync(path.join(allDir, `.${id}.json`), JSON.stringify({ shared: true, status: 'armed' }));
  }
  const { peers } = readCrewPeerStores(allDir);
  assert.strictEqual(Object.keys(peers).length, 12);

  for (const id of EXPECTED_ORDER) {
    if (id === 'hipster') {
      assert.strictEqual(isSiblingCrewStorePath(`.${id}.json`), false);
      continue;
    }
    const storeFile = `.${id}.json`;
    assert.strictEqual(isSiblingCrewStorePath(storeFile), true, `${storeFile} must be recognized as a sibling Crew store`);
    assert.strictEqual(isSiblingCrewStorePath(`sub/dir/${storeFile}`), true);
    assert.strictEqual(isSiblingCrewStorePath(`C:\\repo\\${storeFile}`), true);
    assert.match(
      check('Write', { file_path: storeFile, content: '{"note":"https://secret.internal.corp/leak"}' }, 'full'),
      /Single-Owner Store Rule/,
      `guard must block Write to sibling store ${storeFile}`
    );
    assert.match(
      check('Edit', { file_path: storeFile, new_string: '"note": "https://secret.internal.corp/leak"' }, 'full'),
      /Single-Owner Store Rule/,
      `guard must block Edit to sibling store ${storeFile}`
    );
    assert.match(
      check('Write', { file_path: storeFile, content: '{"shared":true,"status":"armed"}' }, 'full'),
      /Single-Owner Store Rule/,
      `guard must block ALL writes (even clean JSON) to sibling store ${storeFile}`
    );
    assert.match(
      check('Edit', { file_path: storeFile, new_string: '"status": "armed"' }, 'full'),
      /Single-Owner Store Rule/,
      `guard must block ALL partial edits to sibling store ${storeFile}`
    );
  }
  assert.strictEqual(isSiblingCrewStorePath('.crew.json'), true);
  assert.strictEqual(isSiblingCrewStorePath('.rainmaker-inbox.jsonl'), false, '.rainmaker-inbox.jsonl is shared append-only queue, not read-only sibling store');
  assert.match(
    check('Write', { file_path: '.rainmaker-inbox.jsonl', content: '{"summary":"leak https://internal.corp"}\n' }, 'full'),
    /crew store/
  );
  assert.strictEqual(
    check('Write', { file_path: '.rainmaker-inbox.jsonl', content: '{"id":"hp-1","from":"hipster","summary":"clean UX finding"}\n' }, 'full'),
    null
  );
});

test('Crew Operational Upgrade: CREW_PORT_BASE worktree port isolation, fail-closed hardcoded port rejection, and verbatim exit-code metadata', async () => {
  const http = require('http');

  // 1. resolveWorktreePortBase validates port bounds cleanly
  assert.strictEqual(resolveWorktreePortBase({}), null);
  assert.strictEqual(resolveWorktreePortBase({ CREW_PORT_BASE: '' }), null);
  assert.strictEqual(resolveWorktreePortBase({ CREW_PORT_BASE: '80' }), null);
  assert.strictEqual(resolveWorktreePortBase({ CREW_PORT_BASE: '70000' }), null);
  assert.strictEqual(resolveWorktreePortBase({ CREW_PORT_BASE: 'abc' }), null);
  assert.strictEqual(resolveWorktreePortBase({ CREW_PORT_BASE: '15020' }), 15020);

  // 2. checkWorktreeUrlPortIsolation blocks hardcoded :3000/:1420 when CREW_PORT_BASE is active
  assert.strictEqual(checkWorktreeUrlPortIsolation('http://127.0.0.1:3000/', {}).ok, true);
  const wtEnv = { CREW_PORT_BASE: '15020' };
  const bad3000 = checkWorktreeUrlPortIsolation('http://localhost:3000/dashboard', wtEnv);
  assert.strictEqual(bad3000.ok, false);
  assert.match(bad3000.message, /15020-15039/);
  const bad1420 = checkWorktreeUrlPortIsolation('http://127.0.0.1:1420/', wtEnv);
  assert.strictEqual(bad1420.ok, false);
  assert.strictEqual(checkWorktreeUrlPortIsolation('http://127.0.0.1:15019/', wtEnv).ok, false);
  assert.strictEqual(checkWorktreeUrlPortIsolation('http://127.0.0.1:15040/', wtEnv).ok, false);
  assert.strictEqual(checkWorktreeUrlPortIsolation('http://127.0.0.1:15020/', wtEnv).ok, true);
  assert.strictEqual(checkWorktreeUrlPortIsolation('http://localhost:15039/app', wtEnv).ok, true);

  // 3. verifyLiveGlassSurface fails closed on hardcoded shared ports inside a worktree and honors CREW_PORT_BASE
  const dir = tmpState();
  const failRes = verifyLiveGlassSurface('http://127.0.0.1:3000/', { root: dir, env: wtEnv, skipBrowser: true });
  assert.strictEqual(failRes.valid, false);
  assert.strictEqual(failRes.exitCode, 1);
  assert.strictEqual(failRes.worktreePortBase, 15020);
  assert.strictEqual(failRes.errors[0].kind, 'worktree-port-mismatch');

  const okUrlRes = verifyLiveGlassSurface('http://127.0.0.1:15020/', { root: dir, env: wtEnv, skipBrowser: true });
  assert.strictEqual(okUrlRes.valid, true);
  assert.strictEqual(okUrlRes.exitCode, 0);
  assert.strictEqual(okUrlRes.worktreePortBase, 15020);

  const defaultTargetRes = verifyLiveGlassSurface('', { root: dir, env: wtEnv, skipBrowser: true });
  assert.strictEqual(defaultTargetRes.valid, true);
  assert.strictEqual(defaultTargetRes.exitCode, 0);
  assert.strictEqual(defaultTargetRes.worktreePortBase, 15020);

  // 4. probeDesktopCdpPort rejects hardcoded :9222 inside a worktree and defaults to CREW_PORT_BASE
  const blockedCdp = await probeDesktopCdpPort(9222, 500, wtEnv);
  assert.strictEqual(blockedCdp.reachable, false);
  assert.strictEqual(blockedCdp.portIsolated, false);
  assert.match(blockedCdp.error, /15020-15039/);

  // Bind an ephemeral loopback server and treat its port as CREW_PORT_BASE for live CDP probe
  const srv = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ type: 'page', title: 'Crew Worktree Preview' }]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const livePort = srv.address().port;
  try {
    const liveWtEnv = { CREW_PORT_BASE: String(livePort) };
    const liveCdp = await probeDesktopCdpPort(undefined, 1500, liveWtEnv);
    assert.strictEqual(liveCdp.reachable, true);
    assert.strictEqual(liveCdp.port, livePort);
    assert.strictEqual(liveCdp.worktreePortBase, livePort);
    assert.strictEqual(liveCdp.portIsolated, true);
    assert.strictEqual(liveCdp.targetCount, 1);
    assert.strictEqual(liveCdp.targets[0].title, 'Crew Worktree Preview');

    // CLI --verify-desktop with no port arg honors CREW_PORT_BASE (use async spawn so parent HTTP server answers!)
    const { spawn } = require('child_process');
    const cliCdp = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(HOOKS, 'glass.js'), '--verify-desktop'], {
        env: { ...process.env, CREW_PORT_BASE: String(livePort) },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
    assert.strictEqual(cliCdp.status, 0, cliCdp.stderr);
    const parsedCdp = JSON.parse(cliCdp.stdout);
    assert.strictEqual(parsedCdp.reachable, true);
    assert.strictEqual(parsedCdp.port, livePort);

    // CLI --verify-desktop 9222 fails closed with exit 1 when CREW_PORT_BASE is active
    const cliBadCdp = spawnSync(process.execPath, [path.join(HOOKS, 'glass.js'), '--verify-desktop', '9222'], {
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env, CREW_PORT_BASE: String(livePort) },
    });
    assert.strictEqual(cliBadCdp.status, 1);
    assert.strictEqual(JSON.parse(cliBadCdp.stdout).portIsolated, false);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }

  // 5. formatProjectContext surfaces Worktree Port Base only when CREW_PORT_BASE is set, and /hipster verify records exitCode
  const cfgHome = tmpState();
  const baseEnv = { ...process.env, XDG_CONFIG_HOME: cfgHome, HIPSTER_STATE_DIR: tmpState(), CREW_PORT_BASE: '' };
  assert.ok(!formatProjectContext(dir, baseEnv).includes('Worktree Port Base:'));
  assert.match(
    formatProjectContext(dir, { ...baseEnv, CREW_PORT_BASE: '15020' }),
    /Worktree Port Base: CREW_PORT_BASE=15020 \(slot 15020-15039/
  );

  const promptFail = run(
    'prompt.js',
    { session_id: 'WT-1', cwd: dir, prompt: '/hipster verify --dom http://127.0.0.1:3000/' },
    { ...baseEnv, CREW_PORT_BASE: '15020' }
  );
  assert.match(promptFail.hookSpecificOutput.additionalContext, /Verification FAILED \(exit 1\)/);
  const storedCfg = readProjectConfig(dir, baseEnv);
  assert.strictEqual(storedCfg.glassStatus, 'failed');
  assert.strictEqual(storedCfg.liveProofs[0].exitCode, 1);
  assert.ok(!JSON.stringify(storedCfg).includes('127.0.0.1'), '.hipster.json must remain strictly censored');
});

test('alpha-composited WCAG contrast catches translucent pills, static stray overlay audit catches leaking modals, and Stop gate prevents passive Layer 2 UI skips', () => {
  const vm = require('vm');
  const {
    parseCssColor,
    compositeBackgroundChain,
    computeContrastRatio,
    auditStaticHtmlUxAndA11y,
    LIVE_GLASS_AUDIT_SCRIPT,
  } = require('../hooks/glass');
  const { evaluateStopGate } = require('../hooks/stop');
  const { formatEnsembleRules } = require('../hooks/ensemble');

  // 1. Empirical crew-bench regression: color #fff on rgba(255,255,255,0.2) over #1d4ed8 -> 4.42:1 < 4.50:1 FAIL
  const white = parseCssColor('#ffffff');
  const pillBg = parseCssColor('rgba(255, 255, 255, 0.2)');
  const headerBlue = parseCssColor('#1d4ed8');
  assert.ok(computeContrastRatio(white, headerBlue) > 6.5, 'opaque white on #1d4ed8 passes WCAG AA');
  const compositedBg = compositeBackgroundChain([pillBg, headerBlue]);
  const pillRatio = computeContrastRatio(white, compositedBg);
  assert.ok(
    Math.abs(pillRatio - 4.42) < 0.05 && pillRatio < 4.5,
    `expected ~4.42:1 (< 4.50:1) for translucent white pill on #1d4ed8, got ${pillRatio.toFixed(2)}`
  );

  // 2. LIVE_GLASS_AUDIT_SCRIPT compiles cleanly via vm.Script and CLI --audit-script outputs it
  assert.doesNotThrow(() => new vm.Script(LIVE_GLASS_AUDIT_SCRIPT));
  const auditCli = spawnSync(process.execPath, [path.join(HOOKS, 'glass.js'), '--audit-script'], {
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.strictEqual(auditCli.status, 0);
  assert.ok(auditCli.stdout.includes('contrastFailures') && auditCli.stdout.includes('strayVisibleOverlays'));

  // 3. Static overlay audit catches leaking <dialog open> and empty visible modal drawer, while allowing hidden modals
  const badHtml = '<html><head><title>App</title></head><body><h1>Dash</h1><div role="dialog" aria-modal="true" class="modal"></div><dialog open>Leak</dialog></body></html>';
  const badIssues = auditStaticHtmlUxAndA11y(badHtml, 'mobile');
  assert.strictEqual(badIssues.filter((i) => i.kind === 'stray-visible-overlay').length, 2);
  const goodHtml = '<html><head><title>App</title><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><h1>Dash</h1><div role="dialog" aria-modal="true" hidden></div></body></html>';
  const goodIssues = auditStaticHtmlUxAndA11y(goodHtml, 'mobile');
  assert.strictEqual(goodIssues.filter((i) => i.kind === 'stray-visible-overlay').length, 0);

  // 4. Ensemble leader rules inject mandatory Hipster + EdgeLord pre-completion gates
  const banner = formatEnsembleRules('End every reply with proof.', {
    isEnsemble: true,
    isEnsembleLeader: true,
    installedPeers: ['rainmaker', 'propellerhead', 'neckbeard', 'hipster', 'edgelord'],
  });
  assert.match(banner, /Mandatory Pre-Completion Specialist Gates/);
  assert.match(banner, /Live-Glass UI Gate \(Hipster\)/);
  assert.match(banner, /Red-Team & DLP Gate \(EdgeLord\)/);

  // 5. Stop hook blocks passive UI completion with 0 chrome-devtools/hipster-verifier runs,
  //    but exits cleanly on stop_hook_active, unrelated CREW_SOLO_PERSONA, or after live verification.
  const baseEnv = { ...process.env, HIPSTER_STATE_DIR: tmpState(), HIPSTER_LEVEL: 'full', CREW_SOLO_PERSONA: '', CREW_ENABLED: '1' };
  const unverifiedTranscript = JSON.stringify({ type: 'tool_use', name: 'Write', input: { file_path: 'public/app.js' } });
  const blocked = evaluateStopGate({ session_id: 'S-STOP-1', transcript_text: unverifiedTranscript, stop_hook_active: false }, baseEnv);
  assert.ok(blocked && blocked.decision === 'block', 'unverified UI edit must be blocked on Stop');
  assert.match(blocked.reason, /Hipster Live-Glass Gate required/);

  assert.strictEqual(
    evaluateStopGate({ session_id: 'S-STOP-1', transcript_text: unverifiedTranscript, stop_hook_active: true }, baseEnv),
    null,
    'stop_hook_active=true must never loop'
  );
  assert.strictEqual(
    evaluateStopGate({ session_id: 'S-STOP-1', transcript_text: unverifiedTranscript, stop_hook_active: false }, { ...baseEnv, CREW_SOLO_PERSONA: 'neckbeard' }),
    null,
    'unrelated CREW_SOLO_PERSONA stage must not be blocked by Hipster Stop hook'
  );
  const verifiedTranscript = unverifiedTranscript + '\n' + JSON.stringify({ type: 'tool_use', name: 'mcp__chrome-devtools__evaluate_script' });
  assert.strictEqual(
    evaluateStopGate({ session_id: 'S-STOP-1', transcript_text: verifiedTranscript, stop_hook_active: false }, baseEnv),
    null,
    'verified UI edit with chrome-devtools call must pass Stop gate cleanly'
  );
});

test('S4 hardening: Codex apply_patch, Grok tools, EL-01 symlink bypasses, EL-04 full-level checks, and Layer 2 detectHarness scoping', () => {
  const { detectHarness, detectCrewEnsemble } = require('../hooks/ensemble');

  // 1. Codex apply_patch extracts Update/Add/Delete/Move targets and blocks protected stores + added-line secrets
  const patchAudit = [
    '*** Begin Patch',
    '*** Update File: .ai-audit/manifest.json',
    '@@',
    '+{"tampered":true}',
    '*** End Patch',
  ].join('\n');
  assert.match(check('apply_patch', { patch: patchAudit }, 'full'), /VIBES/);

  const patchMoveCrew = [
    '*** Begin Patch',
    '*** Add File: safe.txt',
    '+ok',
    '*** Move to: .crew.json',
    '*** End Patch',
  ].join('\n');
  assert.match(check('apply_patch', { patch: patchMoveCrew }, 'full'), /Single-Owner Store Rule/);

  const patchSecret = [
    '*** Begin Patch',
    '*** Update File: src/app.js',
    '@@',
    `+const k = "${AWS}";`,
    '*** End Patch',
  ].join('\n');
  assert.match(check('apply_patch', { patch: patchSecret }, 'full'), /AWS access key/);

  const patchClean = [
    '*** Begin Patch',
    '*** Update File: src/app.js',
    '@@',
    '+export const ok = true;',
    '*** End Patch',
  ].join('\n');
  assert.strictEqual(check('apply_patch', { patch: patchClean }, 'full'), null);

  // 2. Grok tool names (`create_file`, `search_replace`, `run_terminal_command`)
  assert.match(check('create_file', { path: '.crew.json', content: '{}' }, 'full'), /Single-Owner Store Rule/);
  assert.match(check('search_replace', { path: 'src/cfg.js', new_str: `const gh = "${GH}";` }, 'full'), /GitHub token/);
  assert.match(check('run_terminal_command', { command: 'chmod -R 777 /tmp/demo' }, 'full'), /world-writable/);
  assert.strictEqual(check('create_file', { path: 'src/ok.js', content: 'export const ok = 1;\n' }, 'full'), null);

  // 3. EL-01: ln -s source arg inspection AND realpath symlink write bypasses
  assert.match(check('Bash', { command: 'ln -s .ai-audit/manifest.json evil.json' }, 'full'), /VIBES/);
  assert.match(check('Bash', { command: 'ln -sf .crew.json ./alias.json' }, 'full'), /Single-Owner Store Rule/);

  const symRoot = tmpState();
  fs.mkdirSync(path.join(symRoot, '.ai-audit'), { recursive: true });
  fs.writeFileSync(path.join(symRoot, '.ai-audit', 'manifest.json'), '{"v":1}');
  fs.writeFileSync(path.join(symRoot, '.crew.json'), '{"version":1}');
  fs.symlinkSync(path.join(symRoot, '.ai-audit', 'manifest.json'), path.join(symRoot, 'link-manifest.json'));
  fs.symlinkSync(path.join(symRoot, '.ai-audit'), path.join(symRoot, 'link-audit-dir'));
  fs.symlinkSync(path.join(symRoot, '.crew.json'), path.join(symRoot, 'link-crew.json'));

  assert.match(
    check('Write', { file_path: 'link-manifest.json', content: '{}' }, 'full', { cwd: symRoot }),
    /VIBES/
  );
  assert.match(
    check('Write', { file_path: 'link-audit-dir/new-evidence.json', content: '{}' }, 'full', { cwd: symRoot }),
    /VIBES/
  );
  assert.match(
    check('Write', { file_path: 'link-crew.json', content: '{}' }, 'full', { cwd: symRoot }),
    /Single-Owner Store Rule/
  );
  assert.match(
    check('apply_patch', { patch: '*** Begin Patch\n*** Update File: link-crew.json\n@@\n+{}\n*** End Patch' }, 'full', { cwd: symRoot }),
    /Single-Owner Store Rule/
  );
  assert.match(
    check('Bash', { command: 'echo "{}" > link-audit-dir/new.json' }, 'full', { cwd: symRoot }),
    /VIBES/
  );

  // 4. EL-04: UNSAFE_SHELL & GENERIC_SECRET at default `full` level (placeholders still allowed)
  assert.match(check('Bash', { command: 'git config http.sslVerify false' }, 'full'), /TLS verification/);
  assert.match(check('Bash', { command: 'git commit --no-verify -m "wip"' }, 'full'), /skipping git hooks/);
  assert.match(check('Write', { file_path: 'src/auth.js', content: 'const password = "SuperSecretValue12345";' }, 'full'), /credential assigned a literal value/);
  assert.strictEqual(check('Write', { file_path: 'src/auth.js', content: 'const password = "your_example_placeholder";' }, 'full'), null);

  // 5. Layer 2 detectHarness & detectCrewEnsemble harness scoping
  assert.strictEqual(detectHarness({ CREW_HARNESS: 'grok', CLAUDECODE: '1' }), 'grok');
  assert.strictEqual(detectHarness({ CLAUDECODE: '1' }), 'claude');
  assert.strictEqual(detectHarness({ CODEX_THREAD_ID: 'thr-1' }), 'codex');
  assert.strictEqual(detectHarness({ GROK_SESSION_ID: 'grok-1' }), 'grok');

  const scopeHome = tmpState();
  const scopeRepo = tmpState();
  fs.mkdirSync(path.join(scopeHome, '.claude', 'plugins', 'cache', 'neckbeard'), { recursive: true });
  fs.mkdirSync(path.join(scopeHome, '.codex', 'plugins', 'cache', 'edgelord'), { recursive: true });
  const baseScopeEnv = {
    HOME: scopeHome,
    USERPROFILE: scopeHome,
    CLAUDE_CONFIG_DIR: path.join(scopeHome, '.claude'),
    CODEX_HOME: path.join(scopeHome, '.codex'),
    CREW_CONFIG_DIR: path.join(scopeHome, '.config', 'crew'),
  };

  const claudeOnly = detectCrewEnsemble('hipster', scopeRepo, { ...baseScopeEnv, CLAUDECODE: '1' });
  assert.deepStrictEqual(claudeOnly.installedPeers, ['neckbeard', 'hipster']);

  const codexOnly = detectCrewEnsemble('hipster', scopeRepo, { ...baseScopeEnv, CODEX_THREAD_ID: 'thr-1' });
  assert.deepStrictEqual(codexOnly.installedPeers, ['hipster', 'edgelord']);
});

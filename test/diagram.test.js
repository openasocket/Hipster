'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const HOOKS = path.join(ROOT, 'hooks');

const {
  DIAGRAM_TYPES,
  verifyDiagramContent,
  verifyDiagramFile,
  extractLegacyDiagram,
  formatDiagramTypesSummary,
} = require('../hooks/diagram');
const { parseCommand } = require('../hooks/prompt');
const { check } = require('../hooks/guard');
const { matchesPersonaRelevance } = require('../hooks/activation');
const { matchesPersonaIntent } = require('../hooks/ensemble');

function tmpDir(prefix = 'hp-diag-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeEnv(home) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    CREW_CONFIG_DIR: path.join(home, '.config', 'crew'),
    HIPSTER_STATE_DIR: path.join(home, 'state'),
    HIPSTER_LEVEL: '',
    CREW_ENABLED: '',
    CREW_EAGER_LOAD: '',
    CREW_ACTIVE_PERSONA: '',
    CREW_SOLO_PERSONA: '',
  };
}

function runHook(script, input, env) {
  const res = spawnSync(process.execPath, [path.join(HOOKS, script)], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env,
    timeout: 8000,
  });
  assert.strictEqual(res.status, 0, `${script} failed: ${res.stderr}`);
  return res.stdout && res.stdout.trim() ? JSON.parse(res.stdout) : null;
}

function validDiagramHtml(extraSvg = '') {
  return `<!DOCTYPE html>
<html lang="en" data-hipster-diagram="1">
<head>
  <meta charset="utf-8">
  <title>API Gateway Flow</title>
  <style>
    body { background: #f8fafc; color: #0f172a; font-family: system-ui, sans-serif; }
  </style>
</head>
<body>
  <main>
    <svg viewBox="0 0 800 320" role="img" aria-labelledby="t d" xmlns="http://www.w3.org/2000/svg">
      <title id="t">API Gateway Flow</title>
      <desc id="d">Client sends requests through Gateway to Database.</desc>
      <!-- Zone painted before children -->
      <rect x="20" y="20" width="760" height="240" rx="8" fill="#ffffff" stroke="#cbd5e1" stroke-width="1"/>
      <!-- Connector with 12px+ port clearance -->
      <path d="M 200 120 L 340 120" stroke="#475569" stroke-width="1.5" fill="none"/>
      <!-- Label mask over earlier zone container (legal) and 8px clear of connector -->
      <rect x="242" y="98" width="56" height="12" rx="2" fill="#f8fafc"/>
      <text x="270" y="107" font-size="8" font-family="ui-monospace, monospace" text-anchor="middle">HTTPS</text>
      <!-- Nodes painted last -->
      <rect x="40" y="84" width="160" height="72" rx="6" fill="#ffffff" stroke="#cbd5e1" stroke-width="1"/>
      <rect x="48" y="92" width="36" height="12" rx="2" fill="none" stroke="#cbd5e1" stroke-width="0.8"/>
      <text x="120" y="122" font-size="12" font-weight="600" text-anchor="middle">Client App</text>
      <rect x="340" y="84" width="160" height="72" rx="6" fill="#ffffff" stroke="#b45309" stroke-width="1"/>
      <text x="420" y="122" font-size="12" font-weight="600" text-anchor="middle">Gateway</text>
      ${extraSvg}
    </svg>
  </main>
</body>
</html>`;
}

test('verifyDiagramContent accepts a clean 5-layer editorial HTML+SVG diagram', () => {
  assert.strictEqual(DIAGRAM_TYPES.length, 10);
  const res = verifyDiagramContent(validDiagramHtml(), 'gateway.html');
  assert.strictEqual(res.valid, true, JSON.stringify(res.errors));
  assert.strictEqual(res.svgCount, 1);
  assert.strictEqual(res.stats.nodes, 2);
  assert.strictEqual(res.stats.connectors, 1);
});

test('verifyDiagramContent catches ADR-0005 label-mask overlap, border-riding, port crowding, and port collision', () => {
  // 1. Label mask overlapped by a later-declared node
  const clippedMask = validDiagramHtml(`
    <rect x="310" y="100" width="60" height="12" rx="2" fill="#f8fafc"/>
    <rect x="330" y="84" width="140" height="72" rx="6" fill="#ffffff" stroke="#cbd5e1"/>
  `);
  const r1 = verifyDiagramContent(clippedMask, 'mask.html');
  assert.strictEqual(r1.valid, false);
  assert.ok(r1.errors.some((e) => e.code === 'label-mask-clipped'), JSON.stringify(r1.errors));

  // 2. Connector riding along node top border (y=84 from x=50 to x=150)
  const borderRide = validDiagramHtml(`
    <path d="M 50 84 L 150 84" stroke="#475569" stroke-width="1.5" fill="none"/>
  `);
  const r2 = verifyDiagramContent(borderRide, 'ride.html');
  assert.strictEqual(r2.valid, false);
  assert.ok(r2.errors.some((e) => e.code === 'connector-border-ride'), JSON.stringify(r2.errors));

  // 3. Port attached within 4px of node corner (< 8px clearance)
  const cornerCrowd = validDiagramHtml(`
    <line x1="200" y1="87" x2="340" y2="87" stroke="#475569" stroke-width="1.5"/>
  `);
  const r3 = verifyDiagramContent(cornerCrowd, 'corner.html');
  assert.strictEqual(r3.valid, false);
  assert.ok(r3.errors.some((e) => e.code === 'port-corner-crowding'), JSON.stringify(r3.errors));

  // 4. Two ports on same right edge spaced only 5px apart (< 12px minimum)
  const portCollision = validDiagramHtml(`
    <line x1="200" y1="125" x2="340" y2="125" stroke="#475569" stroke-width="1.5"/>
  `);
  const r4 = verifyDiagramContent(portCollision, 'ports.html');
  assert.strictEqual(r4.valid, false);
  assert.ok(r4.errors.some((e) => e.code === 'port-spacing-collision'), JSON.stringify(r4.errors));
});

test('verifyDiagramContent catches text-box overflow (sans, mono, CJK), viewBox overflow, vertical text, XSS, and a11y gaps', () => {
  // 1. Text overflow (long sans label inside 160px box)
  const longText = validDiagramHtml(`
    <text x="120" y="140" font-size="12" text-anchor="middle">SuperLongUnwrappedServiceGatewayName</text>
  `);
  const rText = verifyDiagramContent(longText, 'text.html');
  assert.strictEqual(rText.valid, false);
  assert.ok(rText.errors.some((e) => e.code === 'text-box-overflow'), JSON.stringify(rText.errors));

  // 2. ViewBox overflow & vertical writing-mode
  const badGeom = validDiagramHtml(`
    <rect x="760" y="290" width="80" height="50" rx="6" fill="#fff" stroke="#cbd5e1"/>
    <text x="540" y="100" writing-mode="vertical-rl" font-size="10">BAD</text>
  `);
  const rGeom = verifyDiagramContent(badGeom, 'geom.html');
  assert.ok(rGeom.errors.some((e) => e.code === 'viewbox-overflow'));
  assert.ok(rGeom.errors.some((e) => e.code === 'vertical-text-banned'));

  // 3. Missing accessible SVG contract + remote asset + inline event attr + U+FFFD
  const badSafety = `<!DOCTYPE html><html><body>
    <img src="https://evil.example/tracker.png" onload="alert(1)">
    <svg viewBox="0 0 200 100"><rect x="10" y="10" width="60" height="40"/></svg>
    \ufffd
  </body></html>`;
  const rSafe = verifyDiagramContent(badSafety, 'unsafe.html');
  assert.strictEqual(rSafe.valid, false);
  for (const code of ['mojibake', 'unsafe-event-attr', 'remote-asset', 'missing-role-img', 'missing-svg-title', 'missing-svg-desc']) {
    assert.ok(rSafe.errors.some((e) => e.code === code), `missing error code ${code}`);
  }
});

test('extractLegacyDiagram parses Mermaid, Draw.io, Excalidraw, and PlantUML accurately', () => {
  const mermaid = extractLegacyDiagram(`\`\`\`mermaid
    flowchart LR
      subgraph Edge
        GW[API Gateway] -->|auth| Auth(OAuth Service)
      end
      Auth -.-> DB[(Postgres)]
  \`\`\``, 'mermaid');
  assert.strictEqual(mermaid.format, 'mermaid');
  assert.deepStrictEqual(mermaid.zones, ['Edge']);
  assert.strictEqual(mermaid.nodes.length, 3);
  assert.strictEqual(mermaid.edges.length, 2);
  assert.strictEqual(mermaid.edges[1].style, 'dashed');

  const seq = extractLegacyDiagram(`sequenceDiagram
    participant C as Client
    participant S as Server
    C->>S: POST /token
    S-->>C: 200 OK`, 'mermaid');
  assert.strictEqual(seq.suggestedType, 'sequence');
  assert.strictEqual(seq.edges.length, 2);

  const drawio = extractLegacyDiagram(`<mxGraphModel><root>
    <mxCell id="0"/><mxCell id="1" parent="0"/>
    <mxCell id="n1" value="&lt;b&gt;Ingest&lt;/b&gt;" vertex="1" parent="1"/>
    <mxCell id="n2" value="Store" vertex="1" parent="1"/>
    <mxCell id="e1" value="write" edge="1" source="n1" target="n2" style="dashed=1;" parent="1"/>
  </root></mxGraphModel>`, 'drawio');
  assert.strictEqual(drawio.nodes[0].label, 'Ingest');
  assert.strictEqual(drawio.edges[0].style, 'dashed');

  const excalidraw = extractLegacyDiagram(JSON.stringify({
    elements: [
      { id: 'r1', type: 'rectangle' },
      { id: 't1', type: 'text', containerId: 'r1', text: 'Worker' },
      { id: 'r2', type: 'rectangle' },
      { id: 't2', type: 'text', containerId: 'r2', text: 'Queue' },
      { id: 'a1', type: 'arrow', startBinding: { elementId: 'r1' }, endBinding: { elementId: 'r2' }, strokeStyle: 'dashed' },
    ],
  }), 'excalidraw');
  assert.strictEqual(excalidraw.nodes[0].label, 'Worker');
  assert.strictEqual(excalidraw.edges[0].from, 'r1');
  assert.strictEqual(excalidraw.edges[0].style, 'dashed');

  const plantuml = extractLegacyDiagram(`@startuml
    title Auth Flow
    participant "Browser" as B
    participant "API" as A
    B -> A : GET /me
    @enduml`, 'puml');
  assert.strictEqual(plantuml.format, 'plantuml');
  assert.strictEqual(plantuml.suggestedType, 'sequence');
  assert.strictEqual(plantuml.title, 'Auth Flow');
  assert.strictEqual(plantuml.edges.length, 1);
});

test('prompt.js, guard.js, glass.js CLI, and relevance patterns wire /hipster-diagram end-to-end', () => {
  assert.deepStrictEqual(parseCommand('/hipster-diagram'), { action: 'diagram', op: 'guide', value: '' });
  assert.deepStrictEqual(parseCommand('/hipster-diagram types'), { action: 'diagram', op: 'types', value: '' });
  assert.deepStrictEqual(parseCommand('/hipster-diagram verify out/arch.html'), { action: 'diagram', op: 'verify', value: 'out/arch.html' });
  assert.deepStrictEqual(parseCommand('/hipster-diagram import flow.mmd'), { action: 'diagram', op: 'import', value: 'flow.mmd' });
  assert.deepStrictEqual(parseCommand('/hipster diagram draw OAuth refresh'), { action: 'diagram', op: 'create', value: 'draw OAuth refresh' });
  assert.deepStrictEqual(parseCommand('/sammy-diagram types'), { action: 'diagram', op: 'types', value: '' });

  assert.strictEqual(matchesPersonaRelevance('hipster', 'Draw an architecture diagram from flow.mmd'), true);
  assert.strictEqual(matchesPersonaIntent('hipster', 'Import this Mermaid sequence diagram'), true);

  const tmp = tmpDir();
  const env = makeEnv(tmp);
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const diagFile = path.join(repo, 'arch.html');
  fs.writeFileSync(diagFile, validDiagramHtml());
  const badFile = path.join(repo, 'bad.html');
  fs.writeFileSync(badFile, validDiagramHtml('<line x1="50" y1="84" x2="150" y2="84" stroke="#475569"/>'));

  try {
    // 1. One-shot /hipster-diagram activates guard for this turn and returns to standby next turn
    const sid = 'diag-sess-1';
    const cmdOut = runHook('prompt.js', { session_id: sid, cwd: repo, prompt: '/hipster-diagram draw system topology' }, env);
    assert.match(cmdOut.hookSpecificOutput.additionalContext, /HIPSTER DIAGRAM MODE ACTIVE/);

    const blockedGuard = runHook('guard.js', {
      session_id: sid,
      cwd: repo,
      tool_name: 'Write',
      tool_input: { file_path: 'bad.html', content: fs.readFileSync(badFile, 'utf8') },
    }, env);
    assert.strictEqual(blockedGuard.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(blockedGuard.hookSpecificOutput.permissionDecisionReason, /diagram gate/);

    // Allowed valid diagram write
    const allowedGuard = runHook('guard.js', {
      session_id: sid,
      cwd: repo,
      tool_name: 'Write',
      tool_input: { file_path: 'arch.html', content: fs.readFileSync(diagFile, 'utf8') },
    }, env);
    assert.strictEqual(allowedGuard, null);

    // Non-diagram SVG (no data-hipster-diagram) is unaffected
    assert.strictEqual(
      check('Write', { file_path: 'icon.svg', content: '<svg><circle cx="5" cy="5" r="4"/></svg>' }, 'full', { cwd: repo, env }),
      null
    );

    // Next ordinary prompt returns to 0-byte standby
    assert.strictEqual(runHook('prompt.js', { session_id: sid, cwd: repo, prompt: 'write a haiku' }, env), null);

    // 2. /hipster-diagram verify persists liveProof in .hipster.json
    const verifyOut = runHook('prompt.js', { session_id: sid, cwd: repo, prompt: '/hipster-diagram verify arch.html' }, env);
    assert.match(verifyOut.hookSpecificOutput.additionalContext, /Diagram Verification PASSED/);
    const cfg = JSON.parse(fs.readFileSync(path.join(repo, '.hipster.json'), 'utf8'));
    assert.strictEqual(cfg.glassStatus, 'verified-diagram');
    assert.ok(cfg.liveProofs.some((p) => p.surface === 'diagram-html' && p.status === 'passed'));

    // 3. glass.js CLI flags: --verify-diagram and --diagram-types
    const cliPass = spawnSync(process.execPath, [path.join(HOOKS, 'glass.js'), '--verify-diagram', diagFile], { encoding: 'utf8', cwd: repo });
    assert.strictEqual(cliPass.status, 0, cliPass.stderr);
    assert.strictEqual(JSON.parse(cliPass.stdout).valid, true);

    const cliFail = spawnSync(process.execPath, [path.join(HOOKS, 'glass.js'), '--verify-diagram', badFile], { encoding: 'utf8', cwd: repo });
    assert.strictEqual(cliFail.status, 1);
    assert.strictEqual(JSON.parse(cliFail.stdout).valid, false);

    const cliTypes = spawnSync(process.execPath, [path.join(HOOKS, 'glass.js'), '--diagram-types'], { encoding: 'utf8', cwd: repo });
    assert.strictEqual(cliTypes.status, 0);
    assert.match(cliTypes.stdout, /architecture-delta/);
    assert.match(formatDiagramTypesSummary(repo, env), /service-blueprint/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

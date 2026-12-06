'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  evaluateContrastLocal,
  evaluateContrast,
  computeApcaLc,
  lintSvgContent,
  lintSvgPath,
  captureCliProof,
  buildGeneratedVhsTape,
  fitResultWithinBudget,
  DEFAULT_CLI_PROOF_DIR,
  parseCliArgs,
} = require('../engine/contrast-svg-cli');
const { MAX_STDOUT_BYTES } = require('../engine/datasets');

const ROOT = path.join(__dirname, '..');
const ENGINE_PATH = path.join(ROOT, 'engine', 'contrast-svg-cli.js');

const SCRUBBED_KEYS = [
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
];

function makeTmpDir(prefix = 'hp-contrast-test-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeHostileEnv(extra = {}) {
  const env = {
    PATH: process.env.PATH || '',
    HOME: os.homedir(),
    USERPROFILE: os.homedir(),
  };
  for (const key of SCRUBBED_KEYS) {
    env[key] = `hostile-${key.toLowerCase()}-payload`;
  }
  return { ...env, ...extra };
}

function assertEnvScrubbed(childEnv) {
  assert.ok(childEnv && typeof childEnv === 'object', 'expected child env object');
  for (const key of SCRUBBED_KEYS) {
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(childEnv, key),
      false,
      `scrubbed env must omit ${key}`
    );
  }
}

function tryCreateSymlink(target, linkPath, type = 'file') {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'ENOTSUP')) {
      return false;
    }
    throw err;
  }
}

function makeCleanEnv(extra = {}) {
  return {
    PATH: process.env.PATH || '',
    HOME: os.homedir(),
    USERPROFILE: os.homedir(),
    ...extra,
  };
}

function runEngineCli(args, env = makeCleanEnv()) {
  return spawnSync(process.execPath, [ENGINE_PATH, ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 15000,
    shell: false,
  });
}

// ---------------------------------------------------------------------------
// 1. Golden WCAG 2.2 AA/AAA + APCA Lc Contrast Vectors & Alpha Compositing
// ---------------------------------------------------------------------------

test('golden WCAG 2.2 AA/AAA + APCA Lc vectors and translucent alpha compositing', () => {
  const blackOnWhite = evaluateContrastLocal({
    foreground: '#000000',
    background: '#ffffff',
    fontSize: 16,
    fontWeight: 400,
  });
  assert.strictEqual(blackOnWhite.ok, true);
  assert.strictEqual(blackOnWhite.pass, true);
  assert.strictEqual(blackOnWhite.wcag.ratio, 21);
  assert.strictEqual(blackOnWhite.wcag.aa, true);
  assert.strictEqual(blackOnWhite.wcag.aaa, true);
  assert.strictEqual(blackOnWhite.apca.polarity, 'dark-on-light');
  assert.ok(blackOnWhite.apca.lc >= 105, `expected APCA Lc >= 105, got ${blackOnWhite.apca.lc}`);
  assert.strictEqual(blackOnWhite.apca.pass, true);

  const whiteOnBlue = evaluateContrastLocal({
    foreground: '#ffffff',
    background: '#1d4ed8',
    fontSize: 16,
    fontWeight: 400,
  });
  assert.strictEqual(whiteOnBlue.ok, true);
  assert.strictEqual(whiteOnBlue.pass, true);
  assert.strictEqual(whiteOnBlue.wcag.ratio, 6.7);
  assert.strictEqual(whiteOnBlue.wcag.aa, true);
  assert.strictEqual(whiteOnBlue.wcag.aaa, false);
  assert.strictEqual(whiteOnBlue.apca.polarity, 'light-on-dark');
  assert.ok(whiteOnBlue.apca.lc <= -85, `expected APCA Lc <= -85, got ${whiteOnBlue.apca.lc}`);
  assert.strictEqual(whiteOnBlue.apca.pass, true);

  const translucentFail = evaluateContrastLocal({
    foreground: 'rgba(255,255,255,0.2)',
    background: '#1d4ed8',
    fontSize: 16,
    fontWeight: 400,
  });
  assert.strictEqual(translucentFail.resolved.alphaComposited, true);
  assert.strictEqual(translucentFail.pass, false);
  assert.strictEqual(translucentFail.wcag.aa, false);
  assert.ok(translucentFail.wcag.ratio < 2.0, `expected WCAG ratio < 2.0, got ${translucentFail.wcag.ratio}`);
  assert.strictEqual(translucentFail.apca.pass, false);
  assert.ok(translucentFail.apca.absLc < 15, `expected APCA |Lc| < 15, got ${translucentFail.apca.absLc}`);
  assert.strictEqual(Math.round(computeApcaLc('#000000', '#ffffff')), 106);

  const cliPass = runEngineCli(['--contrast', '#ffffff', '#1d4ed8', '--no-crew', '--json']);
  assert.strictEqual(cliPass.status, 0, cliPass.stderr);
  assert.ok(Buffer.byteLength(cliPass.stdout, 'utf8') <= MAX_STDOUT_BYTES);
  const cliPassJson = JSON.parse(cliPass.stdout);
  assert.strictEqual(cliPassJson.pass, true);
  assert.strictEqual(cliPassJson.wcag.ratio, 6.7);

  const cliFail = runEngineCli(['--contrast', 'rgba(255,255,255,0.2)', '#1d4ed8', '--no-crew', '--json']);
  assert.strictEqual(cliFail.status, 1, cliFail.stderr);
  assert.ok(Buffer.byteLength(cliFail.stdout, 'utf8') <= MAX_STDOUT_BYTES);
  const cliFailJson = JSON.parse(cliFail.stdout);
  assert.strictEqual(cliFailJson.pass, false);
  assert.strictEqual(cliFailJson.resolved.alphaComposited, true);
});

// ---------------------------------------------------------------------------
// 2. Mock crew tool run apca_wcag_contrast + Local Fallback & --enclave
// ---------------------------------------------------------------------------

test('mock crew apca_wcag_contrast enforces shell:false + scrubbed env and matches local fallback parity', () => {
  const localRef = evaluateContrastLocal({
    foreground: '#ffffff',
    background: '#1d4ed8',
    fontSize: 16,
    fontWeight: 400,
  });

  const calls = [];
  const foundryRes = evaluateContrast({
    foreground: '#ffffff',
    background: '#1d4ed8',
    fontSize: 16,
    fontWeight: 400,
    crewBin: '/mock/crew',
    env: makeHostileEnv(),
    includeDefaultDirs: false,
    spawnSync(bin, args, opts) {
      calls.push({ bin, args, opts });
      return {
        status: 0,
        stdout: JSON.stringify({
          pass: true,
          wcag: { ratio: localRef.wcag.ratio, aa: true, aaa: false },
          apca: { lc: localRef.apca.lc, pass: true },
        }),
        stderr: '',
      };
    },
  });

  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].bin, '/mock/crew');
  assert.deepStrictEqual(calls[0].args.slice(0, 4), ['tool', 'run', 'apca_wcag_contrast', '--input-json']);
  const sentInput = JSON.parse(calls[0].args[4]);
  assert.strictEqual(sentInput.foreground, '#ffffff');
  assert.strictEqual(sentInput.background, '#1d4ed8');
  assert.strictEqual(sentInput.fontSize, 16);
  assert.strictEqual(sentInput.fontWeight, 400);
  assert.strictEqual(calls[0].opts.shell, false);
  assertEnvScrubbed(calls[0].opts.env);

  assert.strictEqual(foundryRes.source, 'crew-foundry');
  assert.strictEqual(foundryRes.pass, true);
  assert.strictEqual(foundryRes.wcag.ratio, localRef.wcag.ratio);
  assert.strictEqual(foundryRes.apca.lc, localRef.apca.lc);

  const failedCrewRes = evaluateContrast({
    foreground: '#ffffff',
    background: '#1d4ed8',
    crewBin: '/mock/crew',
    env: makeHostileEnv(),
    includeDefaultDirs: false,
    spawnSync() {
      return { status: 1, stdout: '', stderr: 'crew unavailable' };
    },
  });
  assert.strictEqual(failedCrewRes.source, 'local-fallback');
  assert.strictEqual(failedCrewRes.fallbackReason, 'crew-tool-failed');
  assert.strictEqual(failedCrewRes.wcag.ratio, localRef.wcag.ratio);
  assert.strictEqual(failedCrewRes.apca.lc, localRef.apca.lc);

  const invalidJsonRes = evaluateContrast({
    foreground: '#ffffff',
    background: '#1d4ed8',
    crewBin: '/mock/crew',
    env: makeHostileEnv(),
    includeDefaultDirs: false,
    spawnSync() {
      return { status: 0, stdout: 'not-valid-json', stderr: '' };
    },
  });
  assert.strictEqual(invalidJsonRes.source, 'local-fallback');
  assert.strictEqual(invalidJsonRes.fallbackReason, 'crew-invalid-json');

  let enclaveCalled = false;
  const enclaveFlagRes = evaluateContrast({
    foreground: '#ffffff',
    background: '#1d4ed8',
    enclave: true,
    crewBin: '/mock/crew',
    env: makeHostileEnv(),
    spawnSync() {
      enclaveCalled = true;
      return { status: 0, stdout: '{}', stderr: '' };
    },
  });
  assert.strictEqual(enclaveCalled, false);
  assert.strictEqual(enclaveFlagRes.source, 'local-fallback');
  assert.strictEqual(enclaveFlagRes.fallbackReason, 'enclave-mode');

  const enclaveEnvRes = evaluateContrast({
    foreground: '#ffffff',
    background: '#1d4ed8',
    crewBin: '/mock/crew',
    env: makeHostileEnv({ CREW_ENCLAVE: '1' }),
    spawnSync() {
      enclaveCalled = true;
      return { status: 0, stdout: '{}', stderr: '' };
    },
  });
  assert.strictEqual(enclaveCalled, false);
  assert.strictEqual(enclaveEnvRes.fallbackReason, 'enclave-mode');
});

// ---------------------------------------------------------------------------
// 3. SVG Linter Hostile Red-Team Payloads + Passing All assets/*.svg
// ---------------------------------------------------------------------------

test('SVG linter rejects hostile XML/XSS/XXE payloads while passing all assets/*.svg', () => {
  const scriptRes = lintSvgContent(
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect width="10" height="10"/></svg>',
    'script.svg'
  );
  assert.strictEqual(scriptRes.pass, false);
  assert.strictEqual(scriptRes.securityPass, false);
  assert.ok(scriptRes.findings.some((f) => f.rule === 'svg-forbidden-script'));

  const nsScriptRes = lintSvgContent(
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg"><svg:script>evil()</svg:script></svg>',
    'ns-script.svg'
  );
  assert.strictEqual(nsScriptRes.pass, false);
  assert.strictEqual(nsScriptRes.securityPass, false);
  assert.ok(nsScriptRes.findings.some((f) => f.rule === 'svg-forbidden-script'));

  const eventRes = lintSvgContent(
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><circle cx="5" cy="5" r="4" onclick="evil()"/></svg>',
    'event.svg'
  );
  assert.strictEqual(eventRes.pass, false);
  assert.strictEqual(eventRes.securityPass, false);
  assert.ok(eventRes.findings.filter((f) => f.rule === 'svg-forbidden-event-handler').length >= 2);

  const jsUriRes = lintSvgContent(
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><a href="javascript:alert(1)"><use xlink:href="&#x6a;avascript:alert(2)"/></a></svg>',
    'js-uri.svg'
  );
  assert.strictEqual(jsUriRes.pass, false);
  assert.strictEqual(jsUriRes.securityPass, false);
  assert.ok(jsUriRes.findings.some((f) => f.rule === 'svg-forbidden-uri'));

  const dataHtmlRes = lintSvgContent(
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:text/html,&lt;script&gt;x&lt;/script&gt;"/></svg>',
    'data-html.svg'
  );
  assert.strictEqual(dataHtmlRes.pass, false);
  assert.strictEqual(dataHtmlRes.securityPass, false);
  assert.ok(dataHtmlRes.findings.some((f) => f.rule === 'svg-forbidden-uri'));

  const xxeRes = lintSvgContent(
    '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"><text>&amp;</text></svg>',
    'xxe.svg'
  );
  assert.strictEqual(xxeRes.pass, false);
  assert.strictEqual(xxeRes.securityPass, false);
  assert.ok(xxeRes.findings.some((f) => f.rule === 'svg-forbidden-doctype-entity'));

  // Hostile SMIL ;javascript:, bare DOCTYPE / <!GARBAGE>, <foreignObject>/<iframe srcdoc>, and <set attributeName="onload">
  const smilJsRes = lintSvgContent(
    '<svg xmlns="http://www.w3.org/2000/svg"><a href="#"><animate attributeName="href" values="#;javascript:alert(1)" dur="1s" fill="freeze"/></a></svg>',
    'smil-js.svg'
  );
  assert.strictEqual(smilJsRes.pass, false);
  assert.ok(smilJsRes.findings.some((f) => f.rule === 'svg-forbidden-uri'));

  const bareDoctypeRes = lintSvgContent('<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"/>', 'bare-doctype.svg');
  assert.strictEqual(bareDoctypeRes.pass, false);
  assert.ok(bareDoctypeRes.findings.some((f) => f.rule === 'svg-forbidden-doctype-entity'));

  const bogusDeclRes = lintSvgContent('<!GARBAGE ><svg xmlns="http://www.w3.org/2000/svg"/>', 'bogus-decl.svg');
  assert.strictEqual(bogusDeclRes.pass, false);
  assert.ok(bogusDeclRes.findings.some((f) => f.rule === 'svg-xml-malformed-decl'));

  const foreignObjRes = lintSvgContent(
    '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject width="100" height="100"><iframe xmlns="http://www.w3.org/1999/xhtml" srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"/></foreignObject></svg>',
    'foreign-obj.svg'
  );
  assert.strictEqual(foreignObjRes.pass, false);
  assert.ok(foreignObjRes.findings.some((f) => f.rule === 'svg-forbidden-element'));
  assert.ok(foreignObjRes.findings.some((f) => f.rule === 'svg-forbidden-srcdoc'));

  const smilOnRes = lintSvgContent(
    '<svg xmlns="http://www.w3.org/2000/svg"><set attributeName="onload" to="alert(1)"/></svg>',
    'smil-on.svg'
  );
  assert.strictEqual(smilOnRes.pass, false);
  assert.ok(smilOnRes.findings.some((f) => f.rule === 'svg-forbidden-event-handler'));

  const smilEntityOnRes = lintSvgContent(
    '<svg xmlns="http://www.w3.org/2000/svg"><set attributeName="&#x6f;nload" to="alert(1)"/></svg>',
    'smil-entity-on.svg'
  );
  assert.strictEqual(smilEntityOnRes.pass, false);
  assert.ok(smilEntityOnRes.findings.some((f) => f.rule === 'svg-forbidden-event-handler'));

  const unescapedTextRes = lintSvgContent(
    '<svg xmlns="http://www.w3.org/2000/svg"><text>A & B</text></svg>',
    'unescaped-text.svg'
  );
  assert.strictEqual(unescapedTextRes.pass, false);
  assert.strictEqual(unescapedTextRes.validXml, false);
  assert.ok(unescapedTextRes.findings.some((f) => f.rule === 'svg-xml-unescaped-char'));

  const unescapedAttrRes = lintSvgContent(
    '<svg xmlns="http://www.w3.org/2000/svg" title="A & B"><rect width="4" height="4"/></svg>',
    'unescaped-attr.svg'
  );
  assert.strictEqual(unescapedAttrRes.pass, false);
  assert.strictEqual(unescapedAttrRes.validXml, false);
  assert.ok(unescapedAttrRes.findings.some((f) => f.rule === 'svg-xml-unescaped-char'));

  const mismatchRes = lintSvgContent(
    '<svg xmlns="http://www.w3.org/2000/svg"><g><rect width="10" height="10"/></svg>',
    'mismatch.svg'
  );
  assert.strictEqual(mismatchRes.pass, false);
  assert.strictEqual(mismatchRes.validXml, false);
  assert.ok(mismatchRes.findings.some((f) => f.rule === 'svg-xml-tag-mismatch'));

  const unclosedRes = lintSvgContent(
    '<svg xmlns="http://www.w3.org/2000/svg"><g>',
    'unclosed.svg'
  );
  assert.strictEqual(unclosedRes.pass, false);
  assert.strictEqual(unclosedRes.validXml, false);
  assert.ok(unclosedRes.findings.some((f) => f.rule === 'svg-xml-unclosed-tag'));

  const assetsAudit = lintSvgPath('assets', { root: ROOT, disableSvgo: true });
  assert.strictEqual(assetsAudit.pass, true);
  assert.ok(assetsAudit.counts.filesChecked >= 12, `expected >= 12 assets/*.svg, got ${assetsAudit.counts.filesChecked}`);
  assert.strictEqual(assetsAudit.counts.filesFailed, 0);
  assert.strictEqual(assetsAudit.counts.totalFindings, 0);

  const badgeCli = runEngineCli(['--lint-svg', 'assets/badge.svg', '--no-svgo', '--json']);
  assert.strictEqual(badgeCli.status, 0, badgeCli.stderr);
  assert.ok(Buffer.byteLength(badgeCli.stdout, 'utf8') <= MAX_STDOUT_BYTES);
  const badgeJson = JSON.parse(badgeCli.stdout);
  assert.strictEqual(badgeJson.pass, true);
  assert.strictEqual(badgeJson.counts.filesPassed, 1);
});

// ---------------------------------------------------------------------------
// 4. SVG Linter svgo Integration & Symlink Containment
// ---------------------------------------------------------------------------

test('SVG linter runs svgo with shell:false + scrubbed env, respects dry-check vs --fix, and rejects symlinks', () => {
  const tmpDir = makeTmpDir('hp-svg-svgo-');
  try {
    const iconPath = path.join(tmpDir, 'icon.svg');
    const originalSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">   <path d="M2 2h20v20H2z" />   </svg>';
    const optimizedSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M2 2h20v20H2z"/></svg>';
    fs.writeFileSync(iconPath, originalSvg, 'utf8');

    const dryCalls = [];
    const dryRes = lintSvgPath('icon.svg', {
      root: tmpDir,
      fix: false,
      svgoBin: '/mock/svgo',
      env: makeHostileEnv(),
      includeDefaultDirs: false,
      spawnSync(bin, args, opts) {
        dryCalls.push({ bin, args, opts });
        return { status: 0, stdout: optimizedSvg, stderr: '' };
      },
    });
    assert.strictEqual(dryCalls.length, 1);
    assert.strictEqual(dryCalls[0].bin, '/mock/svgo');
    assert.deepStrictEqual(dryCalls[0].args, ['-i', iconPath, '-o', '-']);
    assert.strictEqual(dryCalls[0].opts.shell, false);
    assertEnvScrubbed(dryCalls[0].opts.env);
    assert.strictEqual(dryRes.pass, true);
    assert.strictEqual(dryRes.files[0].svgo.status, 'optimizable');
    assert.strictEqual(dryRes.files[0].svgo.fixed, false);
    assert.strictEqual(fs.readFileSync(iconPath, 'utf8'), originalSvg);

    const hostileFixRes = lintSvgPath('icon.svg', {
      root: tmpDir,
      fix: true,
      svgoBin: '/mock/svgo',
      env: makeHostileEnv(),
      includeDefaultDirs: false,
      spawnSync() {
        return {
          status: 0,
          stdout: '<svg xmlns="http://www.w3.org/2000/svg"><script>evil()</script></svg>',
          stderr: '',
        };
      },
    });
    assert.strictEqual(hostileFixRes.pass, false);
    assert.strictEqual(hostileFixRes.files[0].svgo.status, 'svgo-postcheck-failed');
    assert.strictEqual(hostileFixRes.files[0].svgo.fixed, false);
    assert.strictEqual(fs.readFileSync(iconPath, 'utf8'), originalSvg);

    const fixRes = lintSvgPath('icon.svg', {
      root: tmpDir,
      fix: true,
      svgoBin: '/mock/svgo',
      env: makeHostileEnv(),
      includeDefaultDirs: false,
      spawnSync() {
        return { status: 0, stdout: optimizedSvg, stderr: '' };
      },
    });
    assert.strictEqual(fixRes.pass, true);
    assert.strictEqual(fixRes.files[0].svgo.status, 'fixed');
    assert.strictEqual(fixRes.files[0].svgo.fixed, true);
    assert.strictEqual(fixRes.counts.filesOptimized, 1);
    assert.strictEqual(fs.readFileSync(iconPath, 'utf8'), optimizedSvg);

    const symSvg = path.join(tmpDir, 'sym-icon.svg');
    if (tryCreateSymlink(iconPath, symSvg, 'file')) {
      assert.throws(() => lintSvgPath('sym-icon.svg', { root: tmpDir, disableSvgo: true }), { code: 'ESYMLINK' });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. CLI Proof Capture, Containment, Recorders & <= 8192 Byte JSON Cap
// ---------------------------------------------------------------------------

test('CLI proof capture persists verbatim logs under .local/live-glass/cli-proofs/, enforces shell:false + scrubbed env, and caps JSON stdout <= 8192 bytes', () => {
  const tmpDir = makeTmpDir('hp-cli-proof-');
  try {
    const passProof = captureCliProof({
      cmd: process.execPath,
      args: ['-e', 'process.stdout.write("hello-proof\\n"); process.stderr.write("warn-proof\\n");'],
      root: tmpDir,
      runId: 'unit-pass-1',
      disableRecorder: true,
      env: makeHostileEnv(),
      includeDefaultDirs: false,
    });
    assert.strictEqual(passProof.ok, true);
    assert.strictEqual(passProof.pass, true);
    assert.strictEqual(passProof.status, 'passed');
    assert.strictEqual(passProof.recorder, 'direct-spawnSync');
    assert.strictEqual(passProof.exitCode, 0);
    assert.strictEqual(typeof passProof.latencyMs, 'number');
    assert.ok(passProof.latencyMs >= 0);
    assert.strictEqual(passProof.doherty.thresholdMs, 400);

    const runDir = path.join(tmpDir, DEFAULT_CLI_PROOF_DIR, 'unit-pass-1');
    assert.strictEqual(fs.readFileSync(path.join(runDir, 'stdout.log'), 'utf8'), 'hello-proof\n');
    assert.strictEqual(fs.readFileSync(path.join(runDir, 'stderr.log'), 'utf8'), 'warn-proof\n');
    const persisted = JSON.parse(fs.readFileSync(path.join(runDir, 'proof.json'), 'utf8'));
    assert.strictEqual(persisted.exitCode, 0);
    assert.strictEqual(persisted.artifacts.proofJson, `${DEFAULT_CLI_PROOF_DIR}/unit-pass-1/proof.json`);

    const failProof = captureCliProof({
      cmd: process.execPath,
      args: ['-e', 'process.stderr.write("boom\\n"); process.exit(7);'],
      root: tmpDir,
      runId: 'unit-fail-7',
      disableRecorder: true,
      env: makeHostileEnv(),
      includeDefaultDirs: false,
    });
    assert.strictEqual(failProof.pass, false);
    assert.strictEqual(failProof.status, 'failed');
    assert.strictEqual(failProof.exitCode, 7);

    // Mock direct, vhs (tape + generated), and asciinema spawnSync invocations
    const mockCalls = [];
    const tapePath = path.join(tmpDir, 'demo.tape');
    fs.writeFileSync(tapePath, 'Output demo.gif\nType "echo ok"\nEnter\n', 'utf8');

    captureCliProof({
      cmd: 'echo',
      args: ['hello'],
      root: tmpDir,
      runId: 'mock-direct',
      recorder: 'direct',
      env: makeHostileEnv(),
      includeDefaultDirs: false,
      spawnSync(bin, args, opts) {
        mockCalls.push({ mode: 'direct', bin, args, opts });
        return { status: 0, stdout: 'hello\n', stderr: '' };
      },
    });

    captureCliProof({
      tape: 'demo.tape',
      root: tmpDir,
      runId: 'mock-vhs-tape',
      recorder: 'vhs',
      vhsBin: '/mock/vhs',
      env: makeHostileEnv(),
      includeDefaultDirs: false,
      spawnSync(bin, args, opts) {
        mockCalls.push({ mode: 'vhs-tape', bin, args, opts });
        return { status: 0, stdout: 'recorded', stderr: '' };
      },
    });

    captureCliProof({
      cmd: 'node',
      args: ['-v'],
      root: tmpDir,
      runId: 'mock-asciinema',
      recorder: 'asciinema',
      asciinemaBin: '/mock/asciinema',
      env: makeHostileEnv(),
      includeDefaultDirs: false,
      spawnSync(bin, args, opts) {
        mockCalls.push({ mode: 'asciinema', bin, args, opts });
        return { status: 0, stdout: 'casted', stderr: '' };
      },
    });

    assert.strictEqual(mockCalls.length, 3);
    for (const call of mockCalls) {
      assert.strictEqual(call.opts.shell, false, `${call.mode} must use shell: false`);
      assertEnvScrubbed(call.opts.env);
    }
    assert.strictEqual(mockCalls[1].bin, '/mock/vhs');
    assert.strictEqual(mockCalls[2].bin, '/mock/asciinema');
    assert.strictEqual(mockCalls[2].args[0], 'rec');

    // Reject newline injection in generated VHS .tape files
    assert.throws(
      () => buildGeneratedVhsTape('echo', ['ok\nEnter\nType "id"'], '/tmp/out.gif'),
      { code: 'INVALID_ARGS' }
    );

    // Reject pre-planted symlink inside existing runDir before asciinema runs
    const preRunDir = path.join(tmpDir, DEFAULT_CLI_PROOF_DIR, 'preplanted-sym');
    fs.mkdirSync(preRunDir, { recursive: true });
    const outsideCastTarget = path.join(tmpDir, 'outside-target.cast');
    fs.writeFileSync(outsideCastTarget, 'untouched', 'utf8');
    if (tryCreateSymlink(outsideCastTarget, path.join(preRunDir, 'session.cast'), 'file')) {
      let asciinemaInvoked = false;
      assert.throws(
        () => captureCliProof({
          cmd: 'node',
          args: ['-v'],
          root: tmpDir,
          runId: 'preplanted-sym',
          recorder: 'asciinema',
          asciinemaBin: '/mock/asciinema',
          includeDefaultDirs: false,
          spawnSync() {
            asciinemaInvoked = true;
            return { status: 0, stdout: '', stderr: '' };
          },
        }),
        { code: 'ESYMLINK' }
      );
      assert.strictEqual(asciinemaInvoked, false);
    }

    // Containment: PATH_ESCAPE and ESYMLINK
    assert.throws(
      () => captureCliProof({
        cmd: 'node',
        args: ['-v'],
        root: tmpDir,
        artifactDir: '../../escape',
        disableRecorder: true,
      }),
      { code: 'PATH_ESCAPE' }
    );

    const realTargetDir = path.join(tmpDir, 'real-proof-root');
    fs.mkdirSync(realTargetDir, { recursive: true });
    const symArtDir = path.join(tmpDir, 'sym-proofs');
    if (tryCreateSymlink(realTargetDir, symArtDir, 'dir')) {
      assert.throws(
        () => captureCliProof({
          cmd: 'node',
          args: ['-v'],
          root: tmpDir,
          artifactDir: 'sym-proofs',
          disableRecorder: true,
        }),
        { code: 'ESYMLINK' }
      );
    }

    // CLI stdout <= 8192 byte cap with huge multibyte UTF-8 output + 300-file SVG stress
    const hugeCli = runEngineCli([
      '--cli-proof',
      '--cmd',
      process.execPath,
      '--args-json',
      JSON.stringify(['-e', 'process.stdout.write("🔥".repeat(8000))']),
      '--root',
      tmpDir,
      '--run-id',
      'huge-utf8',
      '--no-recorder',
      '--json',
    ]);
    assert.strictEqual(hugeCli.status, 0, hugeCli.stderr);
    const hugeBytes = Buffer.byteLength(hugeCli.stdout, 'utf8');
    assert.ok(hugeBytes <= MAX_STDOUT_BYTES, `CLI stdout ${hugeBytes} exceeds ${MAX_STDOUT_BYTES}`);
    const parsedHuge = JSON.parse(hugeCli.stdout);
    assert.strictEqual(parsedHuge.pass, true);
    assert.ok(parsedHuge.stdoutBytes >= 32000);

    const stressFiles = Array.from({ length: 300 }, (_, i) => ({
      file: `icons/icon-🔥-${i}.svg`,
      pass: false,
      validXml: false,
      securityPass: false,
      bytes: 128,
      findings: [{ rule: 'svg-forbidden-script', category: 'security', severity: 'error', message: '🔥'.repeat(80) }],
      summary: { totalFindings: 1, xmlErrors: 0, securityErrors: 1 },
    }));
    const fitted = fitResultWithinBudget(
      {
        schemaVersion: 1,
        capability: 'lint-svg',
        ok: true,
        pass: false,
        counts: { filesChecked: 300, filesPassed: 0, filesFailed: 300, totalFindings: 300, xmlErrors: 0, securityErrors: 300 },
        files: stressFiles,
      },
      MAX_STDOUT_BYTES - 1
    );
    assert.ok(Buffer.byteLength(fitted.json + '\n', 'utf8') <= MAX_STDOUT_BYTES);
    assert.strictEqual(fitted.payload.truncated, true);
    assert.strictEqual(fitted.payload.counts.filesFailed, 300);

    const parsedCliArgs = parseCliArgs(['--contrast', '#000', '#fff', '--json']);
    assert.strictEqual(parsedCliArgs.mode, 'contrast');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

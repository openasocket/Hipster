'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const HOOKS_DIR = path.join(ROOT, 'hooks');
const ENGINE_DIR = path.join(ROOT, 'engine');
const FAKE_AWS_KEY = 'AKIA' + '1234567890ABCDEF';

function walkFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...walkFiles(abs));
    } else if (ent.isFile()) {
      out.push(abs);
    }
  }
  return out;
}

function makeStandaloneEnv(extra = {}) {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hipster-budget-standby-'));
  const env = {
    ...process.env,
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    CREW_CONFIG_DIR: path.join(tmpHome, '.config', 'crew'),
    HIPSTER_STATE_DIR: path.join(tmpHome, 'state'),
  };
  for (const key of [
    'CREW_ACTIVE_PERSONA',
    'CREW_SOLO_PERSONA',
    'CREW_ENABLED',
    'CREW_EAGER_LOAD',
    'HIPSTER_LEVEL',
    'HIPSTER_AUTO_ACTIVATE',
    'HIPSTER_GUARD',
    'HIPSTER_SUBAGENTS',
    'CREW_SESSION_STATE_DIR',
  ]) {
    delete env[key];
  }
  Object.assign(env, extra);
  return { tmpHome, env };
}

test('every skills/*/SKILL.md declares single-line description <= 140 UTF-8 bytes, disable-model-invocation: true, and sibling agents/openai.yaml policy', () => {
  const skillsRoot = path.join(ROOT, 'skills');
  const skillDirs = fs.readdirSync(skillsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
  assert.ok(skillDirs.length > 0, 'skills/ must contain at least one skill directory');

  for (const ent of skillDirs) {
    const skillDir = path.join(skillsRoot, ent.name);
    const skillPath = path.join(skillDir, 'SKILL.md');
    const openaiYamlPath = path.join(skillDir, 'agents', 'openai.yaml');

    assert.strictEqual(fs.existsSync(skillPath), true, `skills/${ent.name}/SKILL.md must exist`);
    const raw = fs.readFileSync(skillPath, 'utf8');
    const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    assert.ok(fmMatch, `skills/${ent.name}/SKILL.md missing YAML frontmatter`);

    const fmLines = fmMatch[1].split(/\r?\n/);
    const descIndices = [];
    for (let i = 0; i < fmLines.length; i += 1) {
      if (/^description:\s*/.test(fmLines[i])) descIndices.push(i);
    }
    assert.strictEqual(descIndices.length, 1, `skills/${ent.name}/SKILL.md must declare description exactly once`);

    const descIdx = descIndices[0];
    const descValueRaw = fmLines[descIdx].replace(/^description:\s*/, '').trim();
    assert.ok(descValueRaw.length > 0, `skills/${ent.name}/SKILL.md description must be non-empty`);
    assert.ok(!/^[>|][+-]?$/.test(descValueRaw), `skills/${ent.name}/SKILL.md description must be single-line (no YAML block scalar)`);
    if (descIdx + 1 < fmLines.length) {
      assert.ok(!/^[ \t]+\S/.test(fmLines[descIdx + 1]), `skills/${ent.name}/SKILL.md description must not wrap onto indented continuation lines`);
    }

    let descText = descValueRaw;
    if ((descText.startsWith('"') && descText.endsWith('"')) || (descText.startsWith("'") && descText.endsWith("'"))) {
      descText = descText.slice(1, -1);
    }
    assert.ok(descText.length > 0 && !/[\r\n]/.test(descText), `skills/${ent.name}/SKILL.md description must be single-line`);
    const descBytes = Buffer.byteLength(descText, 'utf8');
    assert.ok(
      descBytes <= 140,
      `skills/${ent.name}/SKILL.md description is ${descBytes} UTF-8 bytes (limit 140)`
    );

    assert.match(
      fmMatch[1],
      /^disable-model-invocation:\s*true$/m,
      `skills/${ent.name}/SKILL.md must set disable-model-invocation: true`
    );

    assert.strictEqual(fs.existsSync(openaiYamlPath), true, `skills/${ent.name}/agents/openai.yaml must exist`);
    const yamlRaw = fs.readFileSync(openaiYamlPath, 'utf8');
    assert.match(
      yamlRaw,
      /^policy:\s*\r?\n(?:[ \t]+[^\r\n]*\r?\n)*?[ \t]+allow_implicit_invocation:\s*false\s*$/m,
      `skills/${ent.name}/agents/openai.yaml must set policy.allow_implicit_invocation: false`
    );
  }
});

test('all files under skills/, agents/, rules/, and AGENTS.md stay <= 24576 bytes with zero embedded > 16 KiB CSV/JSON datasets', () => {
  const targets = [
    ...walkFiles(path.join(ROOT, 'skills')),
    ...walkFiles(path.join(ROOT, 'agents')),
    ...walkFiles(path.join(ROOT, 'rules')),
    path.join(ROOT, 'AGENTS.md'),
  ];
  assert.ok(targets.length > 0, 'expected files under skills/, agents/, rules/, and AGENTS.md');

  const fencedDatasetRe = /^```[ \t]*(json|csv)\b[^\n]*\r?\n([\s\S]*?)^```/gmi;

  for (const abs of targets) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, '/');
    const statSize = fs.statSync(abs).size;
    const raw = fs.readFileSync(abs, 'utf8');
    const utf8Bytes = Buffer.byteLength(raw, 'utf8');

    assert.ok(statSize <= 24576, `${rel} exceeds 24576 byte ceiling (${statSize} bytes)`);
    assert.ok(utf8Bytes <= 24576, `${rel} exceeds 24576 UTF-8 byte ceiling (${utf8Bytes} bytes)`);

    const ext = path.extname(abs).toLowerCase();
    if (ext === '.csv' || ext === '.json') {
      assert.ok(statSize <= 16384, `${rel} dataset file exceeds 16384 byte ceiling (${statSize} bytes)`);
    }

    fencedDatasetRe.lastIndex = 0;
    let match;
    while ((match = fencedDatasetRe.exec(raw)) !== null) {
      const blockBytes = Buffer.byteLength(match[2], 'utf8');
      assert.ok(
        blockBytes <= 16384,
        `${rel} contains embedded ${match[1]} block of ${blockBytes} bytes (limit 16384)`
      );
    }
  }
});

test('standby hooks emit exact 0 bytes on Startup, ordinary prompts, generic subagents, and guard', () => {
  const { tmpHome, env } = makeStandaloneEnv();
  try {
    const sid = 'standby-budget-sess';
    const cases = [
      ['session-start.js', { session_id: sid, cwd: tmpHome, source: 'startup' }],
      ['prompt.js', { session_id: sid, cwd: tmpHome, prompt: 'refactor the pagination helper in src/list.js' }],
      ['prompt.js', { session_id: sid, cwd: tmpHome, prompt: 'improve mobile layout contrast and spacing' }],
      ['subagent-start.js', { session_id: sid, cwd: tmpHome, agent_type: 'Explore' }],
      ['subagent-start.js', { session_id: sid, cwd: tmpHome }],
      ['guard.js', { session_id: sid, cwd: tmpHome, tool_name: 'Write', tool_input: { file_path: 'src/app.js', content: `const k = "${FAKE_AWS_KEY}";` } }],
      ['guard.js', { session_id: sid, cwd: tmpHome, tool_name: 'Edit', tool_input: { file_path: 'src/app.js', old_string: 'a', new_string: 'b' } }],
      ['guard.js', { session_id: sid, cwd: tmpHome, tool_name: 'Bash', tool_input: { command: 'npm test' } }],
    ];

    for (const [script, payload] of cases) {
      const res = spawnSync(process.execPath, [path.join(HOOKS_DIR, script)], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        env,
        timeout: 8000,
        shell: false,
      });
      assert.strictEqual(res.status, 0, `${script} failed in standby: ${res.stderr}`);
      assert.strictEqual(Buffer.byteLength(res.stdout || '', 'utf8'), 0, `${script} must emit 0 stdout bytes in standby`);
      assert.strictEqual(Buffer.byteLength(res.stderr || '', 'utf8'), 0, `${script} must emit 0 stderr bytes in standby`);
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('all 6 engine/*.js CLI entries enforce <= 8192 UTF-8 byte default JSON output cap', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hipster-engine-cap-'));
  try {
    const htmlPath = path.join(tmpDir, 'sample.html');
    fs.writeFileSync(
      htmlPath,
      '<!DOCTYPE html><html lang="en"><head><title>Sample</title></head><body><main><h1>Hello</h1><p>Body copy</p></main></body></html>\n',
      'utf8'
    );
    const pdfPath = path.join(tmpDir, 'sample.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'utf8');

    const cliCases = [
      ['live-glass.js', ['--html', htmlPath, '--root', tmpDir, '--skip-browser', '--json']],
      ['datasets.js', ['--query', 'contrast', '--json']],
      ['contrast-svg-cli.js', ['--contrast', '#ffffff', '#1d4ed8', '--no-crew', '--json']],
      ['slop-density-audit.js', ['--html', htmlPath, '--root', tmpDir, '--json']],
      ['doc-visual-audit.js', ['--file', pdfPath, '--root', tmpDir, '--no-render', '--json']],
      ['figma-parity.js', ['--validate-template', path.join(ROOT, 'mcp', 'figma-readonly.template.json'), '--json']],
    ];

    for (const [script, args] of cliCases) {
      const res = spawnSync(process.execPath, [path.join(ENGINE_DIR, script), ...args], {
        encoding: 'utf8',
        timeout: 15000,
        shell: false,
      });
      assert.strictEqual(res.status, 0, `${script} exited ${res.status}: ${res.stderr}`);
      const bytes = Buffer.byteLength(res.stdout || '', 'utf8');
      assert.ok(bytes > 0 && bytes <= 8192, `${script} --json emitted ${bytes} bytes (must be 1..8192)`);
      assert.doesNotThrow(() => JSON.parse(res.stdout), `${script} --json must emit valid JSON`);
    }

    const bigList = Array.from({ length: 400 }, (_, i) => ({
      id: `item-${i}`,
      rule: `rule-${i}`,
      message: 'x'.repeat(120),
      snippet: 'y'.repeat(120),
    }));
    assert.ok(Buffer.byteLength(JSON.stringify(bigList), 'utf8') > 80 * 1024, 'expected > 80 KiB stress payload');

    const fitChecks = [
      ['live-glass.js', () => require('../engine/live-glass').fitProofWithinBudget({ ok: true, runs: bigList, issues: bigList })],
      ['datasets.js', () => require('../engine/datasets').fitJsonWithinBudget({ ok: true, results: bigList })],
      ['contrast-svg-cli.js', () => require('../engine/contrast-svg-cli').fitResultWithinBudget({ ok: true, issues: bigList, files: bigList })],
      ['slop-density-audit.js', () => require('../engine/slop-density-audit').fitAuditWithinBudget({ ok: true, findings: bigList })],
      ['doc-visual-audit.js', () => require('../engine/doc-visual-audit').fitResultWithinBudget({ ok: true, pages: bigList, issues: bigList })],
      ['figma-parity.js', () => require('../engine/figma-parity').fitResultWithinBudget({ ok: true, diffs: bigList, unmatchedLocal: bigList })],
    ];

    for (const [name, runFit] of fitChecks) {
      const out = runFit();
      assert.strictEqual(typeof out.json, 'string', `${name} fitter must return string json`);
      const actualBytes = Buffer.byteLength(out.json, 'utf8');
      assert.ok(actualBytes > 0 && actualBytes <= 8192, `${name} fitter exceeded 8192 bytes (${actualBytes})`);
      assert.ok(out.bytes <= 8192, `${name} fitter reported bytes > 8192 (${out.bytes})`);
      assert.doesNotThrow(() => JSON.parse(out.json), `${name} fitter output must remain valid JSON`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('scripts/install-tools.js enforces shell: false, scrubbed env, and zero piped shell installers; browser/MCP launchers enforce keychain flags', async () => {
  const installerPath = path.join(ROOT, 'scripts', 'install-tools.js');
  const installerSrc = fs.readFileSync(installerPath, 'utf8');

  assert.strictEqual(/\bshell\s*:\s*true\b/.test(installerSrc), false, 'scripts/install-tools.js must never set shell: true');
  assert.strictEqual(/\bshell\s*:\s*false\b/.test(installerSrc), true, 'scripts/install-tools.js must explicitly pass shell: false');
  assert.strictEqual(
    /\b(?:curl|wget)\b[^\n]*\|\s*(?:ba|z|da|k)?sh\b/i.test(installerSrc),
    false,
    'scripts/install-tools.js must contain zero curl|sh or wget|sh commands'
  );
  assert.strictEqual(
    /\biwr\b[^\n]*\|\s*iex\b/i.test(installerSrc),
    false,
    'scripts/install-tools.js must contain zero iwr|iex commands'
  );

  const installTools = require('../scripts/install-tools');
  const expectedScrubbed = [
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
  const dirtyEnv = {
    PATH: '/usr/local/bin:/usr/bin',
    HOME: '/tmp/clean-home',
    NODE_OPTIONS: '--require=/tmp/evil.js',
    LD_PRELOAD: '/tmp/evil.so',
    LD_LIBRARY_PATH: '/tmp/evil-lib',
    DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
    DYLD_LIBRARY_PATH: '/tmp/evil-dyld',
    BASH_ENV: '/tmp/evil.sh',
    ENV: '/tmp/evil-env.sh',
    PROMPT_COMMAND: 'id',
    GIT_SSH_COMMAND: 'sh -c evil',
    GIT_EXEC_PATH: '/tmp/evil-git',
  };
  const cleanEnv = installTools.scrubChildEnv(dirtyEnv);
  assert.strictEqual(cleanEnv.PATH, dirtyEnv.PATH);
  assert.strictEqual(cleanEnv.HOME, dirtyEnv.HOME);
  for (const key of expectedScrubbed) {
    assert.strictEqual(Object.prototype.hasOwnProperty.call(cleanEnv, key), false, `scrubChildEnv must strip ${key}`);
  }

  for (const [toolId, recipe] of Object.entries(installTools.TOOL_INSTALL_RECIPES)) {
    for (const osKey of ['darwin', 'linux', 'win32']) {
      for (const step of recipe[osKey] || []) {
        assert.ok(Array.isArray(step.args) && step.args.length > 0, `${toolId}.${osKey} must use args array`);
        const joined = step.args.join(' ');
        assert.ok(!/[|;&`]/.test(joined), `${toolId}.${osKey} args must not contain shell metacharacters: ${joined}`);
      }
    }
  }

  const spawnCalls = [];
  installTools.executeInstallPlan(
    {
      platform: 'darwin',
      items: [
        {
          id: 'svgo',
          category: 'visual-svg',
          action: 'install',
          manager: 'npm',
          binary: '/usr/local/bin/npm',
          args: ['install', '-g', 'svgo'],
        },
      ],
    },
    {
      env: dirtyEnv,
      spawnFn: (bin, args, opts) => {
        spawnCalls.push({ bin, args, opts });
        return { status: 0, stdout: '', stderr: '' };
      },
    }
  );
  assert.strictEqual(spawnCalls.length, 1);
  assert.strictEqual(spawnCalls[0].opts.shell, false);
  for (const key of expectedScrubbed) {
    assert.strictEqual(Object.prototype.hasOwnProperty.call(spawnCalls[0].opts.env, key), false, `spawn env must omit ${key}`);
  }

  // Browser/MCP launcher keychain flag enforcement
  const mcp = JSON.parse(fs.readFileSync(path.join(ROOT, '.mcp.json'), 'utf8'));
  const mcpArgs = mcp && mcp.mcpServers && mcp.mcpServers['chrome-devtools'] && mcp.mcpServers['chrome-devtools'].args;
  assert.ok(Array.isArray(mcpArgs), '.mcp.json must define chrome-devtools args');
  assert.ok(mcpArgs.includes('--chrome-arg=--use-mock-keychain'));
  assert.ok(mcpArgs.includes('--chrome-arg=--password-store=basic'));

  const glass = require('../hooks/glass');
  assert.ok(glass.HEADLESS_CHROME_KEYCHAIN_ARGS.includes('--use-mock-keychain'));
  assert.ok(glass.HEADLESS_CHROME_KEYCHAIN_ARGS.includes('--password-store=basic'));
  const glassChromeArgs = glass.buildHeadlessChromeArgs('http://127.0.0.1:4100/', {
    profileDir: '/tmp/p',
    width: 1440,
    height: 900,
    viewport: 'desktop',
  });
  assert.ok(glassChromeArgs.includes('--use-mock-keychain'));
  assert.ok(glassChromeArgs.includes('--password-store=basic'));

  const liveGlass = require('../engine/live-glass');
  assert.ok(liveGlass.REQUIRED_CHROME_KEYCHAIN_ARGS.includes('--use-mock-keychain'));
  assert.ok(liveGlass.REQUIRED_CHROME_KEYCHAIN_ARGS.includes('--password-store=basic'));
  for (const args of [
    liveGlass.buildPlaywrightLaunchArgs(),
    liveGlass.buildCdpChromeArgs({ debugPort: 9222, profileDir: '/tmp/p', width: 1440, height: 900 }),
  ]) {
    assert.ok(args.includes('--use-mock-keychain'));
    assert.ok(args.includes('--password-store=basic'));
  }
  assert.ok(liveGlass.DEFAULT_LIGHTHOUSE_CHROME_FLAGS.includes('--use-mock-keychain'));
  assert.ok(liveGlass.DEFAULT_LIGHTHOUSE_CHROME_FLAGS.includes('--password-store=basic'));
  assert.throws(() => liveGlass.assertChromeKeychainArgs(['--headless=new'], 'test'));
  assert.throws(() => liveGlass.assertChromeFlagsString('--headless=new --use-mock-keychain --password-store=gnome', 'test'));

  const analyzers = require('../engine/glass-analyzers');
  assert.ok(analyzers.DEFAULT_LIGHTHOUSE_CHROME_FLAGS.includes('--use-mock-keychain'));
  assert.ok(analyzers.DEFAULT_LIGHTHOUSE_CHROME_FLAGS.includes('--password-store=basic'));

  const installerAll = require('../scripts/install-all');
  assert.ok(installerAll.CHROME_DEVTOOLS_MCP_KEYCHAIN_ARGS.includes('--chrome-arg=--use-mock-keychain'));
  assert.ok(installerAll.CHROME_DEVTOOLS_MCP_KEYCHAIN_ARGS.includes('--chrome-arg=--password-store=basic'));
  assert.ok(installerAll.CHROME_DEVTOOLS_MCP_ARGS.includes('--chrome-arg=--use-mock-keychain'));
  assert.ok(installerAll.CHROME_DEVTOOLS_MCP_ARGS.includes('--chrome-arg=--password-store=basic'));

  const ocMod = await import(pathToFileURL(path.join(ROOT, '.opencode', 'plugins', 'hipster.mjs')).href);
  const ocServer = await ocMod.default.server();
  const cfg = {
    mcp: {
      'chrome-devtools': {
        type: 'local',
        command: ['npx', '-y', 'chrome-devtools-mcp@latest'],
        enabled: true,
      },
    },
  };
  await ocServer.config(cfg);
  assert.ok(cfg.mcp['chrome-devtools'].command.includes('--chrome-arg=--use-mock-keychain'));
  assert.ok(cfg.mcp['chrome-devtools'].command.includes('--chrome-arg=--password-store=basic'));
});

test('zero hardcoded local home directory paths or local workspace leaks across tracked files', () => {
  const localUserPathRe = new RegExp('/' + '(?:Users|home)/[A-Za-z0-9_-]+');
  const localWorkspaceRe = new RegExp('dev-' + 'shit', 'i');

  const tracked = execFileSync('git', ['ls-files', '-z'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
  assert.ok(tracked.length > 0, 'git ls-files must return tracked repository files');

  const leaks = [];
  for (const rel of tracked) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    const buf = fs.readFileSync(abs);
    if (buf.includes(0)) continue; // skip binary assets
    const text = buf.toString('utf8');
    if (localUserPathRe.test(text) || localWorkspaceRe.test(text)) {
      leaks.push(rel);
    }
  }
  assert.deepStrictEqual(leaks, [], `Tracked files leaked local home/workspace paths: ${leaks.join(', ')}`);
});

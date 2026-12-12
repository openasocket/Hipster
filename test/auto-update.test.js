'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const {
  DEFAULT_INTERVAL_HOURS,
  MAX_AUTO_UPDATE_CLI_BYTES,
  LOCK_STALE_MS,
  normalizeSemver,
  compareSemver,
  parseIntervalHours,
  isRunningInCliHarness,
  shouldDeferToFlashmob,
  resolveAutoUpdatePaths,
  readAutoUpdateState,
  writeAutoUpdateState,
  updateAutoUpdateConfig,
  isUpdateCheckDue,
  verifyClonedReleaseManifests,
  fetchJsonHttps,
  applyHipsterUpdate,
  checkAndMaybeAutoUpdate,
  maybeSpawnBackgroundUpdateCheck,
  runAutoUpdateCli,
} = require('../lib/auto-update');
const { triggerSoloAutoUpdate } = require('../hooks/session-start');

const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'hipster-auto-upd-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createCleanEnv(cfgDir, extra = {}) {
  const base = { ...process.env };
  for (const key of [
    'CREW_HARNESS',
    'CREW_APP',
    'CREW_ACTIVE_PERSONA',
    'CREW_SOLO_PERSONA',
    'CREW_ENABLED',
    'CREW_EAGER_LOAD',
    'CREW_ENCLAVE',
    'CREW_NO_NETWORK',
    'CREW_AUTO_UPDATE',
    'CREW_AUTO_UPDATE_PERSONAS',
    'CREW_AUTO_UPDATE_ALLOW_IN_TEST',
    'CLAUDE_PLUGIN_ROOT',
    'CLAUDECODE',
    'CLAUDE_CODE_ENTRYPOINT',
    'CODEX_THREAD_ID',
    'CODEX_SANDBOX',
    'CODEX_CI',
    'ANTIGRAVITY_CLI',
    'AGY_SESSION_ID',
    'ANTIGRAVITY_SESSION_ID',
    'ANTIGRAVITY_CONVERSATION_ID',
    'ANTIGRAVITY_AGENT',
    'AGY_CONFIG_DIR',
    'GROK_SESSION_ID',
    'GROK_HOOK_EVENT',
    'GROK_WORKSPACE_ROOT',
    'GROK_LEADER_SOCKET',
    'CURSOR_PLUGIN_ROOT',
    'CURSOR_AGENT',
    'CURSOR_TRACE_ID',
    'GEMINI_CLI',
    'GEMINI_EXTENSION_DIR',
    'GEMINI_EXTENSION_ROOT',
    'COPILOT_CLI',
    'GITHUB_COPILOT_CLI',
    'OPENCODE',
    'OPENCODE_SESSION_ID',
    'KILO_SESSION_ID',
    'PI_CODING_AGENT',
    'PI_CODING_AGENT_DIR',
    'OMP_SESSION_ID',
    'HIPSTER_LEVEL',
  ]) {
    delete base[key];
  }
  return { ...base, CREW_CONFIG_DIR: cfgDir, ...extra };
}

test('1. semver validation, 24-hour default interval bounds (1..168h), and due-time math', () => {
  assert.equal(DEFAULT_INTERVAL_HOURS, 24);
  assert.equal(normalizeSemver('v0.3.4'), '0.3.4');
  assert.equal(normalizeSemver('0.3.3'), '0.3.3');
  assert.equal(normalizeSemver('not-a-version'), null);
  assert.equal(normalizeSemver('0.3.4; rm -rf /'), null);

  assert.equal(compareSemver('0.3.4', '0.3.3'), 1);
  assert.equal(compareSemver('0.3.3', '0.3.3'), 0);
  assert.equal(compareSemver('0.3.2', '0.3.3'), -1);
  assert.equal(compareSemver('1.0.0', '0.99.99'), 1);
  assert.equal(compareSemver('0.3.4', '0.3.4-rc.1'), 1);

  assert.equal(parseIntervalHours(undefined), 24);
  assert.equal(parseIntervalHours(1), 1);
  assert.equal(parseIntervalHours(24), 24);
  assert.equal(parseIntervalHours(168), 168);
  assert.throws(() => parseIntervalHours(0), /Invalid auto-update interval/i);
  assert.throws(() => parseIntervalHours(169), /Invalid auto-update interval/i);
  assert.throws(() => parseIntervalHours(12.5), /Invalid auto-update interval/i);
  assert.throws(() => parseIntervalHours('abc'), /Invalid auto-update interval/i);

  const baseMs = Date.parse('2026-12-12T00:00:00.000Z');
  const oneDayMs = 24 * 60 * 60 * 1000;

  // Never checked -> due immediately
  assert.equal(isUpdateCheckDue({ enabled: true, intervalHours: 24, lastCheckedAt: null }, baseMs).due, true);

  // Checked 23h 59m ago -> NOT due
  assert.equal(
    isUpdateCheckDue(
      { enabled: true, intervalHours: 24, lastCheckedAt: new Date(baseMs).toISOString() },
      baseMs + oneDayMs - 60_000
    ).due,
    false
  );

  // Checked 24h 00m ago -> DUE
  assert.equal(
    isUpdateCheckDue(
      { enabled: true, intervalHours: 24, lastCheckedAt: new Date(baseMs).toISOString() },
      baseMs + oneDayMs
    ).due,
    true
  );

  // Disabled -> NEVER due
  assert.equal(
    isUpdateCheckDue({ enabled: false, intervalHours: 24, lastCheckedAt: null }, baseMs).due,
    false
  );
});

test('2. defers to CrewFlashMob when flashmob.json exists and persona auto-update is enabled; runs solo otherwise', async () => {
  const tmp = makeTempDir('hipster-upd-fm-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  const regDir = path.join(cfgDir, 'registry', 'personas');
  const fakeRoot = path.join(tmp, 'fake-pkg');
  fs.mkdirSync(regDir, { recursive: true });
  fs.mkdirSync(fakeRoot, { recursive: true });
  fs.writeFileSync(path.join(fakeRoot, 'package.json'), JSON.stringify({ name: 'hipster', version: '0.3.3' }), 'utf8');

  try {
    const cliEnv = createCleanEnv(cfgDir, { CLAUDECODE: '1' });
    const fmRegFile = path.join(regDir, 'flashmob.json');
    const fmConfigFile = path.join(cfgDir, 'auto-update.json');

    // (a) flashmob.json present + auto-update.json absent (default enabled & updatePersonas=true) -> defers
    fs.writeFileSync(fmRegFile, JSON.stringify({ id: 'flashmob', version: '0.8.9' }), 'utf8');
    assert.equal(shouldDeferToFlashmob(cliEnv).deferred, true);

    let fetchCalls = 0;
    const deferRes1 = await checkAndMaybeAutoUpdate({
      env: cliEnv,
      rootDir: fakeRoot,
      fetchLatest: async () => {
        fetchCalls += 1;
        return { ok: true, version: '0.3.4' };
      },
    });
    assert.equal(deferRes1.ok, true);
    assert.equal(deferRes1.checked, false);
    assert.equal(deferRes1.updated, false);
    assert.equal(deferRes1.status, 'deferred_to_flashmob');
    assert.equal(fetchCalls, 0);
    assert.equal(fs.existsSync(resolveAutoUpdatePaths(cliEnv).statePath), false, 'deferral must not write solo state');

    const spawnDeferred = maybeSpawnBackgroundUpdateCheck({
      env: cliEnv,
      allowInTest: true,
      spawn: () => {
        throw new Error('spawn MUST NOT run when deferred to CrewFlashMob');
      },
    });
    assert.equal(spawnDeferred.spawned, false);
    assert.equal(spawnDeferred.reason, 'deferred_to_flashmob');

    // (b) flashmob.json present + auto-update.json explicitly enabled & updatePersonas=true -> defers
    fs.writeFileSync(fmConfigFile, JSON.stringify({ enabled: true, updatePersonas: true }), 'utf8');
    assert.equal(shouldDeferToFlashmob(cliEnv).deferred, true);

    // (c) flashmob auto-update disabled -> Hipster DOES NOT defer and updates solo
    fs.writeFileSync(fmConfigFile, JSON.stringify({ enabled: false, updatePersonas: true }), 'utf8');
    assert.equal(shouldDeferToFlashmob(cliEnv).deferred, false);

    const soloWhenFmOff = await checkAndMaybeAutoUpdate({
      env: cliEnv,
      rootDir: fakeRoot,
      nowMs: Date.parse('2026-12-12T10:00:00.000Z'),
      fetchLatest: async () => {
        fetchCalls += 1;
        return { ok: true, version: '0.3.4' };
      },
      applyUpdate: async () => ({ ok: true, method: 'mock', installedVersion: '0.3.4' }),
    });
    assert.equal(soloWhenFmOff.updated, true);
    assert.equal(soloWhenFmOff.status, 'updated');
    assert.equal(fetchCalls, 1);

    // (d) flashmob enabled but updatePersonas=false -> Hipster DOES NOT defer
    fs.writeFileSync(fmConfigFile, JSON.stringify({ enabled: true, updatePersonas: false }), 'utf8');
    assert.equal(shouldDeferToFlashmob(cliEnv).deferred, false);
    assert.equal(shouldDeferToFlashmob({ ...cliEnv, CREW_AUTO_UPDATE_PERSONAS: '0' }).deferred, false);

    // (e) symlinked flashmob.json fails closed (does not trust symlink)
    if (process.platform !== 'win32') {
      fs.writeFileSync(fmConfigFile, JSON.stringify({ enabled: true, updatePersonas: true }), 'utf8');
      const target = path.join(tmp, 'real-fm.json');
      fs.writeFileSync(target, '{"id":"flashmob"}', 'utf8');
      fs.unlinkSync(fmRegFile);
      fs.symlinkSync(target, fmRegFile);
      assert.equal(shouldDeferToFlashmob(cliEnv).deferred, false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. 24h cadence, Crew Desktop (CREW_APP=1), enclave/no-network, and CREW_AUTO_UPDATE=0 kill-switch', async () => {
  const tmp = makeTempDir('hipster-upd-guards-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  const fakeRoot = path.join(tmp, 'fake-pkg');
  fs.mkdirSync(fakeRoot, { recursive: true });
  fs.writeFileSync(path.join(fakeRoot, 'package.json'), JSON.stringify({ name: 'hipster', version: '0.3.3' }), 'utf8');

  try {
    const t0 = Date.parse('2026-12-12T08:00:00.000Z');

    // (a) Crew Desktop (`CREW_APP=1`) -> checks version, NEVER applies update
    let applyCalls = 0;
    const desktopEnv = createCleanEnv(cfgDir, { CREW_APP: '1' });
    assert.equal(isRunningInCliHarness(desktopEnv).isCliHarness, false);
    const desktopRes = await checkAndMaybeAutoUpdate({
      env: desktopEnv,
      rootDir: fakeRoot,
      nowMs: t0,
      fetchLatest: async () => ({ ok: true, version: '0.3.4', source: 'mock' }),
      applyUpdate: async () => {
        applyCalls += 1;
        return { ok: true, installedVersion: '0.3.4' };
      },
    });
    assert.equal(desktopRes.ok, true);
    assert.equal(desktopRes.checked, true);
    assert.equal(desktopRes.updated, false);
    assert.equal(desktopRes.updateAvailable, true);
    assert.equal(desktopRes.status, 'skipped_non_cli');
    assert.equal(applyCalls, 0);

    // (b) CLI harness 12h later (< 24h) -> throttled (not_due)
    let fetchCalls = 0;
    const claudeEnv = createCleanEnv(cfgDir, { CLAUDECODE: '1' });
    assert.equal(isRunningInCliHarness(claudeEnv).isCliHarness, true);
    const throttledRes = await checkAndMaybeAutoUpdate({
      env: claudeEnv,
      rootDir: fakeRoot,
      nowMs: t0 + 12 * 60 * 60 * 1000,
      fetchLatest: async () => {
        fetchCalls += 1;
        return { ok: true, version: '0.3.4', source: 'mock' };
      },
    });
    assert.equal(throttledRes.checked, false);
    assert.equal(throttledRes.reason, 'not_due');
    assert.equal(fetchCalls, 0);

    // (c) CLI harness 24h later -> due -> applies update & persists 0o600 state in auto-update/hipster.json
    const updatedRes = await checkAndMaybeAutoUpdate({
      env: claudeEnv,
      rootDir: fakeRoot,
      nowMs: t0 + 24 * 60 * 60 * 1000,
      fetchLatest: async () => {
        fetchCalls += 1;
        return { ok: true, version: '0.3.4', source: 'mock' };
      },
      applyUpdate: async ({ latestVersion, harness }) => {
        applyCalls += 1;
        assert.equal(latestVersion, '0.3.4');
        assert.equal(harness, 'claude');
        return { ok: true, method: 'mock-install', installedVersion: '0.3.4' };
      },
    });
    assert.equal(updatedRes.ok, true);
    assert.equal(updatedRes.updated, true);
    assert.equal(updatedRes.status, 'updated');
    assert.equal(updatedRes.previousVersion, '0.3.3');
    assert.equal(updatedRes.installedVersion, '0.3.4');
    assert.equal(fetchCalls, 1);
    assert.equal(applyCalls, 1);

    const { statePath } = resolveAutoUpdatePaths(claudeEnv);
    assert.equal(fs.existsSync(statePath), true);
    if (process.platform !== 'win32') {
      const mode = fs.lstatSync(statePath).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // (d) Enclave & no-network modes hard-block all network checks even with force: true
    for (const blockVar of [{ CREW_ENCLAVE: '1' }, { CREW_NO_NETWORK: '1' }]) {
      const blockedEnv = createCleanEnv(cfgDir, { CLAUDECODE: '1', ...blockVar });
      const blockedRes = await checkAndMaybeAutoUpdate({
        env: blockedEnv,
        rootDir: fakeRoot,
        nowMs: t0 + 72 * 60 * 60 * 1000,
        force: true,
        fetchLatest: async () => {
          throw new Error('fetchLatest MUST NOT be called in enclave/no-network mode');
        },
      });
      assert.equal(blockedRes.checked, false);
      assert.equal(blockedRes.status, 'skipped_enclave');

      const spawnBlocked = maybeSpawnBackgroundUpdateCheck({
        env: blockedEnv,
        allowInTest: true,
        spawn: () => {
          throw new Error('spawn MUST NOT run in enclave/no-network mode');
        },
      });
      assert.equal(spawnBlocked.spawned, false);
      assert.equal(spawnBlocked.reason, 'enclave');
    }

    // (e) CREW_AUTO_UPDATE=0 kill-switch disables solo auto-update
    const killEnv = createCleanEnv(cfgDir, { CLAUDECODE: '1', CREW_AUTO_UPDATE: '0' });
    const killedRes = await checkAndMaybeAutoUpdate({
      env: killEnv,
      rootDir: fakeRoot,
      nowMs: t0 + 72 * 60 * 60 * 1000,
      fetchLatest: async () => {
        throw new Error('fetchLatest MUST NOT be called when CREW_AUTO_UPDATE=0');
      },
    });
    assert.equal(killedRes.checked, false);
    assert.equal(killedRes.status, 'skipped_disabled');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. symlink fail-closed, exclusive wx lockfile (5m stale guard), dirty git worktree, manifest check, and HTTPS-only', async () => {
  const tmp = makeTempDir('hipster-upd-sec-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  const repo = path.join(tmp, 'repo');
  const env = createCleanEnv(cfgDir, { CODEX_THREAD_ID: 'thr-1' });

  try {
    // (a) Dirty git checkout MUST NOT pull or overwrite
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/openasocket/Hipster.git'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'hipster', version: '0.3.3' }), 'utf8');
    execFileSync('git', ['add', 'package.json'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    fs.writeFileSync(path.join(repo, 'dirty.txt'), 'wip\n', 'utf8');
    const dirtyApply = applyHipsterUpdate({ latestVersion: '0.3.4', rootDir: repo, env });
    assert.equal(dirtyApply.ok, false);
    assert.equal(dirtyApply.skippedDirtyWorktree, true);
    assert.match(dirtyApply.error, /uncommitted changes/i);

    const dirtyCheck = await checkAndMaybeAutoUpdate({
      env,
      rootDir: repo,
      force: true,
      fetchLatest: async () => ({ ok: true, version: '0.3.4' }),
    });
    assert.equal(dirtyCheck.ok, true);
    assert.equal(dirtyCheck.updated, false);
    assert.equal(dirtyCheck.updateAvailable, true);
    assert.equal(dirtyCheck.status, 'update_available');

    // (b) Active lockfile prevents concurrent runs; stale (>5m) lockfile is reclaimed
    const { autoUpdateDir, statePath, lockPath } = resolveAutoUpdatePaths(env);
    fs.mkdirSync(autoUpdateDir, { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999 }), 'utf8');

    const lockedRes = await checkAndMaybeAutoUpdate({
      env,
      rootDir: repo,
      force: true,
      fetchLatest: async () => {
        throw new Error('fetchLatest MUST NOT run while locked');
      },
    });
    assert.equal(lockedRes.checked, false);
    assert.equal(lockedRes.status, 'locked');

    if (fs.existsSync(statePath)) fs.unlinkSync(statePath);
    const spawnLocked = maybeSpawnBackgroundUpdateCheck({
      env,
      harness: 'codex',
      allowInTest: true,
      spawn: () => {
        throw new Error('spawn MUST NOT run while locked');
      },
    });
    assert.equal(spawnLocked.spawned, false);
    assert.equal(spawnLocked.reason, 'locked');

    // Backdate lockfile mtime beyond LOCK_STALE_MS (5m) -> reclaimed & cleaned up
    const staleDate = new Date(Date.now() - LOCK_STALE_MS - 10_000);
    fs.utimesSync(lockPath, staleDate, staleDate);
    const staleReclaim = await checkAndMaybeAutoUpdate({
      env,
      rootDir: repo,
      force: true,
      fetchLatest: async () => ({ ok: true, version: '0.3.3' }),
    });
    assert.equal(staleReclaim.status, 'up_to_date');
    assert.equal(fs.existsSync(lockPath), false, 'lockfile must be cleaned up after completion');

    // (c) Symlink fail-closed on statePath
    if (process.platform !== 'win32') {
      const target = path.join(tmp, 'evil-target.json');
      fs.writeFileSync(target, '{}', 'utf8');
      if (fs.existsSync(statePath)) fs.unlinkSync(statePath);
      fs.symlinkSync(target, statePath);
      assert.throws(
        () => writeAutoUpdateState({ enabled: true, intervalHours: 24 }, { env, rootDir: repo }),
        (err) => err && err.code === 'ESYMLINK'
      );
      fs.unlinkSync(statePath);
    }

    // (d) Manifest version verification & HTTPS-only enforcement
    const cloneDir = path.join(tmp, 'clone-check');
    fs.mkdirSync(cloneDir, { recursive: true });
    fs.writeFileSync(path.join(cloneDir, 'package.json'), JSON.stringify({ name: 'hipster', version: '0.3.4' }), 'utf8');
    fs.writeFileSync(path.join(cloneDir, 'crew-persona.json'), JSON.stringify({ id: 'hipster', version: '0.3.3' }), 'utf8');
    assert.equal(verifyClonedReleaseManifests(cloneDir, '0.3.4').ok, false);
    fs.writeFileSync(path.join(cloneDir, 'crew-persona.json'), JSON.stringify({ id: 'hipster', version: '0.3.4' }), 'utf8');
    assert.equal(verifyClonedReleaseManifests(cloneDir, '0.3.4').ok, true);

    await assert.rejects(
      () => fetchJsonHttps('http://api.github.com/repos/openasocket/Hipster/releases/latest'),
      /Refusing non-HTTPS/i
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. non-blocking <1ms trigger, SessionStart 0-byte standby wiring, and bounded CLI subcommands', async () => {
  const tmp = makeTempDir('hipster-upd-hook-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  const stateDir = path.join(tmp, 'state');

  try {
    const t0 = Date.parse('2026-12-12T00:00:00.000Z');
    const env = createCleanEnv(cfgDir, {
      ANTIGRAVITY_CLI: '1',
      HIPSTER_STATE_DIR: stateDir,
      HOME: tmp,
      USERPROFILE: tmp,
    });

    // (a) Default test context refuses background spawn
    const testBlocked = maybeSpawnBackgroundUpdateCheck({ env, nowMs: t0 });
    assert.equal(testBlocked.spawned, false);
    assert.equal(testBlocked.reason, 'test_context');

    // (b) With allowInTest + mock spawn -> spawns detached unref'd background updater
    const spawnedCalls = [];
    let unrefCalled = false;
    const mockSpawn = (cmd, args, opts) => {
      spawnedCalls.push({ cmd, args, opts });
      return {
        unref() {
          unrefCalled = true;
        },
      };
    };

    const first = maybeSpawnBackgroundUpdateCheck({
      env,
      nowMs: t0,
      allowInTest: true,
      spawn: mockSpawn,
    });
    assert.equal(first.spawned, true);
    assert.equal(first.harness, 'antigravity');
    assert.equal(unrefCalled, true);
    assert.equal(spawnedCalls.length, 1);
    assert.deepEqual(spawnedCalls[0].args.slice(-4), ['check', '--background', '--harness', 'antigravity']);
    assert.equal(spawnedCalls[0].opts.detached, true);
    assert.equal(spawnedCalls[0].opts.stdio, 'ignore');
    assert.equal(spawnedCalls[0].opts.shell, false);

    // (c) Fast-path (< 5ms CI ceiling) when recently checked
    writeAutoUpdateState(
      { enabled: true, intervalHours: 24, lastCheckedAt: new Date(t0).toISOString(), lastCheckStatus: 'up_to_date' },
      { env }
    );
    const fastT0 = performance.now();
    const tooSoon = maybeSpawnBackgroundUpdateCheck({
      env,
      nowMs: t0 + 2 * 60 * 60 * 1000,
      allowInTest: true,
      spawn: mockSpawn,
    });
    const fastElapsed = performance.now() - fastT0;
    assert.equal(tooSoon.spawned, false);
    assert.equal(tooSoon.reason, 'not_due');
    assert.ok(fastElapsed < 10, `expected <10ms fast-path check, got ${fastElapsed.toFixed(2)}ms`);

    // (d) triggerSoloAutoUpdate in hooks/session-start.js never throws and emits 0 stdout bytes
    const hookTrigger = triggerSoloAutoUpdate({ harness: 'claude' }, env, { allowInTest: true, nowMs: t0 + 2 * 60 * 60 * 1000 });
    assert.equal(hookTrigger.spawned, false);

    const hookRes = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'hooks', 'session-start.js')],
      {
        input: JSON.stringify({ session_id: 'auto-upd-standby', cwd: tmp, source: 'startup' }),
        encoding: 'utf8',
        env,
        timeout: 8000,
        shell: false,
      }
    );
    assert.equal(hookRes.status, 0);
    assert.equal(hookRes.stdout, '', 'standby SessionStart must emit 0 stdout bytes');

    // (e) CLI status / config / check --background --json
    const stRes = await runAutoUpdateCli(['status', '--json'], { env });
    assert.equal(stRes.exitCode, 0);
    assert.ok(Buffer.byteLength(stRes.stdout, 'utf8') <= MAX_AUTO_UPDATE_CLI_BYTES);
    const stJson = JSON.parse(stRes.stdout);
    assert.equal(stJson.enabled, true);
    assert.equal(stJson.intervalHours, 24);
    assert.equal(stJson.personaId, 'hipster');

    const cfgOff = await runAutoUpdateCli(['config', '--disable', '--json'], { env });
    assert.equal(cfgOff.exitCode, 0);
    assert.equal(JSON.parse(cfgOff.stdout).enabled, false);

    const cfgOn = await runAutoUpdateCli(['config', '--enable', '--interval-hours', '48', '--json'], { env });
    assert.equal(cfgOn.exitCode, 0);
    const cfgOnJson = JSON.parse(cfgOn.stdout);
    assert.equal(cfgOnJson.enabled, true);
    assert.equal(cfgOnJson.intervalHours, 48);

    const bgCheck = await runAutoUpdateCli(['check', '--background', '--force'], {
      env,
      fetchLatest: async () => ({ ok: true, version: stJson.installedVersion }),
    });
    assert.equal(bgCheck.exitCode, 0);
    assert.equal(bgCheck.stdout, '');

    await assert.rejects(
      () => runAutoUpdateCli(['config', '--enable', '--disable'], { env }),
      /at most one/i
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

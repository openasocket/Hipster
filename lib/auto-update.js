'use strict';
/**
 * Zero-dependency, zero-token daily (24-hour) solo auto-update checker &
 * CLI-harness updater for Hipster.
 *
 * - Defers cleanly (`status: "deferred_to_flashmob"`) whenever CrewFlashMob
 *   is installed (`$CREW_CONFIG_DIR/registry/personas/flashmob.json`) and
 *   CrewFlashMob persona auto-updates are active.
 * - Persists state atomically (0o600, symlink fail-closed via lstatSync) in
 *   `$CREW_CONFIG_DIR/auto-update/hipster.json`.
 * - Default cadence: every 24 hours (`DEFAULT_INTERVAL_HOURS = 24`,
 *   configurable 1..168h; disableable via `CREW_AUTO_UPDATE=0` or config).
 * - Exclusive `wx` lockfile (`$CREW_CONFIG_DIR/auto-update/hipster.lock`) with
 *   5-minute stale guard prevents concurrent hook invocations from racing.
 * - Hard-blocks all outbound network traffic under `CREW_ENCLAVE=1` or
 *   `CREW_NO_NETWORK=1`, and never auto-applies inside Crew Desktop
 *   (`CREW_APP=1`) or test contexts.
 * - Never overwrites a dirty local git worktree (reports `update_available`).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  writeAtomicNoFollow,
} = require('./fs-safe');

const ROOT = path.resolve(__dirname, '..');
const PERSONA_ID = 'hipster';

const AUTO_UPDATE_SCHEMA_VERSION = 1;
const DEFAULT_INTERVAL_HOURS = 24;
const MIN_INTERVAL_HOURS = 1;
const MAX_INTERVAL_HOURS = 168;
const MAX_STATE_FILE_BYTES = 16 * 1024;
const MAX_GITHUB_RESPONSE_BYTES = 256 * 1024;
const MAX_AUTO_UPDATE_CLI_BYTES = 8192;
const DEFAULT_HTTP_TIMEOUT_MS = 5000;
const DEFAULT_GIT_TIMEOUT_MS = 20000;
const DEFAULT_INSTALL_TIMEOUT_MS = 45000;
const LOCK_STALE_MS = 5 * 60 * 1000;

const REPO_SLUG = 'openasocket/Hipster';
const REPO_GIT_URL = `https://github.com/${REPO_SLUG}.git`;
const GITHUB_LATEST_RELEASE_URL = `https://api.github.com/repos/${REPO_SLUG}/releases/latest`;

const CLI_HARNESS_IDS = Object.freeze(
  new Set([
    'claude',
    'codex',
    'antigravity',
    'grok',
    'gemini',
    'copilot',
    'pi',
    'opencode',
    'cursor',
  ])
);

const HARNESS_ALIASES = Object.freeze({
  claude: 'claude',
  'claude-code': 'claude',
  claudecode: 'claude',
  codex: 'codex',
  'openai-codex': 'codex',
  antigravity: 'antigravity',
  agy: 'antigravity',
  'antigravity-cli': 'antigravity',
  grok: 'grok',
  'grok-cli': 'grok',
  gemini: 'gemini',
  'gemini-cli': 'gemini',
  copilot: 'copilot',
  'github-copilot': 'copilot',
  pi: 'pi',
  omp: 'pi',
  'oh-my-pi': 'pi',
  opencode: 'opencode',
  kilo: 'opencode',
  kilocode: 'opencode',
  cursor: 'cursor',
  'cursor-agent': 'cursor',
  crew: 'crew',
  'crew-app': 'crew',
});

const ENV_HARNESS_PROBES = Object.freeze([
  { host: 'claude', vars: ['CLAUDE_PLUGIN_ROOT', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'] },
  { host: 'codex', vars: ['CODEX_THREAD_ID', 'CODEX_SANDBOX', 'CODEX_CI'] },
  {
    host: 'antigravity',
    vars: [
      'ANTIGRAVITY_CLI',
      'AGY_SESSION_ID',
      'ANTIGRAVITY_SESSION_ID',
      'ANTIGRAVITY_CONVERSATION_ID',
      'ANTIGRAVITY_AGENT',
      'AGY_CONFIG_DIR',
    ],
  },
  { host: 'grok', vars: ['GROK_SESSION_ID', 'GROK_HOOK_EVENT', 'GROK_WORKSPACE_ROOT', 'GROK_LEADER_SOCKET'] },
  { host: 'cursor', vars: ['CURSOR_PLUGIN_ROOT', 'CURSOR_AGENT', 'CURSOR_TRACE_ID'] },
  { host: 'gemini', vars: ['GEMINI_CLI', 'GEMINI_EXTENSION_DIR', 'GEMINI_EXTENSION_ROOT'] },
  { host: 'copilot', vars: ['COPILOT_CLI', 'GITHUB_COPILOT_CLI'] },
  { host: 'opencode', vars: ['OPENCODE', 'OPENCODE_SESSION_ID', 'KILO_SESSION_ID'] },
  { host: 'pi', vars: ['PI_CODING_AGENT', 'PI_CODING_AGENT_DIR', 'OMP_SESSION_ID'] },
]);

const HARDENED_GIT_FLAGS = Object.freeze([
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.symlinks=false',
  '-c', 'protocol.file.allow=never',
]);

const VALID_SEMVER_RE = /^v?(\d{1,5})\.(\d{1,5})\.(\d{1,5})(?:-([0-9A-Za-z.-]{1,32}))?$/;

function getHomeDir(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  return (safeEnv.HOME && String(safeEnv.HOME).trim()) ||
    (safeEnv.USERPROFILE && String(safeEnv.USERPROFILE).trim()) ||
    os.homedir();
}

function resolveCrewConfigDir(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  if (safeEnv.CREW_CONFIG_DIR && String(safeEnv.CREW_CONFIG_DIR).trim()) {
    return path.resolve(String(safeEnv.CREW_CONFIG_DIR).trim());
  }
  return path.join(getHomeDir(safeEnv), '.config', 'crew');
}

function resolveAutoUpdatePaths(env = process.env) {
  const cfgDir = resolveCrewConfigDir(env);
  const autoUpdateDir = path.join(cfgDir, 'auto-update');
  return {
    cfgDir,
    autoUpdateDir,
    statePath: path.join(autoUpdateDir, `${PERSONA_ID}.json`),
    lockPath: path.join(autoUpdateDir, `${PERSONA_ID}.lock`),
    flashmobRegistryPath: path.join(cfgDir, 'registry', 'personas', 'flashmob.json'),
    flashmobAutoUpdatePath: path.join(cfgDir, 'auto-update.json'),
  };
}

function sanitizeShortText(raw, maxLen = 160) {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw).replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1)}…`;
}

function normalizeSemver(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = VALID_SEMVER_RE.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const pre = match[4] ? `-${match[4]}` : '';
  return `${major}.${minor}.${patch}${pre}`;
}

function parseSemverParts(raw) {
  const norm = normalizeSemver(raw);
  if (!norm) return null;
  const match = VALID_SEMVER_RE.exec(norm);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || '',
  };
}

/**
 * Compare two semver strings (`a` vs `b`).
 * Returns 1 if a > b, -1 if a < b, 0 if equal, or null if either is invalid.
 */
function compareSemver(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  if (pa.prerelease === pb.prerelease) return 0;
  return pa.prerelease > pb.prerelease ? 1 : -1;
}

function parseIntervalHours(raw, fallback = DEFAULT_INTERVAL_HOURS) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < MIN_INTERVAL_HOURS || n > MAX_INTERVAL_HOURS) {
    throw new Error(
      `Invalid auto-update interval "${raw}": expected integer hours between ${MIN_INTERVAL_HOURS} and ${MAX_INTERVAL_HOURS}`
    );
  }
  return n;
}

function parseEnvBool(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim().toLowerCase();
  if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
  if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
  return null;
}

function isEnclaveOrNoNetwork(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  return (
    parseEnvBool(safeEnv.CREW_ENCLAVE) === true ||
    parseEnvBool(safeEnv.CREW_NO_NETWORK) === true
  );
}

function normalizeHarnessName(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const key = raw.trim().toLowerCase().replace(/[_\s]+/g, '-');
  if (Object.prototype.hasOwnProperty.call(HARNESS_ALIASES, key)) {
    return HARNESS_ALIASES[key];
  }
  return null;
}

function isRunningInCliHarness(env = process.env, explicitHarness = null) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;

  // Crew Desktop explicitly sets CREW_APP — never auto-update as a CLI harness there
  if (
    safeEnv.CREW_APP !== undefined &&
    String(safeEnv.CREW_APP).trim() !== '' &&
    parseEnvBool(safeEnv.CREW_APP) !== false &&
    !explicitHarness
  ) {
    return { isCliHarness: false, harness: 'crew', source: 'env:CREW_APP' };
  }

  if (explicitHarness !== null && explicitHarness !== undefined && String(explicitHarness).trim() !== '') {
    const norm = normalizeHarnessName(String(explicitHarness));
    if (norm) {
      return {
        isCliHarness: CLI_HARNESS_IDS.has(norm),
        harness: norm,
        source: 'explicit',
      };
    }
    return { isCliHarness: false, harness: 'unknown', source: 'invalid' };
  }

  if (safeEnv.CREW_HARNESS && String(safeEnv.CREW_HARNESS).trim() !== '') {
    const norm = normalizeHarnessName(String(safeEnv.CREW_HARNESS));
    if (norm) {
      return {
        isCliHarness: CLI_HARNESS_IDS.has(norm),
        harness: norm,
        source: 'env:CREW_HARNESS',
      };
    }
    return { isCliHarness: false, harness: 'unknown', source: 'env:CREW_HARNESS' };
  }

  for (const probe of ENV_HARNESS_PROBES) {
    for (const varName of probe.vars) {
      if (safeEnv[varName] !== undefined && String(safeEnv[varName]).trim() !== '') {
        return {
          isCliHarness: CLI_HARNESS_IDS.has(probe.host),
          harness: probe.host,
          source: `env:${varName}`,
        };
      }
    }
  }

  return { isCliHarness: false, harness: 'unknown', source: 'none' };
}

function readManifestVersionSafe(filePath, stopDir = null) {
  try {
    assertNoAncestorSymlinks(filePath, 'manifest', stopDir);
    const st = assertNotSymlinkIfExists(filePath, 'manifest');
    if (!st || !st.isFile() || st.size <= 0 || st.size > 65536) return null;
    const raw = readRegularFileBounded(filePath, 65536, 'manifest', stopDir);
    const parsed = JSON.parse(raw);
    return normalizeSemver(parsed && parsed.version);
  } catch {
    return null;
  }
}

function readInstalledVersion(rootDir = ROOT) {
  const resolvedRoot = path.resolve(rootDir);
  return readManifestVersionSafe(path.join(resolvedRoot, 'package.json'), resolvedRoot) || '0.0.0';
}

function verifyClonedReleaseManifests(cloneDir, expectedVersion) {
  const safeVer = normalizeSemver(expectedVersion);
  if (!safeVer) {
    return { ok: false, error: 'Invalid expected release version' };
  }
  const resolvedClone = path.resolve(cloneDir);
  const pkgVer = readManifestVersionSafe(path.join(resolvedClone, 'package.json'), resolvedClone);
  if (pkgVer !== safeVer) {
    return {
      ok: false,
      error: `Cloned tag v${safeVer} package.json version mismatch (${pkgVer || 'missing'})`,
    };
  }
  const personaVer = readManifestVersionSafe(path.join(resolvedClone, 'crew-persona.json'), resolvedClone);
  if (personaVer !== safeVer) {
    return {
      ok: false,
      error: `Cloned tag v${safeVer} crew-persona.json version mismatch (${personaVer || 'missing'})`,
    };
  }
  return { ok: true, version: safeVer };
}

/**
 * Defer to CrewFlashMob when `$CREW_CONFIG_DIR/registry/personas/flashmob.json`
 * exists AND CrewFlashMob auto-update is enabled with persona updates on
 * (`$CREW_CONFIG_DIR/auto-update.json` does not disable `enabled`/`updatePersonas`).
 */
function shouldDeferToFlashmob(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  const { cfgDir, flashmobRegistryPath, flashmobAutoUpdatePath } = resolveAutoUpdatePaths(safeEnv);

  let regStat;
  try {
    assertNoAncestorSymlinks(flashmobRegistryPath, 'flashmob registry', cfgDir);
    regStat = assertNotSymlinkIfExists(flashmobRegistryPath, 'flashmob registry');
  } catch {
    return { deferred: false, reason: 'flashmob_registry_unsafe' };
  }

  if (!regStat || !regStat.isFile()) {
    return { deferred: false, reason: 'flashmob_not_installed' };
  }

  if (parseEnvBool(safeEnv.CREW_AUTO_UPDATE) === false) {
    return { deferred: false, reason: 'flashmob_env_disabled' };
  }

  const envPersonas = parseEnvBool(safeEnv.CREW_AUTO_UPDATE_PERSONAS);
  if (envPersonas === false) {
    return { deferred: false, reason: 'flashmob_personas_disabled' };
  }

  try {
    assertNoAncestorSymlinks(flashmobAutoUpdatePath, 'flashmob auto-update config', cfgDir);
    const fmStat = assertNotSymlinkIfExists(flashmobAutoUpdatePath, 'flashmob auto-update config');
    if (fmStat) {
      if (!fmStat.isFile() || fmStat.size > MAX_STATE_FILE_BYTES) {
        return { deferred: false, reason: 'flashmob_config_invalid' };
      }
      if (fmStat.size > 0) {
        const raw = readRegularFileBounded(
          flashmobAutoUpdatePath,
          MAX_STATE_FILE_BYTES,
          'flashmob auto-update config',
          cfgDir
        );
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          if (parsed.enabled === false) {
            return { deferred: false, reason: 'flashmob_disabled' };
          }
          if (parsed.updatePersonas === false && envPersonas !== true) {
            return { deferred: false, reason: 'flashmob_personas_disabled' };
          }
        }
      }
    }
  } catch {
    return { deferred: false, reason: 'flashmob_config_unreadable' };
  }

  return { deferred: true, reason: 'deferred_to_flashmob' };
}

function defaultAutoUpdateState(rootDir = ROOT) {
  return {
    schemaVersion: AUTO_UPDATE_SCHEMA_VERSION,
    personaId: PERSONA_ID,
    enabled: true,
    intervalHours: DEFAULT_INTERVAL_HOURS,
    installedVersion: readInstalledVersion(rootDir),
    latestVersion: null,
    lastCheckedAt: null,
    lastCheckStatus: 'idle',
    lastUpdatedAt: null,
    lastUpdatedFrom: null,
    lastHarness: null,
    lastError: null,
    sourceRepo: REPO_SLUG,
  };
}

function readAutoUpdateState(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const rootDir = opts.rootDir || ROOT;
  const defaults = defaultAutoUpdateState(rootDir);
  const { cfgDir, statePath } = resolveAutoUpdatePaths(env);

  let merged = { ...defaults };
  try {
    assertNoAncestorSymlinks(statePath, 'auto-update config', cfgDir);
    const st = assertNotSymlinkIfExists(statePath, 'auto-update config');
    if (st && st.isFile() && st.size > 0 && st.size <= MAX_STATE_FILE_BYTES) {
      const raw = readRegularFileBounded(statePath, MAX_STATE_FILE_BYTES, 'auto-update config', cfgDir);
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const intervalHours =
          Number.isInteger(parsed.intervalHours) &&
          parsed.intervalHours >= MIN_INTERVAL_HOURS &&
          parsed.intervalHours <= MAX_INTERVAL_HOURS
            ? parsed.intervalHours
            : DEFAULT_INTERVAL_HOURS;
        merged = {
          ...defaults,
          enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : defaults.enabled,
          intervalHours,
          installedVersion: defaults.installedVersion,
          latestVersion: normalizeSemver(parsed.latestVersion),
          lastCheckedAt:
            typeof parsed.lastCheckedAt === 'string' && parsed.lastCheckedAt.trim()
              ? parsed.lastCheckedAt.trim()
              : null,
          lastCheckStatus:
            typeof parsed.lastCheckStatus === 'string' && parsed.lastCheckStatus.trim()
              ? sanitizeShortText(parsed.lastCheckStatus, 40)
              : 'idle',
          lastUpdatedAt:
            typeof parsed.lastUpdatedAt === 'string' && parsed.lastUpdatedAt.trim()
              ? parsed.lastUpdatedAt.trim()
              : null,
          lastUpdatedFrom: normalizeSemver(parsed.lastUpdatedFrom),
          lastHarness:
            typeof parsed.lastHarness === 'string' && parsed.lastHarness.trim()
              ? sanitizeShortText(parsed.lastHarness, 32)
              : null,
          lastError: sanitizeShortText(parsed.lastError, 160),
        };
      }
    }
  } catch {
    // Fail open to safe defaults if state file is absent or unreadable
  }

  // Env kill-switch (`CREW_AUTO_UPDATE=0|false|off|no`) always overrides persisted enabled=true
  const envOverride = parseEnvBool(env.CREW_AUTO_UPDATE);
  if (envOverride === false) {
    merged.enabled = false;
  }

  return merged;
}

function writeAutoUpdateState(nextState, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const rootDir = opts.rootDir || ROOT;
  const { cfgDir, autoUpdateDir, statePath } = resolveAutoUpdatePaths(env);

  assertNoAncestorSymlinks(autoUpdateDir, 'auto-update directory', cfgDir);
  fs.mkdirSync(autoUpdateDir, { recursive: true, mode: 0o700 });
  assertNoAncestorSymlinks(statePath, 'auto-update config', cfgDir);
  assertNotSymlinkIfExists(statePath, 'auto-update config');

  const defaults = defaultAutoUpdateState(rootDir);
  const src = nextState && typeof nextState === 'object' ? nextState : {};
  const payload = {
    schemaVersion: AUTO_UPDATE_SCHEMA_VERSION,
    personaId: PERSONA_ID,
    enabled: typeof src.enabled === 'boolean' ? src.enabled : defaults.enabled,
    intervalHours: parseIntervalHours(src.intervalHours, defaults.intervalHours),
    installedVersion: normalizeSemver(src.installedVersion) || defaults.installedVersion,
    latestVersion: normalizeSemver(src.latestVersion),
    lastCheckedAt:
      typeof src.lastCheckedAt === 'string' && src.lastCheckedAt.trim()
        ? src.lastCheckedAt.trim()
        : null,
    lastCheckStatus: sanitizeShortText(src.lastCheckStatus, 40) || 'idle',
    lastUpdatedAt:
      typeof src.lastUpdatedAt === 'string' && src.lastUpdatedAt.trim()
        ? src.lastUpdatedAt.trim()
        : null,
    lastUpdatedFrom: normalizeSemver(src.lastUpdatedFrom),
    lastHarness: sanitizeShortText(src.lastHarness, 32),
    lastError: sanitizeShortText(src.lastError, 160),
    sourceRepo: REPO_SLUG,
  };

  writeAtomicNoFollow(
    statePath,
    `${JSON.stringify(payload, null, 2)}\n`,
    'auto-update config',
    0o600,
    cfgDir
  );
  return payload;
}

function updateAutoUpdateConfig(patch = {}, options = {}) {
  const current = readAutoUpdateState(options);
  const next = { ...current };
  if (patch.toggle === true) {
    next.enabled = !current.enabled;
  } else if (typeof patch.enabled === 'boolean') {
    next.enabled = patch.enabled;
  }
  if (patch.intervalHours !== undefined) {
    next.intervalHours = parseIntervalHours(patch.intervalHours, current.intervalHours);
  }
  return writeAutoUpdateState(next, options);
}

function isUpdateCheckDue(state, nowMs = Date.now()) {
  const s = state && typeof state === 'object' ? state : defaultAutoUpdateState();
  const intervalHours =
    Number.isInteger(s.intervalHours) &&
    s.intervalHours >= MIN_INTERVAL_HOURS &&
    s.intervalHours <= MAX_INTERVAL_HOURS
      ? s.intervalHours
      : DEFAULT_INTERVAL_HOURS;
  const intervalMs = intervalHours * 60 * 60 * 1000;

  if (!s.enabled) {
    return { due: false, reason: 'disabled', intervalMs, nextCheckAt: null };
  }
  if (!s.lastCheckedAt) {
    return { due: true, reason: 'never_checked', intervalMs, nextCheckAt: new Date(nowMs).toISOString() };
  }
  const lastMs = Date.parse(s.lastCheckedAt);
  if (!Number.isFinite(lastMs)) {
    return { due: true, reason: 'invalid_timestamp', intervalMs, nextCheckAt: new Date(nowMs).toISOString() };
  }
  const nextMs = lastMs + intervalMs;
  if (nowMs >= nextMs) {
    return { due: true, reason: 'interval_elapsed', intervalMs, nextCheckAt: new Date(nextMs).toISOString() };
  }
  return { due: false, reason: 'not_due', intervalMs, nextCheckAt: new Date(nextMs).toISOString() };
}

function tryAcquireUpdateLock(lockPath, autoUpdateDir, cfgDir, nowMs = Date.now()) {
  try {
    assertNoAncestorSymlinks(autoUpdateDir, 'auto-update directory', cfgDir);
    fs.mkdirSync(autoUpdateDir, { recursive: true, mode: 0o700 });
    assertNoAncestorSymlinks(lockPath, 'auto-update lock', cfgDir);
    const existing = assertNotSymlinkIfExists(lockPath, 'auto-update lock');
    if (existing) {
      if (!existing.isFile()) return null;
      const ageMs = nowMs - existing.mtimeMs;
      if (ageMs < LOCK_STALE_MS) {
        return null;
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        return null;
      }
    }
    const lockFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
    const fd = fs.openSync(lockPath, lockFlags, 0o600);
    try {
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date(nowMs).toISOString() }));
    } finally {
      fs.closeSync(fd);
    }
    return () => {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore cleanup races
      }
    };
  } catch {
    return null;
  }
}

function fetchJsonHttps(
  urlString,
  { timeoutMs = DEFAULT_HTTP_TIMEOUT_MS, userAgent = 'hipster-auto-update' } = {},
  redirectsLeft = 3
) {
  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(urlString);
    } catch (err) {
      reject(new Error(`Invalid URL: ${err.message}`));
      return;
    }
    if (parsedUrl.protocol !== 'https:') {
      reject(new Error('Refusing non-HTTPS update check URL'));
      return;
    }

    const req = https.get(
      parsedUrl,
      {
        headers: {
          'User-Agent': userAgent,
          Accept: 'application/vnd.github+json',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode || 0;
        if ((status === 301 || status === 302 || status === 307 || status === 308) && res.headers.location && redirectsLeft > 0) {
          res.resume();
          let nextUrl;
          try {
            nextUrl = new URL(res.headers.location, parsedUrl).toString();
          } catch (err) {
            reject(new Error(`Invalid redirect URL: ${err.message}`));
            return;
          }
          fetchJsonHttps(nextUrl, { timeoutMs, userAgent }, redirectsLeft - 1).then(resolve, reject);
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`HTTP ${status} from release check`));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_GITHUB_RESPONSE_BYTES) {
            req.destroy(new Error('Release metadata exceeded 256 KiB cap'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            const text = Buffer.concat(chunks, total).toString('utf8');
            resolve(JSON.parse(text));
          } catch (err) {
            reject(new Error(`Invalid release JSON: ${err.message}`));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Release check timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
  });
}

function fetchLatestVersionViaGitTags({ env = process.env, timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}) {
  const gitEnv = { ...(env && typeof env === 'object' ? env : process.env), GIT_TERMINAL_PROMPT: '0' };
  const res = spawnSync(
    'git',
    [...HARDENED_GIT_FLAGS, 'ls-remote', '--tags', '--refs', REPO_GIT_URL, 'v*'],
    {
      env: gitEnv,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  if (!res || res.status !== 0 || typeof res.stdout !== 'string') {
    return null;
  }
  let best = null;
  for (const line of res.stdout.split(/\r?\n/)) {
    const idx = line.indexOf('refs/tags/');
    if (idx < 0) continue;
    const tag = line.slice(idx + 'refs/tags/'.length).trim();
    const ver = normalizeSemver(tag);
    if (!ver || ver.includes('-')) continue;
    if (!best || compareSemver(ver, best) > 0) {
      best = ver;
    }
  }
  return best;
}

async function fetchLatestReleaseVersion(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const installedVersion = opts.installedVersion || readInstalledVersion(opts.rootDir || ROOT);
  const timeoutMs =
    Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_HTTP_TIMEOUT_MS;

  try {
    const body = await fetchJsonHttps(GITHUB_LATEST_RELEASE_URL, {
      timeoutMs,
      userAgent: `hipster-auto-update/${installedVersion}`,
    });
    const ver = normalizeSemver(body && (body.tag_name || body.name));
    if (ver) {
      return { ok: true, version: ver, source: 'github-releases' };
    }
  } catch (httpErr) {
    const gitVer = fetchLatestVersionViaGitTags({
      env: opts.env || process.env,
      timeoutMs: Math.max(timeoutMs, 10000),
    });
    if (gitVer) {
      return { ok: true, version: gitVer, source: 'git-tags' };
    }
    return {
      ok: false,
      version: null,
      error: sanitizeShortText(httpErr && httpErr.message ? httpErr.message : String(httpErr), 140),
    };
  }
  return { ok: false, version: null, error: 'Latest release did not contain a valid semver tag' };
}

function runGitSync(args, { cwd, env, timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}) {
  const gitEnv = { ...(env && typeof env === 'object' ? env : process.env), GIT_TERMINAL_PROMPT: '0' };
  const res = spawnSync('git', [...HARDENED_GIT_FLAGS, ...args], {
    cwd,
    env: gitEnv,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 512 * 1024,
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: Boolean(res && !res.error && res.status === 0),
    status: res && typeof res.status === 'number' ? res.status : 1,
    stdout: res && typeof res.stdout === 'string' ? res.stdout : '',
    stderr: res && typeof res.stderr === 'string' ? res.stderr : (res && res.error ? res.error.message : ''),
  };
}

function runInstallAllScript(installScriptPath, { cwd, env, timeoutMs = DEFAULT_INSTALL_TIMEOUT_MS } = {}) {
  const res = spawnSync(process.execPath, [installScriptPath, '--no-pull'], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: Boolean(res && !res.error && res.status === 0),
    status: res && typeof res.status === 'number' ? res.status : 1,
    stdout: res && typeof res.stdout === 'string' ? res.stdout : '',
    stderr: res && typeof res.stderr === 'string' ? res.stderr : (res && res.error ? res.error.message : ''),
  };
}

function applyHipsterUpdate({ latestVersion, rootDir = ROOT, env = process.env, repoGitUrl = REPO_GIT_URL } = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const hasGitDir = fs.existsSync(path.join(resolvedRoot, '.git'));

  // Strategy 1: Local git checkout — refuse to overwrite a dirty worktree; fast-forward clean `main`
  if (hasGitDir) {
    const statusRes = runGitSync(['status', '--porcelain'], { cwd: resolvedRoot, env, timeoutMs: 3000 });
    if (!statusRes.ok || statusRes.stdout.trim() !== '') {
      return {
        ok: false,
        skippedDirtyWorktree: true,
        error: 'Local git checkout has uncommitted changes; skipping automatic git pull',
      };
    }
    const branchRes = runGitSync(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: resolvedRoot, env, timeoutMs: 3000 });
    const remotesRes = runGitSync(['remote'], { cwd: resolvedRoot, env, timeoutMs: 3000 });
    const remotes = remotesRes.ok ? remotesRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];

    if (branchRes.ok && branchRes.stdout.trim() === 'main' && remotes.includes('origin')) {
      const pullRes = runGitSync(['pull', '--ff-only', 'origin', 'main', '--tags'], {
        cwd: resolvedRoot,
        env,
        timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
      });
      if (!pullRes.ok) {
        return {
          ok: false,
          error: sanitizeShortText(pullRes.stderr || 'git pull --ff-only failed', 140),
        };
      }
      const installScript = path.join(resolvedRoot, 'scripts', 'install-all.js');
      if (!fs.existsSync(installScript)) {
        return { ok: false, error: 'scripts/install-all.js missing after git pull' };
      }
      const syncRes = runInstallAllScript(installScript, { cwd: resolvedRoot, env });
      if (!syncRes.ok) {
        return {
          ok: false,
          error: sanitizeShortText(syncRes.stderr || 'install-all sync failed', 140),
        };
      }
      return {
        ok: true,
        method: 'git-ff-install',
        installedVersion: readInstalledVersion(resolvedRoot),
      };
    }
  }

  // Strategy 2: Standalone/cached install — shallow-clone v<latest> into a private temp dir and sync harnesses
  const safeVer = normalizeSemver(latestVersion);
  if (!safeVer) {
    return { ok: false, error: 'Invalid target version for standalone update' };
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `hipster-auto-update-${crypto.randomBytes(4).toString('hex')}-`));
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(tmpDir, 0o700);
    } catch {
      // ignore chmod errors on exotic fs
    }
  }
  try {
    const cloneDir = path.join(tmpDir, 'repo');
    const cloneRes = runGitSync(
      ['clone', '--depth', '1', '--branch', `v${safeVer}`, repoGitUrl, cloneDir],
      { cwd: tmpDir, env, timeoutMs: DEFAULT_GIT_TIMEOUT_MS }
    );
    if (!cloneRes.ok) {
      return {
        ok: false,
        error: sanitizeShortText(cloneRes.stderr || `git clone v${safeVer} failed`, 140),
      };
    }
    const verify = verifyClonedReleaseManifests(cloneDir, safeVer);
    if (!verify.ok) {
      return { ok: false, error: verify.error };
    }
    const installScript = path.join(cloneDir, 'scripts', 'install-all.js');
    if (!fs.existsSync(installScript)) {
      return { ok: false, error: 'scripts/install-all.js missing in cloned release' };
    }
    const syncRes = runInstallAllScript(installScript, { cwd: cloneDir, env });
    if (!syncRes.ok) {
      return {
        ok: false,
        error: sanitizeShortText(syncRes.stderr || 'install-all sync failed', 140),
      };
    }
    return {
      ok: true,
      method: 'release-clone-install',
      installedVersion: verify.version,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Check for Hipster solo updates (every `intervalHours`, default 24h) and
 * apply automatically when running standalone inside a CLI harness.
 * Defers immediately to CrewFlashMob when CrewFlashMob is installed and enabled.
 */
async function checkAndMaybeAutoUpdate(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const rootDir = opts.rootDir || ROOT;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const force = Boolean(opts.force);
  const checkOnly = Boolean(opts.checkOnly);
  const fetchLatest = typeof opts.fetchLatest === 'function' ? opts.fetchLatest : fetchLatestReleaseVersion;
  const applyUpdate = typeof opts.applyUpdate === 'function' ? opts.applyUpdate : applyHipsterUpdate;

  const state = readAutoUpdateState({ env, rootDir });
  const installedVersion = readInstalledVersion(rootDir);
  const harnessInfo = isRunningInCliHarness(env, opts.harness || null);

  if (!force && !state.enabled) {
    return {
      ok: true,
      checked: false,
      updated: false,
      status: 'skipped_disabled',
      installedVersion,
      latestVersion: state.latestVersion,
      harness: harnessInfo.harness,
      isCliHarness: harnessInfo.isCliHarness,
      state,
    };
  }

  if (isEnclaveOrNoNetwork(env)) {
    const nextState = writeAutoUpdateState(
      {
        ...state,
        installedVersion,
        lastCheckStatus: 'skipped_enclave',
        lastHarness: harnessInfo.harness,
        lastError: null,
      },
      { env, rootDir }
    );
    return {
      ok: true,
      checked: false,
      updated: false,
      status: 'skipped_enclave',
      installedVersion,
      latestVersion: nextState.latestVersion,
      harness: harnessInfo.harness,
      isCliHarness: harnessInfo.isCliHarness,
      state: nextState,
    };
  }

  if (!opts.ignoreFlashmob) {
    const deferInfo = shouldDeferToFlashmob(env);
    if (deferInfo.deferred) {
      return {
        ok: true,
        checked: false,
        updated: false,
        status: 'deferred_to_flashmob',
        reason: deferInfo.reason,
        installedVersion,
        latestVersion: state.latestVersion,
        harness: harnessInfo.harness,
        isCliHarness: harnessInfo.isCliHarness,
        state,
      };
    }
  }

  const dueInfo = isUpdateCheckDue(state, nowMs);
  if (!force && !dueInfo.due) {
    return {
      ok: true,
      checked: false,
      updated: false,
      status: state.lastCheckStatus || 'not_due',
      reason: dueInfo.reason,
      nextCheckAt: dueInfo.nextCheckAt,
      installedVersion,
      latestVersion: state.latestVersion,
      harness: harnessInfo.harness,
      isCliHarness: harnessInfo.isCliHarness,
      state,
    };
  }

  const { cfgDir, autoUpdateDir, lockPath } = resolveAutoUpdatePaths(env);
  const releaseLock = tryAcquireUpdateLock(lockPath, autoUpdateDir, cfgDir, nowMs);
  if (!releaseLock) {
    return {
      ok: true,
      checked: false,
      updated: false,
      status: 'locked',
      installedVersion,
      latestVersion: state.latestVersion,
      harness: harnessInfo.harness,
      isCliHarness: harnessInfo.isCliHarness,
      state,
    };
  }

  try {
    const latestRes = await fetchLatest({ installedVersion, env, rootDir, timeoutMs: opts.timeoutMs });
    if (!latestRes || !latestRes.ok || !normalizeSemver(latestRes.version)) {
      const errMsg = sanitizeShortText(
        (latestRes && latestRes.error) || 'Failed to resolve latest release version',
        160
      );
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion,
          lastCheckedAt: nowIso,
          lastCheckStatus: 'error',
          lastHarness: harnessInfo.harness,
          lastError: errMsg,
        },
        { env, rootDir }
      );
      return {
        ok: false,
        checked: true,
        updated: false,
        status: 'error',
        error: errMsg,
        installedVersion,
        latestVersion: nextState.latestVersion,
        harness: harnessInfo.harness,
        isCliHarness: harnessInfo.isCliHarness,
        state: nextState,
      };
    }

    const latestVersion = normalizeSemver(latestRes.version);
    const cmp = compareSemver(latestVersion, installedVersion);

    if (cmp === null || cmp <= 0) {
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion,
          latestVersion,
          lastCheckedAt: nowIso,
          lastCheckStatus: 'up_to_date',
          lastHarness: harnessInfo.harness,
          lastError: null,
        },
        { env, rootDir }
      );
      return {
        ok: true,
        checked: true,
        updated: false,
        status: 'up_to_date',
        installedVersion,
        latestVersion,
        harness: harnessInfo.harness,
        isCliHarness: harnessInfo.isCliHarness,
        state: nextState,
      };
    }

    if (checkOnly) {
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion,
          latestVersion,
          lastCheckedAt: nowIso,
          lastCheckStatus: 'update_available',
          lastHarness: harnessInfo.harness,
          lastError: null,
        },
        { env, rootDir }
      );
      return {
        ok: true,
        checked: true,
        updated: false,
        updateAvailable: true,
        status: 'update_available',
        installedVersion,
        latestVersion,
        harness: harnessInfo.harness,
        isCliHarness: harnessInfo.isCliHarness,
        state: nextState,
      };
    }

    if (!harnessInfo.isCliHarness && !opts.allowNonCli) {
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion,
          latestVersion,
          lastCheckedAt: nowIso,
          lastCheckStatus: 'skipped_non_cli',
          lastHarness: harnessInfo.harness,
          lastError: null,
        },
        { env, rootDir }
      );
      return {
        ok: true,
        checked: true,
        updated: false,
        updateAvailable: true,
        status: 'skipped_non_cli',
        installedVersion,
        latestVersion,
        harness: harnessInfo.harness,
        isCliHarness: false,
        state: nextState,
      };
    }

    const applyRes = await applyUpdate({
      installedVersion,
      latestVersion,
      rootDir,
      env,
      harness: harnessInfo.harness,
    });

    if (applyRes && applyRes.ok) {
      const updatedVersion = normalizeSemver(applyRes.installedVersion) || latestVersion;
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion: updatedVersion,
          latestVersion,
          lastCheckedAt: nowIso,
          lastCheckStatus: 'updated',
          lastUpdatedAt: nowIso,
          lastUpdatedFrom: installedVersion,
          lastHarness: harnessInfo.harness,
          lastError: null,
        },
        { env, rootDir }
      );
      return {
        ok: true,
        checked: true,
        updated: true,
        status: 'updated',
        method: applyRes.method || 'auto',
        previousVersion: installedVersion,
        installedVersion: updatedVersion,
        latestVersion,
        harness: harnessInfo.harness,
        isCliHarness: true,
        state: nextState,
      };
    }

    const applyErr = sanitizeShortText(
      (applyRes && applyRes.error) || 'Failed to apply Hipster update',
      160
    );
    const nextStatus = applyRes && applyRes.skippedDirtyWorktree ? 'update_available' : 'error';
    const nextState = writeAutoUpdateState(
      {
        ...state,
        installedVersion,
        latestVersion,
        lastCheckedAt: nowIso,
        lastCheckStatus: nextStatus,
        lastHarness: harnessInfo.harness,
        lastError: applyErr,
      },
      { env, rootDir }
    );
    return {
      ok: nextStatus === 'update_available',
      checked: true,
      updated: false,
      updateAvailable: true,
      status: nextStatus,
      error: applyErr,
      installedVersion,
      latestVersion,
      harness: harnessInfo.harness,
      isCliHarness: true,
      state: nextState,
    };
  } finally {
    releaseLock();
  }
}

/**
 * Fast (< 1 ms) non-blocking trigger called by Hipster's SessionStart hook.
 * Spawns a detached, unref'd background `node lib/auto-update.js check --background`
 * ONLY when:
 *   1. Not in a Node test runner (`NODE_TEST_CONTEXT`) unless explicitly allowed
 *   2. Not in enclave / no-network mode (`CREW_ENCLAVE=1` / `CREW_NO_NETWORK=1`)
 *   3. Running inside a CLI harness (never inside Crew Desktop `CREW_APP=1`)
 *   4. CrewFlashMob is NOT owning persona auto-updates
 *   5. Auto-update is enabled and >= `intervalHours` (default 24h) elapsed
 *   6. No active update lock exists (< 5m)
 */
function maybeSpawnBackgroundUpdateCheck(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;

  if (
    env.NODE_TEST_CONTEXT &&
    !opts.allowInTest &&
    parseEnvBool(env.CREW_AUTO_UPDATE_ALLOW_IN_TEST) !== true
  ) {
    return { spawned: false, reason: 'test_context' };
  }
  if (isEnclaveOrNoNetwork(env)) {
    return { spawned: false, reason: 'enclave' };
  }

  const harnessInfo = isRunningInCliHarness(env, opts.harness || null);
  if (!harnessInfo.isCliHarness) {
    return { spawned: false, reason: 'non_cli_harness', harness: harnessInfo.harness };
  }

  if (!opts.ignoreFlashmob) {
    const deferInfo = shouldDeferToFlashmob(env);
    if (deferInfo.deferred) {
      return {
        spawned: false,
        reason: 'deferred_to_flashmob',
        status: 'deferred_to_flashmob',
      };
    }
  }

  const state = readAutoUpdateState({ env, rootDir: opts.rootDir || ROOT });
  const due = isUpdateCheckDue(state, nowMs);
  if (!due.due) {
    return { spawned: false, reason: due.reason, nextCheckAt: due.nextCheckAt };
  }

  const { cfgDir, lockPath } = resolveAutoUpdatePaths(env);
  try {
    assertNoAncestorSymlinks(lockPath, 'auto-update lock', cfgDir);
    const lockSt = assertNotSymlinkIfExists(lockPath, 'auto-update lock');
    if (lockSt && lockSt.isFile() && nowMs - lockSt.mtimeMs < LOCK_STALE_MS) {
      return { spawned: false, reason: 'locked' };
    }
  } catch {
    return { spawned: false, reason: 'lock_error' };
  }

  const cliPath = opts.cliPath || __filename;
  const child = spawnFn(
    process.execPath,
    [cliPath, 'check', '--background', '--harness', harnessInfo.harness],
    {
      detached: true,
      stdio: 'ignore',
      env,
      shell: false,
      windowsHide: true,
    }
  );
  if (child && typeof child.unref === 'function') {
    child.unref();
  }
  return { spawned: true, reason: due.reason, harness: harnessInfo.harness };
}

function getAutoUpdateStatusSummary(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const state = readAutoUpdateState({ env, rootDir: opts.rootDir || ROOT });
  const due = isUpdateCheckDue(state, nowMs);
  const harnessInfo = isRunningInCliHarness(env, opts.harness || null);
  const deferInfo = shouldDeferToFlashmob(env);
  return {
    schemaVersion: AUTO_UPDATE_SCHEMA_VERSION,
    personaId: PERSONA_ID,
    enabled: state.enabled,
    intervalHours: state.intervalHours,
    installedVersion: state.installedVersion,
    latestVersion: state.latestVersion,
    lastCheckedAt: state.lastCheckedAt,
    nextCheckAt: due.nextCheckAt,
    checkDue: due.due,
    status: deferInfo.deferred ? 'deferred_to_flashmob' : state.lastCheckStatus,
    deferredToFlashmob: deferInfo.deferred,
    deferReason: deferInfo.reason,
    lastUpdatedAt: state.lastUpdatedAt,
    lastUpdatedFrom: state.lastUpdatedFrom,
    lastError: state.lastError,
    harness: harnessInfo.harness,
    isCliHarness: harnessInfo.isCliHarness,
    enclaveBlocked: isEnclaveOrNoNetwork(env),
  };
}

function formatBoundedJson(obj) {
  const json = `${JSON.stringify(obj, null, 2)}\n`;
  if (Buffer.byteLength(json, 'utf8') <= MAX_AUTO_UPDATE_CLI_BYTES) return json;
  const compact = `${JSON.stringify(obj)}\n`;
  if (Buffer.byteLength(compact, 'utf8') <= MAX_AUTO_UPDATE_CLI_BYTES) return compact;
  return `${JSON.stringify({ ok: Boolean(obj && obj.ok), status: (obj && obj.status) || 'truncated' })}\n`;
}

function formatStatusHuman(summary) {
  const lines = [
    `Hipster Solo Auto-Update (v${summary.installedVersion})`,
    `  enabled           : ${summary.enabled ? 'ENABLED' : 'DISABLED'}`,
    `  intervalHours     : ${summary.intervalHours}h`,
    `  status            : ${summary.status}`,
    `  deferredFlashMob  : ${summary.deferredToFlashmob ? `YES (${summary.deferReason})` : 'NO (solo mode)'}`,
    `  harness           : ${summary.harness} (cli=${summary.isCliHarness})`,
    `  latestVersion     : ${summary.latestVersion || 'unknown'}`,
    `  lastCheckedAt     : ${summary.lastCheckedAt || 'never'}`,
    `  nextCheckAt       : ${summary.nextCheckAt || 'n/a'}`,
  ];
  if (summary.lastError) lines.push(`  lastError         : ${summary.lastError}`);
  return `${lines.join('\n')}\n`;
}

function formatCliUsage() {
  return [
    'Usage: node lib/auto-update.js <command> [options]',
    '',
    'Commands:',
    '  status                             Show solo auto-update status and CrewFlashMob deferral state',
    '  check                              Run update check (and apply in CLI harness if newer release exists)',
    '  config                             Update persisted auto-update settings',
    '',
    'Options:',
    '  --json                             Emit bounded (<= 8 KiB) JSON output',
    '  --background                       Suppress stdout (used by SessionStart background spawn)',
    '  --force                            Bypass 24h cadence throttle (still respects enclave/flashmob)',
    '  --check-only                       Check latest release without applying update',
    '  --harness <id>                     Explicit harness override',
    '  --enable / --disable / --toggle    Toggle solo auto-update enabled state (config)',
    `  --interval-hours <${MIN_INTERVAL_HOURS}..${MAX_INTERVAL_HOURS}>            Set check cadence in hours (config)`,
    '  -h, --help                         Show this help message',
  ].join('\n');
}

async function runAutoUpdateCli(argv = [], options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const rootDir = opts.rootDir || ROOT;
  const args = Array.isArray(argv) ? argv : [];
  const sub = args[0] && !args[0].startsWith('-') ? args[0].toLowerCase() : 'status';
  const rest = args[0] && !args[0].startsWith('-') ? args.slice(1) : args;

  let json = false;
  let background = false;
  let force = false;
  let checkOnly = false;
  let harness = null;
  let enableFlag = false;
  let disableFlag = false;
  let toggleFlag = false;
  let intervalHours;
  let help = false;

  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === '--json') json = true;
    else if (a === '--background') background = true;
    else if (a === '--force') force = true;
    else if (a === '--check-only') checkOnly = true;
    else if (a === '--enable') enableFlag = true;
    else if (a === '--disable') disableFlag = true;
    else if (a === '--toggle') toggleFlag = true;
    else if (a === '-h' || a === '--help') help = true;
    else if (a === '--harness') {
      const next = rest[i + 1];
      if (!next || next.startsWith('-')) throw new Error('Missing value for --harness');
      harness = next;
      i += 1;
    } else if (a.startsWith('--harness=')) {
      harness = a.slice('--harness='.length);
    } else if (a === '--interval-hours') {
      const next = rest[i + 1];
      if (!next || next.startsWith('-')) throw new Error('Missing value for --interval-hours');
      intervalHours = parseIntervalHours(next);
      i += 1;
    } else if (a.startsWith('--interval-hours=')) {
      intervalHours = parseIntervalHours(a.slice('--interval-hours='.length));
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }

  if (help) {
    return { ok: true, stdout: `${formatCliUsage()}\n`, exitCode: 0 };
  }

  if (sub === 'status') {
    const summary = getAutoUpdateStatusSummary({ env, rootDir, harness });
    return {
      ok: true,
      data: summary,
      stdout: background ? '' : json ? formatBoundedJson(summary) : formatStatusHuman(summary),
      exitCode: 0,
    };
  }

  if (sub === 'config') {
    const modeFlags = [enableFlag, disableFlag, toggleFlag].filter(Boolean).length;
    if (modeFlags > 1) {
      throw new Error('Specify at most one of --enable, --disable, or --toggle');
    }
    const patch = {};
    if (enableFlag) patch.enabled = true;
    if (disableFlag) patch.enabled = false;
    if (toggleFlag) patch.toggle = true;
    if (intervalHours !== undefined) patch.intervalHours = intervalHours;
    const updated = updateAutoUpdateConfig(patch, { env, rootDir });
    return {
      ok: true,
      data: updated,
      stdout: background
        ? ''
        : json
          ? formatBoundedJson(updated)
          : `Hipster solo auto-update config updated: enabled=${updated.enabled}, intervalHours=${updated.intervalHours}h\n`,
      exitCode: 0,
    };
  }

  if (sub === 'check') {
    const res = await checkAndMaybeAutoUpdate({
      env,
      rootDir,
      force,
      checkOnly,
      harness,
      ...(typeof opts.fetchLatest === 'function' ? { fetchLatest: opts.fetchLatest } : {}),
      ...(typeof opts.applyUpdate === 'function' ? { applyUpdate: opts.applyUpdate } : {}),
    });
    const stdout = background
      ? ''
      : json
        ? formatBoundedJson(res)
        : `Hipster solo auto-update check: status=${res.status} (installed=v${res.installedVersion}${res.latestVersion ? `, latest=v${res.latestVersion}` : ''})\n`;
    return { ok: Boolean(res.ok), data: res, stdout, exitCode: res.ok ? 0 : 1 };
  }

  throw new Error(`Unknown subcommand "${sub}". Use status, check, or config.`);
}

module.exports = {
  AUTO_UPDATE_SCHEMA_VERSION,
  PERSONA_ID,
  DEFAULT_INTERVAL_HOURS,
  MIN_INTERVAL_HOURS,
  MAX_INTERVAL_HOURS,
  MAX_STATE_FILE_BYTES,
  MAX_GITHUB_RESPONSE_BYTES,
  MAX_AUTO_UPDATE_CLI_BYTES,
  LOCK_STALE_MS,
  CLI_HARNESS_IDS,
  HARDENED_GIT_FLAGS,
  REPO_SLUG,
  REPO_GIT_URL,
  GITHUB_LATEST_RELEASE_URL,
  resolveCrewConfigDir,
  resolveAutoUpdatePaths,
  readInstalledVersion,
  verifyClonedReleaseManifests,
  normalizeSemver,
  compareSemver,
  parseIntervalHours,
  parseEnvBool,
  isEnclaveOrNoNetwork,
  isRunningInCliHarness,
  shouldDeferToFlashmob,
  defaultAutoUpdateState,
  readAutoUpdateState,
  writeAutoUpdateState,
  updateAutoUpdateConfig,
  isUpdateCheckDue,
  tryAcquireUpdateLock,
  fetchJsonHttps,
  fetchLatestReleaseVersion,
  applyHipsterUpdate,
  checkAndMaybeAutoUpdate,
  maybeSpawnBackgroundUpdateCheck,
  getAutoUpdateStatusSummary,
  runAutoUpdateCli,
};

if (require.main === module) {
  runAutoUpdateCli(process.argv.slice(2))
    .then((res) => {
      if (res && res.stdout) process.stdout.write(res.stdout);
      process.exitCode = res ? res.exitCode : 0;
    })
    .catch((err) => {
      process.stderr.write(`Error: ${err && err.message ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}

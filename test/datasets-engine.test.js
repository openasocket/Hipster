'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATASETS_ENGINE_PATH = path.join(ROOT, 'engine', 'datasets.js');

const {
  DATASET_ID,
  SYNC_HINT,
  VALID_COLLECTIONS,
  MAX_STDOUT_BYTES,
  BUILTIN_COLLECTIONS,
  scrubString,
  scrubValue,
  loadSyncedDataset,
  queryDataset,
  fitJsonWithinBudget,
} = require('../engine/datasets');

function makeTmpDir(prefix = 'hp-datasets-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function sha256Hex(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function createSyncedBundle(crewDir, filesSpec, pointerOverrides = {}) {
  const datasetDir = path.join(crewDir, 'datasets', DATASET_ID);
  fs.mkdirSync(datasetDir, { recursive: true });

  const manifestFiles = [];
  for (const spec of filesSpec) {
    const targetPath = path.join(datasetDir, spec.relPath);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const rawText = typeof spec.content === 'string'
      ? spec.content
      : JSON.stringify(spec.content, null, 2);
    fs.writeFileSync(targetPath, rawText, 'utf8');
    manifestFiles.push({
      path: spec.relPath,
      collection: spec.collection,
      sha256: spec.sha256 || sha256Hex(rawText),
    });
  }

  const pointer = {
    dataset: DATASET_ID,
    version: 'v1.2.3',
    updatedAt: '2026-12-05T12:00:00Z',
    files: manifestFiles,
    ...pointerOverrides,
  };
  const pointerPath = path.join(datasetDir, 'current.json');
  fs.writeFileSync(pointerPath, JSON.stringify(pointer, null, 2), 'utf8');
  return { datasetDir, pointerPath, pointer };
}

function runDatasetsCli(args, env, preloadPath = null) {
  const nodeArgs = [];
  if (preloadPath) {
    nodeArgs.push('-r', preloadPath);
  }
  nodeArgs.push(DATASETS_ENGINE_PATH, ...args);
  return spawnSync(process.execPath, nodeArgs, {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 15000,
    shell: false,
  });
}

test('synced local wcag-apca-aria bundle passes SHA-256 verification and writes --out atomically', () => {
  const tmpRoot = makeTmpDir('hp-ds-synced-');
  try {
    const crewDir = path.join(tmpRoot, 'crew');
    const homeDir = path.join(tmpRoot, 'home');
    fs.mkdirSync(crewDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    const syncedRecord = {
      id: 'synced-apca-90',
      title: 'Synced APCA Lc 90 Display Standard',
      minLc: 90,
      summary: 'Custom synced APCA Lc 90 record from verified local bundle.',
      tags: ['apca', 'contrast', 'synced-only'],
    };

    createSyncedBundle(crewDir, [
      {
        relPath: 'v1.2.3/wcag-apca.json',
        collection: 'wcag-apca',
        content: [syncedRecord],
      },
      {
        relPath: 'v1.2.3/viewports.json',
        collection: 'viewports',
        content: [
          {
            id: 'synced-ultrawide',
            title: 'Synced Ultrawide 2560x1080',
            width: 2560,
            height: 1080,
            summary: 'Verified synced ultrawide viewport entry.',
            tags: ['viewport', 'ultrawide'],
          },
        ],
      },
    ]);

    const env = { CREW_CONFIG_DIR: crewDir, HOME: homeDir, USERPROFILE: homeDir };
    const loaded = loadSyncedDataset(env);
    assert.strictEqual(loaded.status, 'verified');
    assert.strictEqual(loaded.version, 'v1.2.3');
    assert.match(loaded.manifestSha256, /^[a-f0-9]{64}$/);
    assert.strictEqual(loaded.collections['wcag-apca'].length, 1);
    assert.strictEqual(loaded.collections['wcag-apca'][0].id, 'synced-apca-90');

    const queried = queryDataset({ query: 'apca', collection: 'wcag-apca', env });
    assert.strictEqual(queried.source, 'synced-bundle');
    assert.strictEqual(queried.verified, true);
    assert.strictEqual(queried.offlineOnly, true);
    assert.strictEqual(queried.hint, null);
    assert.strictEqual(queried.records.length, 1);
    assert.strictEqual(queried.records[0].id, 'synced-apca-90');

    const outPath = path.join(tmpRoot, 'dataset-out.json');
    const cliRes = runDatasetsCli(
      ['--query', 'apca', '--collection', 'wcag-apca', '--out', outPath, '--json'],
      { ...env, PATH: process.env.PATH || '' }
    );
    assert.strictEqual(cliRes.status, 0, `CLI failed: ${cliRes.stderr}`);
    assert.ok(Buffer.byteLength(cliRes.stdout, 'utf8') <= MAX_STDOUT_BYTES);

    const stdoutJson = JSON.parse(cliRes.stdout);
    assert.strictEqual(stdoutJson.source, 'synced-bundle');
    assert.strictEqual(stdoutJson.verified, true);
    assert.strictEqual(stdoutJson.version, 'v1.2.3');
    assert.strictEqual(stdoutJson.outputFile, 'dataset-out.json');
    assert.strictEqual(stdoutJson.records[0].id, 'synced-apca-90');

    const written = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.strictEqual(written.source, 'synced-bundle');
    assert.strictEqual(written.records[0].id, 'synced-apca-90');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('tampered bundle SHA-256, path traversal, and invalid manifest fail closed without fallback', () => {
  const tmpRoot = makeTmpDir('hp-ds-tamper-');
  try {
    const crewDir = path.join(tmpRoot, 'crew');
    const homeDir = path.join(tmpRoot, 'home');
    fs.mkdirSync(crewDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    const { datasetDir, pointerPath } = createSyncedBundle(crewDir, [
      {
        relPath: 'wcag-apca.json',
        collection: 'wcag-apca',
        content: [{ id: 'clean-1', title: 'Clean Contrast', summary: 'Valid checksum entry', tags: ['contrast'] }],
      },
    ]);

    const bundleFile = path.join(datasetDir, 'wcag-apca.json');
    fs.writeFileSync(bundleFile, fs.readFileSync(bundleFile, 'utf8') + ' ', 'utf8');

    const env = { CREW_CONFIG_DIR: crewDir, HOME: homeDir, USERPROFILE: homeDir };
    assert.throws(
      () => loadSyncedDataset(env),
      (err) => err && err.code === 'DATASET_SHA256_MISMATCH'
    );
    assert.throws(
      () => queryDataset({ query: 'contrast', env }),
      (err) => err && err.code === 'DATASET_SHA256_MISMATCH'
    );

    const cliRes = runDatasetsCli(['--query', 'contrast', '--json'], { ...env, PATH: process.env.PATH || '' });
    assert.strictEqual(cliRes.status, 1, 'Tampered SHA-256 must exit 1');
    assert.strictEqual(cliRes.stdout.trim(), '', 'Tampered bundle must never emit fallback JSON on stdout');
    assert.match(cliRes.stderr, /DATASET_SHA256_MISMATCH/);

    // Path traversal in current.json fails closed
    fs.writeFileSync(
      pointerPath,
      JSON.stringify({
        dataset: DATASET_ID,
        version: 'v1.0.0',
        files: [{ path: '../escape.json', sha256: 'a'.repeat(64), collection: 'wcag-apca' }],
      }),
      'utf8'
    );
    assert.throws(
      () => loadSyncedDataset(env),
      (err) => err && err.code === 'DATASET_PATH_TRAVERSAL'
    );

    // Malformed JSON in current.json fails closed
    fs.writeFileSync(pointerPath, '{not valid json', 'utf8');
    assert.throws(
      () => loadSyncedDataset(env),
      (err) => err && err.code === 'DATASET_INVALID_MANIFEST'
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('symlinked dataset directory, bundle files, current.json, and --out target are rejected with ESYMLINK', () => {
  const tmpRoot = makeTmpDir('hp-ds-symlink-');
  try {
    const crewDir = path.join(tmpRoot, 'crew');
    const homeDir = path.join(tmpRoot, 'home');
    const datasetsRoot = path.join(crewDir, 'datasets');
    const externalDir = path.join(tmpRoot, 'external-bundle');
    fs.mkdirSync(datasetsRoot, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(externalDir, { recursive: true });

    const externalPayload = JSON.stringify([{ id: 'ext', title: 'External', summary: 'External', tags: ['contrast'] }]);
    fs.writeFileSync(path.join(externalDir, 'wcag-apca.json'), externalPayload, 'utf8');
    fs.writeFileSync(
      path.join(externalDir, 'current.json'),
      JSON.stringify({
        dataset: DATASET_ID,
        version: 'v1.0.0',
        files: [{ path: 'wcag-apca.json', sha256: sha256Hex(externalPayload), collection: 'wcag-apca' }],
      }),
      'utf8'
    );

    const symlinkDatasetDir = path.join(datasetsRoot, DATASET_ID);
    fs.symlinkSync(externalDir, symlinkDatasetDir, process.platform === 'win32' ? 'junction' : 'dir');

    const env = { CREW_CONFIG_DIR: crewDir, HOME: homeDir, USERPROFILE: homeDir };
    assert.throws(
      () => loadSyncedDataset(env),
      (err) => err && err.code === 'ESYMLINK'
    );
    assert.throws(
      () => queryDataset({ query: 'contrast', env }),
      (err) => err && err.code === 'ESYMLINK'
    );

    const cliDirSym = runDatasetsCli(['--query', 'contrast', '--json'], { ...env, PATH: process.env.PATH || '' });
    assert.strictEqual(cliDirSym.status, 1);
    assert.strictEqual(cliDirSym.stdout.trim(), '');
    assert.match(cliDirSym.stderr, /ESYMLINK/);

    if (process.platform !== 'win32') {
      fs.rmSync(symlinkDatasetDir, { recursive: true, force: true });

      const decoyFile = path.join(tmpRoot, 'decoy-bundle.json');
      fs.writeFileSync(decoyFile, externalPayload, 'utf8');

      const realDatasetDir = path.join(datasetsRoot, DATASET_ID);
      fs.mkdirSync(realDatasetDir, { recursive: true });
      const symBundleFile = path.join(realDatasetDir, 'wcag-apca.json');
      fs.symlinkSync(decoyFile, symBundleFile);
      fs.writeFileSync(
        path.join(realDatasetDir, 'current.json'),
        JSON.stringify({
          dataset: DATASET_ID,
          version: 'v1.0.0',
          files: [{ path: 'wcag-apca.json', sha256: sha256Hex(externalPayload), collection: 'wcag-apca' }],
        }),
        'utf8'
      );

      assert.throws(
        () => loadSyncedDataset(env),
        (err) => err && err.code === 'ESYMLINK'
      );
      const cliFileSym = runDatasetsCli(['--query', 'contrast', '--json'], { ...env, PATH: process.env.PATH || '' });
      assert.strictEqual(cliFileSym.status, 1);
      assert.match(cliFileSym.stderr, /ESYMLINK/);

      // Symlinked current.json rejected
      fs.rmSync(symBundleFile);
      fs.writeFileSync(symBundleFile, externalPayload, 'utf8');
      const realPointer = path.join(tmpRoot, 'decoy-current.json');
      fs.writeFileSync(realPointer, fs.readFileSync(path.join(realDatasetDir, 'current.json'), 'utf8'), 'utf8');
      fs.rmSync(path.join(realDatasetDir, 'current.json'));
      fs.symlinkSync(realPointer, path.join(realDatasetDir, 'current.json'));
      assert.throws(
        () => loadSyncedDataset(env),
        (err) => err && err.code === 'ESYMLINK'
      );

      // Symlinked --out target rejected without modifying decoy
      const outTarget = path.join(tmpRoot, 'out-decoy.json');
      fs.writeFileSync(outTarget, 'DO_NOT_OVERWRITE', 'utf8');
      const outSym = path.join(tmpRoot, 'out-sym.json');
      fs.symlinkSync(outTarget, outSym);
      const emptyCrew = path.join(tmpRoot, 'empty-crew');
      fs.mkdirSync(emptyCrew, { recursive: true });
      const outSymRes = runDatasetsCli(
        ['--query', 'contrast', '--out', outSym, '--json'],
        { CREW_CONFIG_DIR: emptyCrew, HOME: homeDir, USERPROFILE: homeDir, PATH: process.env.PATH || '' }
      );
      assert.strictEqual(outSymRes.status, 1);
      assert.match(outSymRes.stderr, /ESYMLINK/);
      assert.strictEqual(fs.readFileSync(outTarget, 'utf8'), 'DO_NOT_OVERWRITE');
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('unsynced store and --enclave mode perform zero network I/O and return builtin-fallback guidance', () => {
  const source = fs.readFileSync(DATASETS_ENGINE_PATH, 'utf8');
  for (const banned of [
    /\brequire\s*\(\s*['"](?:https?|net|tls|dgram|dns|child_process)['"]\s*\)/,
    /\bfetch\s*\(/,
  ]) {
    assert.strictEqual(banned.test(source), false, `engine/datasets.js must not reference ${banned}`);
  }

  const tmpRoot = makeTmpDir('hp-ds-enclave-');
  try {
    const emptyCrew = path.join(tmpRoot, 'empty-crew');
    const homeDir = path.join(tmpRoot, 'home');
    fs.mkdirSync(emptyCrew, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    const netGuardPath = path.join(tmpRoot, 'net-guard.cjs');
    fs.writeFileSync(
      netGuardPath,
      [
        "'use strict';",
        "const http = require('http');",
        "const https = require('https');",
        "const net = require('net');",
        "const dns = require('dns');",
        "const fail = (api) => () => { throw new Error('NETWORK_FORBIDDEN:' + api); };",
        "http.request = fail('http.request');",
        "http.get = fail('http.get');",
        "https.request = fail('https.request');",
        "https.get = fail('https.get');",
        "net.connect = fail('net.connect');",
        "net.createConnection = fail('net.createConnection');",
        "dns.lookup = fail('dns.lookup');",
        "globalThis.fetch = fail('fetch');",
      ].join('\n'),
      'utf8'
    );

    const env = {
      CREW_CONFIG_DIR: emptyCrew,
      HOME: homeDir,
      USERPROFILE: homeDir,
      PATH: process.env.PATH || '',
    };

    const unsyncedRes = runDatasetsCli(['--query', 'contrast', '--json'], env, netGuardPath);
    assert.strictEqual(unsyncedRes.status, 0, `Unsynced CLI failed: ${unsyncedRes.stderr}`);
    assert.ok(Buffer.byteLength(unsyncedRes.stdout, 'utf8') <= MAX_STDOUT_BYTES);
    const unsyncedJson = JSON.parse(unsyncedRes.stdout);
    assert.strictEqual(unsyncedJson.source, 'builtin-fallback');
    assert.strictEqual(unsyncedJson.verified, false);
    assert.strictEqual(unsyncedJson.enclave, false);
    assert.strictEqual(unsyncedJson.offlineOnly, true);
    assert.strictEqual(unsyncedJson.hint, SYNC_HINT);
    assert.ok(Array.isArray(unsyncedJson.records) && unsyncedJson.records.length > 0);

    const enclaveFlagRes = runDatasetsCli(['--collection', 'viewports', '--enclave', '--json'], env, netGuardPath);
    assert.strictEqual(enclaveFlagRes.status, 0, `--enclave CLI failed: ${enclaveFlagRes.stderr}`);
    const enclaveFlagJson = JSON.parse(enclaveFlagRes.stdout);
    assert.strictEqual(enclaveFlagJson.source, 'builtin-fallback');
    assert.strictEqual(enclaveFlagJson.enclave, true);
    assert.strictEqual(enclaveFlagJson.offlineOnly, true);
    assert.strictEqual(enclaveFlagJson.hint, SYNC_HINT);
    assert.ok(enclaveFlagJson.records.some((r) => r.id === 'mobile-standard'));

    const enclaveEnvRes = runDatasetsCli(
      ['--collection', 'heuristics', '--json'],
      { ...env, CREW_ENCLAVE: '1' },
      netGuardPath
    );
    assert.strictEqual(enclaveEnvRes.status, 0);
    const enclaveEnvJson = JSON.parse(enclaveEnvRes.stdout);
    assert.strictEqual(enclaveEnvJson.enclave, true);
    assert.strictEqual(enclaveEnvJson.source, 'builtin-fallback');

    for (const col of VALID_COLLECTIONS) {
      assert.ok(Array.isArray(BUILTIN_COLLECTIONS[col]) && BUILTIN_COLLECTIONS[col].length > 0);
      const res = queryDataset({ collection: col, env });
      assert.strictEqual(res.collection, col);
      assert.ok(res.records.length > 0);
    }

    const badCol = runDatasetsCli(['--collection', 'bogus', '--json'], env, netGuardPath);
    assert.strictEqual(badCol.status, 2);

    const badLimit = runDatasetsCli(['--limit', '0', '--json'], env, netGuardPath);
    assert.strictEqual(badLimit.status, 2);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('default JSON stdout is <= 8192 UTF-8 bytes and scrubs injected secrets and local paths via hooks/lib.js', () => {
  const tmpRoot = makeTmpDir('hp-ds-budget-');
  try {
    const crewDir = path.join(tmpRoot, 'crew');
    const homeDir = path.join(tmpRoot, 'home');
    fs.mkdirSync(crewDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    const synthGitHubToken = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4';
    const synthAwsKey = 'AKIA' + '1234567890ABCDEF';
    const synthLocalPath = ['', 'Users', 'sampledev', 'private', 'keys.pem'].join('/');
    const synthEmail = 'ops' + '@example.org';
    const synthInternalUrl = 'https://' + 'vault.corp.internal/token';

    const verboseRecords = [];
    for (let i = 0; i < 200; i += 1) {
      verboseRecords.push({
        id: `verbose-wcag-${String(i).padStart(3, '0')}`,
        title: `WCAG Contrast Record #${i} — ▸/▾ Expander`,
        summary: `Detail ${i}: ${synthGitHubToken} ${synthAwsKey} ${synthLocalPath} ${synthEmail} ${synthInternalUrl} ` + 'contrast '.repeat(14),
        tags: ['wcag', 'contrast', 'apca', 'budget'],
      });
    }

    createSyncedBundle(crewDir, [
      {
        relPath: 'wcag-apca.json',
        collection: 'wcag-apca',
        content: verboseRecords,
      },
    ]);

    const outPath = path.join(tmpRoot, 'full-scrubbed.json');
    const cliRes = runDatasetsCli(
      ['--collection', 'wcag-apca', '--limit', '50', '--out', outPath, '--json'],
      { CREW_CONFIG_DIR: crewDir, HOME: homeDir, USERPROFILE: homeDir, PATH: process.env.PATH || '' }
    );
    assert.strictEqual(cliRes.status, 0, `Budget CLI failed: ${cliRes.stderr}`);

    const stdoutBytes = Buffer.byteLength(cliRes.stdout, 'utf8');
    assert.ok(stdoutBytes <= MAX_STDOUT_BYTES, `Expected <= ${MAX_STDOUT_BYTES} UTF-8 bytes, got ${stdoutBytes}`);

    const parsed = JSON.parse(cliRes.stdout);
    assert.strictEqual(parsed.source, 'synced-bundle');
    assert.strictEqual(parsed.truncated, true);
    assert.ok(parsed.returned > 0 && parsed.returned < parsed.totalMatches);

    const outContent = fs.readFileSync(outPath, 'utf8');
    for (const surface of [cliRes.stdout, outContent]) {
      assert.ok(surface.includes('[redacted]'), 'Output must redact injected sensitive tokens');
      for (const secret of [synthGitHubToken, synthAwsKey, synthLocalPath, synthEmail, synthInternalUrl]) {
        assert.strictEqual(surface.includes(secret), false, `Output leaked sensitive token: ${secret}`);
      }
    }

    // Direct unit checks for fitJsonWithinBudget and scrubString / scrubValue
    const fitted = fitJsonWithinBudget({
      dataset: DATASET_ID,
      source: 'synced-bundle',
      verified: true,
      enclave: false,
      offlineOnly: true,
      totalMatches: 200,
      returned: 50,
      truncated: false,
      records: verboseRecords.slice(0, 50).map((rec) => scrubValue(rec)),
    }, MAX_STDOUT_BYTES);
    assert.ok(Buffer.byteLength(fitted.json, 'utf8') <= MAX_STDOUT_BYTES);
    assert.strictEqual(fitted.payload.truncated, true);
    assert.ok(fitted.payload.returned < 50);

    // Boundary check: reserving 1 byte for trailing newline keeps stdout (json + '\n') <= 8192 bytes
    const boundaryFitted = fitJsonWithinBudget({
      dataset: DATASET_ID,
      source: 'synced-bundle',
      verified: true,
      enclave: false,
      offlineOnly: true,
      totalMatches: 200,
      returned: 50,
      truncated: false,
      records: verboseRecords.slice(0, 50).map((rec) => scrubValue(rec)),
    }, MAX_STDOUT_BYTES - 1);
    assert.ok(Buffer.byteLength(boundaryFitted.json + '\n', 'utf8') <= MAX_STDOUT_BYTES);

    const scrubbedStr = scrubString(`leak ${synthGitHubToken} path ${synthLocalPath}`);
    assert.strictEqual(scrubbedStr.includes(synthGitHubToken), false);
    assert.strictEqual(scrubbedStr.includes(synthLocalPath), false);
    assert.ok(scrubbedStr.includes('[redacted]'));

    const protoObj = JSON.parse(`{"__proto__":{"polluted":true},"safe":"${synthAwsKey}"}`);
    const scrubbedObj = scrubValue(protoObj);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(scrubbedObj, '__proto__'), false);
    assert.strictEqual(scrubbedObj.safe, '[redacted]');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

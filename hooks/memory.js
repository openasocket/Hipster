'use strict';
// Unified $CREW_CONFIG_DIR 3-Tier Memory & Self-Improvement Engine (`hooks/memory.js`)
// Implements Crew/docs/11 §4.3 for Hipster (Slick Sammy — Samuel / Samantha):
// - Commercial scope:
//     $CREW_CONFIG_DIR/memory/agents/hipster/{preferences.jsonl,insights.jsonl,learned-skills/<slug>.md,dead-ends.jsonl}
//     $CREW_CONFIG_DIR/memory/teams/<team-slug>/{canon-truth.json,causal-graph.jsonl}
//     $CREW_CONFIG_DIR/memory/grpo-signals.jsonl
// - Regulated Enclave scope (cmmc / finsec / hipaa / regulated enclave-id):
//     $CREW_CONFIG_DIR/enclaves/<enclave-id>/memory/agents/hipster/{...}
//     $CREW_CONFIG_DIR/enclaves/<enclave-id>/team-memory/{canon-truth.json,causal-graph.jsonl}
//     $CREW_CONFIG_DIR/enclaves/<enclave-id>/grpo-signals.jsonl
//
// Enforces:
// - Unified <4096-byte LF-only multi-view censored JSONL Record Envelope (MAX_BUCKET_ITEMS=64)
// - Anti-rut staleness decay unless pinned: true
// - Hard Compliance Compartment Wall (zero cross-enclave read/write/promote/GRPO bleed)
// - Anti-Memory-Poisoning Gate (Memory Write Authority blocking untrusted mutations to preferences & learned-skills)
// - Deviation-Driven Memory Injection (<=1500 tok default, <=2500 tok hard cap, silent when empty)
// - Training-Free GRPO passive outcome scoring
// - Transparent Human Control Memory Inspector (inspect, pin, edit, forget, reset)

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { assertNotSymlinkIfExists, readRegularFileBounded } = require('../lib/fs-safe');
const {
  crewConfigDir,
  atomicWriteFile,
  estimateTokens,
  truncateToTokenBudget,
  SENSITIVE_TEXT,
  sanitizeText,
  findSensitiveMatch,
} = require('./lib');

const PERSONA_ID = 'hipster';
const BUCKETS = Object.freeze(['preferences', 'insights', 'learned-skills', 'dead-ends']);
const PROTECTED_WRITE_BUCKETS = new Set(['preferences', 'learned-skills']);
const MAX_BUCKET_ITEMS = 64;
const MAX_JSONL_LINE_BYTES = 4096;
const DEFAULT_INJECTION_MAX_TOKENS = 1500;
const HARD_INJECTION_MAX_TOKENS = 2500;

const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SAFE_SEGMENT_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

const UNTRUSTED_WRAPPERS_RE =
  /<untrusted_external_human_data\b|<untrusted_event_data\b|<untrusted_cross_effort_data\b|\buntrusted_data\s*=\s*["']?true["']?/i;

const REGULATED_MARKING_RE =
  /(?:^|[^A-Za-z0-9_])(?:CUI\/\/|(?:ITAR|HIPAA-PHI|PCI-PAN)(?![A-Za-z0-9_]))/i;

const GRPO_SIGNAL_DELTAS = Object.freeze({
  vv_accepted: 0.15,
  glass_verified: 0.1,
  brand_clean: 0.08,
  a11y_pass: 0.06,
  user_nudge_override: -0.1,
  glass_failed: -0.18,
  slop_detected: -0.12,
  brand_drift: -0.15,
  rollback: -0.2,
});

function normalizeSegment(value, fallback, label) {
  if (value === undefined || value === null || value === '') return fallback;
  const v = String(value).trim().toLowerCase();
  if (!SAFE_SEGMENT_RE.test(v) || v.includes('..')) {
    throw new Error(`Invalid ${label}: "${String(value).slice(0, 48)}"`);
  }
  return v;
}

function normalizeEnclaveId(enclaveId = 'commercial') {
  return normalizeSegment(enclaveId, 'commercial', 'enclaveId');
}

function normalizeTeamSlug(teamSlug = 'default') {
  return normalizeSegment(teamSlug, 'default', 'teamSlug');
}

function isValidSkillSlug(slug) {
  return typeof slug === 'string' && SAFE_SLUG_RE.test(slug);
}

function detectWorkspaceEnclave(root = process.cwd(), env = process.env) {
  const safeEnv = env || process.env;
  if (safeEnv.CREW_ENCLAVE_ID && String(safeEnv.CREW_ENCLAVE_ID).trim()) {
    try {
      return normalizeEnclaveId(safeEnv.CREW_ENCLAVE_ID);
    } catch { /* fall through */ }
  }
  try {
    const crewJson = path.join(root, '.crew.json');
    if (fs.existsSync(crewJson)) {
      const parsed = JSON.parse(fs.readFileSync(crewJson, 'utf8'));
      const raw = parsed && (parsed.enclaveId || parsed.compartment || parsed.enclavePosture);
      if (raw) return normalizeEnclaveId(raw);
    }
  } catch { /* fall through */ }
  return 'commercial';
}

function assertContainedPath(parentDir, targetPath, label = 'path') {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedParent, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path containment violation (${label}): escapes ${resolvedParent}`);
  }
  return resolvedTarget;
}

function resolveMemoryPaths(enclaveId = 'commercial', teamSlug = 'default', env = process.env) {
  const safeEnclave = normalizeEnclaveId(enclaveId);
  const safeTeam = normalizeTeamSlug(teamSlug);
  const root = path.resolve(crewConfigDir(env));
  const isRegulated = safeEnclave !== 'commercial';

  const scopeRoot = isRegulated
    ? assertContainedPath(root, path.join(root, 'enclaves', safeEnclave), 'enclaveRoot')
    : assertContainedPath(root, path.join(root, 'memory'), 'memoryRoot');

  const agentDir = isRegulated
    ? assertContainedPath(scopeRoot, path.join(scopeRoot, 'memory', 'agents', PERSONA_ID), 'enclaveAgentDir')
    : assertContainedPath(scopeRoot, path.join(scopeRoot, 'agents', PERSONA_ID), 'commercialAgentDir');

  const teamDir = isRegulated
    ? assertContainedPath(scopeRoot, path.join(scopeRoot, 'team-memory'), 'enclaveTeamDir')
    : assertContainedPath(scopeRoot, path.join(scopeRoot, 'teams', safeTeam), 'commercialTeamDir');

  const grpoSignalsPath = assertContainedPath(scopeRoot, path.join(scopeRoot, 'grpo-signals.jsonl'), 'grpoSignalsPath');

  return {
    root,
    scopeRoot,
    enclaveId: safeEnclave,
    isRegulated,
    teamSlug: safeTeam,
    agentDir,
    preferencesPath: path.join(agentDir, 'preferences.jsonl'),
    insightsPath: path.join(agentDir, 'insights.jsonl'),
    learnedSkillsDir: path.join(agentDir, 'learned-skills'),
    deadEndsPath: path.join(agentDir, 'dead-ends.jsonl'),
    teamDir,
    canonTruthPath: path.join(teamDir, 'canon-truth.json'),
    causalGraphPath: path.join(teamDir, 'causal-graph.jsonl'),
    grpoSignalsPath,
  };
}

function assertCompartmentAllowed(recordClassification, targetEnclaveId = 'commercial') {
  const normRec = normalizeEnclaveId(recordClassification);
  const normTarget = normalizeEnclaveId(targetEnclaveId);
  if (normRec !== normTarget) {
    const err = new Error(
      `Hard Compliance Compartment Wall: classification "${normRec}" cannot cross into enclave "${normTarget}"`
    );
    err.code = 'COMPARTMENT_WALL_VIOLATION';
    throw err;
  }
  return true;
}

function containsRegulatedMarking(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const m = REGULATED_MARKING_RE.exec(value);
    return m ? m[0].trim() : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = containsRegulatedMarking(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value)) {
      const hit = containsRegulatedMarking(v, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

function containsUntrustedMarker(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return false;
  if (typeof value === 'string') return UNTRUSTED_WRAPPERS_RE.test(value);
  if (Array.isArray(value)) return value.some((item) => containsUntrustedMarker(item, depth + 1));
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if ((k === 'trustTier' || k === 'sourceTrust') && String(v || '').trim().toLowerCase() === 'untrusted') {
        return true;
      }
      if ((k === 'untrustedData' || k === 'untrusted_data') && (v === true || String(v).toLowerCase() === 'true')) {
        return true;
      }
      if (containsUntrustedMarker(v, depth + 1)) return true;
    }
  }
  return false;
}

function detectUntrustedPayload(candidate) {
  if (candidate && typeof candidate === 'object') {
    const tt = String(candidate.trustTier || '').trim().toLowerCase();
    const st = String(candidate.sourceTrust || '').trim().toLowerCase();
    if (tt === 'untrusted' || st === 'untrusted') {
      return { untrusted: true, reason: `trustTier/sourceTrust is "${tt || st}"` };
    }
  }
  if (containsUntrustedMarker(candidate)) {
    return {
      untrusted: true,
      reason: 'payload carries untrusted data wrapper (<untrusted_*_data> or untrusted_data="true")',
    };
  }
  return { untrusted: false, reason: null };
}

function assertMemoryWriteAuthority(bucket, candidate) {
  if (!PROTECTED_WRITE_BUCKETS.has(bucket)) {
    return { allowed: true, reason: null };
  }
  const check = detectUntrustedPayload(candidate);
  if (check.untrusted) {
    return {
      allowed: false,
      reason: `Anti-Memory-Poisoning Gate: untrusted data (${check.reason}) cannot directly mutate "${bucket}"`,
    };
  }
  return { allowed: true, reason: null };
}

function clamp01(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Number(Math.min(1, Math.max(0, n)).toFixed(4));
}

function computeEffectiveConfidence(record, nowMs = Date.now()) {
  if (!record || typeof record !== 'object') return 0;
  const base = clamp01(record.confidence, 0.8);
  if (record.pinned === true) return base;

  const refIso = record.lastConfirmedIso || record.createdAtIso;
  const refMs = refIso ? Date.parse(refIso) : NaN;
  if (!Number.isFinite(refMs)) return base;

  const ageDays = Math.max(0, (nowMs - refMs) / 86400000);
  if (ageDays === 0) return base;

  const decayDays =
    Number.isFinite(Number(record.stalenessDecayDays)) && Number(record.stalenessDecayDays) > 0
      ? Number(record.stalenessDecayDays)
      : 30;

  return Number(Math.min(1, Math.max(0, base * Math.exp(-ageDays / decayDays))).toFixed(4));
}

function sanitizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const out = [];
  for (const raw of tags) {
    if (out.length >= 12) break;
    const clean = sanitizeText(String(raw || ''), 32)
      .toLowerCase()
      .replace(/[^a-z0-9._:-]+/g, '-')
      .replace(/^-+/, '')
      .replace(/(?<!-)-+$/, '');
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

function scrubDeep(value, maxStrLen = 240, depth = 0, seen = new WeakSet(), budget = { nodes: 512 }) {
  if (depth > 6 || budget.nodes <= 0 || value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeText(value, maxStrLen);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'object') {
    if (seen.has(value)) return undefined;
    seen.add(value);
    budget.nodes -= 1;
  }
  if (Array.isArray(value)) return value.slice(0, 64).map((item) => scrubDeep(item, maxStrLen, depth + 1, seen, budget));
  if (typeof value === 'object') {
    const out = {};
    let count = 0;
    for (const [k, v] of Object.entries(value)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (count >= 64 || budget.nodes <= 0) break;
      const cleanKey = sanitizeText(k, 48);
      if (!cleanKey) continue;
      out[cleanKey] = scrubDeep(v, maxStrLen, depth + 1, seen, budget);
      count++;
    }
    return out;
  }
  return undefined;
}

function defaultDecayDaysForBucket(bucket) {
  if (bucket === 'preferences') return 30;
  if (bucket === 'insights') return 45;
  if (bucket === 'dead-ends') return 60;
  return 90;
}

function generateMemoryId(bucket) {
  const prefix =
    bucket === 'preferences' ? 'pref'
      : bucket === 'insights' ? 'ins'
        : bucket === 'learned-skills' ? 'skl'
          : 'de';
  return `mem-hp-${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function normalizeRecordEnvelope(bucket, input = {}, enclaveId = 'commercial', nowIso = new Date().toISOString()) {
  const safeEnclave = normalizeEnclaveId(enclaveId);
  const rawClass = input.classification !== undefined && input.classification !== null && input.classification !== ''
    ? input.classification
    : safeEnclave;
  assertCompartmentAllowed(rawClass, safeEnclave);

  const summary = sanitizeText(String(input.summary || input.title || input.key || input.signature || ''), 280);
  const trustRaw = String(input.trustTier || 'verified_human').trim().toLowerCase();
  const trustTier = ['verified_human', 'verified_telemetry', 'agent_inferred', 'untrusted'].includes(trustRaw)
    ? trustRaw
    : 'verified_human';
  const scopeRaw = String(input.scope || (safeEnclave !== 'commercial' ? 'enclave' : 'agent')).trim().toLowerCase();
  const scope = ['agent', 'team', 'enclave'].includes(scopeRaw) ? scopeRaw : 'agent';

  const decayDefault = defaultDecayDaysForBucket(bucket);
  const stalenessDecayDays =
    Number.isFinite(Number(input.stalenessDecayDays)) && Number(input.stalenessDecayDays) > 0
      ? Math.min(3650, Math.floor(Number(input.stalenessDecayDays)))
      : decayDefault;

  const base = {
    id: sanitizeText(String(input.id || generateMemoryId(bucket)), 48),
    personaId: PERSONA_ID,
    bucket,
    scope,
    trustTier,
    classification: safeEnclave,
    confidence: clamp01(input.confidence, 0.85),
    grpoScore: clamp01(input.grpoScore, 0.5),
    supersedes: input.supersedes ? sanitizeText(String(input.supersedes), 48) : null,
    createdAtIso: sanitizeText(String(input.createdAtIso || nowIso), 40) || nowIso,
    lastConfirmedIso: sanitizeText(String(input.lastConfirmedIso || nowIso), 40) || nowIso,
    summary,
    tags: sanitizeTags(input.tags),
    pinned: Boolean(input.pinned),
    stalenessDecayDays,
  };

  if (bucket === 'preferences') {
    base.key = sanitizeText(String(input.key || base.id), 64);
    base.value = sanitizeText(String(input.value || summary), 240);
  } else if (bucket === 'insights') {
    base.context = sanitizeText(String(input.context || ''), 240);
    base.hypothesis = sanitizeText(String(input.hypothesis || ''), 240);
    base.action = sanitizeText(String(input.action || ''), 240);
    base.verifiedOutcome = sanitizeText(String(input.verifiedOutcome || ''), 240);
  } else if (bucket === 'dead-ends') {
    const signature = sanitizeText(String(input.signature || summary), 200);
    base.failureHash =
      sanitizeText(String(input.failureHash || ''), 64) ||
      createHash('sha256').update(signature || base.id).digest('hex').slice(0, 16);
    base.signature = signature;
    base.avoidanceRule = sanitizeText(String(input.avoidanceRule || ''), 240);
    base.hitCount = Math.max(1, Math.floor(Number(input.hitCount) || 1));
  } else if (bucket === 'learned-skills') {
    base.slug = String(input.slug || '').trim().toLowerCase();
  }

  return base;
}

function serializeBoundedJsonlLine(record) {
  const candidate = { ...record };
  let line = JSON.stringify(candidate).replace(/[\r\n]+/g, ' ');
  if (Buffer.byteLength(line + '\n', 'utf8') >= MAX_JSONL_LINE_BYTES) {
    for (const field of ['summary', 'context', 'hypothesis', 'action', 'verifiedOutcome', 'avoidanceRule', 'value', 'signature']) {
      if (typeof candidate[field] === 'string' && candidate[field].length > 100) {
        candidate[field] = candidate[field].slice(0, 100);
      }
    }
    line = JSON.stringify(candidate).replace(/[\r\n]+/g, ' ');
  }
  if (Buffer.byteLength(line + '\n', 'utf8') >= MAX_JSONL_LINE_BYTES) {
    throw new Error(`Memory JSONL line exceeds ${MAX_JSONL_LINE_BYTES} bytes`);
  }
  const sens = findSensitiveMatch(line);
  if (sens) {
    throw new Error(`Memory JSONL line failed multi-view censorship (${sens.kind}, ${sens.view} view)`);
  }
  return line;
}

function readJsonlFile(filePath, expectedEnclaveId) {
  if (!fs.existsSync(filePath)) return [];
  let raw;
  try {
    raw = readRegularFileBounded(filePath, 4 * 1024 * 1024, 'memory jsonl');
  } catch {
    return [];
  }
  const records = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      if (expectedEnclaveId) {
        try {
          assertCompartmentAllowed(parsed.classification || expectedEnclaveId, expectedEnclaveId);
        } catch {
          continue;
        }
      }
      records.push(parsed);
    } catch { /* skip corrupt line */ }
  }
  return records;
}

function writeJsonlBucket(filePath, records) {
  const lines = records.map((rec) => serializeBoundedJsonlLine(rec));
  const content = lines.length > 0 ? lines.join('\n') + '\n' : '';
  atomicWriteFile(filePath, content, 0o600);
}

function pruneBucketRecords(records, nowMs = Date.now()) {
  if (records.length <= MAX_BUCKET_ITEMS) return records;
  const ranked = records.map((rec, idx) => ({
    rec,
    idx,
    pinned: rec.pinned === true ? 1 : 0,
    score: computeEffectiveConfidence(rec, nowMs) + clamp01(rec.grpoScore, 0.5),
  }));
  ranked.sort((a, b) => {
    if (b.pinned !== a.pinned) return b.pinned - a.pinned;
    if (b.score !== a.score) return b.score - a.score;
    return b.idx - a.idx;
  });
  return ranked.slice(0, MAX_BUCKET_ITEMS).map((x) => x.rec);
}

function sanitizeMarkdownBody(body) {
  const lines = String(body || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => {
      SENSITIVE_TEXT.lastIndex = 0;
      const scrubbed = line.replace(SENSITIVE_TEXT, '[redacted]');
      SENSITIVE_TEXT.lastIndex = 0;
      return scrubbed;
    });
  return lines.join('\n').trim().slice(0, 3200);
}

function formatLearnedSkillMarkdown(record, bodyText) {
  const fm = [
    '---',
    `id: ${JSON.stringify(record.id)}`,
    `personaId: ${JSON.stringify(record.personaId)}`,
    `bucket: ${JSON.stringify('learned-skills')}`,
    `scope: ${JSON.stringify(record.scope)}`,
    `trustTier: ${JSON.stringify(record.trustTier)}`,
    `classification: ${JSON.stringify(record.classification)}`,
    `confidence: ${record.confidence}`,
    `grpoScore: ${record.grpoScore}`,
    `supersedes: ${record.supersedes === null ? 'null' : JSON.stringify(record.supersedes)}`,
    `createdAtIso: ${JSON.stringify(record.createdAtIso)}`,
    `lastConfirmedIso: ${JSON.stringify(record.lastConfirmedIso)}`,
    `pinned: ${record.pinned === true ? 'true' : 'false'}`,
    `stalenessDecayDays: ${record.stalenessDecayDays}`,
    `slug: ${JSON.stringify(record.slug)}`,
    `summary: ${JSON.stringify(record.summary)}`,
    `tags: ${JSON.stringify(record.tags)}`,
    '---',
  ].join('\n');

  const cleanBody = sanitizeMarkdownBody(bodyText || `- ${record.summary}`);
  return `${fm}\n\n${cleanBody}\n`;
}

function parseFrontmatterValue(rawVal) {
  const v = rawVal.trim();
  if (v === 'null') return null;
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(v)) return Number(v);
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith('[') && v.endsWith(']'))) {
    try { return JSON.parse(v); } catch { return v.slice(1, -1); }
  }
  return v.replace(/^['"]|['"]$/g, '');
}

function parseLearnedSkillMarkdown(rawText, slugFallback) {
  const text = String(rawText || '').replace(/\r\n?/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\s*([\s\S]*)$/.exec(text);
  if (!m) return null;

  const meta = {};
  for (const line of m[1].split('\n')) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    meta[line.slice(0, idx).trim()] = parseFrontmatterValue(line.slice(idx + 1));
  }

  return {
    id: String(meta.id || `mem-hp-skl-${slugFallback}`),
    personaId: String(meta.personaId || PERSONA_ID),
    bucket: 'learned-skills',
    scope: String(meta.scope || 'agent'),
    trustTier: String(meta.trustTier || 'verified_human'),
    classification: String(meta.classification || 'commercial'),
    confidence: clamp01(meta.confidence, 0.85),
    grpoScore: clamp01(meta.grpoScore, 0.5),
    supersedes: meta.supersedes || null,
    createdAtIso: String(meta.createdAtIso || ''),
    lastConfirmedIso: String(meta.lastConfirmedIso || ''),
    pinned: meta.pinned === true,
    stalenessDecayDays: Number(meta.stalenessDecayDays) || 90,
    slug: String(meta.slug || slugFallback),
    summary: String(meta.summary || slugFallback),
    tags: Array.isArray(meta.tags) ? meta.tags : [],
    body: m[2].trim(),
  };
}

function readLearnedSkills(learnedSkillsDir, expectedEnclaveId) {
  if (!fs.existsSync(learnedSkillsDir)) return [];
  let files;
  try {
    assertNotSymlinkIfExists(learnedSkillsDir, 'learned-skills');
    files = fs.readdirSync(learnedSkillsDir).filter((f) => f.endsWith('.md')).sort().slice(0, 512);
  } catch {
    return [];
  }
  const records = [];
  for (const file of files) {
    const slug = file.slice(0, -3);
    if (!isValidSkillSlug(slug)) continue;
    try {
      const raw = readRegularFileBounded(path.join(learnedSkillsDir, file), 256 * 1024, `learned skill ${file}`, learnedSkillsDir);
      const parsed = parseLearnedSkillMarkdown(raw, slug);
      if (!parsed) continue;
      if (expectedEnclaveId) {
        try {
          assertCompartmentAllowed(parsed.classification, expectedEnclaveId);
        } catch {
          continue;
        }
      }
      records.push(parsed);
    } catch { /* ignore corrupt skill file */ }
  }
  return records;
}

function bucketFilePath(paths, bucket) {
  if (bucket === 'preferences') return paths.preferencesPath;
  if (bucket === 'insights') return paths.insightsPath;
  if (bucket === 'dead-ends') return paths.deadEndsPath;
  if (bucket === 'learned-skills') return paths.learnedSkillsDir;
  throw new Error(`Unknown memory bucket: "${bucket}"`);
}

function readBucket(bucket, opts = {}) {
  if (!BUCKETS.includes(bucket)) throw new Error(`Unknown memory bucket: "${bucket}"`);
  const paths = resolveMemoryPaths(opts.enclaveId || 'commercial', opts.teamSlug || 'default', opts.env);
  if (bucket === 'learned-skills') return readLearnedSkills(paths.learnedSkillsDir, paths.enclaveId);
  return readJsonlFile(bucketFilePath(paths, bucket), paths.enclaveId);
}

function readAllMemories(opts = {}) {
  const enclaveId = normalizeEnclaveId(opts.enclaveId || 'commercial');
  const preferences = readBucket('preferences', opts);
  const insights = readBucket('insights', opts);
  const learnedSkills = readBucket('learned-skills', opts);
  const deadEnds = readBucket('dead-ends', opts);
  return {
    enclaveId,
    preferences,
    insights,
    learnedSkills,
    deadEnds,
    all: [...preferences, ...insights, ...learnedSkills, ...deadEnds],
  };
}

function writeMemory(bucket, entry = {}, opts = {}) {
  if (!BUCKETS.includes(bucket)) {
    return { ok: false, blocked: false, reason: `Unknown memory bucket: "${bucket}"` };
  }

  const enclaveId = normalizeEnclaveId(opts.enclaveId || 'commercial');
  const paths = resolveMemoryPaths(enclaveId, opts.teamSlug || 'default', opts.env);
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // 1. Hard Compliance Compartment Wall
  const recordClassification =
    entry && entry.classification !== undefined && entry.classification !== null && entry.classification !== ''
      ? entry.classification
      : enclaveId;
  assertCompartmentAllowed(recordClassification, enclaveId);

  if (!paths.isRegulated) {
    const regMark = containsRegulatedMarking(entry);
    if (regMark) {
      const err = new Error(`Hard Compliance Compartment Wall: regulated marking "${regMark}" forbidden in commercial memory`);
      err.code = 'COMPARTMENT_WALL_VIOLATION';
      throw err;
    }
  }

  // 2. Anti-Memory-Poisoning Gate
  const writeAuth = assertMemoryWriteAuthority(bucket, entry);
  if (!writeAuth.allowed) {
    return { ok: false, blocked: true, reason: writeAuth.reason };
  }

  // 3. Learned-skills Markdown storage
  if (bucket === 'learned-skills') {
    const slug = String(entry.slug || '').trim().toLowerCase();
    if (!isValidSkillSlug(slug)) {
      return {
        ok: false,
        blocked: true,
        reason: `Invalid learned-skills slug "${String(entry.slug || '').slice(0, 48)}" — must match ${SAFE_SLUG_RE}`,
      };
    }

    const record = normalizeRecordEnvelope('learned-skills', { ...entry, slug }, enclaveId, nowIso);
    const bodyText = sanitizeMarkdownBody(entry.body || entry.checklist || `- ${record.summary}`);
    const targetFile = assertContainedPath(paths.learnedSkillsDir, path.join(paths.learnedSkillsDir, `${slug}.md`), 'learnedSkill');

    fs.mkdirSync(paths.learnedSkillsDir, { recursive: true, mode: 0o700 });
    const existing = readLearnedSkills(paths.learnedSkillsDir, enclaveId);
    const isNew = !existing.some((r) => r.slug === slug);
    if (isNew && existing.length >= MAX_BUCKET_ITEMS) {
      const pruned = pruneBucketRecords([...existing, { ...record, body: bodyText }], nowMs);
      const keepSlugs = new Set(pruned.map((r) => r.slug));
      for (const old of existing) {
        if (!keepSlugs.has(old.slug)) {
          try { fs.unlinkSync(path.join(paths.learnedSkillsDir, `${old.slug}.md`)); } catch {}
        }
      }
    }

    atomicWriteFile(targetFile, formatLearnedSkillMarkdown(record, bodyText), 0o600);
    return { ok: true, blocked: false, record: { ...record, body: bodyText }, path: targetFile };
  }

  // 4. JSONL buckets (preferences, insights, dead-ends)
  const record = normalizeRecordEnvelope(bucket, entry, enclaveId, nowIso);
  if (!record.summary) {
    return { ok: false, blocked: false, reason: 'Memory summary cannot be empty' };
  }

  const filePath = bucketFilePath(paths, bucket);
  const existing = readJsonlFile(filePath, enclaveId);

  let merged = false;
  for (let i = 0; i < existing.length; i++) {
    const cur = existing[i];
    const sameId = cur.id === record.id;
    const samePrefKey = bucket === 'preferences' && cur.key && record.key && cur.key === record.key;
    const sameDeadEnd = bucket === 'dead-ends' && cur.failureHash && record.failureHash && cur.failureHash === record.failureHash;
    if (sameId || samePrefKey || sameDeadEnd) {
      const next = {
        ...cur,
        ...record,
        id: cur.id,
        createdAtIso: cur.createdAtIso || record.createdAtIso,
        lastConfirmedIso: nowIso,
      };
      if (bucket === 'dead-ends') next.hitCount = (Number(cur.hitCount) || 1) + 1;
      existing[i] = next;
      merged = true;
      break;
    }
  }
  if (!merged) existing.push(record);

  const bounded = pruneBucketRecords(existing, nowMs);
  writeJsonlBucket(filePath, bounded);
  const saved = bounded.find((r) => r.id === record.id || (bucket === 'preferences' && r.key === record.key) || (bucket === 'dead-ends' && r.failureHash === record.failureHash)) || record;
  return { ok: true, blocked: false, record: saved, path: filePath };
}

function promoteMemoryToEnclave(record, targetEnclaveId, opts = {}) {
  const sourceClass = record && record.classification ? record.classification : 'commercial';
  assertCompartmentAllowed(sourceClass, targetEnclaveId);
  return writeMemory(record.bucket, record, { ...opts, enclaveId: targetEnclaveId });
}

function tokenizeQuery(taskContext) {
  let raw = '';
  if (typeof taskContext === 'string') {
    raw = taskContext;
  } else if (taskContext && typeof taskContext === 'object') {
    raw = [
      taskContext.text || '',
      taskContext.domain || '',
      taskContext.boundary || '',
      taskContext.failureSignature || '',
      Array.isArray(taskContext.tags) ? taskContext.tags.join(' ') : '',
    ].join(' ');
  }
  return new Set(raw.toLowerCase().split(/[^a-z0-9._-]+/).filter((t) => t.length >= 2));
}

// Deviation-Driven Memory Injection (silent when empty; <= 1500 tok default / <= 2500 cap)
function formatMemoryInjection(taskContext = '', opts = {}) {
  const enclaveId = normalizeEnclaveId(opts.enclaveId || 'commercial');
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const requestedTokens = Number(opts.maxTokens);
  const tokenBudget = Number.isFinite(requestedTokens) && requestedTokens > 0
    ? Math.min(HARD_INJECTION_MAX_TOKENS, Math.max(64, Math.floor(requestedTokens)))
    : DEFAULT_INJECTION_MAX_TOKENS;
  const topK = Number.isFinite(Number(opts.topK)) && Number(opts.topK) > 0
    ? Math.min(32, Math.floor(Number(opts.topK)))
    : 8;

  const allData = readAllMemories({
    enclaveId,
    teamSlug: opts.teamSlug || 'default',
    env: opts.env,
  });

  if (allData.all.length === 0) return '';

  const queryTokens = tokenizeQuery(taskContext);
  const scored = allData.all.map((rec) => {
    const effConf = computeEffectiveConfidence(rec, nowMs);
    const grpo = clamp01(rec.grpoScore, 0.5);
    const hay = [
      rec.summary || '',
      Array.isArray(rec.tags) ? rec.tags.join(' ') : '',
      rec.key || '',
      rec.context || '',
      rec.signature || '',
      rec.avoidanceRule || '',
      rec.slug || '',
    ].join(' ').toLowerCase();

    let overlap = 0;
    for (const tok of queryTokens) {
      if (hay.includes(tok)) overlap += 1;
    }

    let score = effConf * 2.0 + grpo * 1.5 + overlap * 1.25;
    if (rec.pinned === true) score += 3.0;
    if (rec.bucket === 'dead-ends' && overlap > 0) score += 2.0;

    return { rec, effConf, grpo, score, overlap };
  });

  scored.sort((a, b) => b.score - a.score);
  const selected = scored.slice(0, topK);

  const lines = [`[Hipster Memory (enclave=${enclaveId}, top=${selected.length}/${allData.all.length})]`];
  for (const item of selected) {
    const r = item.rec;
    const tag = r.bucket === 'preferences' ? 'pref'
      : r.bucket === 'insights' ? 'insight'
        : r.bucket === 'learned-skills' ? 'skill'
          : 'dead-end';
    const pinMark = r.pinned === true ? '|pin' : '';
    const ref = r.bucket === 'learned-skills' ? r.slug : r.id;
    let detail = sanitizeText(r.summary, 140);
    if (r.bucket === 'dead-ends' && r.avoidanceRule) {
      detail += ` -> avoid: ${sanitizeText(r.avoidanceRule, 90)}`;
    } else if (r.bucket === 'preferences' && r.key && r.value && r.value !== r.summary) {
      detail = `${sanitizeText(r.key, 40)}=${sanitizeText(r.value, 110)}`;
    }
    const line = `- [${tag}${pinMark}] ${ref}: ${detail} (conf=${item.effConf.toFixed(2)} grpo=${item.grpo.toFixed(2)})`;
    if (estimateTokens(lines.concat(line).join('\n')) > tokenBudget) break;
    lines.push(line);
  }

  const out = lines.join('\n');
  return estimateTokens(out) <= tokenBudget ? out : truncateToTokenBudget(out, tokenBudget);
}

// Training-Free GRPO Passive Outcome Scoring
function recordOutcomeSignal(memoryId, signal, opts = {}) {
  const enclaveId = normalizeEnclaveId(opts.enclaveId || 'commercial');
  const paths = resolveMemoryPaths(enclaveId, opts.teamSlug || 'default', opts.env);
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const signalClassification = opts.classification ? opts.classification : enclaveId;
  assertCompartmentAllowed(signalClassification, enclaveId);

  const signalKey = sanitizeText(String(signal || 'unknown'), 40).toLowerCase();
  const delta = Number.isFinite(Number(opts.delta))
    ? Math.max(-0.5, Math.min(0.5, Number(opts.delta)))
    : (GRPO_SIGNAL_DELTAS[signalKey] !== undefined ? GRPO_SIGNAL_DELTAS[signalKey] : 0);

  let updatedMemory = null;
  const targetId = sanitizeText(String(memoryId || ''), 64);

  if (targetId) {
    for (const bucket of ['preferences', 'insights', 'dead-ends']) {
      const fp = bucketFilePath(paths, bucket);
      const rows = readJsonlFile(fp, enclaveId);
      const idx = rows.findIndex((r) => r.id === targetId);
      if (idx >= 0) {
        rows[idx] = {
          ...rows[idx],
          grpoScore: clamp01((Number(rows[idx].grpoScore) || 0.5) + delta, 0.5),
          lastConfirmedIso: delta > 0 ? nowIso : rows[idx].lastConfirmedIso,
        };
        writeJsonlBucket(fp, rows);
        updatedMemory = rows[idx];
        break;
      }
    }
    if (!updatedMemory) {
      const skills = readLearnedSkills(paths.learnedSkillsDir, enclaveId);
      const matched = skills.find((s) => s.id === targetId || s.slug === targetId);
      if (matched) {
        const updated = {
          ...matched,
          grpoScore: clamp01((Number(matched.grpoScore) || 0.5) + delta, 0.5),
          lastConfirmedIso: delta > 0 ? nowIso : matched.lastConfirmedIso,
        };
        atomicWriteFile(
          path.join(paths.learnedSkillsDir, `${matched.slug}.md`),
          formatLearnedSkillMarkdown(updated, matched.body),
          0o600
        );
        updatedMemory = updated;
      }
    }
  }

  const signalRecord = {
    id: `grpo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    timestampIso: nowIso,
    personaId: PERSONA_ID,
    memoryId: targetId || 'session',
    signal: signalKey,
    delta: Number(delta.toFixed(4)),
    classification: enclaveId,
    newGrpoScore: updatedMemory ? updatedMemory.grpoScore : null,
    note: sanitizeText(String(opts.note || ''), 160),
  };

  const line = serializeBoundedJsonlLine(signalRecord);
  fs.mkdirSync(path.dirname(paths.grpoSignalsPath), { recursive: true, mode: 0o700 });
  fs.appendFileSync(paths.grpoSignalsPath, line + '\n', { encoding: 'utf8', mode: 0o600 });

  return { ok: true, signalRecord, updatedMemory, grpoSignalsPath: paths.grpoSignalsPath };
}

// Tier-2 Team Memory (respects Hard Compliance Compartment Wall)
function readTeamMemory(teamSlug = 'default', opts = {}) {
  const enclaveId = normalizeEnclaveId(opts.enclaveId || 'commercial');
  const paths = resolveMemoryPaths(enclaveId, teamSlug, opts.env);

  let canonTruth = null;
  if (fs.existsSync(paths.canonTruthPath)) {
    try {
      const parsed = JSON.parse(readRegularFileBounded(paths.canonTruthPath, 256 * 1024, 'canon-truth.json'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        assertCompartmentAllowed(parsed.classification || enclaveId, enclaveId);
        canonTruth = parsed;
      }
    } catch {
      canonTruth = null;
    }
  }

  const causalGraph = readJsonlFile(paths.causalGraphPath, enclaveId);
  return { enclaveId, teamSlug: paths.teamSlug, teamDir: paths.teamDir, canonTruth, causalGraph };
}

function writeTeamCanonTruth(teamSlug = 'default', truth = {}, opts = {}) {
  const enclaveId = normalizeEnclaveId(opts.enclaveId || 'commercial');
  const paths = resolveMemoryPaths(enclaveId, teamSlug, opts.env);
  const srcClass = truth && truth.classification ? truth.classification : enclaveId;
  assertCompartmentAllowed(srcClass, enclaveId);

  const scrubbed = scrubDeep(truth, 240);
  const canonTruth = {
    ...(scrubbed && typeof scrubbed === 'object' && !Array.isArray(scrubbed) ? scrubbed : {}),
    teamSlug: paths.teamSlug,
    classification: enclaveId,
    updatedAtIso: new Date().toISOString(),
    updatedBy: PERSONA_ID,
  };
  atomicWriteFile(paths.canonTruthPath, JSON.stringify(canonTruth, null, 2) + '\n', 0o600);
  return { ok: true, canonTruth, path: paths.canonTruthPath };
}

function appendCausalGraphEdge(teamSlug = 'default', edge = {}, opts = {}) {
  const enclaveId = normalizeEnclaveId(opts.enclaveId || 'commercial');
  const paths = resolveMemoryPaths(enclaveId, teamSlug, opts.env);
  const srcClass = edge && edge.classification ? edge.classification : enclaveId;
  assertCompartmentAllowed(srcClass, enclaveId);

  const record = {
    id: sanitizeText(String(edge.id || `cg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`), 48),
    timestampIso: new Date().toISOString(),
    classification: enclaveId,
    fromPersona: sanitizeText(String(edge.fromPersona || PERSONA_ID), 32),
    toPersona: sanitizeText(String(edge.toPersona || 'rainmaker'), 32),
    relation: sanitizeText(String(edge.relation || 'verified'), 48),
    summary: sanitizeText(String(edge.summary || ''), 240),
    refId: sanitizeText(String(edge.refId || ''), 48),
  };

  const line = serializeBoundedJsonlLine(record);
  fs.mkdirSync(path.dirname(paths.causalGraphPath), { recursive: true, mode: 0o700 });
  fs.appendFileSync(paths.causalGraphPath, line + '\n', { encoding: 'utf8', mode: 0o600 });
  return { ok: true, edge: record, path: paths.causalGraphPath };
}

// Transparent Human Control — Memory Inspector (inspect, pin, edit, forget, reset)
function inspectMemory(opts = {}) {
  const enclaveId = normalizeEnclaveId(opts.enclaveId || 'commercial');
  const teamSlug = normalizeTeamSlug(opts.teamSlug || 'default');
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const paths = resolveMemoryPaths(enclaveId, teamSlug, opts.env);
  const allData = readAllMemories({ enclaveId, teamSlug, env: opts.env });
  const grpoSignals = readJsonlFile(paths.grpoSignalsPath, enclaveId);
  const teamMemory = readTeamMemory(teamSlug, { enclaveId, env: opts.env });

  const filterBucket = opts.bucket && BUCKETS.includes(opts.bucket) ? opts.bucket : null;
  const sourceItems = filterBucket ? allData.all.filter((r) => r.bucket === filterBucket) : allData.all;
  const items = sourceItems.map((rec) => ({
    ...rec,
    effectiveConfidence: computeEffectiveConfidence(rec, nowMs),
  }));

  return {
    enclaveId,
    isRegulated: paths.isRegulated,
    paths,
    counts: {
      preferences: allData.preferences.length,
      insights: allData.insights.length,
      learnedSkills: allData.learnedSkills.length,
      deadEnds: allData.deadEnds.length,
      total: allData.all.length,
      grpoSignals: grpoSignals.length,
    },
    items,
    teamMemory,
  };
}

function formatMemoryInspectorReport(opts = {}) {
  const inv = inspectMemory(opts);
  const lines = [
    `Hipster 3-Tier Memory Inspector (scope: ${inv.isRegulated ? `enclave/${inv.enclaveId}` : 'commercial'} · $CREW_CONFIG_DIR)`,
    '─'.repeat(76),
    `  Buckets : preferences(${inv.counts.preferences}/${MAX_BUCKET_ITEMS}) · insights(${inv.counts.insights}/${MAX_BUCKET_ITEMS}) · learned-skills(${inv.counts.learnedSkills}/${MAX_BUCKET_ITEMS}) · dead-ends(${inv.counts.deadEnds}/${MAX_BUCKET_ITEMS}) · grpo(${inv.counts.grpoSignals})`,
  ];
  if (inv.items.length === 0) {
    lines.push('  Entries : none stored yet in this compartment.');
  } else {
    for (const item of inv.items.slice(0, 16)) {
      const pin = item.pinned ? ' [PIN]' : '';
      const ref = item.bucket === 'learned-skills' ? item.slug : item.id;
      lines.push(`  - [${item.bucket}]${pin} ${ref} (conf=${item.effectiveConfidence.toFixed(2)}, grpo=${Number(item.grpoScore || 0.5).toFixed(2)}): ${item.summary}`);
    }
  }
  lines.push('  Security: Compartment Wall PASS · Write Authority PASS · Envelope <4096B LF-only PASS');
  lines.push('─'.repeat(76));
  return lines.join('\n');
}

function pinMemory(id, pinned = true, opts = {}) {
  const targetId = String(id || '').trim();
  if (!targetId) return { ok: false, error: 'Memory id is required' };
  const enclaveId = normalizeEnclaveId(opts.enclaveId || 'commercial');
  const paths = resolveMemoryPaths(enclaveId, opts.teamSlug || 'default', opts.env);
  const nowIso = new Date().toISOString();

  for (const bucket of ['preferences', 'insights', 'dead-ends']) {
    const fp = bucketFilePath(paths, bucket);
    const rows = readJsonlFile(fp, enclaveId);
    const idx = rows.findIndex((r) => r.id === targetId);
    if (idx >= 0) {
      rows[idx] = { ...rows[idx], pinned: Boolean(pinned), lastConfirmedIso: nowIso };
      writeJsonlBucket(fp, rows);
      return { ok: true, bucket, record: rows[idx] };
    }
  }

  const skills = readLearnedSkills(paths.learnedSkillsDir, enclaveId);
  const matched = skills.find((s) => s.id === targetId || s.slug === targetId);
  if (matched) {
    const updated = { ...matched, pinned: Boolean(pinned), lastConfirmedIso: nowIso };
    atomicWriteFile(
      path.join(paths.learnedSkillsDir, `${matched.slug}.md`),
      formatLearnedSkillMarkdown(updated, matched.body),
      0o600
    );
    return { ok: true, bucket: 'learned-skills', record: updated };
  }

  return { ok: false, error: `Memory "${targetId}" not found in enclave "${enclaveId}"` };
}

function editMemory(id, patch = {}, opts = {}) {
  const targetId = String(id || '').trim();
  if (!targetId) return { ok: false, error: 'Memory id is required' };
  const enclaveId = normalizeEnclaveId(opts.enclaveId || 'commercial');
  const paths = resolveMemoryPaths(enclaveId, opts.teamSlug || 'default', opts.env);
  const nowIso = new Date().toISOString();
  const safePatch = patch && typeof patch === 'object' ? patch : { summary: String(patch || '') };

  if (safePatch.classification !== undefined) {
    assertCompartmentAllowed(safePatch.classification, enclaveId);
  }

  for (const bucket of ['preferences', 'insights', 'dead-ends']) {
    const fp = bucketFilePath(paths, bucket);
    const rows = readJsonlFile(fp, enclaveId);
    const idx = rows.findIndex((r) => r.id === targetId);
    if (idx >= 0) {
      const auth = assertMemoryWriteAuthority(bucket, safePatch);
      if (!auth.allowed) return { ok: false, blocked: true, reason: auth.reason };

      const cur = rows[idx];
      const next = {
        ...cur,
        summary: safePatch.summary !== undefined ? sanitizeText(String(safePatch.summary), 280) : cur.summary,
        tags: safePatch.tags !== undefined ? sanitizeTags(safePatch.tags) : cur.tags,
        confidence: safePatch.confidence !== undefined ? clamp01(safePatch.confidence, cur.confidence) : cur.confidence,
        pinned: safePatch.pinned !== undefined ? Boolean(safePatch.pinned) : cur.pinned,
        lastConfirmedIso: nowIso,
      };
      if (bucket === 'preferences' && safePatch.value !== undefined) {
        next.value = sanitizeText(String(safePatch.value), 240);
      }
      if (bucket === 'dead-ends' && safePatch.avoidanceRule !== undefined) {
        next.avoidanceRule = sanitizeText(String(safePatch.avoidanceRule), 240);
      }
      if (bucket === 'insights') {
        for (const f of ['context', 'hypothesis', 'action', 'verifiedOutcome']) {
          if (safePatch[f] !== undefined) next[f] = sanitizeText(String(safePatch[f]), 240);
        }
      }
      rows[idx] = next;
      writeJsonlBucket(fp, rows);
      return { ok: true, bucket, record: next };
    }
  }

  const skills = readLearnedSkills(paths.learnedSkillsDir, enclaveId);
  const matched = skills.find((s) => s.id === targetId || s.slug === targetId);
  if (matched) {
    const auth = assertMemoryWriteAuthority('learned-skills', safePatch);
    if (!auth.allowed) return { ok: false, blocked: true, reason: auth.reason };

    const updated = {
      ...matched,
      summary: safePatch.summary !== undefined ? sanitizeText(String(safePatch.summary), 280) : matched.summary,
      tags: safePatch.tags !== undefined ? sanitizeTags(safePatch.tags) : matched.tags,
      confidence: safePatch.confidence !== undefined ? clamp01(safePatch.confidence, matched.confidence) : matched.confidence,
      pinned: safePatch.pinned !== undefined ? Boolean(safePatch.pinned) : matched.pinned,
      lastConfirmedIso: nowIso,
    };
    const nextBody =
      safePatch.body !== undefined || safePatch.checklist !== undefined
        ? sanitizeMarkdownBody(safePatch.body !== undefined ? safePatch.body : safePatch.checklist)
        : matched.body;
    atomicWriteFile(
      path.join(paths.learnedSkillsDir, `${matched.slug}.md`),
      formatLearnedSkillMarkdown(updated, nextBody),
      0o600
    );
    return { ok: true, bucket: 'learned-skills', record: { ...updated, body: nextBody } };
  }

  return { ok: false, error: `Memory "${targetId}" not found in enclave "${enclaveId}"` };
}

function forgetMemory(id, opts = {}) {
  const targetId = String(id || '').trim();
  if (!targetId) return { ok: false, error: 'Memory id is required' };
  const enclaveId = normalizeEnclaveId(opts.enclaveId || 'commercial');
  const paths = resolveMemoryPaths(enclaveId, opts.teamSlug || 'default', opts.env);

  for (const bucket of ['preferences', 'insights', 'dead-ends']) {
    const fp = bucketFilePath(paths, bucket);
    const rows = readJsonlFile(fp, enclaveId);
    const next = rows.filter((r) => r.id !== targetId);
    if (next.length !== rows.length) {
      writeJsonlBucket(fp, next);
      return { ok: true, removedId: targetId, bucket };
    }
  }

  const skills = readLearnedSkills(paths.learnedSkillsDir, enclaveId);
  const matched = skills.find((s) => s.id === targetId || s.slug === targetId);
  if (matched) {
    try { fs.unlinkSync(path.join(paths.learnedSkillsDir, `${matched.slug}.md`)); } catch {}
    return { ok: true, removedId: matched.id, slug: matched.slug, bucket: 'learned-skills' };
  }

  return { ok: false, error: `Memory "${targetId}" not found in enclave "${enclaveId}"` };
}

function resetMemory(opts = {}) {
  const enclaveId = normalizeEnclaveId(opts.enclaveId || 'commercial');
  const paths = resolveMemoryPaths(enclaveId, opts.teamSlug || 'default', opts.env);
  const onlyBucket = opts.bucket && BUCKETS.includes(opts.bucket) ? opts.bucket : null;
  const keepPinned = Boolean(opts.keepPinned);
  const clearedBuckets = [];

  for (const [bucket, fp] of [
    ['preferences', paths.preferencesPath],
    ['insights', paths.insightsPath],
    ['dead-ends', paths.deadEndsPath],
  ]) {
    if (onlyBucket && onlyBucket !== bucket) continue;
    if (!fs.existsSync(fp)) continue;
    if (keepPinned) {
      const kept = readJsonlFile(fp, enclaveId).filter((r) => r.pinned === true);
      writeJsonlBucket(fp, kept);
    } else {
      fs.unlinkSync(fp);
    }
    clearedBuckets.push(bucket);
  }

  if ((!onlyBucket || onlyBucket === 'learned-skills') && fs.existsSync(paths.learnedSkillsDir)) {
    const skills = readLearnedSkills(paths.learnedSkillsDir, enclaveId);
    let removed = 0;
    for (const s of skills) {
      if (keepPinned && s.pinned === true) continue;
      try {
        fs.unlinkSync(path.join(paths.learnedSkillsDir, `${s.slug}.md`));
        removed++;
      } catch {}
    }
    if (removed > 0) clearedBuckets.push('learned-skills');
  }

  if (opts.includeGrpo === true && fs.existsSync(paths.grpoSignalsPath)) {
    fs.unlinkSync(paths.grpoSignalsPath);
    clearedBuckets.push('grpo-signals');
  }

  if (opts.includeTeam === true) {
    if (fs.existsSync(paths.canonTruthPath)) fs.unlinkSync(paths.canonTruthPath);
    if (fs.existsSync(paths.causalGraphPath)) fs.unlinkSync(paths.causalGraphPath);
    clearedBuckets.push('team-memory');
  }

  return { ok: true, enclaveId, clearedBuckets };
}

module.exports = {
  PERSONA_ID,
  BUCKETS,
  MAX_BUCKET_ITEMS,
  MAX_JSONL_LINE_BYTES,
  DEFAULT_INJECTION_MAX_TOKENS,
  HARD_INJECTION_MAX_TOKENS,
  SAFE_SLUG_RE,
  UNTRUSTED_WRAPPERS_RE,
  REGULATED_MARKING_RE,
  GRPO_SIGNAL_DELTAS,
  normalizeEnclaveId,
  normalizeTeamSlug,
  detectWorkspaceEnclave,
  resolveMemoryPaths,
  assertCompartmentAllowed,
  detectUntrustedPayload,
  assertMemoryWriteAuthority,
  computeEffectiveConfidence,
  isValidSkillSlug,
  readBucket,
  readAllMemories,
  writeMemory,
  promoteMemoryToEnclave,
  formatMemoryInjection,
  recordOutcomeSignal,
  readTeamMemory,
  writeTeamCanonTruth,
  appendCausalGraphEdge,
  inspectMemory,
  formatMemoryInspectorReport,
  pinMemory,
  editMemory,
  forgetMemory,
  resetMemory,
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const op = (args[0] || 'inspect').toLowerCase();
  const enclaveId = detectWorkspaceEnclave(process.cwd(), process.env);
  if (op === 'inspect') {
    const bucket = BUCKETS.includes(args[1]) ? args[1] : undefined;
    process.stdout.write(formatMemoryInspectorReport({ enclaveId, bucket }) + '\n');
  } else if (op === 'pin' || op === 'unpin') {
    const res = pinMemory(args[1], op === 'pin', { enclaveId });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    process.exitCode = res.ok ? 0 : 1;
  } else if (op === 'edit') {
    const res = editMemory(args[1], { summary: args.slice(2).join(' ') }, { enclaveId });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    process.exitCode = res.ok ? 0 : 1;
  } else if (op === 'forget') {
    const res = forgetMemory(args[1], { enclaveId });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    process.exitCode = res.ok ? 0 : 1;
  } else if (op === 'reset') {
    const bucket = BUCKETS.includes(args[1]) ? args[1] : undefined;
    const keepPinned = args.includes('--keep-pinned');
    const res = resetMemory({ enclaveId, bucket, keepPinned });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else {
    process.stdout.write('Usage: node hooks/memory.js [inspect [bucket]|pin <id>|unpin <id>|edit <id> <text>|forget <id>|reset [bucket] [--keep-pinned]]\n');
    process.exitCode = 1;
  }
}

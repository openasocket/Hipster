#!/usr/bin/env node
'use strict';
// Read-Only Figma MCP Connector Validator, Untrusted Payload Fencer & Design Token Parity Engine
// (`engine/figma-parity.js`). Zero dependencies, zero outbound network I/O, fail-closed INV-16
// zero-secret validation, <= 16384 byte untrusted data fencing, and <= 8192 byte JSON stdout.

const fs = require('fs');
const path = require('path');

const {
  findSensitiveMatch,
  buildInspectionViews,
  stripInvisibleChars,
  SENSITIVE_TEXT,
} = require('../hooks/lib');
const {
  BRAND_SLUG_RE,
  normalizeHex,
  sanitizeFontName,
  resolveBrandFilePath,
  sanitizeBrandProfile,
} = require('../hooks/brand');
const {
  parseCssColor,
} = require('../hooks/glass');
const {
  isPlainObject,
  assertNoAncestorSymlinks,
  readRegularFileBounded,
} = require('../lib/fs-safe');
const { fitArrayFieldByBinarySearch } = require('../lib/safe-scan');
const {
  MAX_STDOUT_BYTES,
  isEnclaveMode,
  scrubString,
  scrubValue,
} = require('./datasets');

function assertJsonDepth(value, maxDepth = 16, depth = 0, seen = new WeakSet(), budget = { nodes: 100000 }) {
  if (depth > maxDepth) {
    throw makeError('INVALID_JSON_DEPTH', `JSON nesting exceeds max depth of ${maxDepth}`);
  }
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) {
    throw makeError('INVALID_JSON_DEPTH', 'Circular JSON structure detected');
  }
  budget.nodes -= 1;
  if (budget.nodes < 0) {
    throw makeError('INVALID_JSON_DEPTH', 'JSON node count exceeds maximum allowed complexity');
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      assertJsonDepth(item, maxDepth, depth + 1, seen, budget);
    }
    return;
  }
  for (const key of Object.keys(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw makeError('INVALID_JSON_KEY', `Forbidden JSON key: ${key}`);
    }
    assertJsonDepth(value[key], maxDepth, depth + 1, seen, budget);
  }
}

const SCHEMA_VERSION = 1;
const MAX_FENCED_PAYLOAD_BYTES = 16384;
const MAX_TEMPLATE_BYTES = 64 * 1024;
const MAX_INPUT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TRAVERSAL_DEPTH = 24;
const MAX_TRAVERSAL_NODES = 5000;

const UNTRUSTED_TAG_NAME = 'untrusted_external_human_data';
const UNTRUSTED_SOURCE = 'figma-mcp';
const READ_ONLY_FIGMA_TOOLS = Object.freeze([
  'get_file',
  'get_file_nodes',
  'get_styles',
  'get_variables',
]);

const VALID_TRANSPORTS = new Set(['stdio', 'streamable-http', 'sse']);
const TEMPLATE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const ENV_PLACEHOLDER_RE = /^\$\{([A-Z][A-Z0-9_]{1,63})\}$/;
const READ_ONLY_TOOL_RE = /^(?:get|list|read)_[a-z0-9_]+$/;
const MUTATING_TOOL_RE = /(?:^|[_-])(?:write|create|update|delete|remove|patch|put|post|set|edit|modify|publish|unpublish|mutate|exec|run|eval|shell|admin|comment|add|insert|replace|push|upload)(?:$|[_-])/i;
const FIGMA_LITERAL_SECRET_RE = /\b(?:fig[dupo]_[A-Za-z0-9_-]{12,}|Bearer\s+(?!\$\{[A-Z][A-Z0-9_]{1,63}\})[A-Za-z0-9._-]{12,})\b/gi;
const SECRET_KEY_NAME_RE = /(?:token|secret|api[-_]?key|password|passwd|credential|auth(?:orization)?|private[-_]?key|access[-_]?key|cookie)/i;
const INLINE_SECRET_ARG_RE = /^--?[a-z0-9_-]*(?:token|secret|key|auth|password|cookie)[a-z0-9_-]*=(.+)$/i;
const FLAG_ONLY_SECRET_ARG_RE = /^--?[a-z0-9_-]*(?:token|secret|key|auth|password|cookie)[a-z0-9_-]*$/i;
const HEADER_FLAG_RE = /^(?:-H|--header)$/i;
const INLINE_HEADER_ARG_RE = /^(?:-H|--header)=(.+)$/i;

const TOKEN_CATEGORIES = Object.freeze(['colors', 'fonts', 'spacing', 'radii']);

function makeError(code, message, extras = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extras);
  return err;
}

function round(n, digits = 2) {
  if (!Number.isFinite(n)) return 0;
  const factor = Math.pow(10, digits);
  return Math.round(n * factor) / factor;
}

function sanitizeLabelPath(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return 'input';
  const rel = path.relative(process.cwd(), path.resolve(s));
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return scrubString(rel.replace(/\\/g, '/'), 120);
  }
  return scrubString(path.basename(s), 120);
}

// ---------------------------------------------------------------------------
// Capability 1: Zero-Secret Read-Only MCP Connector Template Validator (INV-16)
// ---------------------------------------------------------------------------

function addViolation(violations, seenKeys, rule, message) {
  const cleanMsg = scrubString(message, 200);
  const key = `${rule}:${cleanMsg}`;
  if (seenKeys.has(key)) return;
  seenKeys.add(key);
  violations.push({
    rule,
    severity: 'error',
    message: cleanMsg,
  });
}

function scanFigmaSecretsInText(rawText) {
  const sensitive = findSensitiveMatch(rawText);
  if (sensitive) {
    return { kind: sensitive.kind, view: sensitive.view };
  }
  for (const { view, text } of buildInspectionViews(rawText)) {
    FIGMA_LITERAL_SECRET_RE.lastIndex = 0;
    const match = FIGMA_LITERAL_SECRET_RE.exec(text);
    FIGMA_LITERAL_SECRET_RE.lastIndex = 0;
    if (match) {
      return { kind: 'figma/bearer secret', view };
    }
  }
  return null;
}

function inspectTemplateObjectForSecrets(node, keyPath, violations, seenKeys, depth = 0) {
  if (depth > 16 || node === null || node === undefined) return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      inspectTemplateObjectForSecrets(node[i], `${keyPath}[${i}]`, violations, seenKeys, depth + 1);
    }
    return;
  }
  if (!isPlainObject(node)) return;

  for (const [key, val] of Object.entries(node)) {
    const nextPath = keyPath ? `${keyPath}.${key}` : key;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (SECRET_KEY_NAME_RE.test(key) && trimmed && !ENV_PLACEHOLDER_RE.test(trimmed)) {
        addViolation(
          violations,
          seenKeys,
          'template-embedded-secret',
          `Field "${nextPath}" must reference an \${ENV_VAR} placeholder rather than a literal value`
        );
      }
      FIGMA_LITERAL_SECRET_RE.lastIndex = 0;
      const figMatch = FIGMA_LITERAL_SECRET_RE.test(trimmed);
      FIGMA_LITERAL_SECRET_RE.lastIndex = 0;
      if (figMatch) {
        addViolation(
          violations,
          seenKeys,
          'template-embedded-secret',
          `Embedded literal token detected in "${nextPath}"`
        );
      }
    } else if ((typeof val === 'number' || typeof val === 'boolean') && SECRET_KEY_NAME_RE.test(key)) {
      addViolation(
        violations,
        seenKeys,
        'template-embedded-secret',
        `Field "${nextPath}" must reference an \${ENV_VAR} placeholder rather than a literal value`
      );
    } else if (typeof val === 'object' && val !== null) {
      inspectTemplateObjectForSecrets(val, nextPath, violations, seenKeys, depth + 1);
    }
  }
}

function isReadOnlyToolName(toolName) {
  if (typeof toolName !== 'string') return false;
  const trimmed = toolName.trim();
  if (!trimmed || trimmed.includes('*')) return false;
  if (MUTATING_TOOL_RE.test(trimmed)) return false;
  return READ_ONLY_TOOL_RE.test(trimmed);
}

function validateConnectorTemplate(templateOrPath, options = {}) {
  const env = options.env || process.env;
  const enclaveActive = Boolean(options.enclave) || isEnclaveMode(env);

  let templateLabel = 'in-memory-template';
  let rawText = '';
  let parsed;

  if (typeof templateOrPath === 'string') {
    templateLabel = sanitizeLabelPath(templateOrPath);
    rawText = readRegularFileBounded(templateOrPath, MAX_TEMPLATE_BYTES, 'MCP connector template');
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      throw makeError('INVALID_TEMPLATE_JSON', `Invalid JSON in MCP template (${templateLabel}): ${scrubString(err.message, 120)}`);
    }
    assertJsonDepth(parsed, 16);
  } else if (isPlainObject(templateOrPath)) {
    assertJsonDepth(templateOrPath, 16);
    parsed = templateOrPath;
    rawText = JSON.stringify(templateOrPath);
  } else {
    throw makeError('INVALID_ARGS', 'validateConnectorTemplate requires a file path or template object');
  }

  if (!isPlainObject(parsed)) {
    throw makeError('INVALID_TEMPLATE_JSON', 'MCP connector template root must be a JSON object');
  }

  const violations = [];
  const seenKeys = new Set();

  if (enclaveActive) {
    addViolation(
      violations,
      seenKeys,
      'enclave-external-mcp-blocked',
      'External MCP connector activation is forbidden under --enclave mode'
    );
  }

  // INV-16: Zero embedded secrets in raw text and structured fields
  const rawSecretHit = scanFigmaSecretsInText(rawText);
  if (rawSecretHit) {
    addViolation(
      violations,
      seenKeys,
      'template-embedded-secret',
      `Embedded sensitive literal detected (${rawSecretHit.kind} via ${rawSecretHit.view})`
    );
  }
  inspectTemplateObjectForSecrets(parsed, '', violations, seenKeys, 0);

  // Required id
  const id = typeof parsed.id === 'string' ? parsed.id.trim() : '';
  if (!TEMPLATE_ID_RE.test(id)) {
    addViolation(violations, seenKeys, 'template-invalid-id', 'Template "id" must be a lowercase alphanumeric slug');
  }

  // Transport
  let transportType = '';
  if (typeof parsed.transport === 'string') {
    transportType = parsed.transport.trim().toLowerCase();
  } else if (isPlainObject(parsed.transport) && typeof parsed.transport.type === 'string') {
    transportType = parsed.transport.type.trim().toLowerCase();
  }
  if (!VALID_TRANSPORTS.has(transportType)) {
    addViolation(
      violations,
      seenKeys,
      'template-invalid-transport',
      'Template "transport" must be stdio, streamable-http, or sse'
    );
  }

  // Required environment variable names (env-var references only)
  const requiredEnvVars = [];
  if (!Array.isArray(parsed.requiredEnvVars) || parsed.requiredEnvVars.length === 0) {
    addViolation(
      violations,
      seenKeys,
      'template-missing-env-refs',
      'Template "requiredEnvVars" must list one or more environment variable names'
    );
  } else {
    const seenVars = new Set();
    for (const item of parsed.requiredEnvVars) {
      const varName = typeof item === 'string' ? item.trim() : '';
      if (!ENV_VAR_NAME_RE.test(varName)) {
        addViolation(
          violations,
          seenKeys,
          'template-invalid-env-name',
          'Entries in "requiredEnvVars" must be uppercase environment variable names only'
        );
      } else if (!seenVars.has(varName)) {
        seenVars.add(varName);
        requiredEnvVars.push(varName);
      }
    }
    if (id === 'figma' && !seenVars.has('FIGMA_ACCESS_TOKEN')) {
      addViolation(
        violations,
        seenKeys,
        'template-missing-figma-env',
        'Figma template must declare "FIGMA_ACCESS_TOKEN" in requiredEnvVars'
      );
    }
  }

  // env map: every value must be ${ENV_VAR} placeholder declared in requiredEnvVars
  if (parsed.env !== undefined) {
    if (!isPlainObject(parsed.env)) {
      addViolation(violations, seenKeys, 'template-invalid-env-map', 'Template "env" must be an object mapping env names to ${VAR} placeholders');
    } else {
      for (const [k, v] of Object.entries(parsed.env)) {
        if (!ENV_VAR_NAME_RE.test(k)) {
          addViolation(violations, seenKeys, 'template-invalid-env-name', `Invalid env key "${k}"`);
          continue;
        }
        const m = typeof v === 'string' ? ENV_PLACEHOLDER_RE.exec(v.trim()) : null;
        if (!m) {
          addViolation(
            violations,
            seenKeys,
            'template-env-literal-value',
            `Template env.${k} must use \${${k}} placeholder syntax, never a literal value`
          );
        } else if (m[1] !== k) {
          addViolation(
            violations,
            seenKeys,
            'template-env-mismatch',
            `Template env.${k} placeholder must reference \${${k}}`
          );
        } else if (requiredEnvVars.length > 0 && !requiredEnvVars.includes(k)) {
          addViolation(
            violations,
            seenKeys,
            'template-undeclared-env-ref',
            `Template env.${k} must be declared in requiredEnvVars`
          );
        }
      }
    }
  }

  // headers map (if present): disallow literal credentials
  if (parsed.headers !== undefined) {
    if (!isPlainObject(parsed.headers)) {
      addViolation(violations, seenKeys, 'template-invalid-headers', 'Template "headers" must be an object');
    } else {
      for (const [hk, hv] of Object.entries(parsed.headers)) {
        const valStr = typeof hv === 'string' ? hv.trim() : '';
        if (SECRET_KEY_NAME_RE.test(hk) && (typeof hv !== 'string' || !ENV_PLACEHOLDER_RE.test(valStr))) {
          addViolation(
            violations,
            seenKeys,
            'template-embedded-secret',
            `Header "${hk}" must reference an \${ENV_VAR} placeholder rather than a literal credential`
          );
        }
      }
    }
  }

  // args array (if present): reject inline and space-separated secret flags/headers
  if (parsed.args !== undefined) {
    if (!Array.isArray(parsed.args)) {
      addViolation(violations, seenKeys, 'template-invalid-args', 'Template "args" must be an array');
    } else {
      const checkHeaderArg = (rawHeader) => {
        const colonIdx = rawHeader.indexOf(':');
        if (colonIdx === -1) return;
        const hName = rawHeader.slice(0, colonIdx).trim();
        let hVal = rawHeader.slice(colonIdx + 1).trim();
        hVal = hVal.replace(/^(?:Bearer|Basic)\s+/i, '').trim();
        if (SECRET_KEY_NAME_RE.test(hName) && !ENV_PLACEHOLDER_RE.test(hVal)) {
          addViolation(
            violations,
            seenKeys,
            'template-embedded-secret',
            'CLI header arg must not embed literal token/secret values'
          );
        }
      };

      for (let i = 0; i < parsed.args.length; i += 1) {
        const arg = parsed.args[i];
        if (typeof arg !== 'string') {
          addViolation(violations, seenKeys, 'template-invalid-args', 'All entries in "args" must be strings');
          continue;
        }
        const trimmed = arg.trim();
        const m = INLINE_SECRET_ARG_RE.exec(trimmed);
        if (m && !ENV_PLACEHOLDER_RE.test(m[1].trim())) {
          addViolation(
            violations,
            seenKeys,
            'template-embedded-secret',
            'CLI args must not embed literal token/secret values'
          );
        }
        if (FLAG_ONLY_SECRET_ARG_RE.test(trimmed) && i + 1 < parsed.args.length) {
          const nextArg = parsed.args[i + 1];
          if (
            typeof nextArg !== 'string' ||
            (!nextArg.trim().startsWith('-') && !ENV_PLACEHOLDER_RE.test(nextArg.trim()))
          ) {
            addViolation(
              violations,
              seenKeys,
              'template-embedded-secret',
              'CLI args must not embed literal token/secret values'
            );
          }
        }
        const inlineHeaderMatch = INLINE_HEADER_ARG_RE.exec(trimmed);
        if (inlineHeaderMatch) {
          checkHeaderArg(inlineHeaderMatch[1]);
        } else if (HEADER_FLAG_RE.test(trimmed) && i + 1 < parsed.args.length && typeof parsed.args[i + 1] === 'string') {
          checkHeaderArg(parsed.args[i + 1]);
        }
      }
    }
  }

  // Enclave policy & response cap
  if (parsed.enclaveAllowed !== false) {
    addViolation(
      violations,
      seenKeys,
      'template-enclave-allowed-forbidden',
      'External MCP connector templates must set "enclaveAllowed": false'
    );
  }

  if (parsed.readOnly !== undefined && parsed.readOnly !== true) {
    addViolation(
      violations,
      seenKeys,
      'template-non-readonly-scope',
      'External MCP connector templates must keep "readOnly": true'
    );
  }

  if (
    !Number.isInteger(parsed.maxResponseBytes) ||
    parsed.maxResponseBytes <= 0 ||
    parsed.maxResponseBytes > MAX_FENCED_PAYLOAD_BYTES
  ) {
    addViolation(
      violations,
      seenKeys,
      'template-max-response-bytes-exceeded',
      `"maxResponseBytes" must be an integer between 1 and ${MAX_FENCED_PAYLOAD_BYTES}`
    );
  }

  // Read-only tool scope checks
  const readOnlyAllowlist = [];
  if (!Array.isArray(parsed.readOnlyToolsAllowlist) || parsed.readOnlyToolsAllowlist.length === 0) {
    addViolation(
      violations,
      seenKeys,
      'template-missing-readonly-allowlist',
      'Template must declare a non-empty "readOnlyToolsAllowlist" of read-only tools'
    );
  } else {
    for (const tool of parsed.readOnlyToolsAllowlist) {
      const name = typeof tool === 'string' ? tool.trim() : '';
      if (!isReadOnlyToolName(name)) {
        addViolation(
          violations,
          seenKeys,
          'template-non-readonly-tool',
          `Non-read-only or wildcard tool "${name || '<invalid>'}" rejected in readOnlyToolsAllowlist`
        );
      } else if (!readOnlyAllowlist.includes(name)) {
        readOnlyAllowlist.push(name);
      }
    }
  }

  for (const field of ['tools', 'allowedTools']) {
    if (parsed[field] !== undefined) {
      if (!Array.isArray(parsed[field])) {
        addViolation(violations, seenKeys, 'template-non-readonly-tool', `"${field}" must be an array of read-only tool names`);
      } else {
        for (const tool of parsed[field]) {
          const name = typeof tool === 'string' ? tool.trim() : '';
          if (!isReadOnlyToolName(name)) {
            addViolation(
              violations,
              seenKeys,
              'template-non-readonly-tool',
              `Non-read-only or wildcard tool "${name || '<invalid>'}" rejected in ${field}`
            );
          }
        }
      }
    }
  }

  for (const forbiddenListField of ['writeTools', 'mutatingTools']) {
    if (Array.isArray(parsed[forbiddenListField]) && parsed[forbiddenListField].length > 0) {
      addViolation(
        violations,
        seenKeys,
        'template-non-readonly-tool',
        `Mutating tool list "${forbiddenListField}" is forbidden in read-only MCP connector template`
      );
    }
  }

  const valid = violations.length === 0;
  return {
    schemaVersion: SCHEMA_VERSION,
    capability: 'validate-template',
    ok: true,
    valid,
    pass: valid,
    target: templateLabel,
    enclaveBlocked: enclaveActive,
    template: {
      id: id || null,
      transport: transportType || null,
      requiredEnvVars,
      readOnlyToolsAllowlist: readOnlyAllowlist,
      enclaveAllowed: parsed.enclaveAllowed === false ? false : parsed.enclaveAllowed ?? null,
      maxResponseBytes: Number.isInteger(parsed.maxResponseBytes) ? parsed.maxResponseBytes : null,
    },
    counts: {
      violations: violations.length,
    },
    violations,
  };
}

// ---------------------------------------------------------------------------
// Capability 2: Untrusted External Data Fencing (<= 16384 bytes)
// ---------------------------------------------------------------------------

function truncateUtf8ByCodePoints(str, maxBytes) {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;

  let bytes = 0;
  let end = 0;
  while (end < str.length) {
    const cp = str.codePointAt(end);
    const ch = String.fromCodePoint(cp);
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    end += ch.length;
  }
  return str.slice(0, end);
}

function scrubBodySecrets(text) {
  let out = String(text || '');
  let redactedCount = 0;

  FIGMA_LITERAL_SECRET_RE.lastIndex = 0;
  out = out.replace(FIGMA_LITERAL_SECRET_RE, () => {
    redactedCount += 1;
    return '[redacted]';
  });
  FIGMA_LITERAL_SECRET_RE.lastIndex = 0;

  SENSITIVE_TEXT.lastIndex = 0;
  out = out.replace(SENSITIVE_TEXT, () => {
    redactedCount += 1;
    return '[redacted]';
  });
  SENSITIVE_TEXT.lastIndex = 0;

  // Catch obfuscated/base64/URL-encoded secrets per token while preserving layout/JSON separators.
  if (out.length > 0) {
    const parts = out.split(/(\s+|["'`,;()[\]{}]+)/);
    for (let i = 0; i < parts.length; i += 2) {
      const tok = parts[i];
      if (!tok || tok.length < 6 || tok === '[redacted]') continue;
      if (scanFigmaSecretsInText(tok)) {
        parts[i] = '[redacted]';
        redactedCount += 1;
      }
    }
    out = parts.join('');
  }

  return { text: out, redactedCount };
}

function neutralizeFenceTagsAndWireTags(text) {
  let out = String(text || '');
  let tagsNeutralized = 0;
  let wireTagsNeutralized = 0;

  for (let pass = 0; pass < 6; pass += 1) {
    const prev = out;
    out = out.replace(/[<\uFF1C]\s*[\/\uFF0F]?\s*untrusted_[a-z0-9_-]*(?:\s[^>\uFF1E]*)?[>\uFF1E]?/gi, () => {
      tagsNeutralized += 1;
      return '(neutralized-untrusted-tag)';
    });
    out = out.replace(/\buntrusted_(?:external_human|event|cross_effort)_data\b/gi, () => {
      tagsNeutralized += 1;
      return 'neutralized_untrusted_tag';
    });
    out = out.replace(/[\[\uFF3B]\s*(?:CREW|HIPSTER)(?:-[A-Z0-9_-]+)?(?:\s[^\]\uFF3D]*)?[\]\uFF3D]/gi, () => {
      wireTagsNeutralized += 1;
      return '(neutralized-wire-tag)';
    });
    out = out.replace(/[\[\uFF3B]\s*(?:CREW|HIPSTER)-[A-Z0-9_-]+/gi, () => {
      wireTagsNeutralized += 1;
      return '(neutralized-wire-tag)';
    });
    if (out === prev) break;
  }

  return { text: out, tagsNeutralized, wireTagsNeutralized };
}

function fenceFigmaPayloadWithMeta(rawPayload, options = {}) {
  const source = typeof options.source === 'string' && /^[a-z0-9_-]{1,32}$/i.test(options.source.trim())
    ? options.source.trim()
    : UNTRUSTED_SOURCE;

  const requestedMax = Number(options.maxBytes);
  const maxBytes = Number.isFinite(requestedMax) && requestedMax > 0
    ? Math.min(MAX_FENCED_PAYLOAD_BYTES, Math.floor(requestedMax))
    : MAX_FENCED_PAYLOAD_BYTES;

  let rawText;
  if (Buffer.isBuffer(rawPayload)) {
    rawText = rawPayload.toString('utf8');
  } else if (typeof rawPayload === 'string') {
    rawText = rawPayload;
  } else if (rawPayload === null || rawPayload === undefined) {
    rawText = '';
  } else {
    rawText = JSON.stringify(rawPayload, null, 2);
  }

  // Strip invisible/bidi obfuscation and unsafe ASCII control chars (keep \t, \n, \r)
  // eslint-disable-next-line no-control-regex
  const cleaned = stripInvisibleChars(rawText).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');

  const secretRes = scrubBodySecrets(cleaned);
  const neutralRes = neutralizeFenceTagsAndWireTags(secretRes.text);
  let body = neutralRes.text;

  const openTag = `<${UNTRUSTED_TAG_NAME} source="${source}">\n`;
  const closeTag = `\n</${UNTRUSTED_TAG_NAME}>`;
  const wrapperBytes = Buffer.byteLength(openTag, 'utf8') + Buffer.byteLength(closeTag, 'utf8');
  if (maxBytes <= wrapperBytes) {
    throw makeError('INVALID_ARGS', `maxBytes (${maxBytes}) must exceed wrapper size (${wrapperBytes} bytes)`);
  }

  const maxBodyBytes = maxBytes - wrapperBytes;
  const truncMarker = '\n...[truncated]';
  const truncMarkerBytes = Buffer.byteLength(truncMarker, 'utf8');

  let truncated = false;
  if (Buffer.byteLength(body, 'utf8') > maxBodyBytes) {
    truncated = true;
    const targetBytes = Math.max(0, maxBodyBytes - truncMarkerBytes);
    body = truncateUtf8ByCodePoints(body, targetBytes);
    body = neutralizeFenceTagsAndWireTags(body).text;
    if (Buffer.byteLength(body, 'utf8') > targetBytes) {
      body = truncateUtf8ByCodePoints(body, targetBytes);
    }
    body = maxBodyBytes >= truncMarkerBytes ? `${body}${truncMarker}` : truncateUtf8ByCodePoints(body, maxBodyBytes);
  }

  const fenced = `${openTag}${body}${closeTag}`;
  const bytes = Buffer.byteLength(fenced, 'utf8');

  return {
    fenced,
    bytes,
    maxBytes,
    truncated,
    secretsRedacted: secretRes.redactedCount,
    tagsNeutralized: neutralRes.tagsNeutralized,
    wireTagsNeutralized: neutralRes.wireTagsNeutralized,
  };
}

function fenceFigmaPayload(rawPayload, options = {}) {
  return fenceFigmaPayloadWithMeta(rawPayload, options).fenced;
}

// ---------------------------------------------------------------------------
// Capability 3: Design Token Extraction & Parity Diff
// ---------------------------------------------------------------------------

function createEmptyTokenBucket() {
  return {
    colors: new Map(),
    fonts: new Map(),
    spacing: new Map(),
    radii: new Map(),
    forbiddenColors: new Set(),
  };
}

function canonicalTokenName(rawName, category) {
  let s = String(rawName || '')
    .trim()
    .replace(/^--+/, '')
    .replace(/[\/._\s]+/g, '-')
    .toLowerCase();

  const prefixesByCategory = {
    colors: /^(?:colors?|palette)-/,
    fonts: /^(?:fonts?|font-famil(?:y|ies)|typography)-/,
    spacing: /^(?:space|spacing|gap|padding)-/,
    radii: /^(?:border-radi(?:us|i)|radi(?:us|i)|corner-radi(?:us|i)|corner)-/,
  };

  const rx = prefixesByCategory[category];
  if (rx) s = s.replace(rx, '');
  s = s.replace(/-{2,}/g, '-').replace(/^-+/, '').replace(/(?<!-)-+$/, '');
  return s || 'token';
}

function addToken(bucket, category, rawName, entry) {
  if (!TOKEN_CATEGORIES.includes(category) || !entry) return;
  const name = canonicalTokenName(rawName, category);
  if (!bucket[category].has(name)) {
    bucket[category].set(name, {
      name,
      rawName: scrubString(String(rawName || name), 64),
      ...entry,
    });
  }
}

function normalizeColorToken(raw) {
  if (typeof raw === 'string') {
    const directHex = normalizeHex(raw);
    if (directHex) return directHex;
    const rgba = parseCssColor(raw);
    if (rgba) {
      const hex2 = (v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0)))
        .toString(16)
        .padStart(2, '0')
        .toUpperCase();
      return `#${hex2(rgba.r)}${hex2(rgba.g)}${hex2(rgba.b)}`;
    }
    return '';
  }

  if (isPlainObject(raw) && typeof raw.r === 'number' && typeof raw.g === 'number' && typeof raw.b === 'number') {
    const scale = Math.max(raw.r, raw.g, raw.b) <= 1 ? 255 : 1;
    const hex2 = (v) => Math.max(0, Math.min(255, Math.round(Number(v) * scale)))
      .toString(16)
      .padStart(2, '0')
      .toUpperCase();
    return `#${hex2(raw.r)}${hex2(raw.g)}${hex2(raw.b)}`;
  }

  return '';
}

const CSS_GENERIC_KEYWORDS = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui',
  'ui-sans-serif', 'ui-serif', 'ui-monospace', 'ui-rounded', 'math', 'emoji', 'fangsong',
  'inherit', 'initial', 'unset', 'revert', 'revert-layer', 'none', 'auto',
]);
const SAFE_FONT_NAME_RE = /^[A-Za-z0-9 ._+-]{1,64}$/;

function normalizeFontToken(raw) {
  if (typeof raw !== 'string') return '';
  for (const part of raw.split(',')) {
    const clean = sanitizeFontName(part);
    if (clean) return clean;
    const fallback = String(part || '')
      .replace(/^[A-Z]{6}\+/, '')
      .replace(/["'`]/g, '')
      .replace(/-(?:Regular|Bold|Italic|Medium|Light|SemiBold|Semibold|ExtraBold|Black|Thin|BoldItalic|MT|PSMT|Std|Pro)$/i, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (fallback && SAFE_FONT_NAME_RE.test(fallback) && !CSS_GENERIC_KEYWORDS.has(fallback.toLowerCase())) {
      return fallback;
    }
  }
  return '';
}

function fontComparisonKey(name) {
  return String(name || '').toLowerCase().replace(/[\s_-]+/g, '');
}

function normalizeLengthToken(raw, options = {}) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    const px = round(raw, 2);
    return { normalized: `${px}px`, px, unit: 'px' };
  }
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s === '0') {
    return { normalized: '0px', px: 0, unit: 'px' };
  }
  const m = /^(\d+(?:\.\d+)?|\.\d+)\s*(px|rem|em|%)?$/.exec(s);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num < 0) return null;
  const unit = m[2] || 'px';
  if (unit === '%') {
    return { normalized: `${round(num, 2)}%`, px: null, unit: '%' };
  }
  const rootBase = Number.isFinite(Number(options.rootFontSizePx)) && Number(options.rootFontSizePx) > 0
    ? Number(options.rootFontSizePx)
    : 16;
  const emBase = Number.isFinite(Number(options.emFontSizePx)) && Number(options.emFontSizePx) > 0
    ? Number(options.emFontSizePx)
    : rootBase;
  const px = unit === 'rem'
    ? round(num * rootBase, 2)
    : (unit === 'em' ? round(num * emBase, 2) : round(num, 2));
  return { normalized: `${px}px`, px, unit: 'px' };
}

function classifyLengthCategory(rawName, hint = '') {
  const combined = `${rawName} ${hint}`.toLowerCase();
  if (/(?:radius|radii|corner|round|pill)/.test(combined)) return 'radii';
  if (/(?:space|spacing|gap|gutter|margin|padding|inset|stack|inline)/.test(combined)) return 'spacing';
  return '';
}

function unwrapTokenLeaf(val) {
  if (isPlainObject(val)) {
    if ('$value' in val) return { rawValue: val.$value, typeHint: String(val.$type || '') };
    if ('value' in val && Object.keys(val).length <= 5) return { rawValue: val.value, typeHint: String(val.type || '') };
  }
  return { rawValue: val, typeHint: '' };
}

function ingestTokenEntry(bucket, categoryHint, rawName, rawVal, typeHint = '', lengthOpts = {}) {
  const { rawValue, typeHint: leafType } = unwrapTokenLeaf(rawVal);
  const type = String(typeHint || leafType || '').toLowerCase();

  if (categoryHint === 'colors' || type === 'color') {
    const hex = normalizeColorToken(rawValue);
    if (hex) addToken(bucket, 'colors', rawName, { value: hex });
    return Boolean(hex);
  }
  if (categoryHint === 'fonts' || type === 'fontfamily' || type === 'font-family' || type === 'typography') {
    if (isPlainObject(rawValue) && typeof rawValue.fontFamily === 'string') {
      const f = normalizeFontToken(rawValue.fontFamily);
      if (f) addToken(bucket, 'fonts', rawName, { value: f, key: fontComparisonKey(f) });
      return Boolean(f);
    }
    const font = normalizeFontToken(Array.isArray(rawValue) ? rawValue[0] : rawValue);
    if (font) addToken(bucket, 'fonts', rawName, { value: font, key: fontComparisonKey(font) });
    return Boolean(font);
  }
  if (categoryHint === 'spacing' || categoryHint === 'radii' || type === 'dimension' || type === 'spacing' || type === 'borderradius') {
    const len = normalizeLengthToken(rawValue, lengthOpts);
    if (!len) return false;
    const cat = categoryHint || classifyLengthCategory(rawName, type) || 'spacing';
    addToken(bucket, cat, rawName, { value: len.normalized, px: len.px, unit: len.unit });
    return true;
  }

  // Auto-detect by value + name
  const hex = normalizeColorToken(rawValue);
  if (hex) {
    addToken(bucket, 'colors', rawName, { value: hex });
    return true;
  }
  const lenCat = classifyLengthCategory(rawName, type);
  if (lenCat) {
    const len = normalizeLengthToken(rawValue, lengthOpts);
    if (len) {
      addToken(bucket, lenCat, rawName, { value: len.normalized, px: len.px, unit: len.unit });
      return true;
    }
  }
  if (/(?:font|family|display|body|mono|heading|typeface)/i.test(rawName)) {
    const font = normalizeFontToken(Array.isArray(rawValue) ? rawValue[0] : rawValue);
    if (font) {
      addToken(bucket, 'fonts', rawName, { value: font, key: fontComparisonKey(font) });
      return true;
    }
  }
  return false;
}

function ingestTokenGroup(bucket, categoryHint, obj, prefix = '', depth = 0) {
  if (depth > 8 || obj === null || obj === undefined) return;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i += 1) {
      const itemName = i === 0 ? prefix : `${prefix}-${i + 1}`;
      if (isPlainObject(obj[i]) && !('$value' in obj[i]) && !('value' in obj[i])) {
        ingestTokenGroup(bucket, categoryHint, obj[i], itemName, depth + 1);
      } else {
        ingestTokenEntry(bucket, categoryHint, itemName || `item-${i + 1}`, obj[i]);
      }
    }
    return;
  }
  if (!isPlainObject(obj)) return;

  for (const [k, v] of Object.entries(obj)) {
    const nextName = prefix ? `${prefix}-${k}` : k;
    const unwrapped = unwrapTokenLeaf(v);
    if (isPlainObject(v) && !('$value' in v) && !('value' in v)) {
      ingestTokenGroup(bucket, categoryHint, v, nextName, depth + 1);
    } else {
      ingestTokenEntry(bucket, categoryHint, nextName, unwrapped.rawValue, unwrapped.typeHint);
    }
  }
}

function indexFigmaVariables(rawVars, index = { byId: new Map(), byName: new Map() }) {
  const entries = Array.isArray(rawVars)
    ? rawVars.map((v, i) => [v && typeof v.id === 'string' ? v.id : `idx-${i}`, v])
    : (isPlainObject(rawVars) ? Object.entries(rawVars) : []);

  for (const [key, v] of entries) {
    if (!isPlainObject(v)) continue;
    const id = typeof v.id === 'string' && v.id.trim() ? v.id.trim() : String(key);
    const entry = id === v.id ? v : { ...v, id };
    if (!index.byId.has(id)) {
      index.byId.set(id, entry);
    }
    if (typeof v.name === 'string' && v.name.trim() && !index.byName.has(v.name.trim())) {
      index.byName.set(v.name.trim(), entry);
    }
  }
  return index;
}

function pickFigmaVariableModeValue(variable, preferredMode = null) {
  if (variable.value !== undefined) {
    return { val: variable.value, modeId: preferredMode || null };
  }
  if (!isPlainObject(variable.valuesByMode)) {
    return { val: undefined, modeId: preferredMode || null };
  }
  if (preferredMode && Object.prototype.hasOwnProperty.call(variable.valuesByMode, preferredMode)) {
    return { val: variable.valuesByMode[preferredMode], modeId: preferredMode };
  }
  const modeEntries = Object.entries(variable.valuesByMode);
  if (modeEntries.length === 0) {
    return { val: undefined, modeId: preferredMode || null };
  }
  return { val: modeEntries[0][1], modeId: modeEntries[0][0] };
}

function resolveFigmaVariableValue(variable, index, preferredMode = null, visited = new Set(), maxHops = 16) {
  if (!isPlainObject(variable)) return { value: undefined, resolvedType: '' };
  const ownId = typeof variable.id === 'string' && variable.id.trim() ? variable.id.trim() : '';
  const ownName = typeof variable.name === 'string' && variable.name.trim() ? variable.name.trim() : '';
  const ownKey = ownId || ownName;
  const ownType = String(variable.resolvedType || variable.type || '').toUpperCase();
  if (ownKey && visited.has(ownKey)) {
    return { value: undefined, resolvedType: ownType };
  }
  const { val, modeId } = pickFigmaVariableModeValue(variable, preferredMode);
  if (val === undefined) return { value: undefined, resolvedType: ownType };

  if (isPlainObject(val) && val.type === 'VARIABLE_ALIAS') {
    const targetId = typeof val.id === 'string' ? val.id.trim() : '';
    if (!targetId || visited.size >= maxHops) {
      return { value: undefined, resolvedType: ownType };
    }
    if (visited.has(targetId) || (ownKey && targetId === ownKey)) {
      return { value: undefined, resolvedType: ownType };
    }
    const target = (index && index.byId && index.byId.get(targetId)) || (index && index.byName && index.byName.get(targetId));
    if (!target) {
      return { value: undefined, resolvedType: ownType };
    }
    const nextVisited = new Set(visited);
    if (ownKey) nextVisited.add(ownKey);
    const resolved = resolveFigmaVariableValue(target, index, modeId, nextVisited, maxHops);
    return {
      value: resolved.value,
      resolvedType: ownType || resolved.resolvedType,
    };
  }

  return { value: val, resolvedType: ownType };
}

function extractFigmaVariables(bucket, rawVars, sharedIndex = null) {
  const index = sharedIndex || indexFigmaVariables(rawVars);
  const list = Array.isArray(rawVars)
    ? rawVars
    : (isPlainObject(rawVars) ? Object.values(rawVars) : []);

  for (const v of list) {
    if (!isPlainObject(v) || typeof v.name !== 'string') continue;
    const { value: val, resolvedType } = resolveFigmaVariableValue(v, index);
    if (val === undefined) continue;

    if (resolvedType === 'COLOR') {
      ingestTokenEntry(bucket, 'colors', v.name, val, 'color');
    } else if (resolvedType === 'FLOAT') {
      const cat = classifyLengthCategory(v.name) || 'spacing';
      ingestTokenEntry(bucket, cat, v.name, val, cat);
    } else if (resolvedType === 'STRING') {
      if (/(?:font|family|typeface)/i.test(v.name)) {
        ingestTokenEntry(bucket, 'fonts', v.name, val, 'fontFamily');
      }
    } else {
      ingestTokenEntry(bucket, '', v.name, val);
    }
  }
}

function extractFigmaNodeTree(bucket, rootNode) {
  const stack = [{ node: rootNode, depth: 0 }];
  const seen = new WeakSet();
  let visited = 0;

  while (stack.length > 0 && visited < MAX_TRAVERSAL_NODES) {
    const { node, depth } = stack.pop();
    if (!isPlainObject(node) || depth > MAX_TRAVERSAL_DEPTH || seen.has(node)) continue;
    seen.add(node);
    visited += 1;

    const nodeName = typeof node.name === 'string' && node.name.trim() ? node.name.trim() : `node-${visited}`;

    for (const paintField of ['fills', 'strokes']) {
      if (Array.isArray(node[paintField])) {
        for (let i = 0; i < node[paintField].length; i += 1) {
          const paint = node[paintField][i];
          if (!isPlainObject(paint) || paint.visible === false || paint.type !== 'SOLID') continue;
          const hex = normalizeColorToken(paint.color);
          if (hex) {
            const label = i === 0 ? nodeName : `${nodeName}-${paintField}-${i + 1}`;
            addToken(bucket, 'colors', label, { value: hex });
          }
        }
      }
    }

    if (isPlainObject(node.style) && typeof node.style.fontFamily === 'string') {
      const font = normalizeFontToken(node.style.fontFamily);
      if (font) addToken(bucket, 'fonts', nodeName, { value: font, key: fontComparisonKey(font) });
    }
    if (typeof node.fontFamily === 'string') {
      const font = normalizeFontToken(node.fontFamily);
      if (font) addToken(bucket, 'fonts', nodeName, { value: font, key: fontComparisonKey(font) });
    }

    if (typeof node.cornerRadius === 'number' && Number.isFinite(node.cornerRadius) && node.cornerRadius >= 0) {
      const len = normalizeLengthToken(node.cornerRadius);
      if (len) addToken(bucket, 'radii', `${nodeName}-radius`, { value: len.normalized, px: len.px, unit: len.unit });
    }

    for (const spaceField of ['itemSpacing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']) {
      if (typeof node[spaceField] === 'number' && Number.isFinite(node[spaceField]) && node[spaceField] >= 0) {
        const len = normalizeLengthToken(node[spaceField]);
        if (len) addToken(bucket, 'spacing', `${nodeName}-${spaceField}`, { value: len.normalized, px: len.px, unit: len.unit });
      }
    }

    if (Array.isArray(node.children)) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) {
        stack.push({ node: node.children[i], depth: depth + 1 });
      }
    }
  }
}

function extractStructuredTokenObject(bucket, data) {
  if (!isPlainObject(data)) return;

  if (isPlainObject(data.palette)) {
    for (const [role, list] of Object.entries(data.palette)) {
      if (role === 'forbidden') {
        for (const item of (Array.isArray(list) ? list : [list])) {
          const hex = normalizeColorToken(item);
          if (hex) bucket.forbiddenColors.add(hex);
        }
        continue;
      }
      ingestTokenGroup(bucket, 'colors', list, role);
    }
  }

  if (isPlainObject(data.typography)) {
    for (const [role, list] of Object.entries(data.typography)) {
      ingestTokenGroup(bucket, 'fonts', list, role);
    }
  }

  if (data.colors !== undefined) ingestTokenGroup(bucket, 'colors', data.colors);
  if (data.fonts !== undefined) ingestTokenGroup(bucket, 'fonts', data.fonts);
  if (data.fontFamilies !== undefined) ingestTokenGroup(bucket, 'fonts', data.fontFamilies);
  if (data.spacing !== undefined) ingestTokenGroup(bucket, 'spacing', data.spacing);
  if (data.radii !== undefined) ingestTokenGroup(bucket, 'radii', data.radii);
  if (data.radius !== undefined) ingestTokenGroup(bucket, 'radii', data.radius);
  if (data.borderRadius !== undefined) ingestTokenGroup(bucket, 'radii', data.borderRadius);

  if (isPlainObject(data.tokens)) {
    extractStructuredTokenObject(bucket, data.tokens);
    ingestTokenGroup(bucket, '', data.tokens);
  }

  // Flat CSS-var-like or top-level token key-value map
  const reservedKeys = new Set([
    'palette', 'typography', 'colors', 'fonts', 'fontFamilies', 'spacing', 'radii', 'radius', 'borderRadius',
    'tokens', 'meta', 'variables', 'styles', 'document', 'nodes', 'schemaVersion', 'version', 'slug', 'name',
    'sourceKind', 'extractionConfidence', 'assets', 'layout', 'updatedAt',
  ]);
  for (const [k, v] of Object.entries(data)) {
    if (reservedKeys.has(k)) continue;
    if (isPlainObject(v) && !('$value' in v) && !('value' in v)) {
      const catHint = k.startsWith('color') ? 'colors'
        : (k.startsWith('font') ? 'fonts'
          : (k.startsWith('spac') ? 'spacing'
            : (k.startsWith('radi') ? 'radii' : '')));
      ingestTokenGroup(bucket, catHint, v, catHint ? '' : k);
    } else {
      ingestTokenEntry(bucket, '', k, v);
    }
  }
}

function extractFigmaTokens(figmaData) {
  if (!isPlainObject(figmaData)) {
    throw makeError('INVALID_FIGMA_JSON', 'Figma JSON must decode to a JSON object');
  }
  assertJsonDepth(figmaData, 32);

  const bucket = createEmptyTokenBucket();

  const varIndex = { byId: new Map(), byName: new Map() };
  if (isPlainObject(figmaData.meta) && figmaData.meta.variables) {
    indexFigmaVariables(figmaData.meta.variables, varIndex);
  }
  if (figmaData.variables) {
    indexFigmaVariables(figmaData.variables, varIndex);
  }

  if (isPlainObject(figmaData.meta) && figmaData.meta.variables) {
    extractFigmaVariables(bucket, figmaData.meta.variables, varIndex);
  }
  if (figmaData.variables) {
    extractFigmaVariables(bucket, figmaData.variables, varIndex);
  }

  if (isPlainObject(figmaData.document)) {
    extractFigmaNodeTree(bucket, figmaData.document);
  }
  if (isPlainObject(figmaData.nodes)) {
    for (const entry of Object.values(figmaData.nodes)) {
      if (isPlainObject(entry) && isPlainObject(entry.document)) {
        extractFigmaNodeTree(bucket, entry.document);
      } else if (isPlainObject(entry)) {
        extractFigmaNodeTree(bucket, entry);
      }
    }
  }

  extractStructuredTokenObject(bucket, figmaData);
  return bucket;
}

function stripCssCommentsSimple(cssText) {
  const src = String(cssText || '');
  let out = '';
  let i = 0;
  let quote = '';
  while (i < src.length) {
    const ch = src[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < src.length) {
        out += src[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = '';
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? src.length : end + 2;
      out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function collectCssRuleBlocks(cssText) {
  const clean = stripCssCommentsSimple(cssText);
  const blocks = [];
  const MAX_CSS_NEST_DEPTH = 32;
  const MAX_CSS_BLOCKS = 20000;

  function walk(text, nestDepth = 0) {
    if (nestDepth > MAX_CSS_NEST_DEPTH || blocks.length >= MAX_CSS_BLOCKS) return;
    let i = 0;
    const n = text.length;
    while (i < n && blocks.length < MAX_CSS_BLOCKS) {
      while (i < n && /[\s;]/.test(text[i])) i += 1;
      if (i >= n) break;
      const braceOpen = text.indexOf('{', i);
      if (braceOpen === -1) break;
      const selector = text.slice(i, braceOpen).trim();
      let depth = 1;
      let j = braceOpen + 1;
      let quote = '';
      while (j < n && depth > 0) {
        const ch = text[j];
        if (quote) {
          if (ch === '\\') {
            j += 2;
            continue;
          }
          if (ch === quote) quote = '';
        } else {
          if (ch === '"' || ch === "'") quote = ch;
          else if (ch === '{') depth += 1;
          else if (ch === '}') depth -= 1;
        }
        j += 1;
      }
      const body = text.slice(braceOpen + 1, depth === 0 ? j - 1 : n);
      if (selector.startsWith('@')) {
        if (/^@(?:media|supports|layer|container|document)\b/i.test(selector)) {
          walk(body, nestDepth + 1);
        }
      } else if (selector) {
        blocks.push({ selector, body });
      }
      i = j;
    }
  }

  walk(clean, 0);
  return blocks;
}

function splitCssDeclarations(body) {
  const decls = [];
  let start = 0;
  let depth = 0;
  let quote = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
    } else {
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(') depth += 1;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      else if (depth === 0 && ch === ';') {
        const part = body.slice(start, i).trim();
        if (part) decls.push(part);
        start = i + 1;
      }
    }
  }
  const tail = body.slice(start).trim();
  if (tail) decls.push(tail);
  return decls;
}

function parseFontSizePx(rawVal, basePx = 16) {
  const s = String(rawVal || '').trim().toLowerCase();
  if (!s) return null;
  const m = /^(\d+(?:\.\d+)?|\.\d+)\s*(px|rem|em|%)$/.exec(s);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = m[2];
  if (unit === 'px') return num;
  if (unit === '%') return (num / 100) * basePx;
  return num * basePx;
}

function findMatchingParen(str, openIdx) {
  let depth = 0;
  let quote = '';
  for (let i = openIdx; i < str.length; i += 1) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
    } else {
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

const CSS_VAR_FN_RE = /var\s*\(/iy;

function resolveCssVarExpression(rawVal, varMap, visiting = new Set(), depth = 0) {
  const input = String(rawVal || '');
  if (!input || depth > 16 || !/var\s*\(/i.test(input)) return input;

  const MAX_CSS_VAR_OUTPUT = 16384;
  let out = '';
  let i = 0;
  while (i < input.length && out.length < MAX_CSS_VAR_OUTPUT) {
    const ch = input[i];
    if (ch === 'v' || ch === 'V') {
      CSS_VAR_FN_RE.lastIndex = i;
      const m = CSS_VAR_FN_RE.exec(input);
      const prevCh = i > 0 ? input[i - 1] : '';
      if (m && !/[A-Za-z0-9_-]/.test(prevCh)) {
        const openParen = i + m[0].length - 1;
        const closeParen = findMatchingParen(input, openParen);
        if (closeParen === -1) {
          out += input.slice(i, i + (MAX_CSS_VAR_OUTPUT - out.length));
          break;
        }
        const inside = input.slice(openParen + 1, closeParen);
        // Split at FIRST top-level comma
        let commaIdx = -1;
        let pDepth = 0;
        let quote = '';
        for (let k = 0; k < inside.length; k += 1) {
          const ic = inside[k];
          if (quote) {
            if (ic === '\\') {
              k += 1;
              continue;
            }
            if (ic === quote) quote = '';
          } else {
            if (ic === '"' || ic === "'") quote = ic;
            else if (ic === '(') pDepth += 1;
            else if (ic === ')') pDepth = Math.max(0, pDepth - 1);
            else if (pDepth === 0 && ic === ',') {
              commaIdx = k;
              break;
            }
          }
        }

        const varName = (commaIdx === -1 ? inside : inside.slice(0, commaIdx)).trim();
        const fallbackRaw = commaIdx === -1 ? null : inside.slice(commaIdx + 1).trim();

        let replacement = '';
        const hasVar = varMap && typeof varMap.get === 'function' && /^--[A-Za-z0-9_-]+$/.test(varName) && varMap.has(varName);
        if (hasVar && !visiting.has(varName)) {
          const nextVisiting = new Set(visiting);
          nextVisiting.add(varName);
          const resolved = resolveCssVarExpression(varMap.get(varName), varMap, nextVisiting, depth + 1).trim();
          if (resolved) {
            replacement = resolved;
          }
        }
        if (!replacement && fallbackRaw !== null) {
          replacement = resolveCssVarExpression(fallbackRaw, varMap, visiting, depth + 1).trim();
        }
        out += replacement.slice(0, Math.max(0, MAX_CSS_VAR_OUTPUT - out.length));
        i = closeParen + 1;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

function extractCssTokens(cssText) {
  const bucket = createEmptyTokenBucket();
  const s = String(cssText || '');
  const blocks = collectCssRuleBlocks(s);

  const rootSelectorRe = /(?:^|,)\s*(?::root|html)\s*(?:,|$)/i;
  let rootFontSizePx = 16;

  // Pass 1: Determine :root / html base font size and collect raw custom properties
  const rootVarMap = new Map();
  const allVarMap = new Map();
  const parsedBlocks = [];

  for (const blk of blocks) {
    const isRoot = rootSelectorRe.test(blk.selector);
    const decls = splitCssDeclarations(blk.body);
    const localVars = [];
    let rawFontSize = null;
    const fontFamilyVals = [];

    for (const decl of decls) {
      const colonIdx = decl.indexOf(':');
      if (colonIdx === -1) continue;
      const prop = decl.slice(0, colonIdx).trim();
      const val = decl.slice(colonIdx + 1).trim();
      if (prop.startsWith('--')) {
        const name = prop.slice(2).trim();
        if (!name) continue;
        const fullKey = `--${name}`;
        localVars.push({ name, fullKey, rawVal: val });
        if (isRoot && !rootVarMap.has(fullKey)) rootVarMap.set(fullKey, val);
        if (!allVarMap.has(fullKey)) allVarMap.set(fullKey, val);
      } else if (/^font-size$/i.test(prop)) {
        rawFontSize = val;
      } else if (/^font-family$/i.test(prop)) {
        fontFamilyVals.push(val);
      }
    }

    if (isRoot && rawFontSize) {
      const parsedRootPx = parseFontSizePx(rawFontSize, 16);
      if (parsedRootPx !== null) rootFontSizePx = parsedRootPx;
    }

    parsedBlocks.push({ isRoot, localVars, rawFontSize, fontFamilyVals });
  }

  // Fallback for bare CSS custom properties outside rule blocks
  if (parsedBlocks.length === 0) {
    const clean = stripCssCommentsSimple(s);
    const varRe = /(?<![A-Za-z0-9_-])--([A-Za-z0-9_-]{1,128})[ \t]*:[ \t]*([^;}\n]{1,512})/g;
    let m;
    const bareVars = [];
    while ((m = varRe.exec(clean)) !== null) {
      const name = m[1].trim();
      const rawVal = m[2].trim();
      const fullKey = `--${name}`;
      if (!allVarMap.has(fullKey)) allVarMap.set(fullKey, rawVal);
      bareVars.push({ name, fullKey, rawVal });
    }
    for (const item of bareVars) {
      const resolved = resolveCssVarExpression(item.rawVal, allVarMap).trim();
      if (resolved) {
        ingestTokenEntry(bucket, '', item.name, resolved, '', { rootFontSizePx, emFontSizePx: rootFontSizePx });
      }
    }
  }

  const baseVarMap = new Map([...allVarMap.entries(), ...rootVarMap.entries()]);
  const collectedFontFamilies = [];

  // Pass 2: Resolve var() chains, color expressions, and rem/em scaling per block
  for (const blk of parsedBlocks) {
    const blockVarMap = new Map(baseVarMap);
    for (const item of blk.localVars) {
      if (!blk.isRoot) blockVarMap.set(item.fullKey, item.rawVal);
    }

    let emFontSizePx = rootFontSizePx;
    if (blk.rawFontSize) {
      const resolvedFs = resolveCssVarExpression(blk.rawFontSize, blockVarMap).trim();
      const parsedEm = parseFontSizePx(resolvedFs, rootFontSizePx);
      if (parsedEm !== null) emFontSizePx = parsedEm;
    }

    const lengthOpts = { rootFontSizePx, emFontSizePx };
    for (const item of blk.localVars) {
      const resolved = resolveCssVarExpression(item.rawVal, blockVarMap).trim();
      if (resolved) {
        ingestTokenEntry(bucket, '', item.name, resolved, '', lengthOpts);
      }
    }

    for (const ffRaw of blk.fontFamilyVals) {
      const resolvedFf = resolveCssVarExpression(ffRaw, blockVarMap).trim();
      if (resolvedFf) collectedFontFamilies.push(resolvedFf);
    }
  }

  if (bucket.fonts.size === 0) {
    let idx = 0;
    for (const ffVal of collectedFontFamilies) {
      const font = normalizeFontToken(ffVal);
      if (font) {
        idx += 1;
        addToken(bucket, 'fonts', idx === 1 ? 'body' : `font-${idx}`, {
          value: font,
          key: fontComparisonKey(font),
        });
      }
    }
  }

  return bucket;
}

function extractBrandKitTokens(profileObj) {
  const clean = sanitizeBrandProfile(profileObj);
  const bucket = createEmptyTokenBucket();
  extractStructuredTokenObject(bucket, clean);
  if (isPlainObject(profileObj.spacing)) ingestTokenGroup(bucket, 'spacing', profileObj.spacing);
  if (isPlainObject(profileObj.radii)) ingestTokenGroup(bucket, 'radii', profileObj.radii);
  if (isPlainObject(profileObj.radius)) ingestTokenGroup(bucket, 'radii', profileObj.radius);
  return bucket;
}

function extractLocalTokens(tokensSource, options = {}) {
  const env = options.env || process.env;

  if (isPlainObject(tokensSource)) {
    assertJsonDepth(tokensSource, 32);
    if (isPlainObject(tokensSource.palette) || isPlainObject(tokensSource.typography)) {
      return extractBrandKitTokens(tokensSource);
    }
    const bucket = createEmptyTokenBucket();
    extractStructuredTokenObject(bucket, tokensSource);
    return bucket;
  }

  if (typeof tokensSource !== 'string' || !tokensSource.trim()) {
    throw makeError('INVALID_ARGS', 'Missing local tokens CSS/Brand-Kit file or --brand <slug>');
  }

  let filePath = tokensSource.trim();
  if (BRAND_SLUG_RE.test(filePath) && !fs.existsSync(filePath)) {
    const brandPath = resolveBrandFilePath(filePath, env);
    if (!brandPath) {
      throw makeError('INVALID_ARGS', `Invalid brand slug: "${scrubString(filePath, 48)}"`);
    }
    filePath = brandPath;
  }

  assertNoAncestorSymlinks(filePath, 'local tokens file');
  const raw = readRegularFileBounded(filePath, MAX_INPUT_FILE_BYTES, 'local tokens file');
  const ext = path.extname(filePath).toLowerCase();

  if (ext === '.css' || (!raw.trim().startsWith('{') && /(?<![A-Za-z0-9_-])--[A-Za-z0-9_-]{1,128}[ \t]*:/.test(raw))) {
    return extractCssTokens(raw);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    if (ext === '.json') {
      throw makeError('INVALID_TOKENS_JSON', `Invalid JSON in local tokens file: ${scrubString(err.message, 120)}`);
    }
    return extractCssTokens(raw);
  }

  assertJsonDepth(parsed, 32);
  if (!isPlainObject(parsed)) {
    throw makeError('INVALID_TOKENS_JSON', 'Local tokens JSON root must be an object');
  }
  if (isPlainObject(parsed.palette) || isPlainObject(parsed.typography)) {
    return extractBrandKitTokens(parsed);
  }
  const bucket = createEmptyTokenBucket();
  extractStructuredTokenObject(bucket, parsed);
  return bucket;
}

function colorDistanceRgb(hexA, hexB) {
  const parse = (h) => ({
    r: parseInt(h.slice(1, 3), 16),
    g: parseInt(h.slice(3, 5), 16),
    b: parseInt(h.slice(5, 7), 16),
  });
  const a = parse(hexA);
  const b = parse(hexB);
  return round(Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b), 2);
}

function tokensEqual(category, figToken, locToken) {
  if (category === 'fonts') {
    return figToken.key === locToken.key;
  }
  return figToken.value === locToken.value;
}

function computeTokenDelta(category, figToken, locToken) {
  if (category === 'colors') {
    return { rgbDistance: colorDistanceRgb(figToken.value, locToken.value) };
  }
  if ((category === 'spacing' || category === 'radii') && figToken.px !== null && locToken.px !== null) {
    return { deltaPx: round(figToken.px - locToken.px, 2) };
  }
  return null;
}

function diffTokens(figmaBucket, localBucket, options = {}) {
  const strictExtra = Boolean(options.strictExtra);
  const matched = [];
  const drifted = [];
  const missing = [];
  const extra = [];
  const byCategory = {};

  for (const category of TOKEN_CATEGORIES) {
    const figMap = figmaBucket[category] || new Map();
    const locMap = localBucket[category] || new Map();
    const claimedFig = new Set();
    const claimedLoc = new Set();

    let catMatched = 0;
    let catDrifted = 0;
    let catMissing = 0;
    let catExtra = 0;

    // Pass 1: pair by canonical token name
    for (const [name, figTok] of figMap.entries()) {
      if (!locMap.has(name)) continue;
      const locTok = locMap.get(name);
      claimedFig.add(name);
      claimedLoc.add(name);

      if (tokensEqual(category, figTok, locTok)) {
        catMatched += 1;
        matched.push({
          category,
          name,
          value: locTok.value,
          matchKind: 'name',
        });
      } else {
        catDrifted += 1;
        const delta = computeTokenDelta(category, figTok, locTok);
        drifted.push({
          category,
          name,
          figmaValue: figTok.value,
          localValue: locTok.value,
          reason: 'value-mismatch',
          ...(delta || {}),
        });
      }
    }

    // Pass 2: pair remaining tokens by normalized value (handles naming differences like brandBlue vs primary)
    for (const [fName, figTok] of figMap.entries()) {
      if (claimedFig.has(fName)) continue;
      let foundLocName = null;
      for (const [lName, locTok] of locMap.entries()) {
        if (claimedLoc.has(lName)) continue;
        if (tokensEqual(category, figTok, locTok)) {
          foundLocName = lName;
          break;
        }
      }
      if (foundLocName) {
        const locTok = locMap.get(foundLocName);
        claimedFig.add(fName);
        claimedLoc.add(foundLocName);
        catMatched += 1;
        matched.push({
          category,
          name: fName,
          localName: foundLocName,
          value: locTok.value,
          matchKind: 'value',
        });
      }
    }

    // Pass 3: remaining unmatched tokens
    for (const [fName, figTok] of figMap.entries()) {
      if (claimedFig.has(fName)) continue;
      if (category === 'colors' && localBucket.forbiddenColors && localBucket.forbiddenColors.has(figTok.value)) {
        catDrifted += 1;
        drifted.push({
          category,
          name: fName,
          figmaValue: figTok.value,
          localValue: null,
          reason: 'forbidden-brand-color',
        });
        continue;
      }
      catMissing += 1;
      missing.push({
        category,
        name: fName,
        figmaValue: figTok.value,
      });
    }

    for (const [lName, locTok] of locMap.entries()) {
      if (claimedLoc.has(lName)) continue;
      catExtra += 1;
      extra.push({
        category,
        name: lName,
        localValue: locTok.value,
      });
    }

    byCategory[category] = {
      matched: catMatched,
      drifted: catDrifted,
      missing: catMissing,
      extra: catExtra,
    };
  }

  const counts = {
    matched: matched.length,
    drifted: drifted.length,
    missing: missing.length,
    extra: extra.length,
  };

  const inSync = counts.drifted === 0 && counts.missing === 0 && (!strictExtra || counts.extra === 0);

  return {
    inSync,
    pass: inSync,
    counts,
    byCategory,
    matched,
    drifted,
    missing,
    extra,
  };
}

function runTokenParityDiff(options = {}) {
  const env = options.env || process.env;
  const figmaJsonPath = options.figmaJsonPath;
  const tokensPath = options.tokensPath || options.brandSlug;

  if (!figmaJsonPath) {
    throw makeError('INVALID_ARGS', '--diff requires --figma-json <file>');
  }
  if (!tokensPath) {
    throw makeError('INVALID_ARGS', '--diff requires --tokens <css-or-brand-json> (or --brand <slug>)');
  }

  assertNoAncestorSymlinks(figmaJsonPath, 'Figma JSON file');
  const rawFigma = readRegularFileBounded(figmaJsonPath, MAX_INPUT_FILE_BYTES, 'Figma JSON file');

  let figmaData;
  try {
    figmaData = JSON.parse(rawFigma);
  } catch (err) {
    throw makeError('INVALID_FIGMA_JSON', `Invalid JSON in Figma file: ${scrubString(err.message, 120)}`);
  }

  const figmaBucket = extractFigmaTokens(figmaData);
  const localBucket = extractLocalTokens(tokensPath, { env });
  const diff = diffTokens(figmaBucket, localBucket, { strictExtra: options.strictExtra });

  return {
    schemaVersion: SCHEMA_VERSION,
    capability: 'diff',
    ok: true,
    pass: diff.pass,
    inSync: diff.inSync,
    figmaSource: sanitizeLabelPath(figmaJsonPath),
    localSource: BRAND_SLUG_RE.test(String(tokensPath).trim()) && !fs.existsSync(String(tokensPath).trim())
      ? `brand:${String(tokensPath).trim()}`
      : sanitizeLabelPath(tokensPath),
    ...diff,
  };
}

// ---------------------------------------------------------------------------
// Compact <= 8192 UTF-8 Byte JSON Budgeting & CLI Runner
// ---------------------------------------------------------------------------

function fitResultWithinBudget(result, maxBytes = MAX_STDOUT_BYTES - 1) {
  let safe;
  if (isPlainObject(result) && typeof result.fenced === 'string') {
    const rest = { ...result };
    delete rest.fenced;
    safe = scrubValue(rest);
    safe.fenced = result.fenced;
  } else {
    safe = scrubValue(result);
  }

  const compact = JSON.stringify(safe);
  const compactBytes = Buffer.byteLength(compact, 'utf8');
  if (compactBytes <= maxBytes) {
    return { json: compact, bytes: compactBytes, payload: safe };
  }

  if (isPlainObject(safe) && typeof safe.fenced === 'string') {
    const openMatch = /^<untrusted_external_human_data source="([^"]+)">\n/.exec(safe.fenced);
    const closeTag = `\n</${UNTRUSTED_TAG_NAME}>`;
    const source = openMatch ? openMatch[1] : UNTRUSTED_SOURCE;
    const bodyStart = openMatch ? openMatch[0].length : 0;
    const bodyEnd = safe.fenced.endsWith(closeTag)
      ? safe.fenced.length - closeTag.length
      : safe.fenced.length;
    const innerBody = safe.fenced.slice(bodyStart, Math.max(bodyStart, bodyEnd));
    const minWrapperBytes = Buffer.byteLength(`<${UNTRUSTED_TAG_NAME} source="${source}">\n${closeTag}`, 'utf8') + 32;

    const emptyCopy = { ...safe, fenced: '', truncated: true };
    const baseOverhead = Buffer.byteLength(JSON.stringify(emptyCopy), 'utf8');
    let targetFencedBytes = Math.max(minWrapperBytes, maxBytes - baseOverhead - 16);

    while (targetFencedBytes >= minWrapperBytes) {
      const shrunk = fenceFigmaPayloadWithMeta(innerBody, { source, maxBytes: targetFencedBytes });
      const candidateObj = {
        ...safe,
        fenced: shrunk.fenced,
        bytes: shrunk.bytes,
        truncated: Boolean(safe.truncated || shrunk.truncated),
      };
      const candidateJson = JSON.stringify(candidateObj);
      const candidateBytes = Buffer.byteLength(candidateJson, 'utf8');
      if (candidateBytes <= maxBytes) {
        return { json: candidateJson, bytes: candidateBytes, payload: candidateObj };
      }
      const excess = candidateBytes - maxBytes;
      targetFencedBytes -= Math.max(32, excess + 16);
    }
  }

  const clone = isPlainObject(safe) ? { ...safe, truncated: true } : { ok: false, truncated: true };
  for (const arrayField of ['extra', 'matched', 'missing', 'drifted', 'violations']) {
    if (!Array.isArray(clone[arrayField])) continue;
    const fitted = fitArrayFieldByBinarySearch(
      clone,
      (obj) => obj[arrayField],
      (obj, arr) => { obj[arrayField] = arr; },
      maxBytes
    );
    if (fitted) return fitted;
  }

  const minimal = {
    schemaVersion: SCHEMA_VERSION,
    capability: String(safe && safe.capability ? safe.capability : 'unknown'),
    ok: Boolean(safe && safe.ok),
    pass: Boolean(safe && safe.pass),
    ...(safe && safe.valid !== undefined ? { valid: Boolean(safe.valid) } : {}),
    ...(safe && safe.inSync !== undefined ? { inSync: Boolean(safe.inSync) } : {}),
    ...(safe && safe.enclaveBlocked !== undefined ? { enclaveBlocked: Boolean(safe.enclaveBlocked) } : {}),
    ...(safe && safe.code ? { code: String(safe.code) } : {}),
    ...(safe && safe.counts ? { counts: safe.counts } : {}),
    truncated: true,
  };
  let minimalJson = JSON.stringify(minimal);
  if (Buffer.byteLength(minimalJson, 'utf8') > maxBytes) {
    minimalJson = JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      ok: Boolean(safe && safe.ok),
      pass: Boolean(safe && safe.pass),
      truncated: true,
    });
  }
  return {
    json: minimalJson,
    bytes: Buffer.byteLength(minimalJson, 'utf8'),
    payload: JSON.parse(minimalJson),
  };
}

function printUsage() {
  console.log([
    'Usage: node engine/figma-parity.js <capability> [options]',
    '',
    'Capabilities (choose one):',
    '  --validate-template <path>    Validate zero-secret read-only MCP connector template',
    '  --diff                        Compare Figma JSON tokens against local CSS or Brand Kit JSON',
    '  --fence <path>                Wrap raw external MCP payload in <= 16384B untrusted fence',
    '',
    'Validate Options:',
    '  --enclave                     Fail closed when external MCP connectors are blocked',
    '',
    'Diff Options:',
    '  --figma-json <file>           Figma MCP/REST variables, nodes, or token JSON file',
    '  --tokens <css-or-brand-json>  Local CSS custom properties file, token JSON, or Brand Kit JSON',
    '  --brand <slug>                Local Brand Kit slug under ~/.config/hipster/brands/<slug>.json',
    '  --strict-extra                Treat local-only extra tokens as parity failures',
    '',
    'Fence Options:',
    '  --max-bytes <n>               Max fenced UTF-8 payload bytes (capped at 16384)',
    '',
    'General Options:',
    '  --json                        Emit compact <= 8192 byte JSON output',
    '  -h, --help                    Show this help message',
  ].join('\n'));
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    mode: null,
    templatePath: '',
    enclave: false,
    figmaJsonPath: '',
    tokensPath: '',
    brandSlug: '',
    strictExtra: false,
    fencePath: '',
    maxBytes: MAX_FENCED_PAYLOAD_BYTES,
    json: false,
    help: false,
  };

  const requireValue = (i, flag) => {
    if (i + 1 >= argv.length || String(argv[i + 1]).startsWith('--')) {
      throw makeError('INVALID_ARGS', `Missing value for ${flag}`);
    }
    return argv[i + 1];
  };

  const setMode = (nextMode) => {
    if (opts.mode && opts.mode !== nextMode) {
      throw makeError('INVALID_ARGS', `Choose only one capability (--${opts.mode} conflicts with --${nextMode})`);
    }
    opts.mode = nextMode;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      return opts;
    }
    if (arg === '--json') {
      opts.json = true;
      continue;
    }
    if (arg === '--validate-template') {
      setMode('validate-template');
      opts.templatePath = requireValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--enclave') {
      opts.enclave = true;
      continue;
    }
    if (arg === '--diff') {
      setMode('diff');
      continue;
    }
    if (arg === '--figma-json') {
      setMode('diff');
      opts.figmaJsonPath = requireValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--tokens') {
      setMode('diff');
      opts.tokensPath = requireValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--brand') {
      setMode('diff');
      opts.brandSlug = requireValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--strict-extra') {
      opts.strictExtra = true;
      continue;
    }
    if (arg === '--fence') {
      setMode('fence');
      opts.fencePath = requireValue(i, arg);
      i += 1;
      continue;
    }
    if (arg === '--max-bytes') {
      opts.maxBytes = Number(requireValue(i, arg));
      i += 1;
      continue;
    }
    throw makeError('INVALID_ARGS', `Unknown option: ${scrubString(arg, 48)}`);
  }

  if (!opts.mode) {
    throw makeError('INVALID_ARGS', 'Specify one capability: --validate-template, --diff, or --fence');
  }
  return opts;
}

function formatTextSummary(result) {
  if (result.capability === 'validate-template') {
    const lines = [
      `MCP Template (${result.target}): ${result.valid ? 'PASS' : 'FAIL'} (id=${result.template.id || 'invalid'}, enclaveBlocked=${result.enclaveBlocked})`,
      `Read-Only Tools: ${result.template.readOnlyToolsAllowlist.join(', ') || 'none'}`,
    ];
    for (const v of result.violations.slice(0, 8)) {
      lines.push(`- [${v.rule}] ${v.message}`);
    }
    return lines.join('\n');
  }
  if (result.capability === 'diff') {
    const lines = [
      `Figma Token Parity: ${result.inSync ? 'IN SYNC' : 'DRIFT DETECTED'}`,
      `Counts: matched=${result.counts.matched}, drifted=${result.counts.drifted}, missing=${result.counts.missing}, extra=${result.counts.extra}`,
    ];
    for (const d of result.drifted.slice(0, 6)) {
      lines.push(`- [drifted:${d.category}] ${d.name}: figma=${d.figmaValue} local=${d.localValue || 'forbidden'}`);
    }
    for (const m of result.missing.slice(0, 4)) {
      lines.push(`- [missing:${m.category}] ${m.name}: figma=${m.figmaValue}`);
    }
    return lines.join('\n');
  }
  return `Fenced payload: ${result.bytes} bytes (truncated=${result.truncated}, secretsRedacted=${result.secretsRedacted}, tagsNeutralized=${result.tagsNeutralized}, wireTagsNeutralized=${result.wireTagsNeutralized})`;
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    const msg = scrubString((err && err.message) || String(err), 200);
    if (argv.includes('--json')) {
      const { json } = fitResultWithinBudget(
        { schemaVersion: SCHEMA_VERSION, ok: false, pass: false, code: err.code || 'INVALID_ARGS', error: msg },
        MAX_STDOUT_BYTES - 1
      );
      process.stdout.write(json + '\n');
    } else {
      console.error(`[hipster-figma-parity] ${msg}`);
    }
    process.exit(2);
    return;
  }

  if (opts.help) {
    printUsage();
    process.exit(0);
    return;
  }

  let result;
  try {
    if (opts.mode === 'validate-template') {
      result = validateConnectorTemplate(opts.templatePath, { enclave: opts.enclave, env: process.env });
    } else if (opts.mode === 'diff') {
      result = runTokenParityDiff({
        figmaJsonPath: opts.figmaJsonPath,
        tokensPath: opts.tokensPath,
        brandSlug: opts.brandSlug,
        strictExtra: opts.strictExtra,
        env: process.env,
      });
    } else {
      assertNoAncestorSymlinks(opts.fencePath, 'fence payload file');
      const raw = readRegularFileBounded(opts.fencePath, MAX_INPUT_FILE_BYTES, 'fence payload file');
      const meta = fenceFigmaPayloadWithMeta(raw, { maxBytes: opts.maxBytes });
      if (!opts.json) {
        process.stdout.write(meta.fenced + '\n');
        process.exit(0);
        return;
      }
      result = {
        schemaVersion: SCHEMA_VERSION,
        capability: 'fence',
        ok: true,
        pass: true,
        ...meta,
      };
    }
  } catch (err) {
    const code = (err && err.code) ? err.code : 'ENGINE_ERROR';
    const isUsage = code === 'INVALID_ARGS';
    const msg = scrubString((err && err.message) || String(err), 220);
    if (opts.json) {
      const { json } = fitResultWithinBudget(
        { schemaVersion: SCHEMA_VERSION, ok: false, pass: false, code, error: msg },
        MAX_STDOUT_BYTES - 1
      );
      process.stdout.write(json + '\n');
    } else {
      console.error(`[hipster-figma-parity:${code}] ${msg}`);
    }
    process.exit(isUsage ? 2 : 1);
    return;
  }

  if (opts.json) {
    const { json } = fitResultWithinBudget(result, MAX_STDOUT_BYTES - 1);
    process.stdout.write(json + '\n');
  } else {
    console.log(formatTextSummary(result));
  }
  process.exit(result.pass ? 0 : 1);
}

if (require.main === module) {
  main();
}

module.exports = {
  SCHEMA_VERSION,
  MAX_STDOUT_BYTES,
  MAX_FENCED_PAYLOAD_BYTES,
  MAX_TEMPLATE_BYTES,
  MAX_INPUT_FILE_BYTES,
  READ_ONLY_FIGMA_TOOLS,
  UNTRUSTED_TAG_NAME,
  UNTRUSTED_SOURCE,
  validateConnectorTemplate,
  fenceFigmaPayload,
  fenceFigmaPayloadWithMeta,
  extractFigmaTokens,
  extractLocalTokens,
  extractCssTokens,
  extractBrandKitTokens,
  resolveCssVarExpression,
  normalizeColorToken,
  normalizeLengthToken,
  diffTokens,
  runTokenParityDiff,
  fitResultWithinBudget,
  parseCliArgs,
  main,
};

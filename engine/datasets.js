#!/usr/bin/env node
'use strict';
// Offline & Enclave-Safe `wcag-apca-aria` Dataset Client (`engine/datasets.js`).
// Zero outbound network I/O, fail-closed symlink & SHA-256 verification,
// graceful built-in fallback when unsynced or under --enclave, secret/path
// scrubbing via hooks/lib.js, and <= 8192 UTF-8 byte default JSON stdout.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { getCrewConfigDir } = require('../hooks/ensemble');
const { findSensitiveMatch, sanitizeText } = require('../hooks/lib');
const {
  isPlainObject,
  makeSymlinkError,
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  readRegularFileBounded,
  writeAtomicNoFollow,
} = require('../lib/fs-safe');
const {
  fitArrayFieldByBinarySearch,
  fitLinesByBinarySearch,
} = require('../lib/safe-scan');

const DATASET_ID = 'wcag-apca-aria';
const SYNC_HINT = 'crew datasets sync --dataset wcag-apca-aria';
const VALID_COLLECTIONS = Object.freeze(['wcag-apca', 'aria-apg', 'viewports', 'heuristics']);
const MAX_POINTER_BYTES = 256 * 1024;
const MAX_BUNDLE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_STDOUT_BYTES = 8192;
const MAX_JSON_DEPTH = 16;
const DEFAULT_LIMIT = 12;
const MAX_LIMIT = 50;
const READ_CHUNK_BYTES = 65536;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  Object.freeze(obj);
  for (const key of Object.keys(obj)) {
    deepFreeze(obj[key]);
  }
  return obj;
}

const BUILTIN_COLLECTIONS = deepFreeze({
  'wcag-apca': [
    {
      id: 'wcag-1.4.3-normal-text',
      collection: 'wcag-apca',
      title: 'WCAG 2.2 AA Normal Text Contrast',
      standard: 'WCAG 2.2 AA 1.4.3',
      minRatio: 4.5,
      summary: 'Normal text (< 18pt / 24px or < 14pt / 18.66px bold) requires >= 4.5:1 contrast ratio.',
      tags: ['contrast', 'wcag', 'aa', 'text', 'normal'],
    },
    {
      id: 'wcag-1.4.3-large-text',
      collection: 'wcag-apca',
      title: 'WCAG 2.2 AA Large Text Contrast',
      standard: 'WCAG 2.2 AA 1.4.3',
      minRatio: 3.0,
      summary: 'Large text (>= 24px regular or >= 18.66px bold) requires >= 3.0:1 contrast ratio.',
      tags: ['contrast', 'wcag', 'aa', 'text', 'large'],
    },
    {
      id: 'wcag-1.4.6-aaa-text',
      collection: 'wcag-apca',
      title: 'WCAG 2.2 AAA Enhanced Text Contrast',
      standard: 'WCAG 2.2 AAA 1.4.6',
      minRatio: 7.0,
      largeMinRatio: 4.5,
      summary: 'Enhanced AAA contrast requires >= 7.0:1 for normal text and >= 4.5:1 for large text.',
      tags: ['contrast', 'wcag', 'aaa', 'enhanced', 'text'],
    },
    {
      id: 'wcag-1.4.11-non-text',
      collection: 'wcag-apca',
      title: 'WCAG 2.2 AA Non-Text UI Contrast',
      standard: 'WCAG 2.2 AA 1.4.11',
      minRatio: 3.0,
      summary: 'UI controls, focus indicators, icons, and active borders require >= 3.0:1 against adjacent colors.',
      tags: ['contrast', 'wcag', 'aa', 'non-text', 'ui', 'icons', 'focus'],
    },
    {
      id: 'wcag-2.5.8-target-size',
      collection: 'wcag-apca',
      title: 'Touch & Pointer Target Size',
      standard: 'WCAG 2.2 AA 2.5.8 / HID',
      minPx: 24,
      hidMinPx: 44,
      summary: 'WCAG 2.2 AA minimum target is 24x24px; Hipster HID requires >= 44x44px interactive touch targets.',
      tags: ['target', 'touch', 'tap', 'size', 'fitts', 'wcag'],
    },
    {
      id: 'wcag-2.4.11-focus-not-obscured',
      collection: 'wcag-apca',
      title: 'Focus Visible & Not Obscured',
      standard: 'WCAG 2.2 AA 2.4.11 / 2.4.13',
      minRatio: 3.0,
      minOutlinePx: 2,
      summary: 'Keyboard :focus-visible outline must be >= 2px, >= 3.0:1 contrast, and never hidden by sticky bars.',
      tags: ['focus', 'focus-visible', 'keyboard', 'wcag', 'contrast'],
    },
    {
      id: 'apca-body-lc75',
      collection: 'wcag-apca',
      title: 'APCA Lc 75 Preferred Body Copy',
      standard: 'APCA W3 0.0.98G-4g',
      minLc: 75,
      summary: 'Preferred contrast Lc >= 75 for fluent body reading at 14px-18px weight 400.',
      tags: ['contrast', 'apca', 'lc', 'body', 'typography'],
    },
    {
      id: 'apca-content-lc60',
      collection: 'wcag-apca',
      title: 'APCA Lc 60 Content & UI Labels',
      standard: 'APCA W3 0.0.98G-4g',
      minLc: 60,
      summary: 'Minimum readable content contrast Lc >= 60 for >= 16px weight 400 or >= 14px weight 600.',
      tags: ['contrast', 'apca', 'lc', 'content', 'labels'],
    },
    {
      id: 'apca-large-lc45',
      collection: 'wcag-apca',
      title: 'APCA Lc 45 Large Headlines',
      standard: 'APCA W3 0.0.98G-4g',
      minLc: 45,
      summary: 'Minimum headline contrast Lc >= 45 for >= 24px weight 400 or >= 18px weight 700.',
      tags: ['contrast', 'apca', 'lc', 'headline', 'large'],
    },
    {
      id: 'apca-non-text-lc30',
      collection: 'wcag-apca',
      title: 'APCA Lc 30 Spot Text & Placeholders',
      standard: 'APCA W3 0.0.98G-4g',
      minLc: 30,
      summary: 'Minimum Lc >= 30 for spot text, placeholders, disabled states, and subtle dividers.',
      tags: ['contrast', 'apca', 'lc', 'spot', 'placeholder'],
    },
  ],
  'aria-apg': [
    {
      id: 'apg-dialog-modal',
      collection: 'aria-apg',
      title: 'Modal Dialog Pattern',
      standard: 'W3C ARIA APG',
      role: 'dialog',
      ariaModal: true,
      keys: ['Tab', 'Shift+Tab', 'Escape'],
      summary: 'Trap Tab/Shift+Tab inside dialog, dismiss on Escape, and restore focus to trigger element.',
      tags: ['dialog', 'modal', 'focus-trap', 'escape', 'keyboard'],
    },
    {
      id: 'apg-tabs',
      collection: 'aria-apg',
      title: 'Tabs Pattern',
      standard: 'W3C ARIA APG',
      role: 'tablist',
      keys: ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Tab'],
      summary: 'Use aria-selected and aria-controls; arrow keys move focus across tabs, Tab enters active panel.',
      tags: ['tabs', 'tablist', 'keyboard', 'navigation'],
    },
    {
      id: 'apg-accordion',
      collection: 'aria-apg',
      title: 'Accordion Pattern',
      standard: 'W3C ARIA APG',
      role: 'region',
      keys: ['Enter', 'Space', 'Tab', 'Shift+Tab'],
      summary: 'Header button toggles aria-expanded and ▸/▾ indicator; Tab moves sequentially through controls.',
      tags: ['accordion', 'disclosure', 'aria-expanded', 'keyboard'],
    },
    {
      id: 'apg-disclosure',
      collection: 'aria-apg',
      title: 'Disclosure & Truncation Expander',
      standard: 'W3C ARIA APG',
      role: 'button',
      keys: ['Enter', 'Space'],
      summary: 'Inline button with aria-expanded and ▸/▾ reveals full text without modal interruption or overflow.',
      tags: ['disclosure', 'expander', 'truncation', 'aria-expanded', 'keyboard'],
    },
    {
      id: 'apg-menu-button',
      collection: 'aria-apg',
      title: 'Menu Button Pattern',
      standard: 'W3C ARIA APG',
      role: 'menu',
      keys: ['Enter', 'Space', 'ArrowDown', 'ArrowUp', 'Home', 'End', 'Escape'],
      summary: 'Trigger carries aria-haspopup="menu" and aria-expanded; Escape closes menu and restores trigger focus.',
      tags: ['menu', 'dropdown', 'escape', 'keyboard'],
    },
    {
      id: 'apg-combobox',
      collection: 'aria-apg',
      title: 'Combobox Pattern',
      standard: 'W3C ARIA APG',
      role: 'combobox',
      keys: ['ArrowDown', 'ArrowUp', 'Enter', 'Escape'],
      summary: 'Maintains aria-expanded and aria-activedescendant; Escape clears or closes popup list cleanly.',
      tags: ['combobox', 'autocomplete', 'escape', 'keyboard'],
    },
    {
      id: 'apg-listbox',
      collection: 'aria-apg',
      title: 'Listbox Pattern',
      standard: 'W3C ARIA APG',
      role: 'listbox',
      keys: ['ArrowDown', 'ArrowUp', 'Home', 'End', 'Space'],
      summary: 'Tracks active option via aria-selected and supports Home/End and arrow navigation.',
      tags: ['listbox', 'select', 'keyboard'],
    },
    {
      id: 'apg-popover-tooltip',
      collection: 'aria-apg',
      title: 'Tooltip & Popover Pattern',
      standard: 'W3C ARIA APG',
      role: 'tooltip',
      keys: ['Escape', 'Tab'],
      summary: 'Bind with aria-describedby; dismissible via Escape without moving pointer or losing focus context.',
      tags: ['tooltip', 'popover', 'escape', 'hover', 'keyboard'],
    },
  ],
  viewports: [
    {
      id: 'desktop-standard',
      collection: 'viewports',
      title: 'Desktop Standard (1440x900)',
      deviceClass: 'desktop',
      width: 1440,
      height: 900,
      dpr: 1,
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      summary: 'Primary desktop verification viewport (1440x900 @1x) with zero inset safe-area offsets.',
      tags: ['desktop', 'viewport', '1440x900', 'live-glass'],
    },
    {
      id: 'desktop-laptop',
      collection: 'viewports',
      title: 'Desktop Laptop (1280x800)',
      deviceClass: 'desktop',
      width: 1280,
      height: 800,
      dpr: 2,
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      summary: 'Compact HiDPI laptop viewport (1280x800 @2x) checking above-the-fold fit and nav wrapping.',
      tags: ['desktop', 'laptop', 'viewport', '1280x800'],
    },
    {
      id: 'tablet-portrait',
      collection: 'viewports',
      title: 'Tablet Portrait (768x1024)',
      deviceClass: 'tablet',
      width: 768,
      height: 1024,
      dpr: 2,
      safeArea: { top: 24, right: 0, bottom: 20, left: 0 },
      summary: 'Tablet portrait breakpoint (768x1024 @2x) validating responsive grid collapse and inset clearance.',
      tags: ['tablet', 'viewport', '768x1024', 'safe-area'],
    },
    {
      id: 'mobile-standard',
      collection: 'viewports',
      title: 'Mobile Standard (390x844)',
      deviceClass: 'mobile',
      width: 390,
      height: 844,
      dpr: 3,
      safeArea: { top: 47, right: 0, bottom: 34, left: 0 },
      summary: 'Primary mobile verification viewport (390x844 @3x) with notch top 47px and home indicator bottom 34px.',
      tags: ['mobile', 'viewport', '390x844', 'safe-area', 'live-glass'],
    },
    {
      id: 'mobile-compact',
      collection: 'viewports',
      title: 'Mobile Compact (375x667)',
      deviceClass: 'mobile',
      width: 375,
      height: 667,
      dpr: 2,
      safeArea: { top: 20, right: 0, bottom: 0, left: 0 },
      summary: 'Small mobile viewport (375x667 @2x) checking horizontal overflow and tight vertical fold budget.',
      tags: ['mobile', 'viewport', '375x667', 'compact'],
    },
    {
      id: 'mobile-large',
      collection: 'viewports',
      title: 'Mobile Large (430x932)',
      deviceClass: 'mobile',
      width: 430,
      height: 932,
      dpr: 3,
      safeArea: { top: 59, right: 0, bottom: 34, left: 0 },
      summary: 'Large mobile viewport (430x932 @3x) with dynamic island top 59px and bottom 34px safe-area.',
      tags: ['mobile', 'viewport', '430x932', 'safe-area'],
    },
  ],
  heuristics: [
    {
      id: 'hid-5s-test',
      collection: 'heuristics',
      title: 'Five-Second Comprehension Test',
      category: 'clarity',
      summary: 'A new user must grasp purpose, current state, and primary next action in under 5 seconds.',
      tags: ['5s', 'clarity', 'comprehension', 'ux'],
    },
    {
      id: 'hid-hicks-miller',
      collection: 'heuristics',
      title: 'Hick & Miller Choice Budget',
      category: 'density',
      maxNavChoices: 7,
      maxBulletsPerSlide: 5,
      maxPrimaryCtasPerRegion: 1,
      summary: 'Cap top-level nav at 4-7 choices, slides at 3-5 bullets, and <= 1 primary CTA per focal region.',
      tags: ['hicks-law', 'millers-law', 'density', 'cta', 'navigation'],
    },
    {
      id: 'hid-fitts-targets',
      collection: 'heuristics',
      title: 'Fitts Touch Target Floor',
      category: 'ergonomics',
      minTapPx: 44,
      minGapPx: 8,
      summary: 'Interactive targets should be >= 44x44px with >= 8px spacing and clear text labels on icons.',
      tags: ['fitts-law', 'targets', 'touch', '44px'],
    },
    {
      id: 'hid-doherty-threshold',
      collection: 'heuristics',
      title: 'Doherty <= 400ms Feedback',
      category: 'latency',
      maxResponseMs: 400,
      summary: 'Respond to user input within <= 400ms or render an explicit non-blocking loading state immediately.',
      tags: ['doherty', 'latency', '400ms', 'loading'],
    },
    {
      id: 'hid-five-states',
      collection: 'heuristics',
      title: 'Five Finished Interaction States',
      category: 'completeness',
      states: ['empty', 'loading', 'partial', 'populated', 'error'],
      summary: 'Ship empty, loading, partial, populated, and error states with human cause + actionable recovery.',
      tags: ['states', 'empty', 'loading', 'partial', 'populated', 'error'],
    },
    {
      id: 'hid-truncation-escape',
      collection: 'heuristics',
      title: 'Zero Dead-End Truncations',
      category: 'disclosure',
      summary: 'Every truncated cell or ellipsis MUST offer a hover tooltip and 1-click inline ▸/▾ expander.',
      tags: ['truncation', 'ellipsis', 'expander', 'tooltip'],
    },
    {
      id: 'hid-reduced-motion',
      collection: 'heuristics',
      title: 'Reduced Motion & Safe Exit',
      category: 'accessibility',
      summary: 'Collapse animations under prefers-reduced-motion: reduce and support Escape/undo cancellation.',
      tags: ['reduced-motion', 'escape', 'undo', 'accessibility'],
    },
    {
      id: 'hid-anti-slop',
      collection: 'heuristics',
      title: 'Anti-Slop Aesthetic Gate',
      category: 'craft',
      summary: 'Ban #09090b + neon glow hero templates, sparkle pills, gratuitous blur stacks, 3-card grids, Calibri/Aptos.',
      tags: ['anti-slop', 'slop', 'typography', 'craft'],
    },
  ],
});

function makeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isEnclaveMode(env = process.env, options = {}) {
  if (options && typeof options.enclave === 'boolean') return options.enclave;
  const raw = String((env && env.CREW_ENCLAVE) || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

function scrubString(value, maxLen = 280) {
  if (value === null || value === undefined) return '';
  let text = sanitizeText(String(value), maxLen);
  if (!text) return '';
  if (findSensitiveMatch(text)) {
    const tokens = text.split(/\s+/).map((tok) => (findSensitiveMatch(tok) ? '[redacted]' : tok));
    text = tokens.join(' ').replace(/\s{2,}/g, ' ').trim().slice(0, maxLen);
    if (findSensitiveMatch(text)) {
      return '[redacted]';
    }
  }
  return text;
}

function scrubValue(value, depth = 0, seen = new WeakSet(), budget = { nodes: 4096 }) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubString(value, 280);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (depth >= 8 || budget.nodes <= 0) return '[truncated]';

  if (typeof value === 'object') {
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    budget.nodes -= 1;
  }

  if (Array.isArray(value)) {
    const out = [];
    for (let i = 0; i < value.length && i < 64 && budget.nodes > 0; i += 1) {
      out.push(scrubValue(value[i], depth + 1, seen, budget));
    }
    return out;
  }

  if (isPlainObject(value)) {
    const out = {};
    let keys = 0;
    for (const [key, val] of Object.entries(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (keys >= 128 || budget.nodes <= 0) break;
      const safeKey = scrubString(key, 64);
      if (!safeKey) continue;
      out[safeKey] = scrubValue(val, depth + 1, seen, budget);
      keys += 1;
    }
    return out;
  }

  return scrubString(String(value), 160);
}

function assertJsonDepth(value, maxDepth = MAX_JSON_DEPTH, depth = 0, seen = new WeakSet(), budget = { nodes: 100000 }) {
  if (depth > maxDepth) {
    throw makeError('DATASET_INVALID_BUNDLE', `JSON nesting exceeds max depth of ${maxDepth}`);
  }
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) {
    throw makeError('DATASET_INVALID_BUNDLE', 'Circular JSON structure detected');
  }
  budget.nodes -= 1;
  if (budget.nodes < 0) {
    throw makeError('DATASET_INVALID_BUNDLE', 'JSON node count exceeds maximum allowed complexity');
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
      throw makeError('DATASET_INVALID_BUNDLE', `Forbidden JSON key: ${key}`);
    }
    assertJsonDepth(value[key], maxDepth, depth + 1, seen, budget);
  }
}

function sha256Hex(bufferOrString) {
  return crypto.createHash('sha256').update(bufferOrString).digest('hex');
}

function timingSafeHexEqual(actualHex, expectedHex) {
  const a = String(actualHex || '').trim().toLowerCase();
  const b = String(expectedHex || '').trim().toLowerCase();
  if (!SHA256_HEX_RE.test(a) || !SHA256_HEX_RE.test(b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function assertSafeRelativePath(rawRel, label = 'bundle file path') {
  if (typeof rawRel !== 'string') {
    throw makeError('DATASET_PATH_TRAVERSAL', `Invalid ${label}: expected relative path string`);
  }
  const trimmed = rawRel.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.length > 512) {
    throw makeError('DATASET_PATH_TRAVERSAL', `Invalid ${label}: empty, oversized, or NUL-bearing path`);
  }
  if (/^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\') || trimmed.includes('://')) {
    throw makeError('DATASET_PATH_TRAVERSAL', `Refusing absolute or URL ${label}: ${scrubString(trimmed, 80)}`);
  }
  const normalized = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  const parts = normalized.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw makeError('DATASET_PATH_TRAVERSAL', `Refusing path traversal in ${label}: ${scrubString(trimmed, 80)}`);
  }
  return parts.join('/');
}

function resolveContainedChild(rootDir, safeRel, label = 'bundle file') {
  const resolvedRoot = path.resolve(rootDir);
  const absPath = path.resolve(resolvedRoot, safeRel);
  const relBack = path.relative(resolvedRoot, absPath);
  if (!relBack || relBack.startsWith('..') || path.isAbsolute(relBack)) {
    throw makeError('DATASET_PATH_TRAVERSAL', `Path escapes dataset root for ${label}`);
  }
  return absPath;
}

function resolveDatasetDir(env = process.env) {
  const configDir = getCrewConfigDir(env);
  const datasetsRoot = path.join(configDir, 'datasets');
  const datasetDir = path.join(datasetsRoot, DATASET_ID);

  assertNoAncestorSymlinks(configDir, 'CREW_CONFIG_DIR');
  assertNotSymlinkIfExists(configDir, 'CREW_CONFIG_DIR');
  assertNoAncestorSymlinks(datasetsRoot, 'datasets directory');
  const rootStat = assertNotSymlinkIfExists(datasetsRoot, 'datasets directory');
  if (rootStat && !rootStat.isDirectory()) {
    throw makeError('DATASET_INVALID_ROOT', 'Datasets root exists but is not a directory');
  }

  assertNoAncestorSymlinks(datasetDir, `${DATASET_ID} directory`);
  const dirStat = assertNotSymlinkIfExists(datasetDir, `${DATASET_ID} directory`);
  if (dirStat && !dirStat.isDirectory()) {
    throw makeError('DATASET_INVALID_DIR', `Dataset path for ${DATASET_ID} is not a directory`);
  }

  return {
    configDir,
    datasetsRoot,
    datasetDir,
    exists: Boolean(rootStat && dirStat),
  };
}

function readVerifiedBundleFile(datasetDir, relPath, expectedSha256, maxBytes = MAX_BUNDLE_FILE_BYTES, label = 'bundle file') {
  if (!SHA256_HEX_RE.test(String(expectedSha256 || '').trim())) {
    throw makeError('DATASET_INVALID_CHECKSUM', `Missing or malformed SHA-256 checksum for ${label}`);
  }
  const safeRel = assertSafeRelativePath(relPath, label);
  const absPath = resolveContainedChild(datasetDir, safeRel, label);

  assertNoAncestorSymlinks(absPath, label, datasetDir);
  const lst = assertNotSymlinkIfExists(absPath, label);
  if (!lst) {
    throw makeError('DATASET_FILE_MISSING', `Declared bundle file does not exist: ${safeRel}`);
  }
  if (!lst.isFile()) {
    throw makeError('DATASET_INVALID_FILE', `Refusing non-regular file for ${label}: ${safeRel}`);
  }
  if (lst.size > maxBytes) {
    throw makeError('DATASET_TOO_LARGE', `${label} exceeds max size of ${maxBytes} bytes (${lst.size} bytes)`);
  }

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(absPath, flags);
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      throw makeSymlinkError(`Refused symlink ${label}: ${safeRel}`);
    }
    throw err;
  }

  let buffer;
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) {
      throw makeError('DATASET_INVALID_FILE', `Refusing non-regular file for ${label}: ${safeRel}`);
    }
    if (fst.size > maxBytes) {
      throw makeError('DATASET_TOO_LARGE', `${label} exceeds max size of ${maxBytes} bytes (${fst.size} bytes)`);
    }

    const chunkSize = Math.min(Math.max(maxBytes + 1, 1), READ_CHUNK_BYTES);
    const scratch = Buffer.allocUnsafe(chunkSize);
    const chunks = [];
    let total = 0;

    while (true) {
      const toRead = Math.min(scratch.length, (maxBytes - total) + 1);
      const n = fs.readSync(fd, scratch, 0, toRead, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        throw makeError('DATASET_TOO_LARGE', `${label} exceeds max size of ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    buffer = Buffer.concat(chunks, total);
  } finally {
    fs.closeSync(fd);
  }

  const actualSha256 = sha256Hex(buffer);
  if (!timingSafeHexEqual(actualSha256, expectedSha256)) {
    throw makeError(
      'DATASET_SHA256_MISMATCH',
      `SHA-256 mismatch for ${label} (${safeRel}): expected ${String(expectedSha256).toLowerCase()}, got ${actualSha256}`
    );
  }

  return {
    relPath: safeRel,
    bytes: buffer.length,
    sha256: actualSha256,
    text: buffer.toString('utf8'),
  };
}

function normalizePointerEntries(pointer, version) {
  const entries = [];
  const rawFiles = pointer.files;

  if (Array.isArray(rawFiles)) {
    for (const item of rawFiles) {
      if (!isPlainObject(item)) {
        throw makeError('DATASET_INVALID_MANIFEST', 'current.json files array entries must be objects');
      }
      const rawPath = item.path || item.relPath || item.file;
      const collectionHint = item.collection || item.role || '';
      entries.push({
        relPath: assertSafeRelativePath(rawPath, 'pointer file entry'),
        sha256: String(item.sha256 || '').trim().toLowerCase(),
        collectionHint: String(collectionHint).trim().toLowerCase(),
      });
    }
  } else if (isPlainObject(rawFiles)) {
    for (const [k, v] of Object.entries(rawFiles)) {
      if (typeof v === 'string') {
        entries.push({
          relPath: assertSafeRelativePath(k, 'pointer file entry'),
          sha256: v.trim().toLowerCase(),
          collectionHint: '',
        });
      } else if (isPlainObject(v)) {
        const rawPath = v.path || v.relPath || v.file || k;
        const collectionHint = v.collection || v.role || k;
        entries.push({
          relPath: assertSafeRelativePath(rawPath, 'pointer file entry'),
          sha256: String(v.sha256 || '').trim().toLowerCase(),
          collectionHint: String(collectionHint).trim().toLowerCase(),
        });
      } else {
        throw makeError('DATASET_INVALID_MANIFEST', 'current.json files map values must be sha256 strings or objects');
      }
    }
  } else if (pointer.path || pointer.relPath || pointer.file) {
    const rawPath = pointer.path || pointer.relPath || pointer.file;
    entries.push({
      relPath: assertSafeRelativePath(rawPath, 'pointer file entry'),
      sha256: String(pointer.sha256 || '').trim().toLowerCase(),
      collectionHint: String(pointer.collection || pointer.role || '').trim().toLowerCase(),
    });
  }

  if (entries.length === 0) {
    throw makeError('DATASET_INVALID_MANIFEST', 'current.json must declare at least one SHA-256-verified file');
  }

  const safeVersion = version ? assertSafeRelativePath(version, 'dataset version') : '';
  return entries.map((entry) => ({
    ...entry,
    versionPrefixedRelPath: safeVersion && !entry.relPath.startsWith(`${safeVersion}/`)
      ? `${safeVersion}/${entry.relPath}`
      : null,
  }));
}

function inferCollectionName(relPath, hint) {
  if (VALID_COLLECTIONS.includes(hint)) return hint;
  const stem = path.posix.basename(String(relPath || '')).replace(/\.json$/i, '').toLowerCase();
  if (VALID_COLLECTIONS.includes(stem)) return stem;
  return '';
}

function appendBundleRecords(collections, parsed, entry) {
  const pushRecords = (colName, items) => {
    if (!VALID_COLLECTIONS.includes(colName) || !Array.isArray(items)) return;
    for (const item of items) {
      if (!isPlainObject(item)) continue;
      collections[colName].push({
        ...item,
        collection: colName,
      });
    }
  };

  if (isPlainObject(parsed)) {
    if (isPlainObject(parsed.collections)) {
      for (const colName of VALID_COLLECTIONS) {
        if (Array.isArray(parsed.collections[colName])) {
          pushRecords(colName, parsed.collections[colName]);
        }
      }
      return;
    }

    let matchedKey = false;
    for (const colName of VALID_COLLECTIONS) {
      if (Array.isArray(parsed[colName])) {
        pushRecords(colName, parsed[colName]);
        matchedKey = true;
      }
    }
    if (matchedKey) return;

    const list = Array.isArray(parsed.records)
      ? parsed.records
      : (Array.isArray(parsed.items) ? parsed.items : null);
    if (list) {
      const inferred = inferCollectionName(entry.relPath, entry.collectionHint);
      for (const item of list) {
        if (!isPlainObject(item)) continue;
        const targetCol = VALID_COLLECTIONS.includes(item.collection) ? item.collection : inferred;
        if (VALID_COLLECTIONS.includes(targetCol)) {
          collections[targetCol].push({
            ...item,
            collection: targetCol,
          });
        }
      }
      return;
    }

    throw makeError('DATASET_INVALID_BUNDLE', `Unsupported bundle JSON object structure in ${entry.relPath}`);
  }

  if (Array.isArray(parsed)) {
    const inferred = inferCollectionName(entry.relPath, entry.collectionHint);
    for (const item of parsed) {
      if (!isPlainObject(item)) continue;
      const targetCol = VALID_COLLECTIONS.includes(item.collection) ? item.collection : inferred;
      if (VALID_COLLECTIONS.includes(targetCol)) {
        collections[targetCol].push({
          ...item,
          collection: targetCol,
        });
      }
    }
    return;
  }

  throw makeError('DATASET_INVALID_BUNDLE', `Bundle file must decode to JSON object or array: ${entry.relPath}`);
}

function loadSyncedDataset(env = process.env) {
  const { datasetDir, exists } = resolveDatasetDir(env);
  if (!exists) {
    return { status: 'missing', dataset: DATASET_ID };
  }

  const pointerPath = path.join(datasetDir, 'current.json');
  const pointerStat = assertNotSymlinkIfExists(pointerPath, `${DATASET_ID} current.json`);
  if (!pointerStat) {
    return { status: 'missing', dataset: DATASET_ID };
  }

  const pointerRaw = readRegularFileBounded(pointerPath, MAX_POINTER_BYTES, `${DATASET_ID} current.json`, datasetDir);
  let pointer;
  try {
    pointer = JSON.parse(pointerRaw);
    assertJsonDepth(pointer, MAX_JSON_DEPTH);
  } catch (err) {
    if (err && err.code === 'DATASET_INVALID_BUNDLE') throw err;
    throw makeError('DATASET_INVALID_MANIFEST', `Invalid JSON in ${DATASET_ID}/current.json: ${scrubString(err.message, 120)}`);
  }
  if (!isPlainObject(pointer)) {
    throw makeError('DATASET_INVALID_MANIFEST', `${DATASET_ID}/current.json root must be a JSON object`);
  }

  if (pointer.dataset && String(pointer.dataset).trim() !== DATASET_ID) {
    throw makeError(
      'DATASET_INVALID_MANIFEST',
      `${DATASET_ID}/current.json declares mismatched dataset "${scrubString(pointer.dataset, 48)}"`
    );
  }

  const version = typeof pointer.version === 'string' && pointer.version.trim()
    ? scrubString(pointer.version.trim(), 64)
    : 'unversioned';
  const rawUpdatedAt = typeof pointer.updatedAt === 'string' && pointer.updatedAt.trim()
    ? pointer.updatedAt.trim()
    : (typeof pointer.syncedAt === 'string' && pointer.syncedAt.trim() ? pointer.syncedAt.trim() : null);
  const updatedAt = rawUpdatedAt ? scrubString(rawUpdatedAt, 64) : null;
  const manifestSha256 = sha256Hex(Buffer.from(pointerRaw, 'utf8'));

  const declaredEntries = normalizePointerEntries(pointer, version === 'unversioned' ? '' : version);
  const verifiedFiles = [];

  // Verify every declared file's path containment, symlink safety, and SHA-256 before parsing records.
  for (const entry of declaredEntries) {
    let targetRel = entry.relPath;
    if (entry.versionPrefixedRelPath) {
      const directCandidate = resolveContainedChild(datasetDir, entry.relPath, `${DATASET_ID}/${entry.relPath}`);
      const versionCandidate = resolveContainedChild(datasetDir, entry.versionPrefixedRelPath, `${DATASET_ID}/${entry.versionPrefixedRelPath}`);
      const directStat = assertNotSymlinkIfExists(directCandidate, `${DATASET_ID}/${entry.relPath}`);
      if (!directStat) {
        const verStat = assertNotSymlinkIfExists(versionCandidate, `${DATASET_ID}/${entry.versionPrefixedRelPath}`);
        if (verStat) targetRel = entry.versionPrefixedRelPath;
      }
    }

    const fileData = readVerifiedBundleFile(
      datasetDir,
      targetRel,
      entry.sha256,
      MAX_BUNDLE_FILE_BYTES,
      `${DATASET_ID}/${targetRel}`
    );
    verifiedFiles.push({
      ...fileData,
      collectionHint: entry.collectionHint,
    });
  }

  const collections = {
    'wcag-apca': [],
    'aria-apg': [],
    viewports: [],
    heuristics: [],
  };

  for (const verified of verifiedFiles) {
    let parsed;
    try {
      parsed = JSON.parse(verified.text);
      assertJsonDepth(parsed, MAX_JSON_DEPTH);
    } catch (err) {
      if (err && err.code === 'DATASET_INVALID_BUNDLE') throw err;
      throw makeError('DATASET_INVALID_BUNDLE', `Invalid JSON in ${verified.relPath}: ${scrubString(err.message, 120)}`);
    }
    appendBundleRecords(collections, parsed, verified);
  }

  return {
    status: 'verified',
    dataset: DATASET_ID,
    version,
    updatedAt,
    manifestSha256,
    files: verifiedFiles.map(({ relPath, bytes, sha256 }) => ({ relPath, bytes, sha256 })),
    collections,
  };
}

function getCollection(name, env = process.env) {
  if (!VALID_COLLECTIONS.includes(name)) {
    throw makeError('INVALID_COLLECTION', `Unknown collection "${scrubString(name, 40)}". Valid: ${VALID_COLLECTIONS.join(', ')}`);
  }
  const synced = loadSyncedDataset(env);
  if (synced.status === 'verified') {
    return synced.collections[name] || [];
  }
  return BUILTIN_COLLECTIONS[name] || [];
}

function buildSearchText(record) {
  const parts = [];
  const collect = (val, depth = 0) => {
    if (depth > 4 || val === null || val === undefined) return;
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      parts.push(String(val));
    } else if (Array.isArray(val)) {
      for (const item of val) collect(item, depth + 1);
    } else if (isPlainObject(val)) {
      for (const v of Object.values(val)) collect(v, depth + 1);
    }
  };
  collect(record);
  return parts.join(' ').toLowerCase();
}

function scoreRecord(record, terms) {
  if (terms.length === 0) return { matchedTerms: 0, score: 1 };
  const idLower = String(record.id || '').toLowerCase();
  const titleLower = String(record.title || '').toLowerCase();
  const tagsLower = Array.isArray(record.tags) ? record.tags.map((t) => String(t).toLowerCase()) : [];
  const haystack = buildSearchText(record);

  let matchedTerms = 0;
  let score = 0;
  for (const term of terms) {
    if (!haystack.includes(term)) continue;
    matchedTerms += 1;
    score += 1;
    if (idLower.includes(term)) score += 4;
    if (titleLower.includes(term)) score += 3;
    if (tagsLower.some((t) => t.includes(term))) score += 2;
  }
  return { matchedTerms, score };
}

function queryDataset(options = {}) {
  const {
    query = '',
    collection = null,
    limit = DEFAULT_LIMIT,
    enclave,
    env = process.env,
  } = options || {};

  const normalizedCollection = collection ? String(collection).trim().toLowerCase() : null;
  if (normalizedCollection && normalizedCollection !== 'all' && !VALID_COLLECTIONS.includes(normalizedCollection)) {
    throw makeError(
      'INVALID_COLLECTION',
      `Unknown collection "${scrubString(normalizedCollection, 40)}". Valid: ${VALID_COLLECTIONS.join(', ')}, all`
    );
  }

  const parsedLimit = Number(limit);
  if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_LIMIT) {
    throw makeError('INVALID_LIMIT', `Invalid --limit "${scrubString(limit, 20)}": expected integer 1..${MAX_LIMIT}`);
  }

  const enclaveActive = isEnclaveMode(env, { enclave });
  const synced = loadSyncedDataset(env);
  const usingSynced = synced.status === 'verified';
  const catalog = usingSynced ? synced.collections : BUILTIN_COLLECTIONS;

  const targetCollections = normalizedCollection && normalizedCollection !== 'all'
    ? [normalizedCollection]
    : [...VALID_COLLECTIONS];

  const pool = [];
  for (const colName of targetCollections) {
    const items = Array.isArray(catalog[colName]) ? catalog[colName] : [];
    for (const item of items) {
      pool.push({ ...item, collection: colName });
    }
  }

  const queryText = String(query || '').trim();
  const terms = queryText
    ? queryText.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 12)
    : [];

  let ranked;
  if (terms.length === 0) {
    ranked = pool.map((rec) => ({ rec, matchedTerms: 0, score: 1 }));
  } else {
    const scored = pool.map((rec) => ({ rec, ...scoreRecord(rec, terms) })).filter((item) => item.matchedTerms > 0);
    const andMatches = scored.filter((item) => item.matchedTerms === terms.length);
    ranked = andMatches.length > 0 ? andMatches : scored;
    ranked.sort((a, b) => {
      if (b.matchedTerms !== a.matchedTerms) return b.matchedTerms - a.matchedTerms;
      if (b.score !== a.score) return b.score - a.score;
      return String(a.rec.id || '').localeCompare(String(b.rec.id || ''));
    });
  }

  const totalMatches = ranked.length;
  const sliced = ranked.slice(0, parsedLimit).map((item) => scrubValue(item.rec));

  return {
    dataset: DATASET_ID,
    source: usingSynced ? 'synced-bundle' : 'builtin-fallback',
    verified: usingSynced,
    enclave: enclaveActive,
    offlineOnly: true,
    version: usingSynced ? synced.version : 'builtin-1.0.0',
    updatedAt: usingSynced ? synced.updatedAt : null,
    manifestSha256: usingSynced ? synced.manifestSha256 : null,
    hint: usingSynced ? null : SYNC_HINT,
    collection: normalizedCollection || 'all',
    query: scrubString(queryText, 120),
    totalMatches,
    returned: sliced.length,
    truncated: totalMatches > sliced.length,
    records: sliced,
  };
}

function fitJsonWithinBudget(payload, maxBytes = MAX_STDOUT_BYTES) {
  const pretty = JSON.stringify(payload, null, 2);
  if (Buffer.byteLength(pretty, 'utf8') <= maxBytes) {
    return { json: pretty, bytes: Buffer.byteLength(pretty, 'utf8'), payload };
  }

  const compact = JSON.stringify(payload);
  if (Buffer.byteLength(compact, 'utf8') <= maxBytes) {
    return { json: compact, bytes: Buffer.byteLength(compact, 'utf8'), payload };
  }

  const clone = { ...payload, records: Array.isArray(payload.records) ? [...payload.records] : [], truncated: true };
  const fitted = fitArrayFieldByBinarySearch(
    clone,
    (obj) => obj.records,
    (obj, arr) => {
      obj.records = arr;
      obj.returned = arr.length;
      obj.truncated = true;
    },
    maxBytes
  );
  if (fitted) return fitted;

  const minimal = {
    dataset: payload.dataset || DATASET_ID,
    source: payload.source || 'builtin-fallback',
    verified: Boolean(payload.verified),
    enclave: Boolean(payload.enclave),
    offlineOnly: true,
    hint: payload.hint || null,
    totalMatches: Number(payload.totalMatches) || 0,
    returned: 0,
    truncated: true,
    records: [],
  };
  const minimalJson = JSON.stringify(minimal);
  const minimalBytes = Buffer.byteLength(minimalJson, 'utf8');
  if (minimalBytes > maxBytes) {
    throw makeError('DATASET_BUDGET_EXCEEDED', `Unable to fit minimal payload within ${maxBytes} bytes`);
  }
  return { json: minimalJson, bytes: minimalBytes, payload: minimal };
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    query: '',
    collection: null,
    limit: DEFAULT_LIMIT,
    enclave: undefined,
    out: null,
    json: false,
    help: false,
  };

  const readVal = (flag, idx) => {
    if (idx + 1 >= argv.length) {
      throw makeError('INVALID_ARGS', `Missing value for ${flag}`);
    }
    return argv[idx + 1];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      opts.help = true;
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--enclave') {
      opts.enclave = true;
    } else if (a === '--query') {
      opts.query = readVal('--query', i);
      i += 1;
    } else if (a.startsWith('--query=')) {
      opts.query = a.slice('--query='.length);
    } else if (a === '--collection') {
      opts.collection = readVal('--collection', i);
      i += 1;
    } else if (a.startsWith('--collection=')) {
      opts.collection = a.slice('--collection='.length);
    } else if (a === '--limit') {
      opts.limit = Number(readVal('--limit', i));
      i += 1;
    } else if (a.startsWith('--limit=')) {
      opts.limit = Number(a.slice('--limit='.length));
    } else if (a === '--out') {
      opts.out = readVal('--out', i);
      i += 1;
    } else if (a.startsWith('--out=')) {
      opts.out = a.slice('--out='.length);
    } else {
      throw makeError('INVALID_ARGS', `Unknown option: ${a}`);
    }
  }

  return opts;
}

function printUsage() {
  console.log([
    'Hipster Offline `wcag-apca-aria` Dataset Client',
    '',
    'Usage: node engine/datasets.js [options]',
    '',
    'Options:',
    '  --query <term>         Filter records by keyword(s)',
    `  --collection <name>    One of: ${VALID_COLLECTIONS.join(', ')}, all`,
    `  --limit <n>            Maximum records returned (1..${MAX_LIMIT}, default ${DEFAULT_LIMIT})`,
    '  --enclave              Force enclave/offline posture (zero network I/O always)',
    '  --out <path>           Write full scrubbed JSON output atomically (O_NOFOLLOW)',
    '  --json                 Emit bounded JSON summary (<= 8192 UTF-8 bytes)',
    '  -h, --help             Show this help text',
  ].join('\n'));
}

function formatSafeOutputPath(outPath) {
  const resolved = path.resolve(String(outPath));
  const rel = path.relative(process.cwd(), resolved);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return scrubString(rel.replace(/\\/g, '/'), 120);
  }
  return scrubString(path.basename(resolved), 120);
}

function formatTextSummary(payload) {
  const lines = [
    `Dataset: ${payload.dataset} (${payload.source}, verified=${payload.verified}, enclave=${payload.enclave})`,
    `Collection: ${payload.collection} | Matches: ${payload.returned}/${payload.totalMatches}`,
  ];
  if (payload.hint) {
    lines.push(`Hint: ${payload.hint}`);
  }
  if (payload.outputFile) {
    lines.push(`Output file: ${payload.outputFile}`);
  }
  for (const rec of payload.records) {
    lines.push(`- [${rec.collection}] ${rec.id}: ${rec.summary || rec.title || ''}`);
  }
  return fitLinesByBinarySearch(lines, MAX_STDOUT_BYTES, 2);
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    console.error(`[hipster-datasets] ${scrubString(err.message, 200)}`);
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
    result = queryDataset({
      query: opts.query,
      collection: opts.collection,
      limit: opts.limit,
      enclave: opts.enclave,
      env: process.env,
    });
  } catch (err) {
    const code = err && err.code ? err.code : 'DATASET_ERROR';
    const isUsageErr = code === 'INVALID_COLLECTION' || code === 'INVALID_LIMIT' || code === 'INVALID_ARGS';
    console.error(`[hipster-datasets:${code}] ${scrubString(err.message, 220)}`);
    process.exit(isUsageErr ? 2 : 1);
    return;
  }

  const stdoutPayload = { ...result };
  if (opts.out) {
    try {
      const fullJson = JSON.stringify(result, null, 2) + '\n';
      writeAtomicNoFollow(opts.out, fullJson, 'dataset output', 0o600);
      stdoutPayload.outputFile = formatSafeOutputPath(opts.out);
    } catch (err) {
      const code = err && err.code ? err.code : 'OUTPUT_WRITE_ERROR';
      console.error(`[hipster-datasets:${code}] ${scrubString(err.message, 220)}`);
      process.exit(1);
      return;
    }
  }

  if (opts.json) {
    const { json } = fitJsonWithinBudget(stdoutPayload, MAX_STDOUT_BYTES - 1);
    process.stdout.write(json + '\n');
  } else {
    console.log(formatTextSummary(stdoutPayload));
  }
  process.exit(0);
}

if (require.main === module) {
  main();
}

module.exports = {
  DATASET_ID,
  SYNC_HINT,
  VALID_COLLECTIONS,
  MAX_POINTER_BYTES,
  MAX_BUNDLE_FILE_BYTES,
  MAX_STDOUT_BYTES,
  MAX_JSON_DEPTH,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  BUILTIN_COLLECTIONS,
  isEnclaveMode,
  scrubString,
  scrubValue,
  assertSafeRelativePath,
  resolveDatasetDir,
  readVerifiedBundleFile,
  loadSyncedDataset,
  getCollection,
  queryDataset,
  fitJsonWithinBudget,
  parseCliArgs,
  main,
};

'use strict';
// Zero-dependency O(N) HTML/XML/tag scanning and O(log N) binary-search JSON/text
// truncation primitives to prevent catastrophic/polynomial ReDoS and O(N^2) loops.

/**
 * Strip HTML/XML comments `<!-- ... -->` in O(N) time without regex backtracking.
 * Unclosed `<!--` is preserved verbatim (matching non-matching regex behavior).
 * @param {string} src
 * @param {boolean} [preserveNewlines=false]
 * @returns {string}
 */
function stripHtmlComments(src, preserveNewlines = false) {
  const s = String(src || '');
  const first = s.indexOf('<!--');
  if (first === -1) return s;

  const chunks = [];
  let pos = 0;
  let idx = first;
  while (idx !== -1) {
    const end = s.indexOf('-->', idx + 4);
    if (end === -1) break;
    if (idx > pos) chunks.push(s.slice(pos, idx));
    if (preserveNewlines) {
      let nl = '';
      for (let k = idx; k < end + 3; k += 1) {
        if (s.charCodeAt(k) === 10) nl += '\n';
      }
      chunks.push(nl);
    } else {
      chunks.push(' ');
    }
    pos = end + 3;
    idx = s.indexOf('<!--', pos);
  }
  if (pos < s.length) chunks.push(s.slice(pos));
  return chunks.join('');
}

function isTagBoundaryChar(ch) {
  return ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function isTagNameChar(code) {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 58 || // :
    code === 95 || // _
    code === 45    // -
  );
}

/**
 * Find the closing `>` of an HTML/XML start tag starting after the tag name.
 * Handles quoted attributes via native `indexOf` and caches unclosed quote characters
 * so malformed inputs never trigger O(N^2) re-scanning.
 */
function findOpenTagEnd(s, startPos, unclosedQuotes) {
  const n = s.length;
  let i = startPos;
  while (i < n) {
    const ch = s[i];
    if (ch === '>') return i;
    if ((ch === '"' || ch === "'") && !unclosedQuotes.has(ch)) {
      const closeQ = s.indexOf(ch, i + 1);
      if (closeQ === -1) {
        unclosedQuotes.add(ch);
        i += 1;
      } else {
        i = closeQ + 1;
      }
      continue;
    }
    i += 1;
  }
  return -1;
}

/**
 * Find matching `</tagName\s*>` in O(N) using `indexOf('</', ...)`.
 */
function findCloseTag(s, fromPos, tagLower) {
  const n = s.length;
  const tagLen = tagLower.length;
  let idx = s.indexOf('</', fromPos);
  while (idx !== -1) {
    const nameStart = idx + 2;
    const nameEnd = nameStart + tagLen;
    if (nameEnd <= n && s.slice(nameStart, nameEnd).toLowerCase() === tagLower) {
      let j = nameEnd;
      while (j < n && (s[j] === ' ' || s[j] === '\t' || s[j] === '\r' || s[j] === '\n')) {
        j += 1;
      }
      if (j < n && s[j] === '>') {
        return { closeStartIndex: idx, endIndex: j + 1 };
      }
    }
    idx = s.indexOf('</', idx + 2);
  }
  return null;
}

/**
 * Extract `<tag ...>body</tag>` blocks in strictly O(N) time without regex backtracking.
 * @param {string} src
 * @param {string|string[]} tagNames
 * @param {{ includeSelfClosing?: boolean }} [options]
 * @returns {Array<{ tag: string, tagLower: string, startIndex: number, openTagEnd: number, closeStartIndex: number, endIndex: number, attrs: string, body: string }>}
 */
function extractTagBlocks(src, tagNames, options = {}) {
  const s = String(src || '');
  const list = Array.isArray(tagNames) ? tagNames : [tagNames];
  const tagSet = new Set(list.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean));
  if (!s || tagSet.size === 0) return [];

  const includeSelfClosing = Boolean(options && options.includeSelfClosing);
  const blocks = [];
  const exhaustedClose = new Set();
  const unclosedQuotes = new Set();
  const n = s.length;

  let pos = s.indexOf('<');
  while (pos !== -1 && pos + 2 < n) {
    const c1 = s.charCodeAt(pos + 1);
    const isAlpha = (c1 >= 65 && c1 <= 90) || (c1 >= 97 && c1 <= 122);
    if (!isAlpha) {
      pos = s.indexOf('<', pos + 1);
      continue;
    }

    let nameEnd = pos + 2;
    while (nameEnd < n && isTagNameChar(s.charCodeAt(nameEnd))) {
      nameEnd += 1;
    }
    if (nameEnd >= n || !isTagBoundaryChar(s[nameEnd])) {
      pos = s.indexOf('<', pos + 1);
      continue;
    }

    const rawTag = s.slice(pos + 1, nameEnd);
    const tagLower = rawTag.toLowerCase();
    if (!tagSet.has(tagLower) || exhaustedClose.has(tagLower)) {
      pos = s.indexOf('<', nameEnd);
      continue;
    }

    const gt = findOpenTagEnd(s, nameEnd, unclosedQuotes);
    if (gt === -1) {
      break;
    }

    const selfClosing = gt > nameEnd && s[gt - 1] === '/';
    if (selfClosing) {
      if (includeSelfClosing) {
        blocks.push({
          tag: rawTag,
          tagLower,
          startIndex: pos,
          openTagEnd: gt + 1,
          closeStartIndex: gt + 1,
          endIndex: gt + 1,
          attrs: s.slice(nameEnd, gt - 1),
          body: '',
        });
      }
      pos = s.indexOf('<', gt + 1);
      continue;
    }

    const closeMatch = findCloseTag(s, gt + 1, tagLower);
    if (!closeMatch) {
      exhaustedClose.add(tagLower);
      if (exhaustedClose.size >= tagSet.size) break;
      pos = s.indexOf('<', gt + 1);
      continue;
    }

    blocks.push({
      tag: rawTag,
      tagLower,
      startIndex: pos,
      openTagEnd: gt + 1,
      closeStartIndex: closeMatch.closeStartIndex,
      endIndex: closeMatch.endIndex,
      attrs: s.slice(nameEnd, gt),
      body: s.slice(gt + 1, closeMatch.closeStartIndex),
    });

    pos = s.indexOf('<', closeMatch.endIndex);
  }

  return blocks;
}

/**
 * Strip `<tag ...>body</tag>` blocks in O(N) time.
 * @param {string} src
 * @param {string|string[]} tagNames
 * @param {{ keepTags?: boolean, replacement?: string }} [options]
 * @returns {string}
 */
function stripTagBlocks(src, tagNames, options = {}) {
  const s = String(src || '');
  const blocks = extractTagBlocks(s, tagNames);
  if (blocks.length === 0) return s;

  const keepTags = Boolean(options && options.keepTags);
  const replacement = options && options.replacement !== undefined ? String(options.replacement) : ' ';
  const chunks = [];
  let pos = 0;

  for (const b of blocks) {
    if (b.startIndex > pos) chunks.push(s.slice(pos, b.startIndex));
    if (keepTags) {
      chunks.push(s.slice(b.startIndex, b.openTagEnd));
      chunks.push(s.slice(b.closeStartIndex, b.endIndex));
    } else if (replacement) {
      chunks.push(replacement);
    }
    pos = b.endIndex;
  }
  if (pos < s.length) chunks.push(s.slice(pos));
  return chunks.join('');
}

/**
 * Count non-self-closing open tags vs closing tags for `tagNames` in a single O(N) pass.
 * @param {string} src
 * @param {string[]} tagNames
 * @returns {Record<string, { opens: number, closes: number }>}
 */
function countBalancedTags(src, tagNames) {
  const s = String(src || '');
  const counts = Object.create(null);
  const tagSet = new Set();
  for (const t of tagNames || []) {
    const low = String(t || '').trim().toLowerCase();
    if (!low) continue;
    tagSet.add(low);
    counts[low] = { opens: 0, closes: 0 };
  }
  if (!s || tagSet.size === 0) return counts;

  const unclosedQuotes = new Set();
  const n = s.length;
  let pos = s.indexOf('<');
  while (pos !== -1 && pos + 2 < n) {
    const isClose = s[pos + 1] === '/';
    const nameStart = isClose ? pos + 2 : pos + 1;
    if (nameStart >= n) break;
    const c1 = s.charCodeAt(nameStart);
    const isAlpha = (c1 >= 65 && c1 <= 90) || (c1 >= 97 && c1 <= 122);
    if (!isAlpha) {
      pos = s.indexOf('<', pos + 1);
      continue;
    }

    let nameEnd = nameStart + 1;
    while (nameEnd < n && isTagNameChar(s.charCodeAt(nameEnd))) {
      nameEnd += 1;
    }
    if (nameEnd >= n || !isTagBoundaryChar(s[nameEnd])) {
      pos = s.indexOf('<', pos + 1);
      continue;
    }

    const tagLower = s.slice(nameStart, nameEnd).toLowerCase();
    if (!tagSet.has(tagLower)) {
      pos = s.indexOf('<', nameEnd);
      continue;
    }

    if (isClose) {
      let j = nameEnd;
      while (j < n && (s[j] === ' ' || s[j] === '\t' || s[j] === '\r' || s[j] === '\n')) {
        j += 1;
      }
      if (j < n && s[j] === '>') {
        counts[tagLower].closes += 1;
        pos = s.indexOf('<', j + 1);
        continue;
      }
      pos = s.indexOf('<', nameEnd);
      continue;
    }

    const gt = findOpenTagEnd(s, nameEnd, unclosedQuotes);
    if (gt === -1) break;
    let prev = gt - 1;
    while (prev >= nameEnd && (s[prev] === ' ' || s[prev] === '\t' || s[prev] === '\r' || s[prev] === '\n')) {
      prev -= 1;
    }
    if (s[prev] !== '/') {
      counts[tagLower].opens += 1;
    }
    pos = s.indexOf('<', gt + 1);
  }

  return counts;
}

/**
 * Binary-search the longest prefix of an array field in `clone` whose `JSON.stringify(clone)`
 * fits within `maxBytes` UTF-8 bytes. Replaces O(N^2) `.pop()` loops with O(log N) checks.
 * Returns `{ json, bytes, payload }` if a non-empty or empty array fits, or `null` if even `[]`
 * exceeds `maxBytes` (leaving the array cleared on `clone`).
 */
function fitArrayFieldByBinarySearch(clone, getArr, setArr, maxBytes, onMutate) {
  const original = getArr(clone);
  if (!Array.isArray(original) || original.length === 0) return null;

  setArr(clone, []);
  if (onMutate) onMutate(clone, 0);
  const emptyJson = JSON.stringify(clone);
  const emptyBytes = Buffer.byteLength(emptyJson, 'utf8');
  if (emptyBytes > maxBytes) {
    return null;
  }

  let lo = 1;
  let hi = original.length;
  let bestLen = 0;
  let bestJson = emptyJson;
  let bestBytes = emptyBytes;

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    setArr(clone, original.slice(0, mid));
    if (onMutate) onMutate(clone, mid);
    const candidate = JSON.stringify(clone);
    const bytes = Buffer.byteLength(candidate, 'utf8');
    if (bytes <= maxBytes) {
      bestLen = mid;
      bestJson = candidate;
      bestBytes = bytes;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  setArr(clone, original.slice(0, bestLen));
  if (onMutate) onMutate(clone, bestLen);
  return { json: bestJson, bytes: bestBytes, payload: clone };
}

/**
 * Binary-search the longest prefix of `lines` (at least `minLines`) whose joined string plus
 * trailing newline fits within `maxBytes` UTF-8 bytes.
 */
function fitLinesByBinarySearch(lines, maxBytes, minLines = 2) {
  const arr = Array.isArray(lines) ? lines : [];
  if (arr.length <= minLines) return arr.join('\n');

  const full = arr.join('\n');
  if (Buffer.byteLength(full, 'utf8') + 1 <= maxBytes) return full;

  let lo = Math.min(minLines, arr.length);
  let hi = arr.length - 1;
  let best = arr.slice(0, lo).join('\n');

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const candidate = arr.slice(0, mid).join('\n');
    if (Buffer.byteLength(candidate, 'utf8') + 1 <= maxBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

module.exports = {
  stripHtmlComments,
  extractTagBlocks,
  stripTagBlocks,
  countBalancedTags,
  fitArrayFieldByBinarySearch,
  fitLinesByBinarySearch,
};

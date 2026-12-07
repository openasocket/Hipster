'use strict';
// Hardened, zero-dependency filesystem primitives for Hipster installers & hooks.
// Enforces fail-closed symlink rejection (root, ancestor, and nested trees),
// bounded regular-file reads (O_NOFOLLOW + fstat + byte cap), atomic no-follow writes
// (O_CREAT|O_EXCL|O_NOFOLLOW + fsync + tmp cleanup), and safe Windows PATHEXT filtering.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// macOS creates system symlinks /var -> private/var, /tmp -> private/tmp, /etc -> private/etc.
// Skip ONLY when encountered as an intermediate ancestor on darwin, NEVER when the leaf target.
const DARWIN_SYSTEM_SYMLINKS = new Set(['/var', '/tmp', '/etc']);

const SAFE_WIN_PATHEXT = new Set(['.exe', '.cmd', '.bat']);

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function makeSymlinkError(message) {
  const err = new Error(message);
  err.code = 'ESYMLINK';
  err.isSecurityError = true;
  return err;
}

function assertNonEmptyPath(targetPath, label = 'path') {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error(`Invalid ${label}: expected non-empty path`);
  }
}

function assertNotSymlinkIfExists(targetPath, label = 'path') {
  assertNonEmptyPath(targetPath, label);
  let st;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw makeSymlinkError(`Refused symlink ${label}: ${targetPath}`);
  }
  return st;
}

function assertNoAncestorSymlinks(targetPath, label = 'path', stopDir = null) {
  assertNonEmptyPath(targetPath, label);
  const resolved = path.resolve(targetPath);
  const parsed = path.parse(resolved);

  let cur = parsed.root;
  let parts = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let checkStart = false;

  if (stopDir !== null && stopDir !== undefined && String(stopDir).trim() !== '') {
    const resolvedStop = path.resolve(String(stopDir));
    const rel = path.relative(resolvedStop, resolved);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      cur = resolvedStop;
      parts = rel ? rel.split(path.sep).filter(Boolean) : [];
      checkStart = true;
    }
  }

  if (checkStart) {
    const isIntermediate = parts.length > 0;
    if (!(isIntermediate && process.platform === 'darwin' && DARWIN_SYSTEM_SYMLINKS.has(cur))) {
      assertNotSymlinkIfExists(cur, isIntermediate ? `${label} ancestor` : label);
    }
  } else if (parts.length === 0) {
    assertNotSymlinkIfExists(cur, label);
    return;
  }

  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i]);
    const isIntermediate = i < parts.length - 1;
    if (isIntermediate && process.platform === 'darwin' && DARWIN_SYSTEM_SYMLINKS.has(cur)) {
      continue;
    }
    assertNotSymlinkIfExists(cur, isIntermediate ? `${label} ancestor` : label);
  }
}

function assertNoSymlinksInTree(rootPath, label = 'directory tree', options = {}) {
  assertNonEmptyPath(rootPath, label);
  const maxDepth = Number.isFinite(Number(options && options.maxDepth)) ? Number(options.maxDepth) : 64;
  const maxEntries = Number.isFinite(Number(options && options.maxEntries)) ? Number(options.maxEntries) : 50000;
  let rootStat;
  try {
    rootStat = fs.lstatSync(rootPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  if (rootStat.isSymbolicLink()) {
    throw makeSymlinkError(`Refused nested symlink in ${label}: ${rootPath}`);
  }
  if (!rootStat.isDirectory()) {
    return rootStat;
  }

  const seenDirs = new Set();
  if (rootStat.ino) seenDirs.add(`${rootStat.dev}:${rootStat.ino}`);
  const stack = [{ dir: rootPath, depth: 0 }];
  let scanned = 0;

  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    if (depth > maxDepth) {
      throw new Error(`Directory traversal depth exceeded (${maxDepth}) in ${label}: ${dir}`);
    }
    const entries = fs.readdirSync(dir);
    for (const name of entries) {
      scanned += 1;
      if (scanned > maxEntries) {
        throw new Error(`Directory traversal entry limit exceeded (${maxEntries}) in ${label}: ${rootPath}`);
      }
      const entryPath = path.join(dir, name);
      const st = fs.lstatSync(entryPath);
      if (st.isSymbolicLink()) {
        throw makeSymlinkError(`Refused nested symlink in ${label}: ${entryPath}`);
      }
      if (st.isDirectory()) {
        if (st.ino) {
          const dirKey = `${st.dev}:${st.ino}`;
          if (seenDirs.has(dirKey)) continue;
          seenDirs.add(dirKey);
        }
        stack.push({ dir: entryPath, depth: depth + 1 });
      }
    }
  }
  return rootStat;
}

function readRegularFileBufferBounded(filePath, maxBytes, label = 'file', stopDir = null) {
  assertNonEmptyPath(filePath, label);
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new TypeError(`Invalid maxBytes for ${label}: expected positive finite number`);
  }
  const resolved = path.resolve(filePath);
  assertNoAncestorSymlinks(resolved, label, stopDir);

  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink()) {
    throw makeSymlinkError(`Refused symlink ${label}: ${resolved}`);
  }
  if (!st.isFile()) {
    throw new Error(`Expected regular file for ${label}: ${resolved}`);
  }
  if (st.size > maxBytes) {
    throw new Error(`Refused oversized ${label} (${st.size} bytes > ${maxBytes} max): ${resolved}`);
  }

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(resolved, flags);
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      throw makeSymlinkError(`Refused symlink ${label}: ${resolved}`);
    }
    throw err;
  }

  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error(`Expected regular file for ${label}: ${resolved}`);
    }
    if (fst.size > maxBytes) {
      throw new Error(`Refused oversized ${label} (${fst.size} bytes > ${maxBytes} max): ${resolved}`);
    }

    const chunkSize = Math.min(65536, Math.floor(maxBytes) + 1);
    const buf = Buffer.allocUnsafe(chunkSize);
    const chunks = [];
    let totalBytes = 0;

    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        throw new Error(`Refused oversized ${label} (> ${maxBytes} max bytes): ${resolved}`);
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, totalBytes);
  } finally {
    fs.closeSync(fd);
  }
}

function readRegularFileBounded(filePath, maxBytes, label = 'file', stopDir = null) {
  return readRegularFileBufferBounded(filePath, maxBytes, label, stopDir).toString('utf8');
}

function writeAtomicNoFollow(filePath, content, label = 'file', mode = 0o600, stopDir = null) {
  assertNonEmptyPath(filePath, label);
  const resolved = path.resolve(filePath);
  assertNoAncestorSymlinks(resolved, label, stopDir);

  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  assertNoAncestorSymlinks(dir, `${label} directory`, stopDir);

  const tmpPath = `${resolved}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8');
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);

  let fd = null;
  try {
    fd = fs.openSync(tmpPath, flags, mode);
    let written = 0;
    while (written < buf.length) {
      const n = fs.writeSync(fd, buf, written, buf.length - written);
      if (n <= 0) {
        throw new Error(`Short write for ${label}: ${tmpPath}`);
      }
      written += n;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    if (process.platform !== 'win32') {
      fs.chmodSync(tmpPath, mode);
    }
    assertNotSymlinkIfExists(resolved, label);
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try {
      const st = fs.lstatSync(tmpPath);
      if (!st.isSymbolicLink() && st.isFile()) {
        fs.unlinkSync(tmpPath);
      }
    } catch {}
    if (err && err.code === 'ELOOP') {
      throw makeSymlinkError(`Refused symlink ${label}: ${resolved}`);
    }
    throw err;
  }
}

function appendNoFollow(filePath, content, label = 'file', mode = 0o600, stopDir = null) {
  assertNonEmptyPath(filePath, label);
  const resolved = path.resolve(filePath);
  assertNoAncestorSymlinks(resolved, label, stopDir);

  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  assertNoAncestorSymlinks(dir, `${label} directory`, stopDir);
  assertNotSymlinkIfExists(resolved, label);

  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8');
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0);

  let fd = null;
  try {
    try {
      fd = fs.openSync(resolved, flags, mode);
    } catch (err) {
      if (err && err.code === 'ELOOP') {
        throw makeSymlinkError(`Refused symlink ${label}: ${resolved}`);
      }
      throw err;
    }

    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error(`Expected regular file for ${label}: ${resolved}`);
    }

    let written = 0;
    while (written < buf.length) {
      const n = fs.writeSync(fd, buf, written, buf.length - written);
      if (n <= 0) {
        throw new Error(`Short write for ${label}: ${resolved}`);
      }
      written += n;
    }
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function safeCopyTree(srcPath, destPath, label = 'directory', stopDir = null) {
  assertNonEmptyPath(srcPath, label);
  assertNonEmptyPath(destPath, label);
  assertNoAncestorSymlinks(destPath, label, stopDir);
  assertNoSymlinksInTree(destPath, label);
  assertNoSymlinksInTree(srcPath, label);
  fs.cpSync(srcPath, destPath, { recursive: true, force: true, dereference: false });
}

function safeCopyFile(srcPath, destPath, maxBytes, label = 'file', mode = 0o644, stopDir = null) {
  const buf = readRegularFileBufferBounded(srcPath, maxBytes, label, null);
  writeAtomicNoFollow(destPath, buf, label, mode, stopDir);
}

function resolveWinPathExts(env = process.env) {
  const raw = env && typeof env.PATHEXT === 'string' ? env.PATHEXT : '';
  const filtered = raw
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => SAFE_WIN_PATHEXT.has(ext));
  return filtered.length > 0 ? [...new Set(filtered)] : ['.exe', '.cmd', '.bat'];
}

module.exports = {
  DARWIN_SYSTEM_SYMLINKS,
  SAFE_WIN_PATHEXT,
  isPlainObject,
  makeSymlinkError,
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  readRegularFileBounded,
  writeAtomicNoFollow,
  appendNoFollow,
  safeCopyTree,
  safeCopyFile,
  resolveWinPathExts,
};

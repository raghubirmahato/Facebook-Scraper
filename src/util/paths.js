/**
 * Path helpers shared by every module.
 *
 * The project directory contains a space (`E:\Facebook Account Scraper`), so nothing here builds
 * paths by string concatenation: everything goes through `node:path`, which is space safe.
 *
 * Contract (see .hackdev/MEMORY.md): `projectRoot()` is derived from this file's own URL, never from
 * `process.cwd()`, so the CLI behaves identically when invoked from anywhere.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Absolute path of the project root (`<root>/src/util/paths.js` -> `<root>`). */
export const PROJECT_ROOT = path.resolve(HERE, '..', '..');

/** @returns {string} absolute project root */
export function projectRoot() {
  return PROJECT_ROOT;
}

/**
 * Resolve a path against the project root. Absolute inputs are kept absolute.
 * @param {...string} segments
 * @returns {string}
 */
export function fromRoot(...segments) {
  if (segments.length === 0) return PROJECT_ROOT;
  const [first, ...rest] = segments;
  if (typeof first !== 'string' || first === '') {
    throw new TypeError('fromRoot: expected a non-empty path string');
  }
  if (path.isAbsolute(first)) return path.resolve(first, ...rest);
  return path.resolve(PROJECT_ROOT, first, ...rest);
}

/** Resolve a path against the current working directory. */
export function fromCwd(...segments) {
  const [first, ...rest] = segments;
  if (typeof first !== 'string' || first === '') {
    throw new TypeError('fromCwd: expected a non-empty path string');
  }
  if (path.isAbsolute(first)) return path.resolve(first, ...rest);
  return path.resolve(process.cwd(), first, ...rest);
}

/** True when the path exists (file, directory or symlink). */
export function pathExists(target) {
  if (typeof target !== 'string' || target === '') return false;
  try {
    fs.accessSync(target);
    return true;
  } catch {
    return false;
  }
}

/** True when the path exists and is a regular file. */
export function isFile(target) {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

/** True when the path exists and is a directory. */
export function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Create a directory (recursively) and return its absolute path.
 * @param {string} dir
 * @returns {string}
 */
export function ensureDir(dir) {
  if (typeof dir !== 'string' || dir === '') {
    throw new TypeError('ensureDir: expected a non-empty directory path');
  }
  const absolute = path.resolve(dir);
  fs.mkdirSync(absolute, { recursive: true });
  return absolute;
}

/** True when a POSIX or Windows path contains a `..` segment. */
export function containsTraversalSegment(target) {
  return String(target)
    .split(/[\\/]+/)
    .some((segment) => segment === '..');
}

/**
 * Resolve a path that must stay inside `root`. Throws when it escapes.
 * @param {string} target
 * @param {string} [root]
 * @returns {string}
 */
export function resolveInsideRoot(target, root = PROJECT_ROOT) {
  const absolute = path.isAbsolute(target) ? path.resolve(target) : path.resolve(root, target);
  const relative = path.relative(root, absolute);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`path escapes ${root}: ${target}`);
  }
  return absolute;
}

/** Local-time `YYYY-MM-DD` used by log rotation and run manifests. */
export function formatDay(date = new Date()) {
  const y = String(date.getFullYear());
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Filesystem-safe local timestamp `YYYY-MM-DD_HHMMSS`. */
export function formatStamp(date = new Date()) {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${formatDay(date)}_${hh}${mm}${ss}`;
}

/** Random suffix for temp files. */
export function randomSuffix(bytes = 6) {
  return crypto.randomBytes(bytes).toString('hex');
}

/**
 * Write a file atomically: write a sibling temp file, fsync it, then rename over the target.
 * A crash therefore leaves either the old or the new content, never a half-written file.
 *
 * @param {string} filePath
 * @param {string} data
 * @returns {string} the absolute path written
 */
export function writeFileAtomic(filePath, data) {
  if (typeof filePath !== 'string' || filePath === '') {
    throw new TypeError('writeFileAtomic: expected a non-empty file path');
  }
  const absolute = path.resolve(filePath);
  const dir = path.dirname(absolute);
  ensureDir(dir);
  const tmp = path.join(dir, `.${path.basename(absolute)}.${process.pid}.${randomSuffix()}.tmp`);
  const body = typeof data === 'string' ? data : String(data);
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, body);
    try {
      fs.fsyncSync(fd);
    } catch {
      /* fsync is best effort (network or exotic filesystems can refuse it) */
    }
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, absolute);
  } catch (err) {
    // Windows can refuse to rename over an existing file or one held open by AV scanners.
    if (err.code === 'EEXIST' || err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY') {
      try {
        fs.unlinkSync(absolute);
      } catch {
        /* target may legitimately not exist */
      }
      fs.renameSync(tmp, absolute);
    } else {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* ignore */
      }
      throw err;
    }
  }
  return absolute;
}

/**
 * Serialize a value and write it atomically.
 * @param {string} filePath
 * @param {unknown} value
 * @param {{ indent?: number, eol?: string }} [options]
 */
export function writeJsonAtomic(filePath, value, { indent = 2, eol = '\n' } = {}) {
  const body = `${JSON.stringify(value, null, indent)}${eol}`;
  return writeFileAtomic(filePath, body);
}

/**
 * Write to a file atomically. Strings are written verbatim; any other value is JSON-serialized.
 * This is the convenience writer used by commands for manifests, checkpoints and CSV text.
 * @param {string} filePath relative paths resolve against the project root
 * @param {string|object|Array|number|boolean|null} data
 * @returns {string} the absolute path written
 */
export function writeJsonFile(filePath, data) {
  const absolute = path.isAbsolute(filePath) ? path.resolve(filePath) : fromRoot(filePath);
  const body = typeof data === 'string'
    ? data
    : `${JSON.stringify(data, null, 2)}\n`;
  return writeFileAtomic(absolute, body);
}

/**
 * Append one JSON object per line to a file, creating it if needed.
 * Each line is terminated with `\n`. The file is opened, appended and closed per call so
 * concurrent writers (daemon cycle vs manual scrape) don't lose lines.
 * @param {string} filePath relative paths resolve against the project root
 * @param {object} record
 * @returns {string} the absolute path written to
 */
export function appendJsonLines(filePath, record) {
  const absolute = path.isAbsolute(filePath) ? path.resolve(filePath) : fromRoot(filePath);
  ensureDir(path.dirname(absolute));
  const line = JSON.stringify(record) + '\n';
  const fd = fs.openSync(absolute, 'a');
  try {
    fs.writeSync(fd, line);
  } finally {
    fs.closeSync(fd);
  }
  return absolute;
}

/**
 * Read and parse a JSON file. Strips a UTF-8 BOM (PowerShell 5.1 writes one with `Set-Content -Encoding UTF8`).
 *
 * @param {string} filePath relative paths resolve against the project root
 * @param {{ allowMissing?: boolean }} [options]
 * @returns {unknown}
 */
export function readJsonFile(filePath, { allowMissing = false } = {}) {
  const absolute = path.isAbsolute(filePath) ? path.resolve(filePath) : fromRoot(filePath);
  let text;
  try {
    text = fs.readFileSync(absolute, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      if (allowMissing) return undefined;
      const missing = new Error(`file not found: ${absolute}`);
      missing.code = 'ENOENT';
      missing.path = absolute;
      throw missing;
    }
    throw new Error(`cannot read ${absolute}: ${err.message}`, { cause: err });
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`invalid JSON in ${absolute}: ${err.message}`, { cause: err });
  }
}

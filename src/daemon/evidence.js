/**
 * Evidence capture for challenges/blocks (contract C10/E13).
 *
 * When Facebook shows a checkpoint, captcha or "temporarily blocked" interstitial, the page itself is
 * the only proof of what happened. The daemon therefore writes, before doing anything else:
 *
 *     evidence/2026-11-27T01-47-50-123Z-<profile>-<kind>.png    page.screenshot()
 *     evidence/2026-11-27T01-47-50-123Z-<profile>-<kind>.html   page.content()
 *
 * Design notes
 * ------------
 * - **Never throws for a page problem.** The page that needs documenting is often the page that just
 *   crashed; a renderer crash, a closed context or a screenshot timeout is recorded in `errors[]` and
 *   the other artefact is still attempted.
 * - **Filesystem-safe names.** The ISO timestamp keeps colons/dots, which are illegal on Windows, so
 *   they become dashes. `profile`/`kind` are sanitised (no separators, no `..`), so a weird target id
 *   can never write outside the evidence directory.
 * - **Bounded file size.** HTML snapshots are truncated at `maxHtmlBytes` (8 MB) so a 200 MB GraphQL
 *   page cannot fill the disk during a 24/7 run.
 * - **Atomic writes.** The HTML is written through `writeFileAtomic`, so a crash mid-capture leaves no
 *   half-written snapshot that looks like valid evidence.
 */
import fs from 'node:fs';
import path from 'node:path';

import { isPlainObject } from '../config.js';
import { ensureDir, writeFileAtomic } from '../util/paths.js';

export const DEFAULT_EVIDENCE = Object.freeze({
  profile: 'unknown',
  kind: 'challenge',
  timeoutMs: 10000,
  fullPage: false,
  maxHtmlBytes: 8 * 1024 * 1024,
  retainDays: 14,
});

/** Error type for invalid arguments (a page problem is reported in the result, never thrown). */
export class EvidenceError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, field?: string, cause?: unknown }} [details]
   */
  constructor(message, { code = 'EVIDENCE_INVALID', field = '', cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'EvidenceError';
    this.code = code;
    this.field = field;
  }
}

/**
 * ISO timestamp with Windows-safe separators: `2026-11-27T01-47-50-123Z`.
 * @param {Date} at
 * @returns {string}
 */
export function evidenceStamp(at = new Date()) {
  const date = at instanceof Date ? at : new Date(at);
  if (!Number.isFinite(date.getTime())) throw new EvidenceError('invalid Date for the evidence stamp', { field: 'now' });
  return date.toISOString().replace(/[:.]/g, '-');
}

/**
 * Sanitise one filename part. Separators, traversal and Windows-reserved characters are replaced, so
 * the result can only ever be a single path segment.
 *
 * @param {unknown} value
 * @param {string} [fallback]
 * @returns {string}
 */
export function sanitizePart(value, fallback = 'unknown') {
  const text = typeof value === 'string' ? value.trim() : value === undefined || value === null ? '' : String(value);
  let safe = text
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '');
  if (safe.length > 48) safe = safe.slice(0, 48).replace(/[-._]+$/, '');
  if (safe === '' || safe === '.' || safe === '..') return sanitizePart(fallback, 'unknown');
  return safe;
}

/**
 * Build the base path (without extension) for one capture.
 *
 * @param {{ at?: Date|string|number, profile?: string, kind?: string, dir: string }} options
 * @returns {{ stamp: string, base: string, fileBase: string }}
 */
export function evidencePaths({ at = new Date(), profile = DEFAULT_EVIDENCE.profile, kind = DEFAULT_EVIDENCE.kind, dir }) {
  if (typeof dir !== 'string' || dir.trim() === '') {
    throw new EvidenceError('captureEvidence(page, { dir }): an evidence directory is required', {
      code: 'EVIDENCE_DIR_REQUIRED',
      field: 'dir',
    });
  }
  const date = at instanceof Date ? at : new Date(at);
  const stamp = evidenceStamp(date);
  const fileBase = `${stamp}-${sanitizePart(profile)}-${sanitizePart(kind)}`;
  return { stamp, base: path.join(path.resolve(dir), fileBase), fileBase };
}

function messageOf(error) {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return 'unknown error';
  }
}

function statSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function isPageLike(page) {
  return page !== null && (typeof page === 'object' || typeof page === 'function');
}

function pageClosed(page) {
  try {
    return typeof page.isClosed === 'function' ? Boolean(page.isClosed()) : false;
  } catch {
    return false;
  }
}

/**
 * Capture a screenshot + HTML snapshot of the current page.
 *
 * @param {object|null|undefined} page Playwright Page (any object with screenshot/content also works)
 * @param {object} options
 * @param {string} options.dir evidence directory (required; created when missing)
 * @param {string} [options.profile] profile name used in the filename
 * @param {string} [options.kind] challenge kind used in the filename
 * @param {Date|string|number|(() => Date)} [options.now] capture time
 * @param {boolean} [options.screenshots=true] write the .png
 * @param {boolean} [options.html=true] write the .html
 * @param {number} [options.timeoutMs=10000] screenshot timeout
 * @param {boolean} [options.fullPage=false] full-page screenshot (retried as viewport on failure)
 * @param {number} [options.maxHtmlBytes] HTML truncation limit
 * @param {{ debug?: Function, warn?: Function, info?: Function }} [options.logger]
 * @returns {Promise<{ ok: boolean, capturedAt: string, stamp: string, directory: string, base: string,
 *   screenshotPath: string|null, htmlPath: string|null, bytes: { png: number, html: number },
 *   truncatedHtml: boolean, errors: Array<{ step: string, message: string }> }>}
 */
export async function captureEvidence(page, options = {}) {
  const input = isPlainObject(options) ? options : {};
  if (typeof input.dir !== 'string' || input.dir.trim() === '') {
    throw new EvidenceError('captureEvidence(page, { dir }): an evidence directory is required', {
      code: 'EVIDENCE_DIR_REQUIRED',
      field: 'dir',
    });
  }
  const nowSource = input.now;
  const at =
    typeof nowSource === 'function'
      ? nowSource()
      : nowSource === undefined || nowSource === null
        ? new Date()
        : nowSource instanceof Date
          ? nowSource
          : new Date(nowSource);
  if (!(at instanceof Date) || !Number.isFinite(at.getTime())) {
    throw new EvidenceError('captureEvidence: `now` must be a Date, a timestamp or a function returning a Date', {
      field: 'now',
    });
  }

  const directory = ensureDir(path.resolve(input.dir));
  const profile = sanitizePart(input.profile, DEFAULT_EVIDENCE.profile);
  const kind = sanitizePart(input.kind, DEFAULT_EVIDENCE.kind);
  const { stamp, base, fileBase } = evidencePaths({ at, profile, kind, dir: directory });
  const wantScreenshot = input.screenshots !== false;
  const wantHtml = input.html !== false;
  const timeoutMs = Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? Math.min(input.timeoutMs, 120000) : DEFAULT_EVIDENCE.timeoutMs;
  const maxHtmlBytes =
    Number.isFinite(input.maxHtmlBytes) && input.maxHtmlBytes > 0 ? input.maxHtmlBytes : DEFAULT_EVIDENCE.maxHtmlBytes;

  /** @type {Array<{step: string, message: string}>} */
  const errors = [];
  let screenshotPath = null;
  let htmlPath = null;
  let truncatedHtml = false;
  let pngBytes = 0;
  let htmlBytes = 0;

  const logger = isPlainObject(input.logger) ? input.logger : null;
  const log = (level, message, fields) => {
    try {
      const fn = logger && typeof logger[level] === 'function' ? logger[level] : null;
      if (fn) fn.call(logger, message, fields);
    } catch {
      /* logging must never break evidence capture */
    }
  };

  if (!isPageLike(page)) {
    errors.push({ step: 'page', message: 'no page object was supplied (page is null/undefined)' });
  } else if (pageClosed(page)) {
    errors.push({ step: 'page', message: 'the page is already closed; artefacts may be missing' });
  }

  const pageUsable = isPageLike(page);

  if (wantScreenshot && pageUsable) {
    const target = `${base}.png`;
    if (typeof page.screenshot !== 'function') {
      errors.push({ step: 'screenshot', message: 'the page object has no screenshot() method' });
    } else {
      const attempt = async (extra = {}) => {
        await page.screenshot({ path: target, timeout: timeoutMs, ...extra });
      };
      let captured = false;
      try {
        await attempt(input.fullPage === true ? { fullPage: true } : {});
        captured = true;
      } catch (firstError) {
        errors.push({ step: 'screenshot', message: messageOf(firstError) });
        if (input.fullPage === true) {
          // A full-page capture of a huge/virtualised page often times out; a viewport shot still
          // documents the interstitial, which is the point.
          try {
            await attempt({});
            captured = true;
            errors.push({ step: 'screenshot', message: 'full-page capture failed; wrote a viewport screenshot instead' });
          } catch (secondError) {
            errors.push({ step: 'screenshot', message: messageOf(secondError) });
          }
        }
      }
      if (captured) {
        const size = statSize(target);
        if (size > 0) {
          screenshotPath = target;
          pngBytes = size;
        } else {
          errors.push({ step: 'screenshot', message: 'screenshot() resolved but the file is missing or empty' });
        }
      }
    }
  }

  if (wantHtml && pageUsable) {
    const target = `${base}.html`;
    if (typeof page.content !== 'function') {
      errors.push({ step: 'html', message: 'the page object has no content() method' });
    } else {
      try {
        const content = String((await page.content()) ?? '');
        if (content.length > maxHtmlBytes) {
          truncatedHtml = true;
          writeFileAtomic(target, `${content.slice(0, maxHtmlBytes)}\n<!-- truncated by evidence capture at ${maxHtmlBytes} bytes -->\n`);
        } else {
          writeFileAtomic(target, content);
        }
        htmlPath = target;
        htmlBytes = statSize(target);
      } catch (error) {
        errors.push({ step: 'html', message: messageOf(error) });
      }
    }
  }

  const ok = screenshotPath !== null || htmlPath !== null;
  if (ok) {
    log('debug', 'evidence captured', { base: fileBase, screenshotPath, htmlPath, truncatedHtml, errors: errors.length });
  } else {
    log('warn', 'evidence capture produced no artefact', { base: fileBase, errors });
  }

  return {
    ok,
    capturedAt: at.toISOString(),
    stamp,
    directory,
    base,
    screenshotPath,
    htmlPath,
    bytes: { png: pngBytes, html: htmlBytes },
    truncatedHtml,
    errors,
  };
}

/**
 * Delete evidence older than `retainDays`.
 *
 * Only regular files inside `dir` are considered (no recursion, no symlinks followed); `retainDays: 0`
 * disables pruning. Used by the daemon after a capture so a long run cannot fill the disk.
 *
 * @param {string} dir
 * @param {{ retainDays?: number, now?: Date|number|(() => Date|number), logger?: object, dryRun?: boolean }} [options]
 * @returns {{ removed: string[], kept: number, skipped: boolean, errors: Array<{ step: string, message: string }> }}
 */
export function pruneEvidence(dir, options = {}) {
  const input = isPlainObject(options) ? options : {};
  if (typeof dir !== 'string' || dir.trim() === '') {
    throw new EvidenceError('pruneEvidence(dir): a directory is required', { code: 'EVIDENCE_DIR_REQUIRED', field: 'dir' });
  }
  const retainDays = Number.isFinite(input.retainDays) ? input.retainDays : DEFAULT_EVIDENCE.retainDays;
  const nowSource = input.now;
  const at =
    typeof nowSource === 'function'
      ? nowSource()
      : nowSource === undefined || nowSource === null
        ? new Date()
        : nowSource instanceof Date
          ? nowSource
          : new Date(nowSource);
  const atMs = at instanceof Date ? at.getTime() : Number.NaN;
  if (!Number.isFinite(atMs)) {
    throw new EvidenceError('pruneEvidence: `now` must be a Date, a timestamp or a function returning one', { field: 'now' });
  }
  const absolute = path.resolve(dir);
  const result = { removed: [], kept: 0, skipped: false, errors: [] };
  if (retainDays <= 0) {
    result.skipped = true;
    return result;
  }
  let entries;
  try {
    entries = fs.readdirSync(absolute, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') {
      result.skipped = true;
      return result;
    }
    result.errors.push({ step: 'readdir', message: messageOf(error) });
    return result;
  }
  const cutoffMs = atMs - retainDays * 24 * 60 * 60 * 1000;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = path.join(absolute, entry.name);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch (error) {
      result.errors.push({ step: 'stat', message: `${entry.name}: ${messageOf(error)}` });
      continue;
    }
    if (stat.mtimeMs >= cutoffMs) {
      result.kept += 1;
      continue;
    }
    if (input.dryRun === true) {
      result.removed.push(entry.name);
      continue;
    }
    try {
      fs.unlinkSync(full);
      result.removed.push(entry.name);
    } catch (error) {
      result.errors.push({ step: 'unlink', message: `${entry.name}: ${messageOf(error)}` });
    }
  }
  const logger = isPlainObject(input.logger) ? input.logger : null;
  try {
    if (logger && typeof logger.info === 'function' && result.removed.length > 0) {
      logger.info('pruned old evidence', { directory: absolute, removed: result.removed.length, kept: result.kept });
    }
  } catch {
    /* ignore */
  }
  return result;
}

/** List evidence files (newest first) without touching them; handy for the CLI and for tests. */
export function listEvidence(dir) {
  const absolute = path.resolve(dir);
  try {
    return fs
      .readdirSync(absolute, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const full = path.join(absolute, entry.name);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(full).mtimeMs;
        } catch {
          /* keep 0 */
        }
        return { name: entry.name, path: full, bytes: statSize(full), mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new EvidenceError(`cannot list evidence directory ${absolute}: ${messageOf(error)}`, {
      code: 'EVIDENCE_UNREADABLE',
      field: 'dir',
      cause: error,
    });
  }
}

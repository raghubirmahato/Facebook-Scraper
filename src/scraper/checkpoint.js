/**
 * Incremental checkpoint store for scrape targets.
 *
 * Purpose
 * -------
 * A 24/7 harvester re-visits the same targets every cycle. Without a resume index, every cycle
 * re-emits every record and the JSONL grows with duplicates. This module persists, per target, the
 * set of record keys (`type:id`) that have already been exported, plus the last cursor/timestamp.
 *
 * Contract
 * --------
 * - `loadCheckpoint(dir, targetId)` returns `{ keys: Set<string>, lastCursor, updatedAt, version }`
 *   or `null` when no checkpoint exists / it is unreadable (a corrupted checkpoint must never stop a
 *   harvest: it is moved aside and treated as missing).
 * - `saveCheckpoint(dir, targetId, { keys, lastCursor })` writes atomically (temp + rename) with a
 *   bounded key count (LRU-ish: oldest keys are dropped first) so the file cannot grow forever.
 * - `filterNew(records, keys)` returns the records whose key is not in the set, and the keys added.
 * - `checkpointPath(dir, targetId)` is the canonical file name; target ids are sanitised so a target
 *   id can never escape `dir`.
 *
 * The key set is stored as a sorted array (JSON has no Set) and rebuilt into a Set on load.
 */
import fs from 'node:fs';
import path from 'node:path';

import { ensureDir, readJsonFile, writeJsonAtomic } from '../util/paths.js';
import { recordKey } from '../scraper/graphql/normalize.js';

/** Bumped when the on-disk shape changes. */
export const CHECKPOINT_VERSION = 1;

/** Maximum keys persisted per target (keeps the file small on very large harvests). */
export const CHECKPOINT_MAX_KEYS = 20000;

/**
 * Sanitise a target id for use as a file name. Keeps `[A-Za-z0-9._-]`, replaces everything else with
 * `_`, and rejects empty results.
 *
 * @param {string} targetId
 * @returns {string}
 */
export function safeTargetId(targetId) {
  if (typeof targetId !== 'string' || targetId.trim() === '') {
    throw new TypeError('checkpoint: targetId must be a non-empty string');
  }
  const cleaned = targetId.trim().replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
  if (cleaned === '' || cleaned === '.' || cleaned === '..') {
    throw new TypeError(`checkpoint: targetId ${JSON.stringify(targetId)} cannot be used as a file name`);
  }
  return cleaned;
}

/**
 * Absolute checkpoint file path for a target.
 *
 * @param {string} dir checkpoint directory (must be inside the project root)
 * @param {string} targetId
 * @returns {string}
 */
export function checkpointPath(dir, targetId) {
  return path.join(path.resolve(dir), `target-${safeTargetId(targetId)}.json`);
}

/**
 * Load a target checkpoint.
 *
 * A missing file returns `null`. An unreadable/corrupt file is renamed to `.corrupt-<stamp>` and
 * `null` is returned, because a broken resume index must not kill a run.
 *
 * @param {string} dir
 * @param {string} targetId
 * @param {{ logger?: object }} [options]
 * @returns {{ keys: Set<string>, lastCursor: string|null, updatedAt: string|null, version: number, corrupt?: boolean } | null}
 */
export function loadCheckpoint(dir, targetId, { logger } = {}) {
  const file = checkpointPath(dir, targetId);
  if (!fs.existsSync(file)) return null;
  let data;
  try {
    data = readJsonFile(file, { allowMissing: true });
  } catch (error) {
    data = undefined;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.keys)) {
    // Move the broken file aside so the next save starts clean.
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.renameSync(file, `${file}.corrupt-${stamp}`);
    } catch {
      /* best effort */
    }
    logger?.warn?.('checkpoint unreadable, starting fresh', { targetId, file });
    return null;
  }
  const keys = new Set();
  for (const key of data.keys) {
    if (typeof key === 'string' && key.includes(':')) keys.add(key);
  }
  return {
    keys,
    lastCursor: typeof data.lastCursor === 'string' && data.lastCursor !== '' ? data.lastCursor : null,
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
    version: Number.isInteger(data.version) ? data.version : 0,
  };
}

/**
 * Persist a target checkpoint atomically.
 *
 * @param {string} dir
 * @param {string} targetId
 * @param {{ keys: Set<string>|Iterable<string>, lastCursor?: string|null, logger?: object }} state
 * @returns {string} absolute file path written
 */
export function saveCheckpoint(dir, targetId, { keys, lastCursor = null, logger } = {}) {
  const file = checkpointPath(dir, targetId);
  ensureDir(path.dirname(file));
  const list = [];
  if (keys && typeof keys[Symbol.iterator] === 'function') {
    for (const key of keys) {
      if (typeof key === 'string' && key.includes(':')) list.push(key);
      if (list.length >= CHECKPOINT_MAX_KEYS) break;
    }
  }
  writeJsonAtomic(file, {
    version: CHECKPOINT_VERSION,
    targetId: safeTargetId(targetId),
    updatedAt: new Date().toISOString(),
    lastCursor: typeof lastCursor === 'string' && lastCursor !== '' ? lastCursor : null,
    keys: list,
  });
  logger?.debug?.('checkpoint saved', { targetId, keys: list.length });
  return file;
}

/**
 * Split records into `{ fresh, skipped }` using a key set, and return the updated key set.
 *
 * Records without a key (`recordKey` returns null) are always fresh: they cannot be de-duplicated,
 * and silently dropping them would lose data.
 *
 * @param {Array<object>} records
 * @param {Set<string>} keys
 * @returns {{ fresh: Array<object>, skipped: number, addedKeys: string[] }}
 */
export function filterNew(records, keys) {
  const fresh = [];
  const addedKeys = [];
  let skipped = 0;
  for (const record of Array.isArray(records) ? records : []) {
    const key = recordKey(record);
    if (key === null || key === undefined) {
      fresh.push(record);
      continue;
    }
    if (keys.has(key)) {
      skipped += 1;
      continue;
    }
    fresh.push(record);
    addedKeys.push(key);
  }
  return { fresh, skipped, addedKeys };
}

/**
 * Add keys to a set, capping the total size by dropping the oldest insertions first.
 *
 * @param {Set<string>} keys
 * @param {Iterable<string>} newKeys
 * @param {number} [max]
 * @returns {Set<string>}
 */
export function rememberKeys(keys, newKeys, max = CHECKPOINT_MAX_KEYS) {
  for (const key of newKeys) {
    if (typeof key !== 'string' || key === '') continue;
    keys.add(key);
  }
  if (keys.size > max) {
    const overflow = keys.size - max;
    let dropped = 0;
    for (const key of keys) {
      if (dropped >= overflow) break;
      keys.delete(key);
      dropped += 1;
    }
  }
  return keys;
}
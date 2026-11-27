/**
 * Unit tests for the incremental checkpoint store (`src/scraper/checkpoint.js`).
 *
 * Covers: file naming safety, atomic save/load round-trip, corrupt-file recovery, key filtering,
 * bounded key retention, and the no-key passthrough (records without a `type:id` must never be
 * silently dropped).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CHECKPOINT_MAX_KEYS,
  checkpointPath,
  filterNew,
  loadCheckpoint,
  rememberKeys,
  safeTargetId,
  saveCheckpoint,
} from '../../src/scraper/checkpoint.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fb-checkpoint-'));
}

function record(type, id, extra = {}) {
  return { type, id: String(id), data: { ...extra } };
}

test('safeTargetId keeps [A-Za-z0-9._-] and rejects empty/traversal ids', () => {
  assert.equal(safeTargetId('page-nasa'), 'page-nasa');
  assert.equal(safeTargetId('profile/zuck'), 'profile_zuck');
  assert.equal(safeTargetId('a b:c'), 'a_b_c');
  assert.throws(() => safeTargetId(''), TypeError);
  assert.throws(() => safeTargetId('   '), TypeError);
});

test('checkpointPath stays inside the checkpoint directory', () => {
  const dir = tempDir();
  const file = checkpointPath(dir, '../../evil');
  assert.equal(path.dirname(file), path.resolve(dir));
  assert.ok(file.startsWith(path.resolve(dir) + path.sep));
});

test('save then load round-trips keys and cursor', () => {
  const dir = tempDir();
  const keys = new Set(['profile:1', 'post:2', 'friend:3']);
  saveCheckpoint(dir, 'target-a', { keys, lastCursor: '2026-01-01T00:00:00.000Z' });
  const loaded = loadCheckpoint(dir, 'target-a');
  assert.ok(loaded);
  assert.deepEqual([...loaded.keys], ['profile:1', 'post:2', 'friend:3']);
  assert.equal(loaded.lastCursor, '2026-01-01T00:00:00.000Z');
  assert.equal(loaded.version, 1);
});

test('loadCheckpoint returns null when the file is missing', () => {
  const dir = tempDir();
  assert.equal(loadCheckpoint(dir, 'nope'), null);
});

test('a corrupt checkpoint is moved aside and treated as missing', () => {
  const dir = tempDir();
  const file = checkpointPath(dir, 'broken');
  fs.writeFileSync(file, '{not json');
  const loaded = loadCheckpoint(dir, 'broken');
  assert.equal(loaded, null);
  assert.equal(fs.existsSync(file), false);
  const moved = fs.readdirSync(dir).some((name) => name.includes('.corrupt-'));
  assert.equal(moved, true);
});

test('filterNew keeps unseen records, skips seen ones and reports additions', () => {
  const keys = new Set(['post:1']);
  const { fresh, skipped, addedKeys } = filterNew(
    [record('post', 1), record('post', 2), record('profile', 9)],
    keys,
  );
  assert.deepEqual(fresh.map((r) => `${r.type}:${r.id}`), ['post:2', 'profile:9']);
  assert.equal(skipped, 1);
  assert.deepEqual(addedKeys, ['post:2', 'profile:9']);
});

test('records without a key are always fresh', () => {
  const keys = new Set();
  const nameless = { type: 'post', id: '', data: {} };
  const { fresh, addedKeys } = filterNew([nameless], keys);
  assert.equal(fresh.length, 1);
  assert.equal(addedKeys.length, 0);
});

test('rememberKeys caps the set size by dropping oldest entries', () => {
  const keys = new Set();
  for (let i = 0; i < 5; i += 1) keys.add(`post:${i}`);
  rememberKeys(keys, ['post:5', 'post:6'], 4);
  assert.equal(keys.size, 4);
  assert.ok(keys.has('post:6'), 'newest key must survive');
});

test('saveCheckpoint ignores a non-iterable key collection', () => {
  const dir = tempDir();
  saveCheckpoint(dir, 't', { keys: null });
  const loaded = loadCheckpoint(dir, 't');
  assert.deepEqual([...loaded.keys], []);
});

test('CHECKPOINT_MAX_KEYS is a sane positive bound', () => {
  assert.ok(Number.isInteger(CHECKPOINT_MAX_KEYS) && CHECKPOINT_MAX_KEYS > 100);
});
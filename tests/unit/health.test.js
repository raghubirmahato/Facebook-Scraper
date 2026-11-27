/**
 * Unit tests for src/daemon/health.js — the persisted session health score.
 *
 * The store is file-backed on purpose (a daemon restart must not forget that a profile was challenged),
 * so every test runs against a throwaway `health.json` under out/tests/ and a fully injected clock.
 * No browser, no network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_HEALTH,
  HEALTH_VERSION,
  HealthStoreError,
  applyDelta,
  createHealthStore,
  createHealthStoreForProfile,
} from '../../src/daemon/health.js';
import { ensureDir, projectRoot, readJsonFile } from '../../src/util/paths.js';

const ROOT = projectRoot();
const TMP = path.join(ROOT, 'out', 'tests', `health-${process.pid}`);

let counter = 0;

/** A store backed by its own fresh file inside out/tests/health-<pid>/. */
function makeStore(options = {}) {
  counter += 1;
  const file = path.join(TMP, `case-${counter}`, 'health.json');
  return { file, store: createHealthStore(file, options) };
}

test('unknown profile reports the initial score and is not persisted', () => {
  const { file, store } = makeStore({ now: () => 1000 });
  const view = store.get('primary');
  assert.equal(view.name, 'primary');
  assert.equal(view.score, DEFAULT_HEALTH.initialScore);
  assert.equal(view.healthy, true);
  assert.equal(view.cooling, false);
  assert.equal(view.cooldownRemainingMs, 0);
  assert.equal(view.successes, 0);
  assert.equal(view.challenges, 0);
  assert.equal(view.lastKind, null);
  assert.equal(fs.existsSync(file), false, 'a read must not create the file');
  assert.deepEqual(store.names(), []);
});

test('recordSuccess: +2 per success, capped at 100', () => {
  const { store } = makeStore({ initialScore: 50, now: () => 0 });
  assert.equal(store.recordSuccess('p').score, 52);
  assert.equal(store.recordSuccess('p').score, 54);
  const capped = makeStore({ initialScore: 99 }).store;
  assert.equal(capped.recordSuccess('p').score, 100);
  assert.equal(capped.recordSuccess('p').score, 100);
  assert.equal(capped.recordSuccess('p').score, 100);
  assert.equal(capped.get('p').successes, 3);
});

test('recordChallenge: -25 per challenge, floored at 0, cooldown below 20', () => {
  let clock = 1_000_000;
  const { store } = makeStore({ now: () => clock, cooldownMs: 900000 });
  assert.equal(store.recordChallenge('p', { kind: 'captcha' }).score, 75);
  assert.equal(store.recordChallenge('p', { kind: 'captcha' }).score, 50);
  const third = store.recordChallenge('p', { kind: 'security-check' });
  assert.equal(third.score, 25);
  assert.equal(third.cooldownUntil, null, 'score 25 is still above the threshold');

  const fourth = store.recordChallenge('p', { kind: 'checkpoint' });
  assert.equal(fourth.score, 0);
  assert.equal(fourth.cooldownUntil, new Date(clock + 900000).toISOString());
  assert.equal(fourth.cooling, true);
  assert.equal(fourth.healthy, false);
  assert.equal(store.cooldownRemaining('p'), 900000);
  assert.equal(store.isCooling('p'), true);

  const floored = store.recordChallenge('p', { kind: 'temporary-block' });
  assert.equal(floored.score, 0, 'the score never goes below the floor');
  assert.equal(store.get('p').challenges, 5);

  clock += 900000;
  assert.equal(store.isCooling('p'), false, 'the bench expires');
  assert.equal(store.cooldownRemaining('p'), 0);
});

test('recordChallenge: per-call cooldown override and no cooldown when the threshold is not crossed', () => {
  let clock = 0;
  const { store } = makeStore({ now: () => clock, cooldownMs: 5000 });
  store.recordChallenge('p', { at: clock, kind: 'captcha', cooldownMs: 60000 });
  store.recordChallenge('p', { at: clock, kind: 'captcha' });
  store.recordChallenge('p', { at: clock, kind: 'captcha' });
  const fourth = store.recordChallenge('p', { at: clock, kind: 'checkpoint', cooldownMs: 60000 });
  assert.equal(fourth.score, 0);
  assert.equal(fourth.cooldownUntil, new Date(clock + 60000).toISOString());
});

test('recordSuccess after a challenge keeps the cooldown until it is explicitly cleared', () => {
  let clock = 0;
  const { store } = makeStore({ now: () => clock });
  for (let index = 0; index < 4; index += 1) store.recordChallenge('p', { kind: 'captcha' });
  assert.equal(store.isCooling('p'), true);
  const afterSuccess = store.recordSuccess('p');
  assert.equal(afterSuccess.score, 2);
  assert.equal(afterSuccess.cooling, true, 'a success does not shorten a deliberate bench');
  const cleared = store.clearCooldown('p');
  assert.equal(cleared.cooling, false);
  assert.equal(cleared.healthy, false, 'the bench is gone, but a score of 2 is still below the threshold');
  assert.equal(cleared.score, 2);
});

test('markHealthy: clears the cooldown and can restore the score', () => {
  const { store } = makeStore({ now: () => 0 });
  store.setScore('p', 0);
  store.recordChallenge('p', { kind: 'captcha' });
  assert.equal(store.isCooling('p'), true);
  const healthy = store.markHealthy('p', { restoreScore: 60 });
  assert.equal(healthy.cooldownUntil, null);
  assert.equal(healthy.score, 60);
  assert.equal(healthy.healthy, true);
  assert.equal(healthy.history.at(-1).event, 'healthy');
});

test('setScore: clamps to the floor and cap', () => {
  const { store } = makeStore();
  assert.equal(store.setScore('p', 500).score, 100);
  assert.equal(store.setScore('p', -500).score, 0);
  assert.throws(() => store.setScore('p', Number.NaN), (error) => error instanceof HealthStoreError);
  assert.throws(() => store.setScore('p', '90'), (error) => error instanceof HealthStoreError);
});

test('persistence: state survives a new store instance and no update is lost', () => {
  const { file, store } = makeStore({ initialScore: 50, now: () => 0 });
  store.recordSuccess('primary');
  store.recordSuccess('primary');

  // A second store (same file) sees the first store's writes.
  const second = createHealthStore(file, { initialScore: 50, now: () => 0 });
  assert.equal(second.get('primary').score, 54);
  assert.equal(second.get('primary').successes, 2);

  // Interleaved read-modify-write from two handles must not lose an increment.
  second.recordSuccess('primary');
  store.recordSuccess('primary');
  second.recordSuccess('primary');
  assert.equal(createHealthStore(file, { initialScore: 50 }).get('primary').successes, 5);

  // The file is plain, versioned JSON.
  const raw = readJsonFile(file);
  assert.equal(raw.version, HEALTH_VERSION);
  assert.equal(raw.profiles.primary.score, 60);
  assert.ok(Array.isArray(raw.profiles.primary.history));
  // No temp file was left behind and no lock file survives.
  const leftovers = fs.readdirSync(path.dirname(file)).filter((name) => name.includes('.tmp') || name.endsWith('.lock'));
  assert.deepEqual(leftovers, []);
});

test('history is bounded by historyLimit and safe to log', () => {
  const { store } = makeStore({ historyLimit: 3, now: () => 0 });
  for (let index = 0; index < 10; index += 1) store.recordSuccess('p', { note: 'cycle' });
  const view = store.get('p');
  assert.equal(view.history.length, 3);
  assert.deepEqual(view.history.map((entry) => entry.event), ['success', 'success', 'success']);
  assert.equal(JSON.stringify(view).includes('password'), false);
});

test('timestamps come from the injected clock or the explicit `at`', () => {
  const at = Date.UTC(2026, 0, 2, 3, 4, 5);
  const { store } = makeStore({ now: () => at });
  const challenged = store.recordChallenge('p', { kind: 'captcha' });
  assert.equal(challenged.lastChallengeAt, new Date(at).toISOString());
  assert.equal(challenged.updatedAt, new Date(at).toISOString());

  const later = at + 60000;
  const success = store.recordSuccess('p', { at: later, note: 'cycle 2' });
  assert.equal(success.lastSuccessAt, new Date(later).toISOString());
  assert.equal(success.history.at(-1).at, new Date(later).toISOString());
});

test('a corrupt store file is moved aside and the store keeps working', () => {
  const { file, store } = makeStore({ now: () => 0 });
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, '{ this is not json', 'utf8');

  const view = store.recordSuccess('p');
  assert.equal(view.score, 100, 'a fresh record starts at the initial score');
  const files = fs.readdirSync(path.dirname(file));
  assert.ok(
    files.some((name) => name.startsWith('health.json.corrupt-')),
    `expected a quarantined file, got ${files.join(', ')}`,
  );
  assert.equal(readJsonFile(file).profiles.p.score, 100);
});

test('a syntactically valid but nonsensical file is normalised, never thrown on', () => {
  const { file, store } = makeStore({ initialScore: 40, now: () => 0 });
  ensureDir(path.dirname(file));
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 99,
      updatedAt: 'not-a-date',
      profiles: {
        broken: {
          score: 'high',
          successes: -5,
          challenges: 'many',
          lastKind: 42,
          cooldownUntil: 'whenever',
          updatedAt: 'still-not-a-date',
          history: 'nope',
        },
      },
    }),
    'utf8',
  );
  const view = store.get('broken');
  assert.equal(view.score, 40, 'a non-numeric score falls back to initialScore');
  assert.equal(view.successes, 0);
  assert.equal(view.challenges, 0);
  assert.equal(view.lastKind, null);
  assert.equal(view.cooling, false, 'a nonsense cooldownUntil never benches a profile');
  assert.deepEqual(view.history, []);
  assert.ok(!Number.isNaN(new Date(view.updatedAt).getTime()), 'updatedAt is always a real ISO timestamp');
  const snapshot = store.snapshot();
  assert.equal(snapshot.version, HEALTH_VERSION);
  assert.ok(snapshot.profiles.broken);
});

test('a stale lock file does not wedge the store', () => {
  const { file, store } = makeStore({ now: () => 0 });
  ensureDir(path.dirname(file));
  fs.writeFileSync(`${file}.lock`, '999999', 'utf8');
  const old = new Date(Date.now() - 600000);
  fs.utimesSync(`${file}.lock`, old, old);

  const view = store.recordSuccess('p');
  assert.equal(view.successes, 1);
  assert.equal(fs.existsSync(`${file}.lock`), false, 'the lock is released after the mutation');
});

test('invalid names and options are rejected', () => {
  assert.throws(() => createHealthStore(''), (error) => error instanceof HealthStoreError);
  assert.throws(() => createHealthStore(undefined), (error) => error instanceof HealthStoreError);
  const { store } = makeStore();
  for (const name of ['', '   ', null, 42]) {
    assert.throws(() => store.get(name), (error) => error instanceof HealthStoreError);
    assert.throws(() => store.recordSuccess(name), (error) => error instanceof HealthStoreError);
  }
  const invalidOptions = [
    { successDelta: -1 },
    { challengeDelta: 5 },
    { floor: 200, cap: 100 },
    { cooldownMs: -1 },
    { initialScore: '100' },
    { unhealthyThreshold: Number.NaN },
  ];
  for (const options of invalidOptions) {
    assert.throws(
      () => createHealthStore(path.join(TMP, 'invalid', 'health.json'), options),
      (error) => error instanceof HealthStoreError && error.code === 'HEALTH_INVALID',
      `expected HEALTH_INVALID for ${JSON.stringify(options)}`,
    );
  }
});

test('snapshot: every known profile with derived fields', () => {
  const { store } = makeStore({ now: () => 0 });
  store.recordSuccess('alpha');
  for (let index = 0; index < 4; index += 1) store.recordChallenge('beta', { kind: 'captcha' });
  const snapshot = store.snapshot();
  assert.equal(snapshot.version, HEALTH_VERSION);
  assert.deepEqual(Object.keys(snapshot.profiles).sort(), ['alpha', 'beta']);
  assert.equal(snapshot.profiles.alpha.healthy, true);
  assert.equal(snapshot.profiles.beta.cooling, true);
  assert.equal(snapshot.file, store.file);
  assert.equal(typeof snapshot.updatedAt, 'string');
  assert.equal(store.load().profiles.alpha.successes, 1);
  assert.deepEqual(store.names(), ['alpha', 'beta']);
});

test('createHealthStoreForProfile: uses healthFile, then stateDir, and the daemon cooldown', () => {
  const base = path.join(TMP, 'profile-case');
  const explicit = createHealthStoreForProfile(
    { name: 'p', healthFile: path.join(base, 'explicit.json'), daemon: { cooldownMs: 1234 } },
    { now: () => 0 },
  );
  assert.equal(explicit.file, path.join(base, 'explicit.json'));
  assert.equal(explicit.settings.cooldownMs, 1234);

  const derived = createHealthStoreForProfile({ name: 'p', stateDir: path.join(base, 'state') }, { now: () => 0 });
  assert.equal(derived.file, path.join(base, 'state', 'health.json'));

  assert.throws(() => createHealthStoreForProfile({ name: 'p' }), (error) => error instanceof HealthStoreError);
  assert.throws(() => createHealthStoreForProfile(null), (error) => error instanceof HealthStoreError);
});

test('applyDelta: pure score transition', () => {
  assert.equal(applyDelta(100, 'success'), 100);
  assert.equal(applyDelta(99, 'success'), 100);
  assert.equal(applyDelta(50, 'challenge'), 25);
  assert.equal(applyDelta(10, 'challenge'), 0);
  assert.equal(applyDelta(0, 'challenge'), 0);
  assert.equal(applyDelta(50, 'success', { successDelta: 10, cap: 55 }), 55);
  assert.throws(() => applyDelta(50, 'nope'), (error) => error instanceof HealthStoreError);
});

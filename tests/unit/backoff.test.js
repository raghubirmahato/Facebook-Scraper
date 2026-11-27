/**
 * Unit tests for src/daemon/backoff.js — exponential backoff, jitter, budget and healthy-window reset.
 *
 * Everything is driven by an injected clock and RNG, so the tests are exact and instant: no sleeping,
 * no flakes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { BackoffError, DEFAULT_BACKOFF, createBackoff, createBackoffFromConfig } from '../../src/daemon/backoff.js';

/** Deterministic rand that always returns `value`. */
const constantRand = (value) => () => value;

/** Walk a pseudo-random-but-repeatable sequence of samples in [0,1). */
function sequenceRand(values) {
  let index = 0;
  return () => {
    const value = values[index % values.length];
    index += 1;
    return value;
  };
}

test('next(): exponential 1000, 2000, 4000, 8000 then capped', () => {
  const backoff = createBackoff({ baseMs: 1000, factor: 2, capMs: 8000, jitter: 0 });
  assert.deepEqual([backoff.next(), backoff.next(), backoff.next(), backoff.next(), backoff.next(), backoff.next()], [
    1000, 2000, 4000, 8000, 8000, 8000,
  ]);
  assert.equal(backoff.attempts, 6);
});

test('next(): defaults are 1s base, factor 2 and a 1 hour cap', () => {
  const backoff = createBackoff({ jitter: 0 });
  assert.equal(backoff.peek(), DEFAULT_BACKOFF.baseMs);
  assert.equal(backoff.next(), 1000);
  assert.equal(backoff.next(), 2000);
  assert.equal(DEFAULT_BACKOFF.capMs, 3600000);
});

test('jitter: stays within +/-20% of the un-jittered delay', () => {
  const samples = [0, 0.1, 0.25, 0.5, 0.75, 0.9, 0.999];
  const backoff = createBackoff({ baseMs: 1000, factor: 2, capMs: 100000, jitter: 0.2, rand: sequenceRand(samples) });
  for (const sample of samples) {
    const raw = backoff.peek();
    const delay = backoff.next();
    const expected = Math.round(raw * (1 + (sample * 2 - 1) * 0.2));
    assert.equal(delay, expected, `sample=${sample} raw=${raw}`);
    assert.ok(delay >= Math.round(raw * 0.8) - 1, `delay ${delay} below the -20% bound of ${raw}`);
    assert.ok(delay <= Math.round(raw * 1.2) + 1, `delay ${delay} above the +20% bound of ${raw}`);
  }
});

test('jitter: rand=0 gives -20%, rand=1 gives +20%, rand=0.5 is neutral', () => {
  assert.equal(createBackoff({ baseMs: 1000, jitter: 0.2, rand: constantRand(0) }).next(), 800);
  assert.equal(createBackoff({ baseMs: 1000, jitter: 0.2, rand: constantRand(1) }).next(), 1200);
  assert.equal(createBackoff({ baseMs: 1000, jitter: 0.2, rand: constantRand(0.5) }).next(), 1000);
});

test('jitter: a capped delay is still capped, never above capMs', () => {
  const backoff = createBackoff({ baseMs: 4000, factor: 2, capMs: 8000, jitter: 0.2, rand: constantRand(1) });
  assert.equal(backoff.next(), 4800);
  assert.equal(backoff.next(), 8000); // raw 8000 -> +20% would be 9600, capped to 8000
  assert.equal(backoff.next(), 8000);
});

test('jitter: an out-of-range or broken RNG is tolerated', () => {
  assert.equal(createBackoff({ baseMs: 1000, jitter: 0.2, rand: () => Number.NaN }).next(), 1000);
  assert.equal(createBackoff({ baseMs: 1000, jitter: 0.2, rand: () => -5 }).next(), 800);
  assert.equal(createBackoff({ baseMs: 1000, jitter: 0.2, rand: () => 42 }).next(), 1200);
  const broken = { rand: 'not a function' };
  assert.equal(createBackoff({ baseMs: 1000, jitter: 0, ...broken }).next(), 1000);
});

test('peek(): does not consume an attempt or randomness', () => {
  const backoff = createBackoff({ baseMs: 1000, factor: 2, capMs: 60000, jitter: 0.2, rand: constantRand(1) });
  assert.equal(backoff.peek(), 1000);
  assert.equal(backoff.peek(), 1000);
  assert.equal(backoff.attempts, 0);
  assert.equal(backoff.next(), 1200);
  assert.equal(backoff.peek(), 2000);
});

test('maxRetries: bounded attempts then BACKOFF_EXHAUSTED', () => {
  const backoff = createBackoff({ baseMs: 100, factor: 2, capMs: 10000, jitter: 0, maxRetries: 3 });
  assert.equal(backoff.exhausted, false);
  assert.equal(backoff.remaining, 3);
  for (let index = 0; index < 3; index += 1) {
    assert.equal(backoff.next(), 100 * 2 ** index);
  }
  assert.equal(backoff.exhausted, true);
  assert.equal(backoff.remaining, 0);
  assert.throws(() => backoff.next(), (error) => error instanceof BackoffError && error.code === 'BACKOFF_EXHAUSTED');
  // peek still reports what the next delay *would* be, without throwing or consuming.
  assert.equal(backoff.peek(), 800);
  assert.equal(backoff.attempts, 3);
});

test('maxRetries: 0 means no retry at all', () => {
  const backoff = createBackoff({ baseMs: 1000, maxRetries: 0 });
  assert.equal(backoff.exhausted, true);
  assert.throws(() => backoff.next(), (error) => error.code === 'BACKOFF_EXHAUSTED');
});

test('reset(): clears attempts and the healthy window', () => {
  const backoff = createBackoff({ baseMs: 1000, jitter: 0, maxRetries: 5, now: () => 1000 });
  backoff.next();
  backoff.next();
  assert.equal(backoff.attempts, 2);
  assert.equal(backoff.reset(), 2);
  assert.equal(backoff.attempts, 0);
  assert.equal(backoff.lastDelayMs, null);
  assert.equal(backoff.state.history.at(-1).event, 'reset');
  assert.equal(backoff.next(), 1000);
});

test('markHealthy(): resets only after 10 continuous minutes of health', () => {
  let clock = 0;
  const backoff = createBackoff({ baseMs: 1000, jitter: 0, maxRetries: 8, now: () => clock });
  backoff.next();
  backoff.next();
  backoff.next();
  assert.equal(backoff.attempts, 3);

  assert.equal(backoff.markHealthy(0), false, 'first healthy sample starts the window');
  assert.equal(backoff.attempts, 3);

  clock = 300000; // 5 minutes
  assert.equal(backoff.markHealthy(300000), false);
  assert.equal(backoff.attempts, 3);

  clock = 599999; // 9m59.999s
  assert.equal(backoff.markHealthy(599999), false);
  assert.equal(backoff.attempts, 3);

  clock = 600000; // 10 minutes
  assert.equal(backoff.markHealthy(600000), true);
  assert.equal(backoff.attempts, 0);
  assert.equal(backoff.state.history.at(-1).event, 'reset');
  assert.match(backoff.state.history.at(-1).reason, /^healthy-600000ms$/);
});

test('markHealthy(): a failure restarts the healthy window', () => {
  let clock = 0;
  const backoff = createBackoff({ baseMs: 1000, jitter: 0, now: () => clock });
  assert.equal(backoff.markHealthy(0), false);
  clock = 500000;
  backoff.next(); // a failure: the session is no longer continuously healthy
  assert.equal(backoff.attempts, 1);

  clock = 900000;
  assert.equal(backoff.markHealthy(900000), false, 'window restarts at the first healthy sample after the failure');
  clock = 1400000; // 500s later
  assert.equal(backoff.markHealthy(1400000), false);
  clock = 1500000; // 600s after the window restarted
  assert.equal(backoff.markHealthy(1500000), true);
  assert.equal(backoff.attempts, 0);
});

test('markHealthy(): markUnhealthy drops the window without consuming an attempt', () => {
  let clock = 0;
  const backoff = createBackoff({ baseMs: 1000, jitter: 0, now: () => clock });
  backoff.markHealthy(0);
  clock = 700000;
  backoff.markUnhealthy(700000);
  assert.equal(backoff.attempts, 0);
  clock = 700000;
  assert.equal(backoff.markHealthy(700000), false, 'window restarts after markUnhealthy');
  clock = 1300000;
  assert.equal(backoff.markHealthy(1300000), true);
});

test('state: log-safe snapshot with bounded history', () => {
  let clock = 0;
  const backoff = createBackoff({ baseMs: 1000, factor: 2, capMs: 10000, jitter: 0, historyLimit: 3, now: () => clock });
  for (let index = 0; index < 5; index += 1) {
    clock += 10;
    backoff.next();
  }
  const state = backoff.state;
  assert.equal(state.attempts, 5);
  assert.equal(state.nextDelayMs, 10000);
  assert.equal(state.baseMs, 1000);
  assert.equal(state.factor, 2);
  assert.equal(state.capMs, 10000);
  assert.ok(state.history.length <= 3);
  assert.equal(state.history.at(-1).event, 'next');
  assert.equal(state.history.at(-1).at, 50);
  assert.equal(typeof state.nextDelayMs, 'number');
  // Nothing in the state can carry a credential.
  assert.equal(JSON.stringify(state).includes('password'), false);
});

test('Create options are validated at construction', () => {
  const cases = [
    { baseMs: -1 },
    { baseMs: '1000' },
    { factor: 0.5 },
    { factor: 20 },
    { jitter: 1.5 },
    { jitter: -0.1 },
    { capMs: 500, baseMs: 1000 },
    { maxRetries: -1 },
    { maxRetries: 1.5 },
    { historyLimit: 0 },
    { resetAfterMs: -5 },
  ];
  for (const options of cases) {
    assert.throws(
      () => createBackoff(options),
      (error) => error instanceof BackoffError && error.code === 'BACKOFF_INVALID',
      `expected BACKOFF_INVALID for ${JSON.stringify(options)}`,
    );
  }
});

test('baseMs: 0 produces immediate retries', () => {
  const backoff = createBackoff({ baseMs: 0, capMs: 1000, jitter: 0.5 });
  assert.equal(backoff.next(), 0);
  assert.equal(backoff.next(), 0);
});

test('createBackoffFromConfig maps daemon.challengeBackoff onto the same boundaries', () => {
  const backoff = createBackoffFromConfig(
    { baseMs: 60000, factor: 2, maxMs: 3600000, maxRetries: 8 },
    { jitter: 0, rand: constantRand(0.5) },
  );
  assert.equal(backoff.peek(), 60000);
  const delays = [backoff.next(), backoff.next(), backoff.next(), backoff.next(), backoff.next(), backoff.next(), backoff.next(), backoff.next()];
  assert.deepEqual(delays, [60000, 120000, 240000, 480000, 960000, 1920000, 3600000, 3600000]);
  assert.equal(backoff.exhausted, true);
  assert.throws(() => backoff.next(), (error) => error.code === 'BACKOFF_EXHAUSTED');
});

test('createBackoffFromConfig tolerates a missing or broken config block', () => {
  const fallback = createBackoffFromConfig(null, { jitter: 0 });
  assert.equal(fallback.next(), 1000);
  const broken = createBackoffFromConfig('nope', { jitter: 0 });
  assert.equal(broken.next(), 1000);
});

/**
 * Unit tests for `src/util/retry.js`.
 *
 * The retry loop is load-bearing for a 24/7 run (every transient navigation failure goes through it),
 * so it is tested with fake clocks/sleeps rather than real timers: deterministic, fast, no flake.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { withRetry, gotoWithRetry, isFatalError } from '../../src/util/retry.js';

const noSleep = () => Promise.resolve();

test('returns the first successful result without sleeping', async () => {
  const sleeps = [];
  const result = await withRetry(async () => 'ok', {
    sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
  });
  assert.equal(result, 'ok');
  assert.deepEqual(sleeps, []);
});

test('retries a transient failure then succeeds', async () => {
  let attempts = 0;
  const sleeps = [];
  const result = await withRetry(
    async () => {
      attempts += 1;
      if (attempts < 3) throw new Error('net::ERR_CONNECTION_RESET');
      return 'recovered';
    },
    { retries: 3, baseMs: 100, jitter: 0, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } },
  );
  assert.equal(result, 'recovered');
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [100, 200], 'exponential growth with no jitter');
});

test('rethrows the last error and records the attempt count', async () => {
  let attempts = 0;
  const error = new Error('always fails');
  await assert.rejects(
    withRetry(async () => { attempts += 1; throw error; }, { retries: 2, baseMs: 10, jitter: 0, sleep: noSleep }),
    (thrown) => {
      assert.equal(thrown, error);
      assert.equal(thrown.attempts, 3);
      return true;
    },
  );
  assert.equal(attempts, 3);
});

test('does not retry fatal errors', async () => {
  let attempts = 0;
  const fatal = new Error('invalid URL');
  await assert.rejects(
    withRetry(async () => { attempts += 1; throw fatal; }, { retries: 5, sleep: noSleep }),
    (thrown) => thrown === fatal,
  );
  assert.equal(attempts, 1);
});

test('isFatalError classifies config/stealth and bad-URL errors', () => {
  const configError = new Error('profile "x" is not defined');
  configError.name = 'ConfigError';
  assert.equal(isFatalError(configError), true);
  assert.equal(isFatalError(new Error('invalid URL')), true);
  assert.equal(isFatalError(new Error('net::ERR_ABORTED')), false);
  assert.equal(isFatalError(null), false);
});

test('honours an aborted signal before the first attempt', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    withRetry(async () => 'never', { signal: controller.signal, sleep: noSleep }),
    (error) => error.name === 'AbortError',
  );
});

test('caps the delay at maxMs', async () => {
  const sleeps = [];
  await assert.rejects(
    withRetry(
      async () => { throw new Error('boom'); },
      {
        retries: 4,
        baseMs: 1000,
        maxMs: 1500,
        jitter: 0,
        sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
      },
    ),
  );
  assert.deepEqual(sleeps, [1000, 1500, 1500, 1500]);
});

test('gotoWithRetry calls page.goto with the configured waitUntil/timeout and retries failures', async () => {
  const calls = [];
  let fail = 1;
  const page = {
    async goto(url, options) {
      calls.push({ url, options });
      if (fail > 0) {
        fail -= 1;
        throw new Error('net::ERR_TIMED_OUT');
      }
      return { status: () => 200 };
    },
  };
  const response = await gotoWithRetry(page, 'https://example.test/x', {
    waitUntil: 'load',
    timeout: 1234,
    retries: 1,
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { url: 'https://example.test/x', options: { waitUntil: 'load', timeout: 1234 } });
  assert.equal(response.status(), 200);
});
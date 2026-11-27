/**
 * Unit tests for src/daemon/proxy-rotation.js.
 *
 * The properties under test are the ones a 24/7 run depends on: deterministic selection, stickiness
 * per session, health-aware skipping with cooldown recovery, and above all that a proxy password can
 * never appear in a view, a snapshot, the history or a log line.
 *
 * No network: pool entries are loopback URLs that are never dialled.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_PROXY_ROTATION,
  ProxyRotationError,
  createProxyRotator,
  createProxyRotatorFromConfig,
  normalizeProxyEntry,
} from '../../src/daemon/proxy-rotation.js';

const LITERAL_SECRET = 'secret-a-value-do-not-log';

/** Three usable proxies; `a` authenticates with a literal password. */
function makePool() {
  return [
    { id: 'a', server: 'http://127.0.0.1:8001', username: 'user-a', password: LITERAL_SECRET, region: 'US' },
    { id: 'b', server: 'socks5://127.0.0.1:8002', region: 'EU' },
    { id: 'c', server: 'https://127.0.0.1:8003', enabled: true },
  ];
}

function makeRotator(overrides = {}) {
  return createProxyRotator({ pool: makePool(), ...overrides });
}

/** Logger stub that records every call for leak assertions. */
function spyLogger() {
  const calls = [];
  const record = (level) => (message, fields) => calls.push({ level, message, fields });
  return { calls, debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') };
}

test('next(): deterministic round-robin over the pool order', () => {
  const first = makeRotator();
  const second = makeRotator();
  const firstSeq = [first.next().id, first.next().id, first.next().id, first.next().id];
  const secondSeq = [second.next().id, second.next().id, second.next().id, second.next().id];
  assert.deepEqual(firstSeq, ['a', 'b', 'c', 'a']);
  assert.deepEqual(firstSeq, secondSeq, 'two rotators with the same pool must select identically');
});

test('next(): startIndex offsets the deterministic sequence', () => {
  const rotator = makeRotator({ startIndex: 2 });
  assert.deepEqual([rotator.next().id, rotator.next().id], ['c', 'a']);
});

test('next(): sticky proxy is returned while it stays healthy', () => {
  const rotator = makeRotator({ stickyKey: 'primary' });
  assert.equal(rotator.next().id, 'a');
  assert.equal(rotator.current(), 'a');
  assert.equal(rotator.next().id, 'a');
  assert.equal(rotator.next().id, 'a');
  assert.equal(rotator.snapshot().sticky, 'a');
  assert.equal(rotator.next().sticky, true);
  assert.equal(rotator.ids().length, 3);
});

test('next(): excluding the sticky proxy rotates to a new sticky proxy', () => {
  const rotator = makeRotator({ stickyKey: 'primary' });
  assert.equal(rotator.next().id, 'a');
  const rotated = rotator.next({ exclude: ['a'], reason: 'probe' });
  assert.equal(rotated.id, 'b');
  assert.equal(rotator.current(), 'b');
  assert.equal(rotator.next().id, 'b', 'the replacement becomes sticky');
  // Exclusions also accept entry objects.
  const excludedEntry = { id: 'b' };
  assert.equal(rotator.next({ exclude: [excludedEntry] }).id, 'c');
});

test('next(): an excluded, unavailable pool returns null instead of guessing', () => {
  const rotator = makeRotator();
  assert.equal(rotator.next({ exclude: ['a', 'b', 'c'] }), null);
  const history = rotator.history();
  assert.equal(history.at(-1).event, 'no-proxy');
  assert.equal(rotator.hasUsable(), true, 'exclusions do not damage health');
});

test('health: a single failure lowers the score so the proxy loses ties', () => {
  const rotator = makeRotator();
  rotator.markFailed('b', { reason: 'timeout' });
  const sequence = [rotator.next().id, rotator.next().id, rotator.next().id, rotator.next().id];
  assert.equal(sequence.includes('b'), false, `unhealthy proxy must not be selected: ${sequence}`);
  const view = rotator.snapshot().entries.find((entry) => entry.id === 'b');
  assert.equal(view.failures, 1);
  assert.ok(view.score < DEFAULT_PROXY_ROTATION.initialScore);
  assert.equal(view.healthy, true, 'one failure is still usable');
});

test('health: after unhealthyAfterFailures the proxy is benched for cooldownMs and recovers after it', () => {
  let clock = 1_000_000;
  const rotator = makeRotator({ now: () => clock, unhealthyAfterFailures: 2, cooldownMs: 300000, stickyKey: 'p1' });
  rotator.next(); // sticky 'a'
  rotator.markFailed('a');
  rotator.markFailed('a', { reason: 'second failure' });
  assert.equal(rotator.current(), null, 'a benched proxy must lose the sticky assignment');
  assert.equal(rotator.next().id, 'b');

  const benched = rotator.snapshot().entries.find((entry) => entry.id === 'a');
  assert.equal(benched.cooling, true);
  assert.equal(benched.healthy, false);
  assert.ok(benched.cooldownRemainingMs > 0);

  clock += 299999;
  assert.equal(rotator.snapshot().entries.find((entry) => entry.id === 'a').cooling, true);
  clock += 1; // cooldown elapsed
  const recovered = rotator.snapshot().entries.find((entry) => entry.id === 'a');
  assert.equal(recovered.cooling, false);
  assert.equal(recovered.failures, 0, 'a cooled-down proxy gets a clean trial');
  assert.equal(rotator.hasUsable(), true);

  // After the bench the recovered proxy is eligible again. The sticky proxy still wins normally, so
  // exclude both other entries to prove that selection can reach the recovered one.
  const recoveredPick = rotator.next({ exclude: ['b', 'c'], reason: 'probe' });
  assert.equal(recoveredPick.id, 'a', `the recovered proxy should be selectable again, got ${recoveredPick.id}`);
  assert.equal(recoveredPick.sticky, true);
});

test('health: a single-entry pool runs dry, then recovers', () => {
  let clock = 0;
  const rotator = createProxyRotator({
    pool: [{ id: 'only', server: 'http://127.0.0.1:9000' }],
    unhealthyAfterFailures: 1,
    cooldownMs: 1000,
    now: () => clock,
  });
  assert.equal(rotator.next().id, 'only');
  rotator.markFailed('only');
  assert.equal(rotator.hasUsable(), false);
  assert.equal(rotator.next(), null);
  clock = 1000;
  assert.equal(rotator.hasUsable(), true);
  assert.equal(rotator.next().id, 'only');
});

test('health: disabled entries are never selected', () => {
  const rotator = createProxyRotator({
    pool: [
      { id: 'off', server: 'http://127.0.0.1:8001', enabled: false },
      { id: 'on', server: 'http://127.0.0.1:8002' },
    ],
  });
  assert.deepEqual([rotator.next().id, rotator.next().id], ['on', 'on']);
  assert.equal(rotator.snapshot().entries.find((entry) => entry.id === 'off').enabled, false);
});

test('markSuccess: clears failures, cooldown and improves the score', () => {
  let clock = 0;
  const rotator = makeRotator({ now: () => clock, unhealthyAfterFailures: 1, cooldownMs: 5000 });
  rotator.markFailed('a');
  assert.equal(rotator.snapshot().entries.find((entry) => entry.id === 'a').cooling, true);
  const view = rotator.markSuccess('a', { reason: 'page loaded' });
  assert.equal(view.failures, 0);
  assert.equal(view.cooling, false);
  assert.equal(view.cooldownUntil, null);
  assert.equal(view.successes, 1);
  assert.ok(view.score > DEFAULT_PROXY_ROTATION.initialScore - 100);
});

test('credentials: literal, passwordEnv, ${ENV:NAME} and the factory default', () => {
  const rotator = makeRotator({
    env: { FB_PROXY_PASSWORD: 'default-env-secret', MY_PROXY_PW: 'named-env-secret' },
    pool: [
      { id: 'literal', server: 'http://127.0.0.1:8001', username: 'u1', password: LITERAL_SECRET },
      { id: 'named', server: 'http://127.0.0.1:8002', username: 'u2', passwordEnv: 'MY_PROXY_PW' },
      { id: 'placeholder', server: 'http://127.0.0.1:8003', username: 'u3', password: '${ENV:MY_PROXY_PW}' },
      { id: 'defaulted', server: 'http://127.0.0.1:8004', username: 'u4' },
      { id: 'anonymous', server: 'http://127.0.0.1:8005' },
    ],
  });
  assert.deepEqual(rotator.credentials('literal'), {
    server: 'http://127.0.0.1:8001',
    username: 'u1',
    password: LITERAL_SECRET,
  });
  assert.equal(rotator.credentials('named').password, 'named-env-secret');
  assert.equal(rotator.credentials('placeholder').password, 'named-env-secret');
  assert.equal(rotator.credentials('defaulted').password, 'default-env-secret');
  assert.deepEqual(rotator.credentials('anonymous'), { server: 'http://127.0.0.1:8005' });
  assert.equal(rotator.hasCredentials('literal'), true);
  assert.equal(rotator.hasCredentials('anonymous'), false);
  // playwrightProxy is the alias the launcher passes straight into Playwright.
  assert.deepEqual(rotator.playwrightProxy('literal'), rotator.credentials('literal'));
});

test('credentials: a missing password environment variable is an explicit error', () => {
  const rotator = createProxyRotator({
    pool: [{ id: 'p', server: 'http://127.0.0.1:8001', username: 'u', passwordEnv: 'NOT_SET_ANYWHERE' }],
    env: {},
  });
  assert.equal(rotator.hasCredentials('p'), false);
  assert.throws(
    () => rotator.credentials('p'),
    (error) => error instanceof ProxyRotationError && error.code === 'PROXY_CREDENTIAL_MISSING',
  );
  // Selection itself still works: credentials are only resolved when the browser is configured.
  assert.equal(rotator.next().id, 'p');
});

test('secrets never appear in views, snapshots, history or log lines', () => {
  const logger = spyLogger();
  const rotator = makeRotator({
    stickyKey: 'primary',
    logger,
    pool: [
      { id: 'a', server: 'http://127.0.0.1:8001', username: 'user-a', password: LITERAL_SECRET },
      { id: 'b', server: 'http://127.0.0.1:8002', username: 'user-b', passwordEnv: 'FB_PROXY_PASSWORD' },
    ],
    env: { FB_PROXY_PASSWORD: 'env-secret-b-value' },
  });

  rotator.next();
  rotator.next({ exclude: ['a'] });
  rotator.markFailed('b', { reason: 'challenge' });
  rotator.markSuccess('a');
  rotator.credentials('a');
  rotator.credentials('b');
  rotator.releaseSticky();
  rotator.next();
  rotator.reset();

  const serialized = JSON.stringify({
    snapshot: rotator.snapshot(),
    history: rotator.history(),
    views: rotator.snapshot().entries,
    logs: logger.calls,
  });
  assert.equal(serialized.includes(LITERAL_SECRET), false, 'literal proxy password leaked');
  assert.equal(serialized.includes('env-secret-b-value'), false, 'resolved proxy password leaked');
  assert.equal(serialized.includes('FB_PROXY_PASSWORD'), false, 'password environment variable name leaked');
  for (const view of rotator.snapshot().entries) {
    assert.equal(Object.hasOwn(view, 'password'), false);
    assert.equal(Object.hasOwn(view, 'passwordEnv'), false);
  }
  assert.ok(logger.calls.length > 0, 'the rotator should log its decisions');
  assert.ok(logger.calls.every((call) => call.fields === undefined || !JSON.stringify(call.fields).includes('secret')));
});

test('history: records every decision and honours the limit', () => {
  const rotator = makeRotator({ historyLimit: 5, stickyKey: 'p' });
  rotator.next();
  rotator.next({ exclude: ['a'] });
  rotator.markFailed('b', { reason: 'x' });
  rotator.markSuccess('b');
  rotator.releaseSticky();
  rotator.next();
  rotator.next({ exclude: rotator.ids() });
  const history = rotator.history();
  assert.ok(history.length <= 5);
  const events = history.map((entry) => entry.event);
  assert.ok(events.includes('no-proxy'));
  assert.ok(events.every((event) => typeof event === 'string'));
  for (const entry of history) {
    assert.equal(typeof entry.at, 'string');
    assert.ok(entry.proxyId === null || typeof entry.proxyId === 'string');
  }
  assert.equal(rotator.history({ limit: 2 }).length, 2);
});

test('unknown ids are rejected loudly', () => {
  const rotator = makeRotator();
  assert.throws(
    () => rotator.markFailed('no-such-proxy'),
    (error) => error instanceof ProxyRotationError && error.code === 'PROXY_ROTATION_UNKNOWN',
  );
  assert.throws(() => rotator.credentials('nope'), (error) => error.code === 'PROXY_ROTATION_UNKNOWN');
});

test('reset(): clears health, cooldown and stickiness', () => {
  const rotator = makeRotator({ stickyKey: 'p', unhealthyAfterFailures: 1 });
  rotator.next();
  rotator.markFailed('a');
  // A benched proxy loses its sticky assignment immediately.
  assert.equal(rotator.current(), null);
  assert.equal(rotator.hasUsable(), true);
  const changed = rotator.reset();
  assert.equal(changed, 1);
  assert.equal(rotator.current(), null);
  assert.equal(rotator.snapshot().entries.find((entry) => entry.id === 'a').failures, 0);
  assert.equal(rotator.next().id, 'a');
});

test('pool validation: every malformed entry is refused at construction', () => {
  const cases = [
    { pool: null },
    { pool: 'nope' },
    { pool: [] },
    { pool: [{ id: 'x' }] },
    { pool: [{ id: 'x', server: 'ftp://127.0.0.1:21' }] },
    { pool: [{ id: 'x', server: 'http://127.0.0.1' }] },
    { pool: [{ id: 'x', server: 'http://user:pass@127.0.0.1:8080' }] },
    { pool: [{ id: 'x', server: 'not a url' }] },
    { pool: [{ id: 'bad id!', server: 'http://127.0.0.1:8080' }] },
    { pool: [{ id: 'x', server: 'http://127.0.0.1:8080', enabled: 'yes' }] },
    { pool: ['nope'] },
    { pool: [{ id: 'dup', server: 'http://127.0.0.1:1' }, { id: 'dup', server: 'http://127.0.0.1:2' }] },
  ];
  for (const options of cases) {
    assert.throws(
      () => createProxyRotator(options),
      (error) => error instanceof ProxyRotationError && error.code === 'PROXY_ROTATION_INVALID',
      `expected PROXY_ROTATION_INVALID for ${JSON.stringify(options)}`,
    );
  }
});

test('normalizeProxyEntry: normalises socks5h and keeps the host/port only', () => {
  const entry = normalizeProxyEntry({ server: 'socks5h://Proxy.Example.NET:1080' }, 0, { initialScore: 100 });
  assert.equal(entry.server, 'socks5h://proxy.example.net:1080');
  assert.equal(entry.id, 'proxy-1');
  assert.equal(entry.enabled, true);
});

test('createProxyRotatorFromConfig: uses the shared pool, then the profile proxy, then null', () => {
  const config = {
    proxyPool: [
      { id: 'pool-1', server: 'http://127.0.0.1:8100', enabled: true },
      { id: 'pool-2', server: 'http://127.0.0.1:8101', enabled: true },
    ],
    daemon: { cooldownMs: 1234 },
  };
  const fromPool = createProxyRotatorFromConfig(config, { profile: { name: 'primary' } });
  assert.equal(fromPool.stickyKey, 'primary');
  assert.deepEqual(fromPool.ids(), ['pool-1', 'pool-2']);
  assert.equal(fromPool.snapshot().cooldownMs, 1234);

  const fromProfile = createProxyRotatorFromConfig(
    { proxyPool: [], daemon: {} },
    { profile: { name: 'backup', proxy: { server: 'http://127.0.0.1:8200', username: 'u' } }, env: {} },
  );
  assert.deepEqual(fromProfile.ids(), ['profile-proxy']);
  assert.equal(fromProfile.stickyKey, 'backup');

  assert.equal(createProxyRotatorFromConfig({ proxyPool: [] }, { profile: { name: 'direct', proxy: null } }), null);
});

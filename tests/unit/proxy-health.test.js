/**
 * Unit tests for `src/daemon/proxy-health.js`.
 *
 * The probe path is exercised with an injected `requestFactory`, so no network is touched. The
 * scoring/ranking rules are pure and asserted directly.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_MIN_SCORE,
  FAILED_SCORE,
  UNPROBED_SCORE,
  createProxyHealthStore,
  parseEgressIp,
  probeProxy,
  pruneProxyHealth,
  rankProxies,
  scoreProxy,
} from '../../src/daemon/proxy-health.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fb-proxy-health-'));
}

function fakeRequestFactory(body, { status = 200, fail = false } = {}) {
  return async () => ({
    get: async () => {
      if (fail) throw new Error('proxy refused');
      return {
        status: () => status,
        text: async () => body,
      };
    },
    dispose: async () => {},
  });
}

test('parseEgressIp accepts JSON ip, ip_address, query and a bare address', () => {
  assert.equal(parseEgressIp('{"ip":"203.0.113.10"}'), '203.0.113.10');
  assert.equal(parseEgressIp('{"ip_address":"198.51.100.7"}'), '198.51.100.7');
  assert.equal(parseEgressIp('{"query":"1.2.3.4"}'), '1.2.3.4');
  assert.equal(parseEgressIp('1.2.3.4'), '1.2.3.4');
  assert.equal(parseEgressIp('not-an-ip'), null);
  assert.equal(parseEgressIp(''), null);
});

test('scoreProxy: healthy fast probe scores 1', () => {
  const { score, reasons } = scoreProxy({ ok: true, latencyMs: 300, egressIp: '203.0.113.10', status: 200 });
  assert.equal(score, 1);
  assert.deepEqual(reasons, ['healthy']);
});

test('scoreProxy: a failed probe scores 0', () => {
  assert.equal(scoreProxy({ ok: false }).score, FAILED_SCORE);
  assert.equal(scoreProxy(null).score, FAILED_SCORE);
});

test('scoreProxy: high latency, HTTP errors and missing egress lose points', () => {
  const slow = scoreProxy({ ok: true, latencyMs: 5000, egressIp: '203.0.113.10', status: 200 });
  assert.ok(slow.score < 0.6, `slow score ${slow.score}`);
  assert.ok(slow.reasons.some((reason) => reason.startsWith('slow:')));

  const httpError = scoreProxy({ ok: true, latencyMs: 200, egressIp: '203.0.113.10', status: 429 });
  assert.ok(httpError.score <= 0.5);
  assert.ok(httpError.reasons.includes('http-429'));

  const noIp = scoreProxy({ ok: true, latencyMs: 200, egressIp: null, status: 200 });
  assert.ok(noIp.score < 1);
  assert.ok(noIp.reasons.includes('no-egress-ip'));
});

test('scoreProxy: an egress outside allowedPublicIps is a leak', () => {
  const { score, reasons } = scoreProxy(
    { ok: true, latencyMs: 200, egressIp: '198.51.100.7', status: 200 },
    { allowedPublicIps: ['203.0.113.10'] },
  );
  assert.ok(score <= 0.45, `leak score ${score}`);
  assert.ok(reasons.some((reason) => reason.startsWith('egress-not-allowed:198.51.100.7')));
});

test('probeProxy returns ok + egress through an injected request factory', async () => {
  const result = await probeProxy(
    { server: 'http://127.0.0.1:9999', username: 'u', password: 'p' },
    { probeUrl: 'http://127.0.0.1/ip', requestFactory: fakeRequestFactory('{"ip":"203.0.113.10"}') },
  );
  assert.equal(result.ok, true);
  assert.equal(result.egressIp, '203.0.113.10');
  assert.equal(result.status, 200);
  assert.equal(result.score, 1);
  assert.equal(result.proxy, 'http://127.0.0.1:9999');
});

test('probeProxy reports a fatal probe error instead of throwing', async () => {
  const result = await probeProxy(
    { server: 'http://127.0.0.1:9999' },
    { probeUrl: 'http://127.0.0.1/ip', requestFactory: fakeRequestFactory('', { fail: true }) },
  );
  assert.equal(result.ok, false);
  assert.equal(result.score, 0);
  assert.equal(result.reasons[0], 'probe-error');
  assert.match(result.error, /proxy refused/);
});

test('probeProxy rejects an invalid proxy object', async () => {
  const result = await probeProxy({}, { requestFactory: fakeRequestFactory('{}') });
  assert.equal(result.ok, false);
  assert.equal(result.reasons[0], 'invalid-proxy');
});

test('health store persists records and rankProxies orders healthy first', () => {
  const dir = tempDir();
  const store = createProxyHealthStore(dir);
  store.record({ proxy: 'http://a:1', ok: true, score: 0.95, egressIp: '203.0.113.10', checkedAt: new Date().toISOString() });
  store.record({ proxy: 'http://b:1', ok: false, score: 0, checkedAt: new Date().toISOString() });
  store.record({ proxy: 'http://c:1', ok: true, score: 0.9, egressIp: '203.0.113.11', checkedAt: new Date().toISOString() });

  assert.equal(store.get('http://a:1').score, 0.95);
  assert.equal(store.all().length, 3);

  const ranked = rankProxies(
    [{ id: 'b', server: 'http://b:1' }, { id: 'a', server: 'http://a:1' }, { id: 'c', server: 'http://c:1' }, { id: 'u', server: 'http://u:1' }],
    { store, minScore: DEFAULT_MIN_SCORE },
  );
  assert.deepEqual(ranked.map((entry) => entry.proxy.id), ['a', 'c', 'u', 'b']);
  assert.equal(ranked[0].healthy, true);
  assert.equal(ranked[3].healthy, false);
  assert.equal(ranked[2].score, UNPROBED_SCORE);
});

test('pruneProxyHealth removes stale records only', () => {
  const dir = tempDir();
  const store = createProxyHealthStore(dir);
  store.record({ proxy: 'http://old:1', ok: true, score: 1, checkedAt: new Date(Date.now() - 30 * 86400000).toISOString() });
  store.record({ proxy: 'http://new:1', ok: true, score: 1, checkedAt: new Date().toISOString() });

  const removed = pruneProxyHealth(dir, { retainDays: 7, now: Date.now() });
  assert.equal(removed, 1);
  assert.equal(store.all().length, 1);
  assert.equal(store.all()[0].proxy, 'http://new:1');
});

test('a corrupt health file is treated as empty, not fatal', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'proxy-health.json'), '{broken');
  const store = createProxyHealthStore(dir);
  assert.deepEqual(store.all(), []);
});
/**
 * Unit tests for `src/daemon/risk-ledger.js`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_HALF_LIFE_HOURS,
  MAX_LEDGER_ENTRIES,
  RISK_THRESHOLDS,
  createRiskLedger,
  scoreRisk,
  suggestAction,
} from '../../src/daemon/risk-ledger.js';

const HOUR = 3600000;
const NOW = Date.parse('2026-11-27T12:00:00Z');

function entry(hoursAgo, overrides = {}) {
  return { at: new Date(NOW - hoursAgo * HOUR).toISOString(), kind: 'captcha', weight: 1, ...overrides };
}

test('suggestAction maps thresholds to actions', () => {
  assert.equal(suggestAction(0), 'continue');
  assert.equal(suggestAction(RISK_THRESHOLDS.slow), 'slow');
  assert.equal(suggestAction(RISK_THRESHOLDS.cool), 'cool');
  assert.equal(suggestAction(RISK_THRESHOLDS.rotate), 'rotate');
  assert.equal(suggestAction(1), 'rotate');
  assert.equal(suggestAction(Number.NaN), 'continue');
});

test('scoreRisk decays with the half-life', () => {
  const fresh = scoreRisk([entry(0)], { now: NOW, halfLifeHours: 24 });
  const dayOld = scoreRisk([entry(24)], { now: NOW, halfLifeHours: 24 });
  const twoDays = scoreRisk([entry(48)], { now: NOW, halfLifeHours: 24 });
  assert.ok(fresh.score > dayOld.score);
  assert.ok(dayOld.score > twoDays.score);
  assert.ok(Math.abs(dayOld.score - fresh.score / 2) < 0.01, `${dayOld.score} vs ${fresh.score}`);
  assert.equal(fresh.samples, 1);
  assert.equal(fresh.kinds.captcha, 1);
});

test('four recent events saturate the score at 1', () => {
  const { score } = scoreRisk([entry(0), entry(1), entry(2), entry(3)], { now: NOW, halfLifeHours: DEFAULT_HALF_LIFE_HOURS });
  assert.equal(score, 1);
});

test('the filter selects one identity', () => {
  const entries = [
    entry(1, { profile: 'a', proxy: 'http://p1:1', seed: 's1' }),
    entry(1, { profile: 'b', proxy: 'http://p2:1', seed: 's2' }),
  ];
  const a = scoreRisk(entries, { now: NOW, filter: (item) => item.profile === 'a' });
  const b = scoreRisk(entries, { now: NOW, filter: (item) => item.profile === 'b' });
  assert.equal(a.samples, 1);
  assert.equal(b.samples, 1);
  assert.equal(scoreRisk(entries, { now: NOW, filter: () => false }).samples, 0);
});

test('ledger persists entries, scores per identity and summarises', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-risk-'));
  const ledger = createRiskLedger(dir);
  ledger.record({ at: new Date(NOW - HOUR).toISOString(), profile: 'a', proxy: 'http://p1:1', seed: 's1', kind: 'checkpoint', confidence: 0.97 });
  ledger.record({ at: new Date(NOW).toISOString(), profile: 'a', proxy: 'http://p1:1', seed: 's1', kind: 'captcha', confidence: 0.9 });
  ledger.record({ at: new Date(NOW).toISOString(), profile: 'b', proxy: 'http://p2:1', seed: 's2', kind: 'temporary-block' });

  const all = ledger.score({ now: NOW });
  assert.equal(all.samples, 3);
  assert.equal(all.score > 0, true);

  const a = ledger.score({ now: NOW, profile: 'a' });
  assert.equal(a.samples, 2);
  assert.equal(a.kinds.checkpoint, 1);
  assert.equal(a.kinds.captcha, 1);

  const summary = ledger.summary({ now: NOW });
  assert.equal(summary.entries, 3);
  assert.deepEqual(summary.byProfile.map((row) => row.profile).sort(), ['a', 'b']);
  assert.equal(summary.byProxy.length, 2);
});

test('ledger bounds its size and prunes by age', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-risk-'));
  const ledger = createRiskLedger(dir);
  for (let i = 0; i < 10; i += 1) {
    ledger.record({ at: new Date(NOW - i * HOUR).toISOString(), profile: 'a', kind: 'captcha' });
  }
  assert.equal(ledger.load().entries.length, 10);

  const removed = ledger.prune({ retainDays: 0.01, now: NOW });
  assert.ok(removed > 0, `removed ${removed}`);
  const remaining = ledger.load().entries;
  assert.ok(remaining.length <= MAX_LEDGER_ENTRIES);
  assert.ok(remaining.every((item) => Date.parse(item.at) >= NOW - 0.01 * 86400000));
});

test('an invalid event is ignored and a corrupt file degrades to empty', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-risk-'));
  fs.writeFileSync(path.join(dir, 'risk-ledger.json'), '{oops');
  const ledger = createRiskLedger(dir);
  assert.equal(ledger.record(null), null);
  assert.equal(ledger.record({ at: 'not-a-date', kind: 'captcha' }).at !== undefined, true);
  assert.equal(ledger.load().entries.length, 1);
});
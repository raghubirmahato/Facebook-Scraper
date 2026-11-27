/**
 * Unit tests for `src/session/warmup.js` (account age ramp + trust scoring + persistence).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MIN_TRUST,
  applyChallenge,
  applySuccess,
  computeWarmup,
  createTrustState,
  effectiveBudget,
  loadTrustState,
  normalizeWarmupConfig,
  recoverTrust,
  saveTrustState,
} from '../../src/session/warmup.js';

const DAY = 86400000;
const NOW = Date.parse('2026-11-27T12:00:00Z');

test('normalizeWarmupConfig clamps invalid values and disables by default', () => {
  const cfg = normalizeWarmupConfig({});
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.warmupDays, 14);
  assert.ok(cfg.minBudgetFactor > 0 && cfg.minBudgetFactor < 1);
  const clamped = normalizeWarmupConfig({ warmupDays: 0, minBudgetFactor: 5, challengeDecay: 0, recoveryPerDay: 2 });
  assert.equal(clamped.warmupDays, 1);
  assert.equal(clamped.minBudgetFactor, 1);
  assert.ok(clamped.challengeDecay >= 0.05);
  assert.equal(clamped.recoveryPerDay, 1);
});

test('unbeknownst creation date means fully warm', () => {
  const warmup = computeWarmup(null, { now: NOW });
  assert.equal(warmup.known, false);
  assert.equal(warmup.ramp, 1);
  assert.equal(warmup.phase, 'warm');
});

test('a brand-new account ramps from minBudgetFactor to 1 over warmupDays', () => {
  const created = new Date(NOW - 0.5 * DAY).toISOString();
  const cold = computeWarmup(created, { now: NOW, warmupDays: 14, minBudgetFactor: 0.1 });
  assert.equal(cold.phase, 'cold');
  assert.ok(cold.ramp >= 0.1 && cold.ramp < 0.2, `ramp ${cold.ramp}`);

  const mid = computeWarmup(new Date(NOW - 10 * DAY).toISOString(), { now: NOW, warmupDays: 14, minBudgetFactor: 0.1 });
  assert.equal(mid.phase, 'warming');
  assert.ok(mid.ramp > 0.6 && mid.ramp < 0.9, `ramp ${mid.ramp}`);

  const warm = computeWarmup(new Date(NOW - 20 * DAY).toISOString(), { now: NOW, warmupDays: 14, minBudgetFactor: 0.1 });
  assert.equal(warm.phase, 'warm');
  assert.equal(warm.ramp, 1);
});

test('effectiveBudget multiplies base budget by ramp and trust', () => {
  const { budget, factor } = effectiveBudget({ baseBudget: 100, warmup: { ramp: 0.5 }, trust: 0.5 });
  assert.equal(budget, 25);
  assert.equal(factor, 0.25);
  assert.equal(effectiveBudget({ baseBudget: 100, warmup: null, trust: 1 }).budget, 100);
});

test('challenges multiply trust down and never below the floor', () => {
  let state = createTrustState('p', { trust: 1, now: NOW });
  state = applyChallenge(state, { now: NOW, decay: 0.5 });
  assert.equal(state.trust, 0.5);
  assert.equal(state.challenges, 1);
  state = applyChallenge(state, { now: NOW, decay: 0.5 });
  state = applyChallenge(state, { now: NOW, decay: 0.5 });
  state = applyChallenge(state, { now: NOW, decay: 0.5 });
  state = applyChallenge(state, { now: NOW, decay: 0.5 });
  assert.ok(state.trust >= MIN_TRUST);
  assert.equal(state.challenges, 5);
});

test('trust recovers per elapsed day, not within the same day', () => {
  let state = createTrustState('p', { trust: 0.2, now: NOW });
  state = recoverTrust(state, { now: NOW, perDay: 0.1 });
  assert.equal(state.trust, 0.2, 'first call initialises lastRecoveryAt without recovering');

  state = recoverTrust(state, { now: NOW + 3 * DAY, perDay: 0.1 });
  assert.ok(Math.abs(state.trust - 0.5) < 1e-9, `trust ${state.trust}`);
  assert.ok(state.trust <= 1);
});

test('applySuccess nudges trust up and counts actions', () => {
  let state = createTrustState('p', { trust: 0.5, now: NOW });
  state = applySuccess(state, { now: NOW, actions: 12 });
  assert.ok(state.trust > 0.5);
  assert.equal(state.totalActions, 12);
});

test('trust state persists atomically and reloads', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-trust-'));
  let state = createTrustState('primary', { trust: 0.4, now: NOW });
  state = applyChallenge(state, { now: NOW, decay: 0.5 });
  saveTrustState(dir, 'primary', state, { now: NOW });

  const loaded = loadTrustState(dir, 'primary');
  assert.equal(loaded.profile, 'primary');
  assert.equal(loaded.trust, 0.2);
  assert.equal(loaded.challenges, 1);
});

test('a corrupt trust file falls back to a fresh state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-trust-'));
  fs.writeFileSync(path.join(dir, 'trust.json'), '{nope');
  const loaded = loadTrustState(dir, 'primary');
  assert.equal(loaded.trust, 1);
  assert.equal(loaded.challenges, 0);
});
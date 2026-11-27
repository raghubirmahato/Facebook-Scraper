/**
 * Unit tests for `src/human/schedule.js` and `src/daemon/pacing.js`.
 *
 * Scheduling decisions control when a live account is allowed to act, so they are asserted against a
 * fixed clock and injected randomness — no sleeping, no flakiness.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  dwellMs,
  isActiveWindow,
  minutesOfDay,
  msUntilActive,
  normalizeScheduleConfig,
  parseClock,
  planSession,
} from '../../src/human/schedule.js';
import { createSessionState, planCycle, MAX_SLEEP_MS } from '../../src/daemon/pacing.js';

/** Fixed UTC timestamp: 2026-11-27 12:00 UTC (720 minutes). */
const NOON_UTC = Date.parse('2026-11-27T12:00:00Z');

test('parseClock accepts valid 24h times and rejects junk', () => {
  assert.equal(parseClock('08:30'), 510);
  assert.equal(parseClock('00:00'), 0);
  assert.equal(parseClock('23:59'), 1439);
  assert.equal(parseClock('24:00'), null);
  assert.equal(parseClock('8:5'), null);
  assert.equal(parseClock(null), null);
});

test('normalizeScheduleConfig validates and defaults', () => {
  const cfg = normalizeScheduleConfig({});
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.activeStart, 510);
  assert.equal(cfg.activeEnd, 1380);
  assert.ok(cfg.sessionMaxMinutes >= cfg.sessionMinMinutes);
  const clamped = normalizeScheduleConfig({ sessionMinMinutes: 2, sessionMaxMinutes: 1, idleBrowseProbability: 5 });
  assert.equal(clamped.sessionMinMinutes, 5);
  assert.equal(clamped.sessionMaxMinutes, 5);
  assert.equal(clamped.idleBrowseProbability, 1);
});

test('minutesOfDay honours the configured timezone', () => {
  const utc = minutesOfDay(NOON_UTC, 'UTC');
  const kathmandu = minutesOfDay(NOON_UTC, 'Asia/Katmandu');
  assert.equal(utc, 720);
  // Asia/Katmandu is UTC+5:45 -> 12:00 UTC = 17:45 local.
  assert.equal(kathmandu, 17 * 60 + 45);
});

test('isActiveWindow handles a normal window and a midnight-wrapping one', () => {
  const normal = normalizeScheduleConfig({ enabled: true, activeStart: '08:00', activeEnd: '18:00', timezone: 'UTC' });
  assert.equal(isActiveWindow(Date.parse('2026-11-27T09:00:00Z'), normal), true);
  assert.equal(isActiveWindow(Date.parse('2026-11-27T19:00:00Z'), normal), false);

  const wrapped = normalizeScheduleConfig({ enabled: true, activeStart: '22:00', activeEnd: '06:00', timezone: 'UTC' });
  assert.equal(isActiveWindow(Date.parse('2026-11-27T23:30:00Z'), wrapped), true);
  assert.equal(isActiveWindow(Date.parse('2026-11-27T03:00:00Z'), wrapped), true);
  assert.equal(isActiveWindow(Date.parse('2026-11-27T12:00:00Z'), wrapped), false);
});

test('a disabled schedule is always active; msUntilActive is capped and positive', () => {
  const disabled = normalizeScheduleConfig({ enabled: false });
  assert.equal(isActiveWindow(Date.now(), disabled), true);
  assert.equal(msUntilActive(Date.now(), disabled), 0);

  const cfg = normalizeScheduleConfig({ enabled: true, activeStart: '08:00', activeEnd: '18:00', timezone: 'UTC' });
  const outside = Date.parse('2026-11-27T20:00:00Z');
  const wait = msUntilActive(outside, cfg);
  assert.ok(wait > 0 && wait <= 12 * 3600000, `wait ${wait}`);
});

test('planSession is deterministic for a fixed rand and respects bounds', () => {
  const cfg = normalizeScheduleConfig({ enabled: true, sessionMinMinutes: 10, sessionMaxMinutes: 20, idleBrowseProbability: 1 });
  const plan = planSession(cfg, () => 0.5);
  assert.equal(plan.sessionMs, 15 * 60000);
  assert.equal(plan.idleBrowse, true);
  assert.equal(plan.scroll, true);
  assert.ok(plan.idleMs >= cfg.idleBrowseMinMs && plan.idleMs <= cfg.idleBrowseMaxMs);
  assert.equal(dwellMs(() => 0) >= 1500, true);
});

test('planCycle: budget exhausted forces cover browsing', () => {
  const decision = planCycle({ now: NOON_UTC, budget: 0, schedule: normalizeScheduleConfig({}), session: createSessionState(NOON_UTC) });
  assert.equal(decision.action, 'cover');
  assert.equal(decision.reason, 'budget-exhausted');
});

test('planCycle: outside the window sleeps, capped for responsiveness', () => {
  const decision = planCycle({
    now: NOON_UTC,
    budget: 100,
    outsideWindow: true,
    msUntilWindow: 6 * 3600000,
    schedule: normalizeScheduleConfig({}),
    session: createSessionState(NOON_UTC),
  });
  assert.equal(decision.action, 'sleep');
  assert.equal(decision.reason, 'outside-active-window');
  assert.equal(decision.sleepMs, MAX_SLEEP_MS);
});

test('planCycle: an expired session ends and a fresh plan starts next time', () => {
  const session = { startedAt: NOON_UTC - 10 * 60000, endsAt: NOON_UTC - 60000, plannedMs: 9 * 60000, createdAt: NOON_UTC - 700000 };
  const decision = planCycle({ now: NOON_UTC, budget: 100, schedule: normalizeScheduleConfig({}), session });
  assert.equal(decision.action, 'sleep');
  assert.equal(decision.reason, 'session-complete');
  assert.equal(decision.session.startedAt, null);
});

test('planCycle: cover probability is honoured and harvest is the default', () => {
  const schedule = normalizeScheduleConfig({ idleBrowseProbability: 1 });
  const cover = planCycle({ now: NOON_UTC, budget: 100, schedule, session: createSessionState(NOON_UTC), rand: () => 0.5 });
  assert.equal(cover.action, 'cover');

  const harvestSchedule = normalizeScheduleConfig({ idleBrowseProbability: 0 });
  const harvest = planCycle({ now: NOON_UTC, budget: 100, schedule: harvestSchedule, session: createSessionState(NOON_UTC), rand: () => 0.5 });
  assert.equal(harvest.action, 'harvest');
  assert.ok(harvest.session.startedAt !== null);
  assert.ok(harvest.session.endsAt > NOON_UTC);
});
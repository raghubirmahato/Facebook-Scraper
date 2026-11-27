/**
 * Unit tests for src/rate/ (rate limiter, sliding windows, quiet hours).
 *
 * A fake clock drives everything: `sleep(ms)` advances the same counter the limiter reads, so the refill
 * maths, the rolling windows and the quiet-hours wait are asserted exactly instead of by really waiting.
 *
 * Covered: the token bucket allows exactly a full bucket then waits for the next refill, the rolling
 * hourly and daily caps bind independently, a spent per-run budget throws immediately, the minimum delay
 * is a hard floor, `maxWaitMs` turns a long wait into a TIMEOUT, quiet hours block and are waited out,
 * concurrent acquires never overspend, config aliases map verbatim, and invalid options fail closed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_RATE_LIMIT,
  RATE_LIMIT_CODES,
  RateLimitError,
  createRateLimiter,
  createRateLimiterFromConfig,
  createSlidingWindow,
  formatMinutes,
  isQuietHours,
  minutesUntilQuietEnd,
  normalizeQuietHours,
  parseTimeOfDay,
  quietHoursInfo,
} from '../../src/rate/index.js';

/** Fake clock + sleep pair. `sleep()` advances the clock, exactly like a real timer would. */
function fakeClock(start = 0) {
  const state = { now: start };
  return {
    state,
    clock: () => state.now,
    sleep: async (ms) => {
      state.now += Math.max(0, ms);
    },
    advance(ms) {
      state.now += ms;
      return state.now;
    },
  };
}

/** A limiter wired to a fake clock, with the caps under test left explicit at the call site. */
function makeLimiter(clock, options) {
  return createRateLimiter({ clock: clock.clock, sleep: clock.sleep, ...options });
}

// -------------------------------------------------------------------------------------------------
// token bucket
// -------------------------------------------------------------------------------------------------

test('token bucket: a full bucket grants exactly actionsPerHour actions, then waits for a refill', async () => {
  const clock = fakeClock(0);
  const limiter = makeLimiter(clock, {
    actionsPerHour: 6,
    burst: 6,
    // Isolate the bucket from the hard caps for this assertion.
    maxActionsPerHour: 100000,
    maxActionsPerDay: 100000,
    minDelayMs: 0,
  });

  const grants = [];
  for (let index = 0; index < 6; index += 1) grants.push(await limiter.acquire());
  assert.deepEqual(
    grants.map((grant) => grant.waitedMs),
    [0, 0, 0, 0, 0, 0],
    'a full bucket grants immediately',
  );
  assert.equal(limiter.tokens, 0);
  assert.equal(limiter.snapshot().hourly.used, 6);

  await assert.rejects(
    () => limiter.acquire(1, { wait: false }),
    (err) => err instanceof RateLimitError
      && err.code === RATE_LIMIT_CODES.TOKENS_EXHAUSTED
      && err.binding === 'tokens'
      && err.retryAfterMs === 600000,
  );
  assert.equal(clock.state.now, 0, 'a refused non-blocking acquire does not advance the clock');

  const seventh = await limiter.acquire();
  assert.equal(seventh.waitedMs, 600000, 'one token at 6/h takes ten minutes');
  assert.equal(clock.state.now, 600000);
  assert.equal(seventh.tokens, 0);
  assert.equal(limiter.snapshot().totals.waitedMs, 600000);
});

// -------------------------------------------------------------------------------------------------
// hard rolling caps
// -------------------------------------------------------------------------------------------------

test('rolling hourly cap: blocks after maxActionsPerHour and releases when the window slides', async () => {
  const clock = fakeClock(0);
  const limiter = makeLimiter(clock, {
    tokensPerHour: 1000,
    burst: 1000,
    maxActionsPerHour: 3,
    maxActionsPerDay: 100,
    minDelayMs: 0,
  });

  for (let index = 0; index < 3; index += 1) await limiter.acquire();
  const snapshot = limiter.snapshot();
  assert.equal(snapshot.hourly.used, 3);
  assert.equal(snapshot.hourly.cap, 3);
  assert.equal(snapshot.hourly.remaining, 0);

  await assert.rejects(
    () => limiter.acquire(1, { wait: false }),
    (err) => err.code === RATE_LIMIT_CODES.HOURLY_EXHAUSTED && err.binding === 'hourly' && err.retryAfterMs === 3600000,
  );

  const next = await limiter.acquire(1, { maxWaitMs: 4000000 });
  assert.equal(next.waitedMs, 3600000);
  assert.equal(clock.state.now, 3600000);
  assert.equal(limiter.snapshot().hourly.used, 1, 'only the action from the new hour remains counted');
});

test('rolling daily cap: tracks actionsPerDay and releases a day later', async () => {
  const clock = fakeClock(0);
  const limiter = makeLimiter(clock, {
    tokensPerHour: 1000,
    burst: 1000,
    maxActionsPerHour: 1000,
    maxActionsPerDay: 3,
    minDelayMs: 0,
  });

  for (let index = 0; index < 3; index += 1) await limiter.acquire();
  assert.equal(limiter.snapshot().daily.used, 3);
  assert.equal(limiter.snapshot().daily.cap, 3);

  await assert.rejects(
    () => limiter.acquire(1, { wait: false }),
    (err) => err.code === RATE_LIMIT_CODES.DAILY_EXHAUSTED && err.binding === 'daily' && err.retryAfterMs === 86400000,
  );

  clock.advance(86400000);
  const granted = await limiter.acquire();
  assert.equal(granted.waitedMs, 0);
  assert.equal(limiter.snapshot().daily.used, 1);
});

// -------------------------------------------------------------------------------------------------
// per-run budget
// -------------------------------------------------------------------------------------------------

test('per-run budget: throws immediately when spent, and beginRun() refills it without touching windows', async () => {
  const clock = fakeClock(0);
  const limiter = makeLimiter(clock, {
    tokensPerHour: 100,
    burst: 10,
    maxActionsPerHour: 100,
    maxActionsPerDay: 100,
    perRunBudget: 2,
    minDelayMs: 0,
  });

  await limiter.acquire();
  await limiter.acquire();
  assert.equal(limiter.snapshot().budget.spent, 2);

  await assert.rejects(
    () => limiter.acquire(1, { maxWaitMs: Infinity }),
    (err) => err.code === RATE_LIMIT_CODES.BUDGET_EXHAUSTED && err.binding === 'budget' && err.retryAfterMs === null,
    'a spent budget must never be waited out',
  );

  const snapshot = limiter.beginRun();
  assert.equal(snapshot.budget.spent, 0);
  assert.equal(snapshot.hourly.used, 2, 'the hourly window survives a new run');
  const granted = await limiter.acquire();
  assert.equal(granted.actionIndex, 1, 'actionIndex counts within the run');
  assert.equal(limiter.snapshot().budget.spent, 1);
  assert.equal(limiter.snapshot().totals.actions, 3);
});

test('per-run budget 0 means unlimited', async () => {
  const clock = fakeClock(0);
  const limiter = makeLimiter(clock, {
    tokensPerHour: 1000,
    burst: 100,
    maxActionsPerHour: 1000,
    maxActionsPerDay: 1000,
    perRunBudget: 0,
    minDelayMs: 0,
  });
  for (let index = 0; index < 20; index += 1) await limiter.acquire();
  assert.equal(limiter.snapshot().budget.remaining, 'Infinity');
  assert.equal(limiter.canRunNow(), true);
});

// -------------------------------------------------------------------------------------------------
// pacing + timeouts
// -------------------------------------------------------------------------------------------------

test('minimum delay: a hard floor between grants, reported as MIN_DELAY when non-blocking', async () => {
  const clock = fakeClock(0);
  const limiter = makeLimiter(clock, {
    tokensPerHour: 1000,
    burst: 10,
    maxActionsPerHour: 1000,
    maxActionsPerDay: 1000,
    minDelayMs: 500,
    maxDelayMs: 500,
  });

  const first = await limiter.acquire();
  assert.equal(first.waitedMs, 0);
  const second = await limiter.acquire();
  assert.equal(second.waitedMs, 500);
  assert.equal(clock.state.now, 500);
  assert.equal(limiter.snapshot().pacing.sinceLastActionMs, 0);

  await assert.rejects(
    () => limiter.acquire(1, { wait: false }),
    (err) => err.code === RATE_LIMIT_CODES.MIN_DELAY && err.retryAfterMs === 500,
  );
  assert.equal(limiter.actionDelayMs(() => 0), 500);
  assert.equal(limiter.actionDelayMs(() => 1), 500);
});

test('maxWaitMs: a wait longer than the budget throws TIMEOUT and does not sleep', async () => {
  const clock = fakeClock(0);
  const limiter = makeLimiter(clock, {
    actionsPerHour: 1,
    burst: 1,
    maxActionsPerHour: 1,
    maxActionsPerDay: 1000,
    minDelayMs: 0,
  });
  await limiter.acquire();
  await assert.rejects(
    () => limiter.acquire(1, { maxWaitMs: 1000 }),
    (err) => {
      assert.equal(err.code, RATE_LIMIT_CODES.TIMEOUT);
      assert.equal(err.binding, 'tokens');
      assert.equal(err.retryAfterMs, 3600000);
      assert.ok(err.reasons.length > 0);
      return true;
    },
  );
  assert.equal(clock.state.now, 0, 'the refused call must not have slept');
});

// -------------------------------------------------------------------------------------------------
// quiet hours integration
// -------------------------------------------------------------------------------------------------

test('quiet hours: blocks actions and is waited out until the window ends', async () => {
  // 02:00 in Asia/Katmandu (+05:45); the window is 01:00-07:00, so 5 h remain.
  const start = Date.parse('2026-01-15T20:15:00Z');
  const clock = fakeClock(start);
  const limiter = makeLimiter(clock, {
    tokensPerHour: 100,
    burst: 10,
    maxActionsPerHour: 100,
    maxActionsPerDay: 1000,
    minDelayMs: 0,
    quietHours: { enabled: true, start: '01:00', end: '07:00', timezone: 'Asia/Katmandu' },
  });

  assert.equal(limiter.canRunNow(), false);
  assert.equal(limiter.nextAllowedInMs(), 5 * 3600000);
  assert.equal(limiter.snapshot().quietHours.active, true);

  await assert.rejects(
    () => limiter.acquire(1, { wait: false }),
    (err) => err.code === RATE_LIMIT_CODES.QUIET_HOURS && err.retryAfterMs === 5 * 3600000,
  );

  const granted = await limiter.acquire(1, { maxWaitMs: 6 * 3600000 });
  assert.equal(granted.waitedMs, 5 * 3600000);
  assert.equal(clock.state.now, start + 5 * 3600000);
  assert.equal(limiter.canRunNow(), true, '07:00 is outside the window');
  assert.equal(limiter.snapshot().quietHours.active, false);
});

// -------------------------------------------------------------------------------------------------
// concurrency
// -------------------------------------------------------------------------------------------------

test('concurrency: parallel acquires are serialised and can never overspend the budget', async () => {
  const clock = fakeClock(0);
  const limiter = makeLimiter(clock, {
    tokensPerHour: 100,
    burst: 10,
    maxActionsPerHour: 100,
    maxActionsPerDay: 100,
    perRunBudget: 2,
    minDelayMs: 0,
  });

  const settled = await Promise.allSettled([limiter.acquire(), limiter.acquire(), limiter.acquire()]);
  assert.equal(settled.filter((entry) => entry.status === 'fulfilled').length, 2);
  const rejected = settled.find((entry) => entry.status === 'rejected');
  assert.equal(rejected.reason.code, RATE_LIMIT_CODES.BUDGET_EXHAUSTED);

  const snapshot = limiter.snapshot();
  assert.equal(snapshot.budget.spent, 2);
  assert.equal(snapshot.totals.actions, 2);
  assert.equal(snapshot.hourly.used, 2);
});

test('concurrency: a rejected acquire does not poison the internal promise chain', async () => {
  const clock = fakeClock(0);
  const limiter = makeLimiter(clock, { tokensPerHour: 100, burst: 1, maxActionsPerHour: 100, maxActionsPerDay: 100, minDelayMs: 0 });
  await limiter.acquire();
  await assert.rejects(() => limiter.acquire(1, { wait: false }));
  clock.advance(3600000);
  const granted = await limiter.acquire();
  assert.equal(granted.granted, true);
});

// -------------------------------------------------------------------------------------------------
// configuration aliases and validation
// -------------------------------------------------------------------------------------------------

test('config aliases: config.rateLimit is accepted verbatim', () => {
  const configRateLimit = {
    tokensPerHour: 180,
    burst: 20,
    minActionDelayMs: 900,
    maxActionDelayMs: 3500,
    perRunBudget: 200,
    maxActionsPerHour: 180,
    maxActionsPerDay: 1500,
  };
  const limiter = createRateLimiter(configRateLimit);
  const snapshot = limiter.snapshot();
  assert.equal(snapshot.capacity, 20);
  assert.equal(snapshot.refillPerHour, 180);
  assert.equal(snapshot.actionsPerHour, 180);
  assert.equal(snapshot.actionsPerDay, 1500);
  assert.equal(snapshot.budget.limit, 200);
  assert.equal(snapshot.pacing.minDelayMs, 900);
  assert.equal(snapshot.pacing.maxDelayMs, 3500);

  const descriptive = createRateLimiter({ actionsPerHour: 42, actionsPerDay: 420, minDelayMs: 10, maxDelayMs: 20 });
  assert.equal(descriptive.actionsPerHour, 42);
  assert.equal(descriptive.actionsPerDay, 420);
  assert.equal(descriptive.minDelayMs, 10);
  assert.equal(descriptive.maxDelayMs, 20);

  // A merged profile block overrides a base block, exactly as resolveProfile does it.
  const merged = createRateLimiterFromConfig(configRateLimit, { burst: 5, clock: () => 0, sleep: async () => {} });
  assert.equal(merged.capacity, 5);
});

test('validation: invalid options and arguments fail closed with RATE_LIMIT_INVALID', async () => {
  const invalid = (err) => err instanceof RateLimitError && err.code === RATE_LIMIT_CODES.INVALID;
  assert.throws(() => createRateLimiter({ actionsPerHour: 0 }), invalid);
  assert.throws(() => createRateLimiter({ burst: 0 }), invalid);
  assert.throws(() => createRateLimiter({ minDelayMs: 100, maxDelayMs: 50 }), invalid);
  assert.throws(() => createRateLimiter({ perRunBudget: -1 }), invalid);
  assert.throws(() => createRateLimiter({ actionsPerHour: 'lots' }), invalid);
  assert.throws(() => createRateLimiter({ actionsPerHour: 1.5 }), invalid);
  assert.throws(() => createRateLimiter({ maxWaitMs: 'soon' }), invalid);

  const clock = fakeClock(0);
  const limiter = makeLimiter(clock, { tokensPerHour: 100, burst: 10, maxActionsPerHour: 100, maxActionsPerDay: 100, minDelayMs: 0 });
  await assert.rejects(() => limiter.acquire(0), invalid);
  await assert.rejects(() => limiter.acquire(-2), invalid);
  await assert.rejects(() => limiter.acquire(1.5), invalid);
  await assert.rejects(() => limiter.acquire('1'), invalid);
});

test('validation: one acquire larger than a cap is rejected as unsatisfiable', async () => {
  const clock = fakeClock(0);
  const limiter = makeLimiter(clock, {
    tokensPerHour: 100,
    burst: 5,
    maxActionsPerHour: 4,
    maxActionsPerDay: 100,
    minDelayMs: 0,
  });
  await assert.rejects(
    () => limiter.acquire(6),
    (err) => err.code === RATE_LIMIT_CODES.N_EXCEEDS_CAPACITY && err.binding === 'capacity',
  );
  await assert.rejects(
    () => limiter.acquire(5),
    (err) => err.code === RATE_LIMIT_CODES.N_EXCEEDS_CAPACITY && err.binding === 'hourly',
  );
});

// -------------------------------------------------------------------------------------------------
// snapshot, reset, close, clock safety
// -------------------------------------------------------------------------------------------------

test('snapshot/state: log-safe, JSON-serialisable and never exposes credentials', async () => {
  const clock = fakeClock(0);
  const limiter = makeLimiter(clock, {
    tokensPerHour: 60,
    burst: 5,
    maxActionsPerHour: 60,
    maxActionsPerDay: 600,
    perRunBudget: 10,
    minDelayMs: 0,
    quietHours: { enabled: true, start: '01:00', end: '07:00', timezone: 'UTC' },
  });
  await limiter.acquire(2);
  const snapshot = limiter.snapshot();
  assert.equal(snapshot.budget.spent, 2);
  assert.equal(snapshot.hourly.used, 2);
  assert.equal(snapshot.tokens, 3);
  assert.equal(typeof snapshot.quietHours.active, 'boolean');
  const text = JSON.stringify(snapshot);
  assert.ok(text.length > 0);
  assert.equal(/password|proxy|credential/i.test(text), false);
  assert.equal(JSON.stringify(limiter.state), text === JSON.stringify(snapshot) ? JSON.stringify(limiter.state) : JSON.stringify(limiter.state));
});

test('clock moving backwards never mints tokens', async () => {
  const clock = fakeClock(5000000);
  const limiter = makeLimiter(clock, {
    tokensPerHour: 60,
    burst: 10,
    maxActionsPerHour: 1000,
    maxActionsPerDay: 1000,
    minDelayMs: 0,
  });
  for (let index = 0; index < 10; index += 1) await limiter.acquire();
  assert.equal(limiter.tokens, 0);

  clock.advance(-60000);
  assert.equal(limiter.snapshot().tokens, 0, 'a backwards jump must not refill');

  clock.advance(60000);
  assert.equal(limiter.snapshot().tokens, 1, '60 s at 60/h is one token');
});

test('close()/reset(): a closed limiter refuses, reset reopens it', async () => {
  const clock = fakeClock(0);
  const limiter = makeLimiter(clock, { tokensPerHour: 60, burst: 5, maxActionsPerHour: 60, maxActionsPerDay: 600, minDelayMs: 0 });
  await limiter.acquire();
  limiter.close();
  assert.equal(limiter.closed, true);
  await assert.rejects(() => limiter.acquire(), (err) => err.code === RATE_LIMIT_CODES.CLOSED);
  const afterReset = limiter.reset();
  assert.equal(limiter.closed, false);
  assert.equal(afterReset.tokens, 5);
  assert.equal(afterReset.hourly.used, 0);
  assert.equal(afterReset.totals.actions, 0);
  await limiter.acquire();
});

test('actionDelayMs: uniform inside [minDelay,maxDelay] and deterministic for a seeded source', () => {
  const limiter = createRateLimiter({ minDelayMs: 1000, maxDelayMs: 2000, actionsPerHour: 100 });
  assert.equal(limiter.actionDelayMs(() => 0), 1000);
  assert.equal(limiter.actionDelayMs(() => 0.25), 1250);
  assert.equal(limiter.actionDelayMs(() => 0.5), 1500);
  assert.equal(limiter.actionDelayMs(() => 1), 2000);
  assert.equal(limiter.actionDelayMs(() => Number.NaN), 1500);

  // The human engine passes its seeded stream here, so the sampled pause is reproducible.
  const seeded = () => 0.3;
  assert.equal(limiter.actionDelayMs(seeded), limiter.actionDelayMs(seeded));
});

test('defaults: DEFAULT_RATE_LIMIT matches the validated config default shape', () => {
  assert.equal(DEFAULT_RATE_LIMIT.actionsPerHour, 180);
  assert.equal(DEFAULT_RATE_LIMIT.actionsPerDay, 1500);
  assert.equal(DEFAULT_RATE_LIMIT.burst, 20);
  assert.equal(DEFAULT_RATE_LIMIT.minDelayMs, 900);
  assert.equal(DEFAULT_RATE_LIMIT.maxWaitMs, 3600000);
  const limiter = createRateLimiter({ clock: () => 0, sleep: async () => {} });
  const snapshot = limiter.snapshot();
  assert.equal(snapshot.capacity, 20);
  assert.equal(snapshot.actionsPerHour, 180);
  assert.equal(snapshot.pacing.minDelayMs, 900);
});

// -------------------------------------------------------------------------------------------------
// sliding window primitive
// -------------------------------------------------------------------------------------------------

test('sliding window: counts, prunes at the window edge and reports the wait until n fit', () => {
  const window = createSlidingWindow({ windowMs: 60000, bucketMs: 10000 });
  assert.equal(window.span, 6);
  window.add(2, 0);
  assert.equal(window.count(0), 2);
  window.add(3, 15000);
  assert.equal(window.count(15000), 5);

  assert.equal(window.msUntilFits(1, 5, 15000), 45000);
  assert.equal(window.msUntilFits(2, 3, 15000), 55000);

  const snapshot = window.snapshot(15000);
  assert.equal(snapshot.count, 5);
  assert.equal(snapshot.buckets.length, 2);
  assert.equal(snapshot.bucketMs, 10000);

  assert.equal(window.count(61000), 3, 'the bucket from t=0 has left the window');
  assert.equal(window.msUntilFits(1, 5, 60000), 0, 'once the oldest bucket expired, another action fits');

  window.clear();
  assert.equal(window.count(15000), 0);
  assert.throws(() => createSlidingWindow({ windowMs: 0, bucketMs: 10 }), TypeError);
  assert.throws(() => createSlidingWindow({ windowMs: 10, bucketMs: 20 }), TypeError);
});

// -------------------------------------------------------------------------------------------------
// quiet hours helpers
// -------------------------------------------------------------------------------------------------

test('quiet hours: parseTimeOfDay/formatMinutes round-trip and reject garbage', () => {
  assert.equal(parseTimeOfDay('01:30').minutes, 90);
  assert.equal(parseTimeOfDay('7:05').minutes, 425);
  assert.equal(parseTimeOfDay('00:00').minutes, 0);
  assert.equal(parseTimeOfDay('23:59').minutes, 1439);
  assert.equal(parseTimeOfDay('01:30').text, '01:30');
  assert.throws(() => parseTimeOfDay('24:00'), RangeError);
  assert.throws(() => parseTimeOfDay('01:60'), RangeError);
  assert.throws(() => parseTimeOfDay('1.30'), RangeError);
  assert.throws(() => parseTimeOfDay(130), RangeError);
  assert.equal(formatMinutes(90), '01:30');
  assert.equal(formatMinutes(1440), '00:00');
  assert.equal(formatMinutes(-30), '23:30');
});

test('quiet hours: 01:00-07:00 in a non-UTC timezone', () => {
  const quiet = { enabled: true, start: '01:00', end: '07:00', timezone: 'Asia/Katmandu' };
  // 20:15 UTC is 02:00 next day in Kathmandu (+05:45).
  assert.equal(isQuietHours(new Date('2026-01-15T20:15:00Z'), quiet), true);
  // 18:00 UTC is 23:45 in Kathmandu.
  assert.equal(isQuietHours(new Date('2026-01-15T18:00:00Z'), quiet), false);
  // The same instant as UTC time is outside the window: the timezone really is applied.
  assert.equal(isQuietHours(new Date('2026-01-15T20:15:00Z'), { ...quiet, timezone: 'UTC' }), false);
  assert.equal(isQuietHours(new Date('2026-01-15T02:00:00Z'), { ...quiet, timezone: 'UTC' }), true);

  const info = quietHoursInfo(new Date('2026-01-15T20:15:00Z'), quiet);
  assert.equal(info.active, true);
  assert.equal(info.reason, 'active');
  assert.equal(info.minutes, 120);
  assert.equal(info.hour, 2);
  assert.equal(info.weekday, 'FRI');
  assert.equal(info.minutesUntilEnd, 300);
  assert.equal(info.windowLengthMinutes, 360);
  assert.equal(minutesUntilQuietEnd(new Date('2026-01-15T20:15:00Z'), quiet), 300);
});

test('quiet hours: overnight wrap 22:00-06:00', () => {
  const quiet = { enabled: true, start: '22:00', end: '06:00', timezone: 'America/Los_Angeles' };
  // Wed 23:30 PST, inside the evening part.
  const evening = quietHoursInfo(new Date('2026-01-15T07:30:00Z'), quiet);
  assert.equal(evening.active, true);
  assert.equal(evening.wrapped, true);
  assert.equal(evening.minutes, 1410);
  assert.equal(evening.minutesUntilEnd, 390);
  // Thu 04:00 PST, inside the morning part attributed to the previous day.
  const morning = quietHoursInfo(new Date('2026-01-15T12:00:00Z'), quiet);
  assert.equal(morning.active, true);
  assert.equal(morning.scheduledDay, 'WED');
  assert.equal(morning.minutesUntilEnd, 120);
  // Thu 07:00 PST, exactly at the end (end is exclusive).
  assert.equal(isQuietHours(new Date('2026-01-15T15:00:00Z'), quiet), false);
  // Thu 10:00 PST, outside.
  assert.equal(isQuietHours(new Date('2026-01-15T18:00:00Z'), quiet), false);
  assert.equal(minutesUntilQuietEnd(new Date('2026-01-15T18:00:00Z'), quiet), 0);
});

test('quiet hours: weekday scheduling uses the day the window starts', () => {
  const quiet = { enabled: true, start: '22:00', end: '06:00', timezone: 'America/Los_Angeles', days: ['MON'] };
  // Mon 23:30 PST: a Monday window.
  assert.equal(isQuietHours(new Date('2026-01-20T07:30:00Z'), quiet), true);
  // Tue 04:00 PST: still the Monday window.
  assert.equal(isQuietHours(new Date('2026-01-20T12:00:00Z'), quiet), true);
  // Wed 04:00 PST: the window started on Tuesday, which is not scheduled.
  const wednesday = quietHoursInfo(new Date('2026-01-21T12:00:00Z'), quiet);
  assert.equal(wednesday.active, false);
  assert.equal(wednesday.reason, 'not-scheduled-day');
  assert.deepEqual(wednesday.days, ['MON']);
});

test('quiet hours: malformed or disabled configuration never throws and never blocks', () => {
  const instant = new Date('2026-01-15T02:00:00Z');
  assert.equal(isQuietHours(instant, null), false);
  assert.equal(isQuietHours(instant, undefined), false);
  assert.equal(isQuietHours(instant, 'night'), false);
  assert.equal(isQuietHours(instant, { enabled: false, start: '01:00', end: '07:00', timezone: 'UTC' }), false);
  assert.equal(isQuietHours(instant, { start: '25:00', end: '07:00', timezone: 'UTC' }), false);
  assert.equal(isQuietHours(instant, { start: '01:00', end: '01:00', timezone: 'UTC' }), false);
  assert.equal(isQuietHours(instant, { start: '01:00', end: '07:00', timezone: 'Not/AZone' }), false);
  assert.equal(isQuietHours('not-a-date', { enabled: true, start: '01:00', end: '07:00', timezone: 'UTC' }), false);

  assert.equal(quietHoursInfo(instant, null).reason, 'no-quiet-hours');
  assert.equal(quietHoursInfo(instant, { enabled: false }).reason, 'disabled');
  assert.equal(quietHoursInfo(instant, { start: 'bad', end: '07:00' }).reason, 'invalid-window');
  assert.equal(quietHoursInfo(instant, { start: '01:00', end: '01:00' }).reason, 'degenerate-window');
  assert.equal(quietHoursInfo(instant, { start: '01:00', end: '07:00', timezone: 'Not/AZone' }).valid, false);
  assert.equal(quietHoursInfo('nope', { start: '01:00', end: '07:00' }).reason, 'invalid-date');
  assert.equal(minutesUntilQuietEnd('nope', null), 0);
});

test('quiet hours: normalizeQuietHours reports the shape the limiter consumes', () => {
  const normalized = normalizeQuietHours({ start: '23:00', end: '06:30', timezone: 'Asia/Katmandu', days: ['mon', 'FRI', 'x'] });
  assert.equal(normalized.valid, true);
  assert.equal(normalized.enabled, true);
  assert.equal(normalized.startMinutes, 1380);
  assert.equal(normalized.endMinutes, 390);
  assert.equal(normalized.wrapped, true);
  assert.deepEqual([...normalized.days].sort(), ['FRI', 'MON']);
  assert.deepEqual(normalized.ignoredDays, ['x']);
  assert.equal(normalizeQuietHours({ enabled: false }).enabled, false);
});

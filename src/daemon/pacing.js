/**
 * Pacing engine: the pure decision layer that says what the next daemon cycle should do.
 *
 * Inputs are the operational reality the limitation paragraph names: account warm-up (trust), a human
 * activity window, quiet hours, and a session clock. Output is one of three actions:
 *
 * - `sleep` — outside the active window / quiet hours / past a realistic session length,
 * - `cover` — do ordinary browsing (no extraction) so the traffic mix is not 100% target fetches,
 * - `harvest` — run the configured targets.
 *
 * Keeping this pure (no timers, no browser, injected `rand`) is what makes the behaviour testable:
 * the tests assert the exact schedule for a given clock, trust value and seed.
 */
import { planSession } from '../human/schedule.js';

/** Default cap for a single sleep so a daemon can be interrupted by SIGINT. */
export const MAX_SLEEP_MS = 5 * 60 * 1000;

/** Session clock holder. */
export function createSessionState(now = Date.now()) {
  return { startedAt: null, endsAt: null, plannedMs: 0, createdAt: now };
}

/**
 * Decide the next cycle action.
 *
 * @param {{
 *   now: number,
 *   rand?: () => number,
 *   schedule: object,
 *   budget: number,
 *   session: ReturnType<typeof createSessionState>,
 *   scheduleElapsed?: boolean,
 * }} input
 * @returns {{ action: 'sleep'|'cover'|'harvest', sleepMs: number, reason: string, session: object }}
 */
export function planCycle(input) {
  const opts = input && typeof input === 'object' ? input : {};
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const rand = typeof opts.rand === 'function' ? opts.rand : Math.random;
  const schedule = opts.schedule ?? { enabled: false };
  const session = opts.session ?? createSessionState(now);

  // 1. Warm-up budget exhausted: only cover browsing is allowed (no targets).
  if (Number.isFinite(opts.budget) && opts.budget <= 0) {
    return { action: 'cover', sleepMs: 0, reason: 'budget-exhausted', session };
  }

  // 2. Outside the active window: sleep until it opens (capped so SIGINT stays responsive).
  if (opts.outsideWindow === true) {
    const gap = Number.isFinite(opts.msUntilWindow) ? opts.msUntilWindow : MAX_SLEEP_MS;
    return { action: 'sleep', sleepMs: Math.min(MAX_SLEEP_MS, Math.max(1000, gap)), reason: 'outside-active-window', session };
  }

  // 3. A session that reached its planned length ends; start a fresh one next cycle.
  if (session.startedAt !== null && Number.isFinite(session.endsAt) && now >= session.endsAt) {
    return {
      action: 'sleep',
      sleepMs: Math.min(MAX_SLEEP_MS, 60000 + Math.round(rand() * 120000)),
      reason: 'session-complete',
      session: createSessionState(now),
    };
  }

  // 4. Start a new session lazily, so the first cycle picks a length from the schedule.
  let active = session;
  if (active.startedAt === null) {
    const plan = planSession(schedule, rand);
    active = { ...createSessionState(now), startedAt: now, endsAt: now + plan.sessionMs, plannedMs: plan.sessionMs };
  }

  // 5. Idle ("cover") browsing with the configured probability.
  const idleProb = Number.isFinite(schedule?.idleBrowseProbability) ? schedule.idleBrowseProbability : 0;
  if (rand() < idleProb) {
    return { action: 'cover', sleepMs: 0, reason: 'cover-browse', session: active };
  }

  return { action: 'harvest', sleepMs: 0, reason: 'harvest', session: active };
}
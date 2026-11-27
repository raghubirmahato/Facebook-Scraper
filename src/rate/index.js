/**
 * Token-bucket + sliding-window rate limiter (requirement E10, contract C9).
 *
 * What it protects
 * ----------------
 * A Facebook account is a finite resource: too many actions per hour is the single most common reason a
 * session is checkpointed. This module is the one gate every scrape action passes through, so the limits
 * live in one place and are expressed in the units the config already uses
 * (`rateLimit.{tokensPerHour,burst,maxActionsPerHour,maxActionsPerDay,minActionDelayMs,maxActionDelayMs,
 * perRunBudget}`), which `createRateLimiter` accepts **verbatim** — no mapping layer in the scraper.
 *
 * Three independent constraints, and why all three
 * ------------------------------------------------
 * 1. **Token bucket** (`tokensPerHour` refill, `burst` capacity): smooths short bursts into an average
 *    rate. Banked tokens are why a `burst` of 20 with 180/h does not mean "one action every 20 s", it
 *    means "20 now, then 3 per minute".
 * 2. **Rolling hour cap** (`maxActionsPerHour`): a bucket alone lets 2N through in the first hour (full
 *    bucket plus an hour of refill). Facebook counts a rolling hour, so the limiter counts one too.
 * 3. **Rolling day cap** (`maxActionsPerDay`): the long tail. Same mechanism, 24 h window.
 * 4. **Minimum delay** (`minActionDelayMs`): a hard floor between two grants, so even a huge burst does
 *    not fire 20 clicks in one second. The *random* gap a human leaves is added by the human engine
 *    (`actionDelayMs()` samples it), this is only the floor.
 *
 * Behaviour when a limit is hit
 * -----------------------------
 * `acquire()` **waits** for the next refill when the wait is bounded by `maxWaitMs` (default one hour)
 * and otherwise throws `RateLimitError` with `retryAfterMs`. A spent **per-run budget** never waits: it
 * throws immediately, because no amount of time refills it. `acquire(1, {wait: false})` turns the limiter
 * into a non-blocking check that throws instead of sleeping, which is what a UI or a `--dry-run` wants.
 *
 * Concurrency
 * -----------
 * `acquire()` calls are serialised on an internal promise chain. Two concurrent scrapers sharing one
 * limiter therefore cannot both consume the last token, and a rejection does not poison the chain.
 *
 * Clock injection
 * ---------------
 * `clock()` (epoch ms) and `sleep(ms)` are injected. Unit tests advance a counter inside `sleep`, so the
 * refill maths is asserted exactly instead of by sleeping. A clock that moves **backwards** (an NTP
 * correction, a manual change) never mints tokens: the anchor moves back and the balance is untouched.
 *
 * Everything in `snapshot()` is safe to log: no cookie, no proxy credential, no proxy URL is ever read.
 */
import { WINDOW_DEFAULTS, createSlidingWindow } from './window.js';
import { minutesUntilQuietEnd, quietHoursInfo } from './quiet-hours.js';

/** Error thrown for every limiter rejection and for invalid options. */
export class RateLimitError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, binding?: string|null, retryAfterMs?: number|null, field?: string,
   *   reasons?: Array<{kind: string, waitMs: number, message?: string}>, snapshot?: object|null,
   *   cause?: unknown }} [details]
   */
  constructor(message, { code = 'RATE_LIMIT_INVALID', binding = null, retryAfterMs = null, field = '', reasons = [], snapshot = null, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'RateLimitError';
    this.code = code;
    this.binding = binding;
    this.retryAfterMs = retryAfterMs;
    this.field = field;
    this.reasons = reasons;
    this.snapshot = snapshot;
  }
}

/** Stable error codes, so a caller can branch without matching message text. */
export const RATE_LIMIT_CODES = Object.freeze({
  BUDGET_EXHAUSTED: 'RATE_LIMIT_BUDGET_EXHAUSTED',
  TOKENS_EXHAUSTED: 'RATE_LIMIT_TOKENS_EXHAUSTED',
  HOURLY_EXHAUSTED: 'RATE_LIMIT_HOURLY_EXHAUSTED',
  DAILY_EXHAUSTED: 'RATE_LIMIT_DAILY_EXHAUSTED',
  MIN_DELAY: 'RATE_LIMIT_MIN_DELAY',
  QUIET_HOURS: 'RATE_LIMIT_QUIET_HOURS',
  TIMEOUT: 'RATE_LIMIT_TIMEOUT',
  N_EXCEEDS_CAPACITY: 'RATE_LIMIT_N_EXCEEDS_CAPACITY',
  CLOSED: 'RATE_LIMIT_CLOSED',
  STALLED: 'RATE_LIMIT_STALLED',
  INVALID: 'RATE_LIMIT_INVALID',
});

/** Error code per binding constraint. */
const CODE_BY_BINDING = Object.freeze({
  budget: RATE_LIMIT_CODES.BUDGET_EXHAUSTED,
  tokens: RATE_LIMIT_CODES.TOKENS_EXHAUSTED,
  hourly: RATE_LIMIT_CODES.HOURLY_EXHAUSTED,
  daily: RATE_LIMIT_CODES.DAILY_EXHAUSTED,
  delay: RATE_LIMIT_CODES.MIN_DELAY,
  'quiet-hours': RATE_LIMIT_CODES.QUIET_HOURS,
  capacity: RATE_LIMIT_CODES.N_EXCEEDS_CAPACITY,
});

/** Defaults, aligned with `DEFAULT_RATE_LIMIT` in `src/config.js`. */
export const DEFAULT_RATE_LIMIT = Object.freeze({
  /** Token bucket refill rate (actions per hour). */
  actionsPerHour: 180,
  /** Rolling 24 h cap. */
  actionsPerDay: 1500,
  /** Token bucket capacity. */
  burst: 20,
  minDelayMs: 900,
  maxDelayMs: 3500,
  /** Hard actions-per-run cap; 0 means unlimited. */
  perRunBudget: 0,
  /** Longest single wait before acquire() throws instead of sleeping (one hour). */
  maxWaitMs: 3600000,
});

/** Upper bound on wait iterations, so a broken sleep cannot loop forever. */
const MAX_WAIT_ITERATIONS = 1000;

const MAX_ACTIONS = 10000000;

function invalid(field, message) {
  return new RateLimitError(`${field} ${message}`, { code: RATE_LIMIT_CODES.INVALID, field });
}

/**
 * Pick the first present alias from `input`, validating it.
 * Aliases exist because the config names (`tokensPerHour`, `maxActionsPerHour`, `minActionDelayMs`) and
 * the descriptive names (`actionsPerHour`, `minDelayMs`) are both legitimate for a caller to use.
 */
function pickNumber(input, keys, fallback, { field, min, max, integer = true } = {}) {
  for (const key of keys) {
    const value = input[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw invalid(key, `must be a finite number (got ${typeof value === 'number' ? value : typeof value})`);
    }
    if (integer && !Number.isInteger(value)) throw invalid(key, `must be an integer (got ${value})`);
    if (min !== undefined && value < min) throw invalid(key, `must be >= ${min} (got ${value})`);
    if (max !== undefined && value > max) throw invalid(key, `must be <= ${max} (got ${value})`);
    return value;
  }
  return fallback;
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

/**
 * @typedef {object} AcquireResult
 * @property {true} granted
 * @property {number} n actions granted
 * @property {number} waitedMs how long the call slept before the grant
 * @property {number} at epoch ms of the grant
 * @property {number} tokens token balance left (rounded)
 * @property {number} hourlyUsed actions in the rolling hour (including this grant)
 * @property {number} dailyUsed actions in the rolling day (including this grant)
 * @property {number} spent actions spent in this run
 * @property {number|string} budgetRemaining remaining per-run budget (Infinity when unlimited)
 * @property {number} actionIndex 1-based index of this grant in the current run
 */

/**
 * Create a rate limiter.
 *
 * @param {object} [options] accepts `config.rateLimit` and the descriptive aliases
 * @param {number} [options.actionsPerHour] alias of `tokensPerHour` / `maxActionsPerHour`
 * @param {number} [options.actionsPerDay] alias of `maxActionsPerDay`
 * @param {number} [options.burst] token bucket capacity (default `min(tokensPerHour, 20)`)
 * @param {number} [options.minDelayMs] hard floor between grants (alias `minActionDelayMs`)
 * @param {number} [options.maxDelayMs] upper bound for `actionDelayMs()` (alias `maxActionDelayMs`)
 * @param {number} [options.perRunBudget] actions allowed in this run; 0 = unlimited
 * @param {object|null} [options.quietHours] same shape as the config block; while active, no action runs
 * @param {() => number} [options.clock] epoch-ms clock
 * @param {(ms: number) => Promise<unknown>} [options.sleep]
 * @param {boolean} [options.wait] default wait mode (false = throw instead of sleeping)
 * @param {'wait'|'throw'} [options.waitMode]
 * @param {number|Infinity} [options.maxWaitMs] longest wait before throwing
 * @param {object|null} [options.logger]
 * @returns {object} limiter API
 */
export function createRateLimiter(options = {}) {
  const input = options && typeof options === 'object' ? options : {};

  const refillPerHour = pickNumber(
    input,
    ['tokensPerHour', 'actionsPerHour', 'maxActionsPerHour'],
    DEFAULT_RATE_LIMIT.actionsPerHour,
    { field: 'tokensPerHour', min: 1, max: MAX_ACTIONS },
  );
  const hourlyCap = pickNumber(
    input,
    ['maxActionsPerHour', 'actionsPerHour', 'tokensPerHour'],
    refillPerHour,
    { field: 'maxActionsPerHour', min: 1, max: MAX_ACTIONS },
  );
  const dailyCap = pickNumber(
    input,
    ['maxActionsPerDay', 'actionsPerDay'],
    Math.max(hourlyCap, DEFAULT_RATE_LIMIT.actionsPerDay),
    { field: 'maxActionsPerDay', min: 1, max: MAX_ACTIONS },
  );
  const capacity = pickNumber(input, ['burst'], Math.min(refillPerHour, DEFAULT_RATE_LIMIT.burst), {
    field: 'burst',
    min: 1,
    max: MAX_ACTIONS,
  });
  const minDelayMs = pickNumber(input, ['minDelayMs', 'minActionDelayMs'], DEFAULT_RATE_LIMIT.minDelayMs, {
    field: 'minDelayMs',
    min: 0,
    max: 600000,
  });
  const maxDelayMs = pickNumber(input, ['maxDelayMs', 'maxActionDelayMs'], Math.max(minDelayMs, DEFAULT_RATE_LIMIT.maxDelayMs), {
    field: 'maxDelayMs',
    min: 0,
    max: 3600000,
  });
  if (maxDelayMs < minDelayMs) throw invalid('maxDelayMs', `must be >= minDelayMs (${minDelayMs}) (got ${maxDelayMs})`);
  const perRunBudget = pickNumber(input, ['perRunBudget'], 0, { field: 'perRunBudget', min: 0, max: MAX_ACTIONS });

  let maxWaitMs;
  if (input.maxWaitMs === undefined || input.maxWaitMs === null) {
    maxWaitMs = DEFAULT_RATE_LIMIT.maxWaitMs;
  } else if (input.maxWaitMs === Infinity) {
    maxWaitMs = Infinity;
  } else if (typeof input.maxWaitMs === 'number' && Number.isFinite(input.maxWaitMs) && input.maxWaitMs >= 0) {
    maxWaitMs = input.maxWaitMs;
  } else {
    throw invalid('maxWaitMs', `must be a finite number >= 0 or Infinity (got ${String(input.maxWaitMs)})`);
  }

  const waitMode = input.wait === false || input.waitMode === 'throw' ? 'throw' : 'wait';
  const clock = typeof input.clock === 'function' ? input.clock : () => Date.now();
  const sleep = typeof input.sleep === 'function' ? input.sleep : defaultSleep;
  const logger = input.logger && typeof input.logger === 'object' ? input.logger : null;
  const quietHours = input.quietHours && typeof input.quietHours === 'object' && !Array.isArray(input.quietHours)
    ? input.quietHours
    : null;

  const refillPerMs = refillPerHour / 3600000;
  const hourly = createSlidingWindow({ windowMs: WINDOW_DEFAULTS.hourWindowMs, bucketMs: WINDOW_DEFAULTS.hourBucketMs });
  const daily = createSlidingWindow({ windowMs: WINDOW_DEFAULTS.dayWindowMs, bucketMs: WINDOW_DEFAULTS.dayBucketMs });

  let tokens = capacity;
  let lastRefillAt = readClock();
  let lastGrantAt = null;
  /** Actions spent in the current run (reset by `beginRun`/`reset`). */
  let spent = 0;
  let grantedTotal = 0;
  let runActions = 0;
  let waitedTotal = 0;
  let closed = false;

  /** Serialised acquire chain: a rejection must not poison later calls. */
  let chain = Promise.resolve();

  function readClock() {
    let value;
    try {
      value = clock();
    } catch {
      value = NaN;
    }
    return Number.isFinite(value) ? value : Date.now();
  }

  function resolveAt(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    return readClock();
  }

  function refillAt(t) {
    if (t > lastRefillAt) {
      tokens = Math.min(capacity, tokens + (t - lastRefillAt) * refillPerMs);
      lastRefillAt = t;
    } else if (t < lastRefillAt) {
      // The clock moved backwards: drop the gap without minting tokens.
      lastRefillAt = t;
    }
  }

  function budgetRemaining() {
    return perRunBudget === 0 ? Infinity : Math.max(0, perRunBudget - spent);
  }

  function quietWaitMs(t) {
    if (!quietHours) return 0;
    try {
      const minutes = minutesUntilQuietEnd(new Date(t), quietHours);
      return minutes > 0 ? minutes * 60000 : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Why an action of size `n` can (not) run now, and how long the binding constraint needs.
   * Pure: does not consume tokens, counters or randomness (except the injected clock).
   */
  function diagnose(n = 1, at = readClock()) {
    const need = Number.isInteger(n) && n > 0 ? n : 1;
    const t = resolveAt(at);
    refillAt(t);

    /** @type {Array<{kind: string, waitMs: number, message: string}>} */
    const reasons = [];
    const remaining = budgetRemaining();
    if (need > remaining) {
      reasons.push({
        kind: 'budget',
        waitMs: Infinity,
        message: perRunBudget === 0 ? 'per-run budget unavailable' : `per-run budget exhausted (${spent}/${perRunBudget})`,
      });
    }
    if (need > capacity) {
      reasons.push({ kind: 'capacity', waitMs: Infinity, message: `n (${need}) exceeds the burst capacity (${capacity})` });
    }
    if (need > hourlyCap) {
      reasons.push({ kind: 'hourly', waitMs: Infinity, message: `n (${need}) exceeds the hourly cap (${hourlyCap})` });
    }
    if (need > dailyCap) {
      reasons.push({ kind: 'daily', waitMs: Infinity, message: `n (${need}) exceeds the daily cap (${dailyCap})` });
    }
    if (tokens < need) {
      // `1 / (tokensPerHour / 3600000)` can land one ulp above an integer (e.g. 3600000.0000000005),
      // so the tiny epsilon keeps an exactly-one-hour refill reported as one hour rather than one ms more.
      const wait = Math.max(1, Math.ceil((need - tokens) / refillPerMs - 1e-6));
      if (wait > 0) {
        reasons.push({
          kind: 'tokens',
          waitMs: wait,
          message: `token bucket empty (${round3(tokens)}/${capacity}), refill ${refillPerHour}/h`,
        });
      }
    }
    const hourlyWait = hourly.msUntilFits(need, hourlyCap, t);
    if (hourlyWait > 0) reasons.push({ kind: 'hourly', waitMs: hourlyWait, message: `hourly cap (${hourlyCap}) reached` });
    const dailyWait = daily.msUntilFits(need, dailyCap, t);
    if (dailyWait > 0) reasons.push({ kind: 'daily', waitMs: dailyWait, message: `daily cap (${dailyCap}) reached` });
    if (lastGrantAt !== null) {
      const delayWait = Math.max(0, lastGrantAt + minDelayMs - t);
      if (delayWait > 0) reasons.push({ kind: 'delay', waitMs: delayWait, message: `minimum delay (${minDelayMs}ms)` });
    }
    const quiet = quietWaitMs(t);
    if (quiet > 0) reasons.push({ kind: 'quiet-hours', waitMs: quiet, message: 'quiet hours are active' });

    const allowed = reasons.length === 0;
    let binding = null;
    let waitMs = 0;
    if (!allowed) {
      let worst = reasons[0];
      for (const reason of reasons) if (reason.waitMs > worst.waitMs) worst = reason;
      binding = worst.kind;
      waitMs = worst.waitMs;
    }
    return {
      allowed,
      waitMs,
      binding,
      reasons,
      at: t,
      need,
      tokens: round3(tokens),
      capacity,
      hourlyUsed: hourly.count(t),
      hourlyCap,
      dailyUsed: daily.count(t),
      dailyCap,
      spent,
      budgetRemaining: remaining,
      minDelayMs,
    };
  }

  function grant(n, t, waitedMs) {
    refillAt(t);
    tokens = Math.max(0, tokens - n);
    hourly.add(n, t);
    daily.add(n, t);
    spent += n;
    grantedTotal += n;
    runActions += n;
    lastGrantAt = t;
    waitedTotal += waitedMs;
  }

  function snapshot(at = readClock()) {
    const t = resolveAt(at);
    refillAt(t);
    const hourlyUsed = hourly.count(t);
    const dailyUsed = daily.count(t);
    let quiet = null;
    if (quietHours) {
      try {
        const info = quietHoursInfo(new Date(t), quietHours);
        quiet = {
          active: info.active,
          reason: info.reason,
          timezone: info.timezone,
          minutesUntilEnd: info.minutesUntilEnd,
        };
      } catch {
        quiet = null;
      }
    }
    const remaining = budgetRemaining();
    return {
      at: t,
      closed,
      capacity,
      refillPerHour,
      actionsPerHour: hourlyCap,
      actionsPerDay: dailyCap,
      tokens: round3(tokens),
      tokenRatio: capacity > 0 ? round3(tokens / capacity) : 0,
      hourly: {
        used: hourlyUsed,
        cap: hourlyCap,
        remaining: Math.max(0, hourlyCap - hourlyUsed),
        windowMs: hourly.windowMs,
        nextSlotInMs: hourly.msUntilFits(1, hourlyCap, t),
      },
      daily: {
        used: dailyUsed,
        cap: dailyCap,
        remaining: Math.max(0, dailyCap - dailyUsed),
        windowMs: daily.windowMs,
        nextSlotInMs: daily.msUntilFits(1, dailyCap, t),
      },
      budget: {
        spent,
        limit: perRunBudget,
        remaining: remaining === Infinity ? 'Infinity' : remaining,
      },
      pacing: {
        minDelayMs,
        maxDelayMs,
        lastActionAt: lastGrantAt,
        sinceLastActionMs: lastGrantAt === null ? null : Math.max(0, t - lastGrantAt),
      },
      totals: { actions: grantedTotal, runActions, waitedMs: waitedTotal },
      waitMode,
      maxWaitMs: maxWaitMs === Infinity ? 'Infinity' : maxWaitMs,
      quietHours: quiet,
    };
  }

  function errorFromDiagnosis(diagnosis, { timedOut = false } = {}) {
    const binding = diagnosis.binding;
    const code = timedOut ? RATE_LIMIT_CODES.TIMEOUT : CODE_BY_BINDING[binding] ?? RATE_LIMIT_CODES.INVALID;
    const retryAfterMs = Number.isFinite(diagnosis.waitMs) ? diagnosis.waitMs : null;
    const summary = diagnosis.reasons.map((reason) => reason.message).join('; ');
    const message = timedOut
      ? `rate limit: next action needs ${diagnosis.waitMs}ms (${binding}); longer than maxWaitMs (${maxWaitMs === Infinity ? 'Infinity' : maxWaitMs}). ${summary}`
      : `rate limit: ${binding} constraint blocks the action. ${summary}`;
    return new RateLimitError(message, {
      code,
      binding,
      retryAfterMs,
      reasons: diagnosis.reasons,
      snapshot: snapshot(diagnosis.at),
    });
  }

  function validateAcquireArgs(n) {
    if (!Number.isInteger(n)) {
      throw invalid('n', `must be a positive integer (got ${typeof n === 'number' ? n : typeof n})`);
    }
    if (n < 1) throw invalid('n', `must be >= 1 (got ${n})`);
    if (n > MAX_ACTIONS) throw invalid('n', `must be <= ${MAX_ACTIONS} (got ${n})`);
    return n;
  }

  async function doAcquire(rawN, rawOptions) {
    const n = validateAcquireArgs(rawN === undefined ? 1 : rawN);
    const options = rawOptions && typeof rawOptions === 'object' ? rawOptions : {};
    if (closed) {
      throw new RateLimitError('rate limiter is closed', { code: RATE_LIMIT_CODES.CLOSED });
    }
    const wait = options.wait === undefined ? waitMode === 'wait' : options.wait !== false;
    let limitMs = maxWaitMs;
    if (options.maxWaitMs !== undefined) {
      if (options.maxWaitMs === Infinity) limitMs = Infinity;
      else if (typeof options.maxWaitMs === 'number' && Number.isFinite(options.maxWaitMs) && options.maxWaitMs >= 0) {
        limitMs = options.maxWaitMs;
      } else {
        throw invalid('maxWaitMs', `must be a finite number >= 0 or Infinity (got ${String(options.maxWaitMs)})`);
      }
    }

    // Never-wait rejections first: a spent budget or an impossible size cannot be waited out.
    if (n > budgetRemaining()) {
      throw new RateLimitError(
        perRunBudget === 0
          ? 'per-run budget unavailable'
          : `per-run budget exhausted: ${spent}/${perRunBudget} actions spent, asked for ${n}`,
        {
          code: RATE_LIMIT_CODES.BUDGET_EXHAUSTED,
          binding: 'budget',
          retryAfterMs: null,
          field: 'perRunBudget',
          snapshot: snapshot(),
        },
      );
    }
    if (n > capacity) {
      throw new RateLimitError(`one acquire cannot exceed the burst capacity (${capacity}) — asked for ${n}`, {
        code: RATE_LIMIT_CODES.N_EXCEEDS_CAPACITY,
        binding: 'capacity',
        field: 'burst',
        snapshot: snapshot(),
      });
    }
    if (n > hourlyCap) {
      throw new RateLimitError(`one acquire cannot exceed the hourly cap (${hourlyCap}) — asked for ${n}`, {
        code: RATE_LIMIT_CODES.N_EXCEEDS_CAPACITY,
        binding: 'hourly',
        field: 'maxActionsPerHour',
        snapshot: snapshot(),
      });
    }
    if (n > dailyCap) {
      throw new RateLimitError(`one acquire cannot exceed the daily cap (${dailyCap}) — asked for ${n}`, {
        code: RATE_LIMIT_CODES.N_EXCEEDS_CAPACITY,
        binding: 'daily',
        field: 'maxActionsPerDay',
        snapshot: snapshot(),
      });
    }

    const startedAt = readClock();
    let waited = 0;

    for (let iteration = 0; iteration < MAX_WAIT_ITERATIONS; iteration += 1) {
      const t = readClock();
      const diagnosis = diagnose(n, t);
      if (diagnosis.allowed) {
        grant(n, t, waited);
        const result = {
          granted: true,
          n,
          waitedMs: waited,
          at: t,
          tokens: round3(tokens),
          hourlyUsed: hourly.count(t),
          dailyUsed: daily.count(t),
          spent,
          budgetRemaining: budgetRemaining() === Infinity ? 'Infinity' : budgetRemaining(),
          actionIndex: runActions,
        };
        if (logger && typeof logger.debug === 'function') {
          try {
            logger.debug('rate limiter: granted', {
              n,
              waitedMs: waited,
              tokens: result.tokens,
              hourlyUsed: result.hourlyUsed,
              dailyUsed: result.dailyUsed,
              spent,
            });
          } catch {
            /* logging must never break the gate */
          }
        }
        return result;
      }

      if (!wait) throw errorFromDiagnosis(diagnosis);
      if (!Number.isFinite(diagnosis.waitMs)) throw errorFromDiagnosis(diagnosis);
      if (diagnosis.waitMs > limitMs - waited) throw errorFromDiagnosis(diagnosis, { timedOut: true });

      await sleep(diagnosis.waitMs);
      waited += diagnosis.waitMs;
      if (readClock() <= t) {
        throw new RateLimitError('injected sleep did not advance the clock: refusing to spin', {
          code: RATE_LIMIT_CODES.STALLED,
          binding: diagnosis.binding,
          retryAfterMs: diagnosis.waitMs,
          snapshot: snapshot(),
        });
      }
      if (waited > 24 * 3600000) {
        throw new RateLimitError('rate limiter waited more than 24h for one action: giving up', {
          code: RATE_LIMIT_CODES.STALLED,
          binding: diagnosis.binding,
          retryAfterMs: diagnosis.waitMs,
          snapshot: snapshot(),
        });
      }
    }

    throw new RateLimitError(`rate limiter did not grant after ${MAX_WAIT_ITERATIONS} waits (started at ${startedAt})`, {
      code: RATE_LIMIT_CODES.STALLED,
      snapshot: snapshot(),
    });
  }

  const api = {
    /** Request `n` actions. Serialised against every other acquire on this limiter. */
    acquire(n = 1, acquireOptions = {}) {
      const run = chain.then(() => doAcquire(n, acquireOptions));
      chain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },

    diagnose,
    snapshot,
    canRunNow(at) {
      return diagnose(1, at).allowed;
    },
    nextAllowedInMs(at) {
      const diagnosis = diagnose(1, at);
      return diagnosis.allowed ? 0 : diagnosis.waitMs;
    },

    /**
     * Sample a human pause between two actions, uniform in `[minDelayMs, maxDelayMs]`.
     * Deterministic when a seeded `rand` is injected (the human engine passes its delay stream).
     */
    actionDelayMs(rand = Math.random) {
      const span = maxDelayMs - minDelayMs;
      if (span <= 0) return minDelayMs;
      let sample;
      try {
        sample = Number(rand());
      } catch {
        sample = 0.5;
      }
      if (!Number.isFinite(sample)) sample = 0.5;
      sample = Math.min(1, Math.max(0, sample));
      return Math.min(maxDelayMs, Math.round(minDelayMs + sample * span));
    },

    /** Reset the per-run budget (new run on the same account): windows and tokens are preserved. */
    beginRun({ at } = {}) {
      const t = resolveAt(at);
      spent = 0;
      runActions = 0;
      return snapshot(t);
    },

    /** Forget everything: full bucket, empty windows, fresh budget. For tests and manual recovery. */
    reset({ at } = {}) {
      const t = resolveAt(at);
      tokens = capacity;
      lastRefillAt = t;
      lastGrantAt = null;
      spent = 0;
      grantedTotal = 0;
      runActions = 0;
      waitedTotal = 0;
      hourly.clear();
      daily.clear();
      closed = false;
      return snapshot(t);
    },

    close() {
      closed = true;
      return closed;
    },

    get closed() {
      return closed;
    },
    get tokens() {
      return round3(tokens);
    },
    get spent() {
      return spent;
    },
    get capacity() {
      return capacity;
    },
    get actionsPerHour() {
      return hourlyCap;
    },
    get actionsPerDay() {
      return dailyCap;
    },
    get minDelayMs() {
      return minDelayMs;
    },
    get maxDelayMs() {
      return maxDelayMs;
    },
    get perRunBudget() {
      return perRunBudget;
    },
    get state() {
      return snapshot();
    },
  };

  return api;
}

/**
 * Build a limiter from a config block (`config.rateLimit` or a merged `profile.rateLimit`).
 *
 * @param {object|null|undefined} cfg
 * @param {object} [overrides] extra `createRateLimiter` options (clock/sleep/logger/quietHours/...)
 * @returns {object}
 */
export function createRateLimiterFromConfig(cfg, overrides = {}) {
  const source = cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {};
  const extra = overrides && typeof overrides === 'object' ? overrides : {};
  return createRateLimiter({ ...source, ...extra });
}

export { createSlidingWindow, WINDOW_DEFAULTS } from './window.js';
export {
  isQuietHours,
  quietHoursInfo,
  minutesUntilQuietEnd,
  parseTimeOfDay,
  formatMinutes,
  normalizeQuietHours,
  zonedBreakdown,
  WEEKDAYS,
} from './quiet-hours.js';

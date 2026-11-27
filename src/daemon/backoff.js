/**
 * Exponential backoff with jitter and a healthy-window reset (contract C10, requirement E12).
 *
 * Why a dedicated module
 * ----------------------
 * A 24/7 daemon must react to two different failures with two different rhythms:
 *
 * - a **crash** (the browser died): retry quickly, base 5 s, up to 10 times;
 * - a **challenge/block**: the account is being watched, so back off for minutes to an hour.
 *
 * Both are the same machine: `delay = min(cap, base * factor^attempt) * (1 +/- jitter)`. The
 * differences live in the config (`daemon.crashBackoff`, `daemon.challengeBackoff`), never in code.
 *
 * Design decisions
 * ----------------
 * - **Deterministic core**: `peek()` returns the un-jittered, capped delay so a caller can log or
 *   display the plan. `next()` applies jitter drawn from an injected `rand`, which makes tests exact.
 * - **Bounded**: `maxRetries` is a hard budget; once spent, `next()` throws `BACKOFF_EXHAUSTED`
 *   instead of silently hammering Facebook forever. `maxRetries: 0` means "no retry allowed".
 * - **Self-healing**: `markHealthy()` is called by the daemon after every successful cycle. Only when
 *   the session has been continuously healthy for `resetAfterMs` (10 minutes by default) does the
 *   attempt counter reset, so a flapping session cannot pretend it is fresh.
 * - **Clock injection**: `now` is a function; nothing here calls `Date.now()` directly, so the reset
 *   window is unit-testable without waiting ten minutes.
 */

/** Error thrown for invalid options and for an exhausted budget. */
export class BackoffError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, field?: string, cause?: unknown }} [details]
   */
  constructor(message, { code = 'BACKOFF_INVALID', field = '', cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'BackoffError';
    this.code = code;
    this.field = field;
  }
}

export const DEFAULT_BACKOFF = Object.freeze({
  baseMs: 1000,
  factor: 2,
  capMs: 3600000,
  jitter: 0.2,
  maxRetries: Infinity,
  resetAfterMs: 600000,
  historyLimit: 50,
});

/** One hour, matching `daemon.challengeBackoff.maxMs` in the default config. */
export const DEFAULT_CAP_MS = DEFAULT_BACKOFF.capMs;

function requireNumber(value, field, { min = -Infinity, max = Infinity, integer = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new BackoffError(`${field} must be a finite number (got ${typeof value === 'number' ? value : typeof value})`, {
      code: 'BACKOFF_INVALID',
      field,
    });
  }
  if (integer && !Number.isInteger(value)) {
    throw new BackoffError(`${field} must be an integer (got ${value})`, { code: 'BACKOFF_INVALID', field });
  }
  if (value < min) throw new BackoffError(`${field} must be >= ${min} (got ${value})`, { code: 'BACKOFF_INVALID', field });
  if (value > max) throw new BackoffError(`${field} must be <= ${max} (got ${value})`, { code: 'BACKOFF_INVALID', field });
  return value;
}

/**
 * @typedef {object} Backoff
 * @property {() => number} next next retry delay in ms (jittered); throws BACKOFF_EXHAUSTED when spent
 * @property {() => number} peek un-jittered capped delay for the next attempt (does not consume)
 * @property {(options?: {reason?: string}) => number} reset clear the attempt counter and healthy window
 * @property {(at?: number) => boolean} markHealthy note a healthy cycle; true when the window reset
 * @property {(at?: number) => void} markUnhealthy drop the healthy window without consuming an attempt
 * @property {number} attempts retries already consumed
 * @property {number} remaining retries left (Infinity when unbounded)
 * @property {boolean} exhausted true when no retry is left
 * @property {number|null} lastDelayMs the delay returned by the last `next()`
 * @property {object} state full, log-safe snapshot
 */

/**
 * Create a backoff controller.
 *
 * @param {object} [options]
 * @param {number} [options.baseMs=1000] first delay
 * @param {number} [options.factor=2] multiplier per attempt (>= 1)
 * @param {number} [options.capMs] maximum un-jittered delay (default 1 hour)
 * @param {number} [options.jitter=0.2] fractional jitter, 0 disables it (0..1)
 * @param {() => number} [options.rand=Math.random] random source in [0,1) for jitter
 * @param {() => number} [options.now=Date.now] clock (epoch ms)
 * @param {number} [options.maxRetries=Infinity] retry budget; 0 means no retry
 * @param {number} [options.resetAfterMs=600000] continuous healthy time that resets the counter
 * @param {number} [options.historyLimit=50] transitions kept in `state.history`
 * @returns {Backoff}
 */
export function createBackoff(options = {}) {
  const input = options && typeof options === 'object' ? options : {};
  const baseMs = requireNumber(input.baseMs ?? DEFAULT_BACKOFF.baseMs, 'baseMs', { min: 0, max: 86400000 });
  const factor = requireNumber(input.factor ?? DEFAULT_BACKOFF.factor, 'factor', { min: 1, max: 10 });
  const capInput = input.capMs ?? input.maxMs ?? DEFAULT_BACKOFF.capMs;
  const capMs = requireNumber(capInput, 'capMs', { min: baseMs, max: 86400000 });
  const jitter = requireNumber(input.jitter ?? DEFAULT_BACKOFF.jitter, 'jitter', { min: 0, max: 1 });
  const maxRetries =
    input.maxRetries === undefined || input.maxRetries === null
      ? DEFAULT_BACKOFF.maxRetries
      : input.maxRetries === Infinity
        ? Infinity
        : requireNumber(input.maxRetries, 'maxRetries', { min: 0, max: 100000, integer: true });
  const resetAfterMs = requireNumber(input.resetAfterMs ?? DEFAULT_BACKOFF.resetAfterMs, 'resetAfterMs', {
    min: 0,
    max: 86400000,
  });
  const historyLimit = requireNumber(input.historyLimit ?? DEFAULT_BACKOFF.historyLimit, 'historyLimit', {
    min: 1,
    max: 1000,
    integer: true,
  });
  const rand = typeof input.rand === 'function' ? input.rand : Math.random;
  const now = typeof input.now === 'function' ? input.now : () => Date.now();

  /** @type {Array<{at: number|null, event: string, attempt: number, delayMs: number|null, rawMs?: number|null, reason?: string}>} */
  const history = [];
  let attempts = 0;
  let healthySince = null;
  let lastDelayMs = null;

  const clock = () => {
    const value = now();
    return Number.isFinite(value) ? value : Date.now();
  };

  function record(event, extra = {}) {
    history.push({ at: clock(), event, attempt: attempts, ...extra });
    if (history.length > historyLimit) history.splice(0, history.length - historyLimit);
  }

  /** Raw (un-jittered) delay for an attempt index, capped. Overflow-safe for absurd attempt counts. */
  function rawDelay(attempt) {
    if (baseMs === 0) return 0;
    const exponent = Math.min(attempt, 64);
    const value = baseMs * factor ** exponent;
    if (!Number.isFinite(value)) return capMs;
    return Math.min(capMs, value);
  }

  function jittered(raw) {
    if (jitter === 0 || raw === 0) return raw;
    let sample = Number(rand());
    if (!Number.isFinite(sample)) sample = 0.5;
    sample = Math.min(1, Math.max(0, sample));
    const factorWithJitter = 1 + (sample * 2 - 1) * jitter;
    // Jitter first, then clamp to the cap: a delay never exceeds `capMs`, and the spread is at most
    // +/- jitter around the un-jittered value (so +/-20% by default).
    const value = Math.round(raw * factorWithJitter);
    return Math.max(0, Math.min(capMs, value));
  }

  function ensureBudget() {
    if (attempts >= maxRetries) {
      throw new BackoffError(
        `retry budget exhausted (maxRetries=${maxRetries}): the caller must give up or escalate to a rotation`,
        { code: 'BACKOFF_EXHAUSTED', field: 'maxRetries' },
      );
    }
  }

  const api = {
    /**
     * Consume one attempt and return the delay to wait.
     * @returns {number} milliseconds
     */
    next() {
      ensureBudget();
      const raw = rawDelay(attempts);
      const delay = jittered(raw);
      attempts += 1;
      // A failure means the session has not been continuously healthy since this moment.
      healthySince = null;
      lastDelayMs = delay;
      record('next', { delayMs: delay, rawMs: raw });
      return delay;
    },

    /** Un-jittered, capped delay for the next attempt. Does not consume an attempt or randomness. */
    peek() {
      return rawDelay(attempts);
    },

    /**
     * Clear the attempt counter (manual recovery, or after a rotation).
     * @param {{reason?: string}} [options]
     * @returns {number} the attempt count before the reset
     */
    reset({ reason = 'manual' } = {}) {
      const previous = attempts;
      attempts = 0;
      healthySince = null;
      lastDelayMs = null;
      record('reset', { delayMs: null, reason });
      return previous;
    },

    /**
     * Note that the session just worked. The counter resets only after `resetAfterMs` of continuous
     * health; an intervening `next()` or `markUnhealthy()` restarts the window.
     *
     * @param {number} [at] epoch ms (defaults to `now()`)
     * @returns {boolean} true when the window elapsed and the counter was reset
     */
    markHealthy(at = clock()) {
      const stamp = Number.isFinite(at) ? at : clock();
      if (healthySince === null) {
        healthySince = stamp;
        record('healthy-start', { delayMs: null });
        return false;
      }
      const stableForMs = stamp - healthySince;
      if (stableForMs >= resetAfterMs) {
        const previous = attempts;
        attempts = 0;
        healthySince = stamp;
        lastDelayMs = null;
        record('reset', { delayMs: null, reason: `healthy-${stableForMs}ms`, previousAttempts: previous });
        return true;
      }
      return false;
    },

    /** Drop the healthy window without consuming an attempt (a challenge seen outside `next()`). */
    markUnhealthy(at = clock()) {
      const stamp = Number.isFinite(at) ? at : clock();
      const had = healthySince !== null;
      healthySince = null;
      if (had) record('unhealthy', { delayMs: null, at: stamp });
    },

    get attempts() {
      return attempts;
    },

    get remaining() {
      return maxRetries === Infinity ? Infinity : Math.max(0, maxRetries - attempts);
    },

    get exhausted() {
      return attempts >= maxRetries;
    },

    get lastDelayMs() {
      return lastDelayMs;
    },

    get state() {
      return {
        baseMs,
        factor,
        capMs,
        jitter,
        maxRetries: maxRetries === Infinity ? 'Infinity' : maxRetries,
        resetAfterMs,
        attempts,
        remaining: maxRetries === Infinity ? 'Infinity' : Math.max(0, maxRetries - attempts),
        exhausted: attempts >= maxRetries,
        healthySince,
        healthyForMs: healthySince === null ? 0 : Math.max(0, clock() - healthySince),
        nextDelayMs: rawDelay(attempts),
        lastDelayMs,
        history: history.map((entry) => ({ ...entry })),
      };
    },
  };

  return api;
}

/**
 * Map a validated config backoff block (`{baseMs, factor, maxMs, maxRetries}`) onto `createBackoff`.
 * @param {object|null|undefined} cfg
 * @param {object} [overrides] extra `createBackoff` options (rand/now/resetAfterMs)
 * @returns {Backoff}
 */
export function createBackoffFromConfig(cfg, overrides = {}) {
  const source = cfg && typeof cfg === 'object' ? cfg : {};
  return createBackoff({
    baseMs: source.baseMs ?? DEFAULT_BACKOFF.baseMs,
    factor: source.factor ?? DEFAULT_BACKOFF.factor,
    capMs: source.maxMs ?? source.capMs ?? DEFAULT_BACKOFF.capMs,
    maxRetries: source.maxRetries ?? DEFAULT_BACKOFF.maxRetries,
    ...(overrides && typeof overrides === 'object' ? overrides : {}),
  });
}

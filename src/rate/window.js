/**
 * Bucketed sliding-window counter.
 *
 * A token bucket alone cannot express "no more than N actions in any rolling hour" for an arbitrary N:
 * a full bucket plus one hour of refill lets 2N through. The hard caps in the rate limiter therefore use
 * this counter, which keeps the number of actions in each bucket of a fixed-width window and answers
 * "how long until `n` more actions fit under `cap`".
 *
 * Why buckets instead of a timestamp list: a daemon that runs for weeks would otherwise hold a growing
 * array (1500 entries per day, forever). Here memory is `O(windowMs / bucketMs)` — 120 numbers for an
 * hour at 30 s granularity, 96 for a day at 15 min. The price is accuracy: a bucket is forgotten when
 * its slot leaves the window, so the cap can be exceeded by at most one bucket's worth of actions
 * (±30 s for the hourly cap, ±15 min for the daily cap). That is documented and deliberate: rate
 * limiting protects an account, it does not audit a billing meter.
 *
 * The clock is never read here: every method takes the current time `t` (epoch ms) from the caller, so
 * tests drive it with a fake clock and `msUntilFits` stays exact.
 */

/** Granularity choices used by the limiter. */
export const WINDOW_DEFAULTS = Object.freeze({
  hourWindowMs: 3600000,
  hourBucketMs: 30000,
  dayWindowMs: 86400000,
  dayBucketMs: 900000,
});

function requirePositiveInteger(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive integer (got ${String(value)})`);
  }
  return value;
}

/**
 * @typedef {object} SlidingWindow
 * @property {(n: number, t: number) => number} add add `n` counted actions at time `t`
 * @property {(t: number) => number} count counted actions still inside the window at `t`
 * @property {(n: number, cap: number, t: number) => number} msUntilFits ms until `n` more actions fit under `cap` (0 when they fit now)
 * @property {() => void} clear drop every bucket
 * @property {(t: number) => object} snapshot log-safe view
 * @property {number} windowMs
 * @property {number} bucketMs
 * @property {number} span number of buckets inside the window
 */

/**
 * Create a bucketed sliding window.
 *
 * @param {{ windowMs: number, bucketMs: number }} options
 * @returns {SlidingWindow}
 */
export function createSlidingWindow({ windowMs, bucketMs } = {}) {
  const windowSize = requirePositiveInteger(windowMs, 'windowMs');
  const bucketSize = requirePositiveInteger(bucketMs, 'bucketMs');
  if (bucketSize > windowSize) throw new TypeError('bucketMs must be <= windowMs');
  const span = Math.ceil(windowSize / bucketSize);
  /** @type {Map<number, number>} bucket index -> count */
  const buckets = new Map();

  const indexAt = (t) => Math.floor(t / bucketSize);

  function prune(currentIndex) {
    const cutoff = currentIndex - span;
    for (const key of buckets.keys()) {
      if (key <= cutoff) buckets.delete(key);
    }
  }

  function totalAt(currentIndex) {
    let total = 0;
    for (const value of buckets.values()) total += value;
    return total;
  }

  return {
    windowMs: windowSize,
    bucketMs: bucketSize,
    span,

    add(n, t) {
      if (!Number.isFinite(n) || n < 0) throw new TypeError(`n must be a finite number >= 0 (got ${String(n)})`);
      if (!Number.isFinite(t)) throw new TypeError(`t must be a finite epoch ms (got ${String(t)})`);
      const index = indexAt(t);
      const next = (buckets.get(index) ?? 0) + n;
      buckets.set(index, next);
      prune(index);
      return next;
    },

    count(t) {
      if (!Number.isFinite(t)) throw new TypeError(`t must be a finite epoch ms (got ${String(t)})`);
      const current = indexAt(t);
      prune(current);
      return totalAt(current);
    },

    msUntilFits(n, cap, t) {
      if (!Number.isFinite(n) || n <= 0) throw new TypeError(`n must be a positive number (got ${String(n)})`);
      if (!Number.isFinite(cap)) throw new TypeError(`cap must be a finite number (got ${String(cap)})`);
      if (!Number.isFinite(t)) throw new TypeError(`t must be a finite epoch ms (got ${String(t)})`);
      const current = indexAt(t);
      prune(current);
      const total = totalAt(current);
      const excess = total + n - cap;
      if (excess <= 0) return 0;
      const indices = [...buckets.keys()].sort((a, b) => a - b);
      let shed = 0;
      for (const index of indices) {
        shed += buckets.get(index) ?? 0;
        if (shed >= excess) {
          // A bucket at `index` is pruned once the current index reaches `index + span`.
          return Math.max(1, (index + span) * bucketSize - t);
        }
      }
      // Unreachable while `excess <= count(t)`, but a defensive full-window wait is better than 0.
      return Math.max(1, windowSize);
    },

    clear() {
      buckets.clear();
    },

    snapshot(t) {
      if (!Number.isFinite(t)) throw new TypeError(`t must be a finite epoch ms (got ${String(t)})`);
      const current = indexAt(t);
      prune(current);
      const entries = [...buckets.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([index, count]) => ({ from: index * bucketSize, to: (index + 1) * bucketSize, count }));
      return {
        windowMs: windowSize,
        bucketMs: bucketSize,
        span,
        count: totalAt(current),
        oldestAt: entries.length > 0 ? entries[0].from : null,
        buckets: entries,
      };
    },
  };
}

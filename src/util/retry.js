/**
 * Small retry helpers used by the scrape engine and the daemon.
 *
 * Every network/browser action on facebook.com eventually fails transiently (a navigation timeout, a
 * detached frame, a mid-flight page close). The engine must retry those with jittered exponential
 * backoff, but must NOT retry outcomes that will never succeed (a checkpoint/login redirect, an
 * invalid target URL) — retrying those just burns the account's action budget.
 *
 * `withRetry` therefore:
 * - retries only when the predicate says so (default: everything except `isFatal` errors),
 * - caps attempts and total delay,
 * - honours an AbortSignal,
 * - never swallows the final error: it rethrows with `attempts` attached.
 */

/**
 * True for errors that are pointless to retry (bad URL, missing target, challenge redirect).
 * @param {unknown} error
 * @returns {boolean}
 */
export function isFatalError(error) {
  if (!error || typeof error !== 'object') return false;
  const message = String(error.message ?? '');
  if (/invalid url|cannot navigate|invalid argument|ENOENT|target not found|profile .* not defined/i.test(message)) {
    return true;
  }
  if (error.name === 'ConfigError' || error.name === 'StealthError') return true;
  return false;
}

/**
 * Run one action, retrying transient failures with jittered exponential backoff.
 *
 * @template T
 * @param {() => Promise<T>} action
 * @param {{
 *   retries?: number,
 *   baseMs?: number,
 *   maxMs?: number,
 *   jitter?: number,
 *   shouldRetry?: (error: unknown, attempt: number) => boolean,
 *   onRetry?: (info: { error: unknown, attempt: number, delayMs: number }) => void,
 *   signal?: AbortSignal,
 *   sleep?: (ms: number) => Promise<void>,
 * }} [options]
 * @returns {Promise<T>}
 */
export async function withRetry(action, options = {}) {
  if (typeof action !== 'function') {
    throw new TypeError('withRetry: action must be a function returning a promise');
  }
  const opts = options && typeof options === 'object' ? options : {};
  const retries = Number.isInteger(opts.retries) && opts.retries >= 0 ? opts.retries : 3;
  const baseMs = Number.isFinite(opts.baseMs) && opts.baseMs >= 0 ? opts.baseMs : 500;
  const maxMs = Number.isFinite(opts.maxMs) && opts.maxMs > 0 ? opts.maxMs : 30000;
  const jitter = Number.isFinite(opts.jitter) && opts.jitter >= 0 && opts.jitter <= 1 ? opts.jitter : 0.25;
  const shouldRetry = typeof opts.shouldRetry === 'function'
    ? opts.shouldRetry
    : (error) => !isFatalError(error);
  const sleep = typeof opts.sleep === 'function'
    ? opts.sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let attempt = 0;
  let lastError;
  while (attempt <= retries) {
    if (opts.signal?.aborted) {
      const aborted = new Error('operation aborted');
      aborted.name = 'AbortError';
      throw aborted;
    }
    attempt += 1;
    try {
      return await action();
    } catch (error) {
      lastError = error;
      if (attempt > retries || !shouldRetry(error, attempt)) break;
      const raw = Math.min(maxMs, baseMs * Math.pow(2, attempt - 1));
      const spread = raw * jitter;
      const delayMs = Math.max(0, Math.round(raw - spread + Math.random() * spread * 2));
      try {
        opts.onRetry?.({ error, attempt, delayMs });
      } catch {
        /* logging must never break the retry loop */
      }
      await sleep(delayMs);
    }
  }
  try {
    if (lastError && typeof lastError === 'object' && lastError.attempts === undefined) {
      lastError.attempts = attempt;
    }
  } catch {
    /* frozen error objects are fine */
  }
  throw lastError;
}

/**
 * Navigate a Playwright page with retry on transient failures (timeout, disconnection, net error).
 *
 * @param {import('playwright').Page} page
 * @param {string} url
 * @param {{ waitUntil?: string, timeout?: number, retries?: number, logger?: object, signal?: AbortSignal }} [options]
 * @returns {Promise<import('playwright').Response | null>}
 */
export async function gotoWithRetry(page, url, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  return withRetry(
    () => page.goto(url, {
      waitUntil: opts.waitUntil ?? 'domcontentloaded',
      timeout: Number.isFinite(opts.timeout) ? opts.timeout : 45000,
    }),
    {
      retries: Number.isInteger(opts.retries) ? opts.retries : 2,
      baseMs: 750,
      maxMs: 15000,
      signal: opts.signal,
      onRetry: ({ attempt, delayMs, error }) => {
        opts.logger?.warn?.('navigation retry', {
          url,
          attempt,
          delayMs,
          error: String(error?.message ?? error).slice(0, 200),
        });
      },
    },
  );
}
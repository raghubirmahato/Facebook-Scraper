/**
 * `/api/graphql/` response interceptor: capture, parse, walk, normalise, de-duplicate.
 *
 * Contract
 * --------
 * ```
 * const interceptor = attachGraphqlInterceptor(page, {
 *   baseUrl,           // optional; used to absolutise relative profile/media URLs
 *   graphqlPathPrefix, // default '/api/graphql' (config key of the same name)
 *   onRecord,          // async (record, meta) => void   receives canonical C5 records
 *   logger,            // optional createLogger() instance; missing methods are tolerated
 *   dedupe,            // default true: emit a key once, re-emit only when new fields arrived
 * });
 * await interceptor.flush();     // wait for bodies still being parsed
 * interceptor.records();         // merged canonical records seen so far
 * interceptor.stats();           // counters snapshot
 * interceptor.ingest(payload);   // feed a payload manually (cached JSON, tests, replay)
 * interceptor.detach();          // idempotent; stops listening and closes the gate
 * ```
 *
 * It accepts a Playwright `Page` **or** `BrowserContext` (both emit `response`), which matters
 * because the daemon attaches one interceptor per persistent context instead of per tab.
 *
 * Robustness rules (all of them are load-bearing in a 24/7 run)
 * -------------------------------------------------------------
 * - Non-2xx, non-JSON, empty, HTML, oversized and binary responses are counted and skipped; they
 *   never throw and never reach the normaliser. Facebook answers GraphQL calls with rate-limit HTML
 *   and challenge redirects often enough that treating those as fatal would end a run.
 * - Every `response.text()` failure (page closed mid-flight, aborted request) is swallowed and
 *   counted, because a tab closing is normal.
 * - Handlers are asynchronous but tracked, so `flush()` gives callers a deterministic barrier before
 *   they checkpoint or close the browser.
 * - `onRecord`/`onPayload` exceptions are counted, not propagated: a consumer bug must not stop the
 *   harvest.
 * - `detach()` removes the listener and makes late responses no-ops.
 */
import { walkEntities } from './walker.js';
import { createDeduper, normalizeEntity, recordKey } from './normalize.js';

/** Responses larger than this are skipped (a 16 MB GraphQL body is never a real page payload). */
export const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;
/** Payloads larger than this many entities per response are still walked, just capped. */
export const DEFAULT_MAX_DEPTH = 30;
export const DEFAULT_MAX_NODES = 200000;

/** Resource types that can never carry a JSON GraphQL payload. */
const SKIPPED_RESOURCE_TYPES = new Set([
  'image',
  'media',
  'font',
  'stylesheet',
  'script',
  'manifest',
  'texttrack',
  'websocket',
  'eventsource',
]);

/** Content types worth reading. Anything else (images, video, HTML) is skipped unread. */
const READABLE_CONTENT_TYPE = /json|javascript|ecmascript|text\/plain/i;

const NOOP_LOGGER = Object.freeze({
  debug() {},
  info() {},
  warn() {},
  error() {},
});

function wrapLogger(logger) {
  if (!logger || typeof logger !== 'object') return NOOP_LOGGER;
  return {
    debug: (...args) => {
      try {
        if (typeof logger.debug === 'function') logger.debug(...args);
      } catch {
        /* logging must never break the interceptor */
      }
    },
    info: (...args) => {
      try {
        if (typeof logger.info === 'function') logger.info(...args);
      } catch {
        /* ignore */
      }
    },
    warn: (...args) => {
      try {
        if (typeof logger.warn === 'function') logger.warn(...args);
      } catch {
        /* ignore */
      }
    },
    error: (...args) => {
      try {
        if (typeof logger.error === 'function') logger.error(...args);
      } catch {
        /* ignore */
      }
    },
  };
}

function errorMessage(err) {
  if (err && typeof err.message === 'string' && err.message !== '') return err.message;
  return String(err);
}

/**
 * Build a URL matcher for GraphQL responses.
 *
 * `graphqlPathPrefix` may be a path (`/api/graphql`, the config default) or an absolute URL. Only
 * http(s) URLs can match: `data:`, `blob:` and `file:` URLs are rejected before any parsing.
 *
 * @param {{ baseUrl?: string|null, graphqlPathPrefix?: string|null }} [options]
 * @returns {(url: unknown) => boolean}
 */
export function createGraphqlUrlMatcher({ baseUrl = null, graphqlPathPrefix = '/api/graphql' } = {}) {
  let prefix = typeof graphqlPathPrefix === 'string' && graphqlPathPrefix.trim() !== ''
    ? graphqlPathPrefix.trim()
    : '/api/graphql';
  prefix = prefix.replace(/\/+$/, '');
  if (prefix === '') prefix = '/api/graphql';
  const absolutePrefix = /^https?:\/\//i.test(prefix) ? prefix : null;

  // `baseUrl` is accepted for symmetry and future origin pinning; matching itself stays path based so
  // www/m/graphql subdomains are all captured.
  void baseUrl;

  return (url) => {
    if (typeof url !== 'string' || url === '') return false;
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (absolutePrefix !== null) return url.startsWith(absolutePrefix);
    const pathname = parsed.pathname;
    const index = pathname.indexOf(prefix);
    if (index === -1) return false;
    // Require a path-segment boundary on both sides: `/api/graphqlx/` must NOT match `/api/graphql`.
    const beforeOk = index === 0 || pathname[index - 1] === '/';
    const end = index + prefix.length;
    const afterOk = end >= pathname.length || pathname[end] === '/';
    return beforeOk && afterOk;
  };
}

const XSSI_PREFIXES = Object.freeze(['for (;;);', ")]}'", "while(1);"]);

/**
 * Parse a response body as JSON, tolerating the wrappers real endpoints put in front of JSON
 * (BOM, XSSI guards, whitespace) and rejecting HTML without a wasteful `JSON.parse`.
 *
 * @param {unknown} text
 * @returns {unknown} parsed value, or `undefined` when the body is not JSON
 */
export function parseJsonBody(text) {
  if (typeof text !== 'string') return undefined;
  let body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  body = body.trim();
  if (body === '') return undefined;

  let stripped = true;
  while (stripped) {
    stripped = false;
    for (const prefix of XSSI_PREFIXES) {
      if (body.startsWith(prefix)) {
        body = body.slice(prefix.length);
        stripped = true;
      }
    }
    body = body.trimStart();
  }
  if (body === '') return undefined;
  if (body[0] !== '{' && body[0] !== '[') return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/**
 * Attach the interceptor.
 *
 * @param {object} target Playwright `Page` or `BrowserContext` (anything with `on('response')`/`off`)
 * @param {{
 *   baseUrl?: string|null, graphqlPathPrefix?: string|null,
 *   onRecord?: ((record: object, meta: object) => unknown)|null,
 *   onPayload?: ((payload: unknown, meta: object) => unknown)|null,
 *   onError?: ((err: Error, context: object) => void)|null,
 *   logger?: object|null, profileId?: string|null, target?: string|null,
 *   source?: string, dedupe?: boolean, maxDepth?: number, maxNodes?: number,
 *   maxBodyBytes?: number, maxRecords?: number, now?: Date|(() => Date), includeExtra?: boolean,
 * }} [options]
 * @returns {{ detach: () => void, flush: (opts?: { timeoutMs?: number }) => Promise<boolean>,
 *   stats: () => object, records: () => Array<object>, keys: () => string[], deduper: object|null,
 *   matcher: (url: unknown) => boolean, ingest: (payload: unknown, meta?: object) => Promise<object>,
 *   attached: () => boolean }}
 */
export function attachGraphqlInterceptor(target, options = {}) {
  if (!target || typeof target.on !== 'function') {
    throw new TypeError('attachGraphqlInterceptor: expected a Playwright Page or BrowserContext (missing .on)');
  }
  const offTarget = typeof target.off === 'function' ? target.off.bind(target) : typeof target.removeListener === 'function' ? target.removeListener.bind(target) : null;
  if (offTarget === null) {
    throw new TypeError('attachGraphqlInterceptor: target must support off() or removeListener()');
  }
  const opts = options ?? {};
  if (typeof opts !== 'object') throw new TypeError('attachGraphqlInterceptor: options must be an object');
  if (opts.onRecord !== undefined && opts.onRecord !== null && typeof opts.onRecord !== 'function') {
    throw new TypeError('attachGraphqlInterceptor: onRecord must be a function');
  }
  if (opts.onPayload !== undefined && opts.onPayload !== null && typeof opts.onPayload !== 'function') {
    throw new TypeError('attachGraphqlInterceptor: onPayload must be a function');
  }

  const logger = wrapLogger(opts.logger);
  const matcher = createGraphqlUrlMatcher({
    baseUrl: typeof opts.baseUrl === 'string' ? opts.baseUrl : null,
    graphqlPathPrefix: typeof opts.graphqlPathPrefix === 'string' ? opts.graphqlPathPrefix : '/api/graphql',
  });
  const onRecord = typeof opts.onRecord === 'function' ? opts.onRecord : null;
  const onPayload = typeof opts.onPayload === 'function' ? opts.onPayload : null;
  const onError = typeof opts.onError === 'function' ? opts.onError : null;
  const maxDepth = Number.isInteger(opts.maxDepth) && opts.maxDepth > 0 ? opts.maxDepth : DEFAULT_MAX_DEPTH;
  const maxNodes = Number.isInteger(opts.maxNodes) && opts.maxNodes > 0 ? opts.maxNodes : DEFAULT_MAX_NODES;
  const maxBodyBytes = Number.isInteger(opts.maxBodyBytes) && opts.maxBodyBytes > 0 ? opts.maxBodyBytes : DEFAULT_MAX_BODY_BYTES;
  const maxRecords = Number.isInteger(opts.maxRecords) && opts.maxRecords > 0 ? opts.maxRecords : 0;
  const includeExtra = opts.includeExtra === true;
  const useDedupe = opts.dedupe !== false;
  const deduper = useDedupe ? createDeduper() : null;
  const emittedRecords = [];
  const now = opts.now;
  const baseUrl = typeof opts.baseUrl === 'string' && opts.baseUrl !== '' ? opts.baseUrl : undefined;

  /** @type {Record<string, any>} */
  const stats = {
    responses: 0,
    matched: 0,
    bodies: 0,
    parsed: 0,
    entities: 0,
    emitted: 0,
    duplicates: 0,
    mergedUpdates: 0,
    skippedStatus: 0,
    skippedResourceType: 0,
    skippedContentType: 0,
    skippedEmpty: 0,
    skippedOversized: 0,
    skippedNonJson: 0,
    failed: 0,
    callbackErrors: 0,
    limitReached: false,
    lastError: null,
    nodesVisited: 0,
    depthLimitHits: 0,
    nodeLimitHits: 0,
    maxDepthSeen: 0,
  };

  const pending = new Set();
  let detached = false;

  const notifyError = (err, context) => {
    if (typeof onError !== 'function') return;
    try {
      onError(err instanceof Error ? err : new Error(String(err)), context);
    } catch {
      /* ignore */
    }
  };

  const rejectLimit = () => {
    if (detached) return true;
    if (maxRecords > 0 && stats.emitted >= maxRecords) {
      if (!stats.limitReached) {
        stats.limitReached = true;
        logger.info('graphql interceptor reached maxRecords', { maxRecords });
      }
      return true;
    }
    return false;
  };

  const emitRecord = async (record, meta) => {
    let recordToEmit = record;
    if (deduper !== null) {
      const result = deduper.add(record);
      if (result.record !== null) recordToEmit = result.record;
      if (result.duplicate && !result.changed) {
        stats.duplicates += 1;
        return;
      }
      if (result.duplicate && result.changed) stats.mergedUpdates += 1;
    }
    stats.emitted += 1;
    if (deduper === null) emittedRecords.push(recordToEmit);
    if (onRecord === null) return;
    try {
      await onRecord(recordToEmit, meta);
    } catch (err) {
      stats.callbackErrors += 1;
      stats.lastError = errorMessage(err);
      logger.warn('onRecord callback threw', { error: errorMessage(err) });
      notifyError(err, { phase: 'onRecord', record: recordToEmit, meta });
    }
  };

  /**
   * Walk an already-parsed payload. Exposed so cached/replayed payloads and tests use exactly the
   * same path as live traffic.
   */
  const ingest = async (payload, meta = {}) => {
    const result = { records: [], walk: null };
    if (detached) return result;
    const responseMeta = {
      url: typeof meta.url === 'string' ? meta.url : null,
      status: typeof meta.status === 'number' ? meta.status : null,
      resourceType: typeof meta.resourceType === 'string' ? meta.resourceType : null,
      contentType: typeof meta.contentType === 'string' ? meta.contentType : null,
      bytes: typeof meta.bytes === 'number' ? meta.bytes : null,
    };

    if (onPayload !== null) {
      try {
        await onPayload(payload, responseMeta);
      } catch (err) {
        stats.callbackErrors += 1;
        stats.lastError = errorMessage(err);
        logger.warn('onPayload callback threw', { error: errorMessage(err) });
        notifyError(err, { phase: 'onPayload', meta: responseMeta });
      }
    }

    const found = [];
    const walk = walkEntities(payload, {
      maxDepth,
      maxNodes,
      onEntity: (entity, entityMeta) => {
        if (maxRecords > 0 && stats.emitted >= maxRecords) return;
        const record = normalizeEntity(entity, {
          profileId: opts.profileId ?? null,
          target: opts.target === null || opts.target === undefined
            ? null
            : typeof opts.target === 'string'
              ? opts.target
              : String(opts.target),
          source: typeof opts.source === 'string' ? opts.source : 'graphql',
          path: entityMeta.path,
          ancestors: entityMeta.ancestors,
          baseUrl,
          now,
          includeExtra,
        });
        if (record !== null) found.push({ record, meta: entityMeta });
      },
    });

    result.walk = walk;
    stats.nodesVisited += walk.visitedNodes;
    stats.entities += found.length;
    if (walk.depthLimitHit) stats.depthLimitHits += 1;
    if (walk.nodeLimitHit) stats.nodeLimitHits += 1;
    if (walk.maxDepthReached > stats.maxDepthSeen) stats.maxDepthSeen = walk.maxDepthReached;
    if (walk.callbackErrors > 0) {
      stats.callbackErrors += walk.callbackErrors;
      stats.lastError = walk.firstCallbackError;
    }

    for (const item of found) {
      if (rejectLimit()) break;
      await emitRecord(item.record, {
        ...responseMeta,
        depth: item.meta.depth,
        path: item.meta.path,
        ancestors: item.meta.ancestors,
        walk: {
          nodeLimitHit: walk.nodeLimitHit,
          depthLimitHit: walk.depthLimitHit,
          visitedNodes: walk.visitedNodes,
        },
      });
      result.records.push(item.record);
    }

    return result;
  };

  const processResponse = async (response) => {
    stats.responses += 1;
    let url = '';
    try {
      url = typeof response.url === 'function' ? response.url() : '';
    } catch {
      return;
    }
    if (!matcher(url)) return;
    stats.matched += 1;
    if (detached) return;

    let status = 0;
    try {
      status = typeof response.status === 'function' ? response.status() : 0;
    } catch {
      status = 0;
    }
    if (status !== 0 && (status < 200 || status >= 300)) {
      stats.skippedStatus += 1;
      return;
    }

    let resourceType = null;
    try {
      const request = typeof response.request === 'function' ? response.request() : null;
      resourceType = request && typeof request.resourceType === 'function' ? request.resourceType() : null;
    } catch {
      resourceType = null;
    }
    if (typeof resourceType === 'string' && SKIPPED_RESOURCE_TYPES.has(resourceType)) {
      stats.skippedResourceType += 1;
      return;
    }

    let contentType = '';
    try {
      const headers = typeof response.headers === 'function' ? await response.headers() : null;
      if (headers && typeof headers === 'object') {
        const found = headers['content-type'] ?? headers['Content-Type'] ?? '';
        contentType = typeof found === 'string' ? found : '';
      }
    } catch {
      contentType = '';
    }
    if (contentType !== '' && !READABLE_CONTENT_TYPE.test(contentType)) {
      stats.skippedContentType += 1;
      return;
    }

    let body;
    try {
      body = await response.text();
    } catch (err) {
      // Page/context closed or the request was aborted mid-flight: expected during rotation.
      stats.failed += 1;
      stats.lastError = errorMessage(err);
      logger.debug('graphql response body unavailable', { url, error: errorMessage(err) });
      notifyError(err, { phase: 'body', url, status, resourceType });
      return;
    }
    stats.bodies += 1;
    if (typeof body !== 'string' || body.trim() === '') {
      stats.skippedEmpty += 1;
      return;
    }
    if (body.length > maxBodyBytes) {
      stats.skippedOversized += 1;
      logger.warn('graphql response body too large - skipped', { url, bytes: body.length, maxBodyBytes });
      return;
    }
    const payload = parseJsonBody(body);
    if (payload === undefined) {
      stats.skippedNonJson += 1;
      logger.debug('graphql response was not JSON - skipped', { url, status, contentType, bytes: body.length });
      return;
    }
    stats.parsed += 1;
    await ingest(payload, { url, status, resourceType, contentType, bytes: body.length });
    logger.debug('graphql payload ingested', {
      url,
      status,
      bytes: body.length,
      emitted: stats.emitted,
    });
  };

  const onResponse = (response) => {
    if (detached) return;
    const task = processResponse(response).catch((err) => {
      stats.failed += 1;
      stats.lastError = errorMessage(err);
      logger.warn('graphql interceptor failed to process a response', { error: errorMessage(err) });
      notifyError(err, { phase: 'process' });
    });
    pending.add(task);
    task.finally(() => {
      pending.delete(task);
    });
  };

  const onClose = () => {
    detach();
  };

  function detach() {
    if (detached) return;
    detached = true;
    try {
      offTarget('response', onResponse);
    } catch {
      /* target already gone */
    }
    try {
      offTarget('close', onClose);
    } catch {
      /* ignore */
    }
  }

  const flush = async (flushOptions = {}) => {
    const requested = flushOptions && typeof flushOptions === 'object' ? flushOptions.timeoutMs : undefined;
    const timeoutMs = typeof requested === 'number' ? requested : 15000;
    const tasks = [...pending];
    if (tasks.length === 0) return true;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      await Promise.allSettled(tasks);
      return true;
    }
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
    const settled = Promise.allSettled(tasks).then(() => true);
    const finished = await Promise.race([settled, timeout]);
    if (timer !== null) clearTimeout(timer);
    return finished === true;
  };

  const statsSnapshot = () => ({
    ...stats,
    pending: pending.size,
    detached,
    held: deduper !== null ? deduper.size : emittedRecords.length,
  });

  const records = () => (deduper !== null ? deduper.records() : [...emittedRecords]);
  const keys = () => records().map((record) => recordKey(record)).filter((key) => key !== null);

  target.on('response', onResponse);
  try {
    target.on('close', onClose);
  } catch {
    // A BrowserContext has no 'close' in older Playwright builds; detaching on close is a nicety.
  }

  logger.debug('graphql interceptor attached', {
    graphqlPathPrefix: typeof opts.graphqlPathPrefix === 'string' ? opts.graphqlPathPrefix : '/api/graphql',
    maxDepth,
    maxNodes,
    dedupe: useDedupe,
  });

  return {
    detach,
    flush,
    stats: statsSnapshot,
    records,
    keys,
    deduper,
    matcher,
    ingest,
    attached: () => !detached,
  };
}

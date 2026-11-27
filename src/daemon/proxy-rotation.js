/**
 * Proxy rotation (contract C10/E13).
 *
 * Rules that a scraping network must obey
 * ---------------------------------------
 * 1. **Sticky per session.** A logged-in Facebook session belongs to one egress IP. Rotating the IP
 *    while the cookies stay the same is one of the strongest "this is automation" signals there is,
 *    so once a proxy is assigned to `stickyKey` (usually the profile name) it keeps being returned
 *    until something marks it failed.
 * 2. **Deterministic.** There is no randomness here: the same pool, the same failures and the same
 *    cursor always produce the same selection, so a daemon restart or a test replay picks the same
 *    proxy. Rotation is round-robin over the pool order with a health-aware preference.
 * 3. **Health-aware.** A proxy that failed `unhealthyAfterFailures` times sits out for `cooldownMs`;
 *    a proxy that keeps succeeding is preferred over one that is merely alive.
 * 4. **Credentials never leak.** `password` is resolved lazily from `passwordEnv` (or from a literal /
 *    `${ENV:NAME}` value) only when the browser is actually configured. Views, snapshots, history and
 *    log lines contain ids and servers, never a password.
 * 5. **Exclusions are explicit.** `next({ exclude })` is how the supervisor says "not this one" while
 *    it probes, without poisoning the health score of a proxy that has not actually failed.
 */
import { PROXY_PROTOCOLS, isPlainObject } from '../config.js';

export const DEFAULT_PROXY_ROTATION = Object.freeze({
  unhealthyAfterFailures: 2,
  cooldownMs: 300000,
  historyLimit: 200,
  initialScore: 100,
  successDelta: 5,
  failureDelta: -50,
  minScore: -100,
  maxScore: 100,
  /** Environment variable read when a pool entry names no `passwordEnv` and has no literal password. */
  passwordEnv: 'FB_PROXY_PASSWORD',
});

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENV_PLACEHOLDER = /^\$\{ENV:([A-Za-z_][A-Za-z0-9_]*)\}$/;

/** Error type for invalid pools and missing credentials. */
export class ProxyRotationError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, field?: string, cause?: unknown }} [details]
   */
  constructor(message, { code = 'PROXY_ROTATION_INVALID', field = '', cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ProxyRotationError';
    this.code = code;
    this.field = field;
  }
}

function text(value, { max = 1024 } = {}) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, max) : null;
}

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Validate and normalise one pool entry. Throws {@link ProxyRotationError} so a typo in the config is
 * loud at startup instead of a mystery at 03:00.
 *
 * @param {unknown} raw
 * @param {number} index
 * @param {{ passwordEnv: string }} context
 * @returns {object} internal entry
 */
export function normalizeProxyEntry(raw, index, context = {}) {
  const field = `proxyPool[${index}]`;
  if (!isPlainObject(raw)) {
    throw new ProxyRotationError(`${field} must be an object with a server URL`, {
      code: 'PROXY_ROTATION_INVALID',
      field,
    });
  }
  const server = text(raw.server, { max: 1024 });
  if (server === null) {
    throw new ProxyRotationError(`${field}.server is required`, { code: 'PROXY_ROTATION_INVALID', field: `${field}.server` });
  }
  let parsed;
  try {
    parsed = new URL(server);
  } catch {
    throw new ProxyRotationError(`${field}.server must be a proxy URL such as "http://host:8080" (got ${JSON.stringify(server)})`, {
      code: 'PROXY_ROTATION_INVALID',
      field: `${field}.server`,
    });
  }
  const protocol = parsed.protocol.replace(/:$/, '').toLowerCase();
  if (!PROXY_PROTOCOLS.includes(protocol)) {
    throw new ProxyRotationError(`${field}.server protocol must be one of ${PROXY_PROTOCOLS.join(', ')} (got "${protocol}")`, {
      code: 'PROXY_ROTATION_INVALID',
      field: `${field}.server`,
    });
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new ProxyRotationError(
      `${field}.server must not embed credentials; use ${field}.username / ${field}.password so they stay redactable`,
      { code: 'PROXY_ROTATION_INVALID', field: `${field}.server` },
    );
  }
  const port = Number(parsed.port || '');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ProxyRotationError(`${field}.server must include a port between 1 and 65535 (got "${parsed.port || ''}")`, {
      code: 'PROXY_ROTATION_INVALID',
      field: `${field}.server`,
    });
  }
  if (!parsed.hostname) {
    throw new ProxyRotationError(`${field}.server must include a host`, {
      code: 'PROXY_ROTATION_INVALID',
      field: `${field}.server`,
    });
  }

  const idRaw = raw.id === undefined || raw.id === null ? `proxy-${index + 1}` : raw.id;
  const id = typeof idRaw === 'string' ? idRaw.trim() : '';
  if (!ID_PATTERN.test(id)) {
    throw new ProxyRotationError(
      `${field}.id must be letters, digits, dot, dash or underscore (starting with a letter or digit), got ${JSON.stringify(idRaw)}`,
      { code: 'PROXY_ROTATION_INVALID', field: `${field}.id` },
    );
  }

  const username = text(raw.username, { max: 256 });
  const passwordValue = typeof raw.password === 'string' && raw.password !== '' ? raw.password : null;
  const embedded = passwordValue === null ? null : ENV_PLACEHOLDER.exec(passwordValue);
  const passwordEnvFromPassword = embedded ? embedded[1] : null;
  // Precedence: explicit `passwordEnv` -> `password: "${ENV:NAME}"` -> literal `password` -> the
  // factory default, and the default only applies to an entry that authenticates (has a username).
  let passwordEnvName = text(raw.passwordEnv, { max: 128 }) ?? passwordEnvFromPassword ?? null;
  let literalPassword = null;
  if (passwordEnvName === null) {
    if (passwordValue !== null) literalPassword = passwordValue;
    else if (username !== null) passwordEnvName = text(context.passwordEnv, { max: 128 });
  }

  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    throw new ProxyRotationError(`${field}.enabled must be a boolean`, {
      code: 'PROXY_ROTATION_INVALID',
      field: `${field}.enabled`,
    });
  }

  return {
    id,
    server: `${protocol}://${parsed.hostname.toLowerCase()}:${port}`,
    host: parsed.hostname,
    username,
    password: literalPassword,
    passwordEnv: passwordEnvName,
    region: text(raw.region, { max: 64 }),
    label: text(raw.label, { max: 128 }),
    enabled: raw.enabled !== false,
    failures: 0,
    successes: 0,
    score: Number.isFinite(context.initialScore) ? context.initialScore : DEFAULT_PROXY_ROTATION.initialScore,
    selectedCount: 0,
    lastSelectedAt: null,
    lastFailureAt: null,
    lastSuccessAt: null,
    lastReason: null,
    cooldownUntil: null,
  };
}

function normalizeExclude(exclude) {
  if (exclude === undefined || exclude === null) return new Set();
  const list = Array.isArray(exclude) ? exclude : [exclude];
  const ids = new Set();
  for (const item of list) {
    if (typeof item === 'string' && item.trim() !== '') ids.add(item.trim());
    else if (isPlainObject(item) && typeof item.id === 'string') ids.add(item.id.trim());
  }
  return ids;
}

/**
 * @typedef {object} ProxyView log-safe projection of a pool entry (never contains credentials)
 * @property {string} id
 * @property {string} server
 * @property {string|null} username
 * @property {string|null} region
 * @property {string|null} label
 * @property {boolean} enabled
 * @property {boolean} healthy
 * @property {boolean} cooling
 * @property {number} cooldownRemainingMs
 * @property {number} failures
 * @property {number} successes
 * @property {number} score
 * @property {number} selectedCount
 * @property {string|null} lastSelectedAt
 * @property {string|null} lastFailureAt
 * @property {string|null} lastSuccessAt
 * @property {string|null} lastReason
 * @property {string|null} cooldownUntil
 * @property {boolean} sticky
 */

/**
 * Create a proxy rotator over a configured pool.
 *
 * @param {object} options
 * @param {Array<object>} options.pool `proxyPool` entries from the validated config
 * @param {string|null} [options.stickyKey] session identity that owns the sticky assignment (profile name)
 * @param {() => number} [options.now] clock in epoch ms
 * @param {Record<string, string|undefined>} [options.env] environment for password resolution
 * @param {string} [options.passwordEnv] variable read when an entry has no literal password
 * @param {object} [options.logger] logger with debug/warn/info
 * @param {number} [options.unhealthyAfterFailures]
 * @param {number} [options.cooldownMs]
 * @param {number} [options.historyLimit]
 * @param {number} [options.initialScore]
 * @param {number} [options.successDelta]
 * @param {number} [options.failureDelta]
 * @param {number} [options.minScore]
 * @param {number} [options.maxScore]
 * @param {number} [options.startIndex] initial cursor (0 = first pool entry)
 * @returns {object} proxy rotator
 */
export function createProxyRotator(options = {}) {
  const input = isPlainObject(options) ? options : {};
  if (!Array.isArray(input.pool)) {
    throw new ProxyRotationError('createProxyRotator: `pool` must be an array of proxy entries', {
      code: 'PROXY_ROTATION_INVALID',
      field: 'pool',
    });
  }
  const settings = {
    unhealthyAfterFailures: Number.isInteger(input.unhealthyAfterFailures) && input.unhealthyAfterFailures >= 1
      ? input.unhealthyAfterFailures
      : DEFAULT_PROXY_ROTATION.unhealthyAfterFailures,
    cooldownMs: typeof input.cooldownMs === 'number' && Number.isFinite(input.cooldownMs) && input.cooldownMs >= 0
      ? input.cooldownMs
      : DEFAULT_PROXY_ROTATION.cooldownMs,
    historyLimit: Number.isInteger(input.historyLimit) && input.historyLimit >= 1
      ? Math.min(input.historyLimit, 10000)
      : DEFAULT_PROXY_ROTATION.historyLimit,
    initialScore: typeof input.initialScore === 'number' && Number.isFinite(input.initialScore)
      ? input.initialScore
      : DEFAULT_PROXY_ROTATION.initialScore,
    successDelta: typeof input.successDelta === 'number' && Number.isFinite(input.successDelta)
      ? input.successDelta
      : DEFAULT_PROXY_ROTATION.successDelta,
    failureDelta: typeof input.failureDelta === 'number' && Number.isFinite(input.failureDelta)
      ? input.failureDelta
      : DEFAULT_PROXY_ROTATION.failureDelta,
    minScore: typeof input.minScore === 'number' && Number.isFinite(input.minScore)
      ? input.minScore
      : DEFAULT_PROXY_ROTATION.minScore,
    maxScore: typeof input.maxScore === 'number' && Number.isFinite(input.maxScore)
      ? input.maxScore
      : DEFAULT_PROXY_ROTATION.maxScore,
    passwordEnv: typeof input.passwordEnv === 'string' && input.passwordEnv.trim() !== ''
      ? input.passwordEnv.trim()
      : DEFAULT_PROXY_ROTATION.passwordEnv,
  };

  const /** @type {Array<object>} */ entries = input.pool.map((raw, index) =>
    normalizeProxyEntry(raw, index, { ...settings, passwordEnv: settings.passwordEnv }),
  );
  const byId = new Map();
  for (const entry of entries) {
    if (byId.has(entry.id)) {
      throw new ProxyRotationError(`duplicate proxy id "${entry.id}" in the pool`, {
        code: 'PROXY_ROTATION_INVALID',
        field: 'pool',
      });
    }
    byId.set(entry.id, entry);
  }
  if (entries.length === 0) {
    throw new ProxyRotationError('createProxyRotator: the pool is empty; no egress can be selected', {
      code: 'PROXY_ROTATION_INVALID',
      field: 'pool',
    });
  }

  const now = typeof input.now === 'function' ? input.now : () => Date.now();
  const env = isPlainObject(input.env) ? input.env : process.env;
  const logger = isPlainObject(input.logger) ? input.logger : null;
  const stickyKey = typeof input.stickyKey === 'string' && input.stickyKey.trim() !== '' ? input.stickyKey.trim() : null;
  const history = [];
  let cursor = Number.isInteger(input.startIndex) && input.startIndex >= 0 ? input.startIndex % entries.length : 0;
  /** @type {string|null} */
  let stickyId = null;
  /** @type {string|null} */
  let lastId = null;

  const clock = () => {
    const value = now();
    return Number.isFinite(value) ? value : Date.now();
  };

  function log(level, message, fields) {
    try {
      const fn = logger && typeof logger[level] === 'function' ? logger[level] : null;
      if (fn) fn.call(logger, message, fields);
    } catch {
      /* logging must never break rotation */
    }
  }

  function pushHistory(at, event, proxyId, reason) {
    history.push({ at: new Date(at).toISOString(), event, proxyId: proxyId ?? null, reason: reason ?? null });
    if (history.length > settings.historyLimit) history.splice(0, history.length - settings.historyLimit);
  }

  function cooldownRemaining(entry, at) {
    if (entry.cooldownUntil === null) return 0;
    const until = new Date(entry.cooldownUntil).getTime();
    return Number.isFinite(until) && until > at ? until - at : 0;
  }

  /**
   * A cooldown that has elapsed means "try once more": the failure counter and the score are reset to
   * a neutral trial. Without this an entry that failed twice would keep a low score forever, lose
   * every health-aware tie-break and effectively never come back.
   */
  function refresh(entry, at) {
    if (entry.cooldownUntil === null) return;
    const until = new Date(entry.cooldownUntil).getTime();
    if (!Number.isFinite(until) || until <= at) {
      entry.cooldownUntil = null;
      entry.failures = 0;
      entry.score = settings.initialScore;
    }
  }

  function refreshAll(at) {
    for (const entry of entries) refresh(entry, at);
  }

  function isCooling(entry, at) {
    return cooldownRemaining(entry, at) > 0;
  }

  function isUnhealthy(entry) {
    return entry.failures >= settings.unhealthyAfterFailures;
  }

  function eligible(entry, exclude, at) {
    if (!entry.enabled) return false;
    if (exclude.has(entry.id)) return false;
    if (isCooling(entry, at)) return false;
    if (isUnhealthy(entry)) return false;
    return true;
  }

  function viewOf(entry, at) {
    return {
      id: entry.id,
      server: entry.server,
      username: entry.username,
      region: entry.region,
      label: entry.label,
      enabled: entry.enabled,
      healthy: entry.enabled && !isUnhealthy(entry) && !isCooling(entry, at),
      cooling: isCooling(entry, at),
      cooldownRemainingMs: cooldownRemaining(entry, at),
      failures: entry.failures,
      successes: entry.successes,
      score: entry.score,
      selectedCount: entry.selectedCount,
      lastSelectedAt: entry.lastSelectedAt,
      lastFailureAt: entry.lastFailureAt,
      lastSuccessAt: entry.lastSuccessAt,
      lastReason: entry.lastReason,
      cooldownUntil: entry.cooldownUntil,
      sticky: stickyId === entry.id,
    };
  }

  function requireEntry(reference) {
    const id = typeof reference === 'string' ? reference.trim() : isPlainObject(reference) ? String(reference.id ?? '') : '';
    const entry = byId.get(id);
    if (!entry) {
      throw new ProxyRotationError(`unknown proxy id ${JSON.stringify(id)} (pool: ${entries.map((item) => item.id).join(', ')})`, {
        code: 'PROXY_ROTATION_UNKNOWN',
        field: 'id',
      });
    }
    return entry;
  }

  const rotator = {
    /** Ids in pool order. */
    ids() {
      return entries.map((entry) => entry.id);
    },

    /** Current sticky proxy id (null when nothing is assigned). */
    current() {
      return stickyId;
    },

    /** The sticky key this rotator is bound to (usually a profile name). */
    get stickyKey() {
      return stickyKey;
    },

    /**
     * Pick the proxy for the next browser launch.
     *
     * @param {{ exclude?: Array<string|object>, reason?: string }|Array<string|object>} [options]
     * @returns {ProxyView|null} null when no proxy is usable (the caller must cool down or stop)
     */
    next(options = {}) {
      const opts = Array.isArray(options) ? { exclude: options } : isPlainObject(options) ? options : {};
      const exclude = normalizeExclude(opts.exclude);
      const reason = typeof opts.reason === 'string' && opts.reason !== '' ? opts.reason.slice(0, 120) : 'select';
      const at = clock();
      refreshAll(at);

      // Sticky first: one session, one egress IP.
      if (stickyId !== null) {
        const sticky = byId.get(stickyId) ?? null;
        if (sticky && eligible(sticky, exclude, at)) {
          sticky.selectedCount += 1;
          sticky.lastSelectedAt = new Date(at).toISOString();
          lastId = sticky.id;
          pushHistory(at, 'select-sticky', sticky.id, reason);
          log('debug', 'proxy selected (sticky)', { proxyId: sticky.id, reason });
          return viewOf(sticky, at);
        }
        if (sticky && !eligible(sticky, exclude, at)) {
          // The sticky proxy is excluded (probe) — do not destroy it, just report why we moved on.
          pushHistory(at, 'sticky-skipped', sticky.id, exclude.has(sticky.id) ? 'excluded' : 'unhealthy');
        }
      }

      const candidates = [];
      for (let step = 0; step < entries.length; step += 1) {
        const entry = entries[(cursor + step) % entries.length];
        if (eligible(entry, exclude, at)) candidates.push({ entry, order: step });
      }
      if (candidates.length === 0) {
        pushHistory(at, 'no-proxy', null, reason);
        log('warn', 'no usable proxy left in the pool', { reason, excluded: [...exclude], poolSize: entries.length });
        return null;
      }

      // Health-aware: highest score wins; ties keep pool order (which preserves round-robin rotation).
      let best = candidates[0];
      for (const candidate of candidates) {
        if (candidate.entry.score > best.entry.score) best = candidate;
      }
      const chosen = best.entry;
      cursor = (entries.indexOf(chosen) + 1) % entries.length;
      chosen.selectedCount += 1;
      chosen.lastSelectedAt = new Date(at).toISOString();
      lastId = chosen.id;
      if (stickyKey !== null) stickyId = chosen.id;
      pushHistory(at, 'select', chosen.id, reason);
      log('debug', 'proxy selected', { proxyId: chosen.id, reason, score: chosen.score });
      return viewOf(chosen, at);
    },

    /**
     * Record a failure. After `unhealthyAfterFailures` the proxy is benched for `cooldownMs` and, when
     * it was the sticky one, the sticky assignment is released so the next `next()` rotates.
     *
     * @param {string|object} reference id or view
     * @param {{ reason?: string, at?: number|Date }} [options]
     * @returns {ProxyView}
     */
    markFailed(reference, options = {}) {
      const opts = isPlainObject(options) ? options : {};
      const entry = requireEntry(reference);
      const atMs = opts.at === undefined ? clock() : opts.at instanceof Date ? opts.at.getTime() : Number(opts.at);
      const at = Number.isFinite(atMs) ? atMs : clock();
      const reason = typeof opts.reason === 'string' && opts.reason !== '' ? opts.reason.slice(0, 200) : 'failure';
      entry.failures += 1;
      entry.score = clamp(entry.score + settings.failureDelta, settings.minScore, settings.maxScore);
      entry.lastFailureAt = new Date(at).toISOString();
      entry.lastReason = reason;
      if (entry.failures >= settings.unhealthyAfterFailures && settings.cooldownMs > 0) {
        entry.cooldownUntil = new Date(at + settings.cooldownMs).toISOString();
      }
      if (stickyId === entry.id && !eligible(entry, new Set(), at)) stickyId = null;
      pushHistory(at, 'failure', entry.id, reason);
      log('warn', 'proxy failed', {
        proxyId: entry.id,
        failures: entry.failures,
        cooldownUntil: entry.cooldownUntil,
        reason,
      });
      return viewOf(entry, at);
    },

    /** Alias of {@link markFailed} (both names appear in the design notes). */
    markFailure(reference, options = {}) {
      return rotator.markFailed(reference, options);
    },

    /**
     * Record a success: clears the failure count, restores the cooldown and improves the score.
     * @param {string|object} reference
     * @param {{ reason?: string, at?: number|Date }} [options]
     * @returns {ProxyView}
     */
    markSuccess(reference, options = {}) {
      const opts = isPlainObject(options) ? options : {};
      const entry = requireEntry(reference);
      const atMs = opts.at === undefined ? clock() : opts.at instanceof Date ? opts.at.getTime() : Number(opts.at);
      const at = Number.isFinite(atMs) ? atMs : clock();
      const reason = typeof opts.reason === 'string' && opts.reason !== '' ? opts.reason.slice(0, 200) : 'success';
      entry.failures = 0;
      entry.successes += 1;
      entry.score = clamp(entry.score + settings.successDelta, settings.minScore, settings.maxScore);
      entry.cooldownUntil = null;
      entry.lastSuccessAt = new Date(at).toISOString();
      entry.lastReason = reason;
      pushHistory(at, 'success', entry.id, reason);
      log('debug', 'proxy success', { proxyId: entry.id, score: entry.score, reason });
      return viewOf(entry, at);
    },

    /** Drop the sticky assignment (e.g. the supervisor deliberately rotates). */
    releaseSticky() {
      const previous = stickyId;
      stickyId = null;
      if (previous !== null) pushHistory(clock(), 'release', previous, 'manual');
      return previous;
    },

    /** Health of every pool entry. */
    snapshot() {
      const at = clock();
      refreshAll(at);
      return {
        stickyKey,
        sticky: stickyId,
        last: lastId,
        poolSize: entries.length,
        usable: entries.filter((entry) => eligible(entry, new Set(), at)).length,
        unhealthyAfterFailures: settings.unhealthyAfterFailures,
        cooldownMs: settings.cooldownMs,
        entries: entries.map((entry) => viewOf(entry, at)),
      };
    },

    /** Rotation history (oldest first), optionally limited to the newest `limit` entries. */
    history({ limit = 0 } = {}) {
      const copy = history.map((entry) => ({ ...entry }));
      const want = Number.isInteger(limit) && limit > 0 ? limit : 0;
      return want > 0 ? copy.slice(-want) : copy;
    },

    /** True when at least one proxy can be selected right now. */
    hasUsable() {
      const at = clock();
      refreshAll(at);
      return entries.some((entry) => eligible(entry, new Set(), at));
    },

    /** True when a proxy has a resolvable password or needs none. */
    hasCredentials(reference) {
      const entry = requireEntry(reference);
      if (entry.passwordEnv === null) return entry.password !== null;
      const value = env?.[entry.passwordEnv];
      return typeof value === 'string' && value !== '';
    },

    /**
     * Resolve Playwright's `proxy` option for an entry. The password is read from `passwordEnv` (or
     * the literal / `${ENV:NAME}` value) at call time and returned only here.
     *
     * @param {string|object} reference
     * @returns {{ server: string, username?: string, password?: string }}
     */
    credentials(reference) {
      const entry = requireEntry(reference);
      let password = entry.password;
      if (entry.passwordEnv !== null) {
        const value = env?.[entry.passwordEnv];
        if (typeof value !== 'string' || value === '') {
          throw new ProxyRotationError(
            `proxy "${entry.id}" needs environment variable ${entry.passwordEnv}, which is not set`,
            { code: 'PROXY_CREDENTIAL_MISSING', field: entry.passwordEnv },
          );
        }
        password = value;
      }
      const proxy = { server: entry.server };
      if (entry.username !== null) proxy.username = entry.username;
      if (password !== null && password !== '') proxy.password = password;
      return proxy;
    },

    /** Alias of {@link credentials} for call sites that read better as "the launch proxy". */
    playwrightProxy(reference) {
      return rotator.credentials(reference);
    },

    /**
     * Clear every failure/cooldown and the sticky assignment (operator reset).
     * @returns {number} number of entries that had failures
     */
    reset() {
      let changed = 0;
      for (const entry of entries) {
        if (entry.failures > 0 || entry.cooldownUntil !== null) changed += 1;
        entry.failures = 0;
        entry.cooldownUntil = null;
        entry.score = settings.initialScore;
      }
      stickyId = null;
      cursor = 0;
      pushHistory(clock(), 'reset', null, 'manual');
      return changed;
    },
  };

  return rotator;
}

/**
 * Build a rotator straight from a validated config: uses `config.proxyPool`, falling back to the
 * profile's own proxy as a single-entry pool when no shared pool is configured.
 *
 * @param {object} config validated config (see src/config.js)
 * @param {{ profile?: object|null, stickyKey?: string|null } & object} [options]
 * @returns {object|null} null when there is no proxy at all (direct connection)
 */
export function createProxyRotatorFromConfig(config, options = {}) {
  const input = isPlainObject(options) ? options : {};
  const profile = isPlainObject(input.profile) ? input.profile : null;
  const pool = Array.isArray(config?.proxyPool) ? config.proxyPool.filter(Boolean) : [];
  const effective = pool.length > 0 ? pool : isPlainObject(profile?.proxy) && profile.proxy.server ? [{ id: 'profile-proxy', ...profile.proxy }] : [];
  if (effective.length === 0) return null;
  const daemon = isPlainObject(config?.daemon) ? config.daemon : {};
  return createProxyRotator({
    ...input,
    pool: effective,
    stickyKey: typeof input.stickyKey === 'string' ? input.stickyKey : profile?.name ?? null,
    ...(Number.isFinite(daemon.cooldownMs) && input.cooldownMs === undefined ? { cooldownMs: daemon.cooldownMs } : {}),
  });
}

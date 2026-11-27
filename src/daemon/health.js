/**
 * Session health store (contract C10, requirement E12/E13).
 *
 * The score is the daemon's memory of how trustworthy a profile is right now:
 *
 *     start 100  ->  every clean cycle  +2   (cap 100)
 *                    every challenge   -25  (floor 0)
 *                    score < 20       -> cooldownUntil = now + daemon.cooldownMs
 *
 * Why a file and not memory: the daemon restarts (crash, operator Ctrl-C, scheduled reboot) and the
 * health knowledge has to survive. `<stateDir>/health.json` is shared by `daemon` and a manual
 * `scrape`, so every mutation is a read-modify-write under an advisory lock and the write itself is
 * atomic (temp file + fsync + rename). A corrupted file is moved aside instead of killing a 24/7 run.
 *
 * The API is synchronous on purpose: the file is a few hundred bytes, mutation happens a handful of
 * times per action, and synchronous read-then-write under a lock is the only way to make the
 * read-modify-write atomic without an async lock library. `await health.recordSuccess(...)` still
 * works, because awaiting a non-promise is legal.
 */
import fs from 'node:fs';
import path from 'node:path';

import { isPlainObject } from '../config.js';
import { ensureDir, formatStamp, readJsonFile, writeJsonAtomic } from '../util/paths.js';

export const HEALTH_VERSION = 1;

export const DEFAULT_HEALTH = Object.freeze({
  /** Fresh profile: fully trusted. */
  initialScore: 100,
  successDelta: 2,
  challengeDelta: -25,
  floor: 0,
  cap: 100,
  /** Below this score the profile is benched for `cooldownMs`. */
  unhealthyThreshold: 20,
  cooldownMs: 900000,
  historyLimit: 20,
  lockTimeoutMs: 2000,
  lockStaleMs: 10000,
});

/** Error type for health-store problems (never thrown for a missing/corrupt file). */
export class HealthStoreError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, field?: string, cause?: unknown }} [details]
   */
  constructor(message, { code = 'HEALTH_INVALID', field = '', cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'HealthStoreError';
    this.code = code;
    this.field = field;
  }
}

function toMs(value) {
  if (value === undefined || value === null) return Number.NaN;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return new Date(value).getTime();
  return Number.NaN;
}

/**
 * Timestamp from a file value, never throwing: a hand-edited `health.json` with a nonsense date must
 * not take down a 24/7 daemon.
 */
function safeIso(value, fallback) {
  const ms = toMs(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
}

function requireProfileName(name) {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new HealthStoreError('a profile name is required (non-empty string)', {
      code: 'HEALTH_INVALID',
      field: 'profile',
    });
  }
  const trimmed = name.trim();
  if (trimmed.length > 128) {
    throw new HealthStoreError('profile name must be at most 128 characters', { code: 'HEALTH_INVALID', field: 'profile' });
  }
  return trimmed;
}

function clampNumber(value, floor, cap) {
  if (!Number.isFinite(value)) return floor;
  return Math.min(cap, Math.max(floor, value));
}

function sleepSync(ms) {
  const shared = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(shared), 0, 0, ms);
}

/**
 * Run `fn` while holding `<file>.lock`. Advisory and best-effort, mirroring the session store: a
 * process that cannot lock at all proceeds anyway, because the atomic write still leaves a valid file.
 *
 * @template T
 * @param {string} file
 * @param {() => T} fn
 * @param {{ timeoutMs?: number, staleMs?: number }} [options]
 * @returns {T}
 */
export function withHealthFileLock(file, fn, { timeoutMs = DEFAULT_HEALTH.lockTimeoutMs, staleMs = DEFAULT_HEALTH.lockStaleMs } = {}) {
  const absolute = path.resolve(file);
  ensureDir(path.dirname(absolute));
  const lockPath = `${absolute}.lock`;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let handle = null;
  while (handle === null) {
    try {
      handle = fs.openSync(lockPath, 'wx');
    } catch (error) {
      if (error.code !== 'EEXIST') return fn();
      let stale = false;
      try {
        stale = Date.now() - fs.statSync(lockPath).mtimeMs > staleMs;
      } catch {
        stale = true;
      }
      if (stale) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          /* lost the race; the next loop iteration decides */
        }
        continue;
      }
      if (Date.now() >= deadline) return fn();
      sleepSync(20);
    }
  }
  try {
    try {
      fs.writeSync(handle, String(process.pid));
    } catch {
      /* informational only */
    }
    return fn();
  } finally {
    try {
      fs.closeSync(handle);
    } catch {
      /* ignore */
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      /* ignore */
    }
  }
}

/**
 * @typedef {object} HealthRecord
 * @property {number} score 0..100
 * @property {number} successes
 * @property {number} challenges
 * @property {string|null} lastSuccessAt
 * @property {string|null} lastChallengeAt
 * @property {string|null} lastKind
 * @property {string|null} cooldownUntil
 * @property {string|null} updatedAt
 * @property {Array<object>} history
 */

/**
 * @typedef {HealthRecord & { name: string, cooling: boolean, cooldownRemainingMs: number, healthy: boolean }} HealthView
 */

function emptyRecord(iso, initialScore) {
  return {
    score: initialScore,
    successes: 0,
    challenges: 0,
    lastSuccessAt: null,
    lastChallengeAt: null,
    lastKind: null,
    cooldownUntil: null,
    updatedAt: iso,
    history: [],
  };
}

function normalizeRecord(raw, initialScore, floor, cap, historyLimit) {
  const source = isPlainObject(raw) ? raw : {};
  const nowIso = new Date().toISOString();
  const record = emptyRecord(safeIso(source.updatedAt, nowIso), initialScore);
  record.score = clampNumber(typeof source.score === 'number' ? source.score : initialScore, floor, cap);
  record.successes = Number.isInteger(source.successes) && source.successes >= 0 ? source.successes : 0;
  record.challenges = Number.isInteger(source.challenges) && source.challenges >= 0 ? source.challenges : 0;
  record.lastSuccessAt = typeof source.lastSuccessAt === 'string' ? source.lastSuccessAt : null;
  record.lastChallengeAt = typeof source.lastChallengeAt === 'string' ? source.lastChallengeAt : null;
  record.lastKind = typeof source.lastKind === 'string' ? source.lastKind : null;
  record.cooldownUntil = typeof source.cooldownUntil === 'string' ? source.cooldownUntil : null;
  record.updatedAt = safeIso(source.updatedAt, nowIso);
  record.history = Array.isArray(source.history)
    ? source.history
        .filter((entry) => isPlainObject(entry))
        .slice(-historyLimit)
        .map((entry) => ({ ...entry }))
    : [];
  return record;
}

function normalizeState(raw, settings) {
  const source = isPlainObject(raw) ? raw : {};
  const profilesRaw = isPlainObject(source.profiles) ? source.profiles : {};
  const profiles = {};
  for (const [name, record] of Object.entries(profilesRaw)) {
    if (typeof name !== 'string' || name.trim() === '' || !isPlainObject(record)) continue;
    profiles[name] = normalizeRecord(record, settings.initialScore, settings.floor, settings.cap, settings.historyLimit);
  }
  return {
    version: HEALTH_VERSION,
    updatedAt: safeIso(source.updatedAt, new Date().toISOString()),
    profiles,
  };
}

function viewOf(name, record, atMs, settings) {
  const untilMs = record.cooldownUntil === null ? Number.NaN : toMs(record.cooldownUntil);
  const cooling = Number.isFinite(untilMs) && untilMs > atMs;
  return {
    name,
    score: record.score,
    successes: record.successes,
    challenges: record.challenges,
    lastSuccessAt: record.lastSuccessAt,
    lastChallengeAt: record.lastChallengeAt,
    lastKind: record.lastKind,
    cooldownUntil: record.cooldownUntil,
    updatedAt: record.updatedAt,
    history: record.history.map((entry) => ({ ...entry })),
    cooling,
    cooldownRemainingMs: cooling ? Math.max(0, untilMs - atMs) : 0,
    healthy: record.score >= settings.unhealthyThreshold && !cooling,
  };
}

/**
 * Create (or attach to) a health store.
 *
 * @param {string} file absolute or relative path of `health.json`
 * @param {object} [options]
 * @param {() => number} [options.now] clock in epoch ms (injected for tests)
 * @param {number} [options.initialScore] starting score for an unknown profile (default 100)
 * @param {number} [options.successDelta] +2 default
 * @param {number} [options.challengeDelta] -25 default (negative)
 * @param {number} [options.floor] 0 default
 * @param {number} [options.cap] 100 default
 * @param {number} [options.unhealthyThreshold] 20 default
 * @param {number} [options.cooldownMs] bench time applied when the score falls below the threshold
 * @param {number} [options.historyLimit] transitions kept per profile
 * @param {{ warn?: Function, debug?: Function, info?: Function }} [options.logger]
 * @param {number} [options.lockTimeoutMs]
 * @param {number} [options.lockStaleMs]
 * @returns {object} health store
 */
export function createHealthStore(file, options = {}) {
  if (typeof file !== 'string' || file.trim() === '') {
    throw new HealthStoreError('createHealthStore(file): a file path is required', {
      code: 'HEALTH_INVALID',
      field: 'file',
    });
  }
  const input = isPlainObject(options) ? options : {};
  /** @type {typeof DEFAULT_HEALTH} */
  const settings = { ...DEFAULT_HEALTH };
  for (const key of Object.keys(DEFAULT_HEALTH)) {
    if (input[key] === undefined || input[key] === null) continue;
    const value = input[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new HealthStoreError(`${key} must be a finite number (got ${typeof value})`, {
        code: 'HEALTH_INVALID',
        field: key,
      });
    }
    settings[key] = value;
  }
  if (settings.challengeDelta > 0) {
    throw new HealthStoreError('challengeDelta must be <= 0 (a challenge lowers the score)', {
      code: 'HEALTH_INVALID',
      field: 'challengeDelta',
    });
  }
  if (settings.successDelta < 0) {
    throw new HealthStoreError('successDelta must be >= 0', { code: 'HEALTH_INVALID', field: 'successDelta' });
  }
  if (settings.floor > settings.cap) {
    throw new HealthStoreError('floor must be <= cap', { code: 'HEALTH_INVALID', field: 'floor' });
  }
  if (settings.cooldownMs < 0) {
    throw new HealthStoreError('cooldownMs must be >= 0', { code: 'HEALTH_INVALID', field: 'cooldownMs' });
  }

  const absolute = path.resolve(file);
  const directory = path.dirname(absolute);
  const now = typeof input.now === 'function' ? input.now : () => Date.now();
  const logger = isPlainObject(input.logger) ? input.logger : null;
  const lockOptions = { timeoutMs: settings.lockTimeoutMs, staleMs: settings.lockStaleMs };

  const clock = () => {
    const value = now();
    return Number.isFinite(value) ? value : Date.now();
  };

  function warn(message, fields) {
    try {
      if (logger && typeof logger.warn === 'function') logger.warn(message, fields);
    } catch {
      /* a logger must never break state accounting */
    }
  }

  function quarantine(error) {
    const stamp = formatStamp(new Date(clock()));
    const target = path.join(directory, `${path.basename(absolute)}.corrupt-${stamp}-${process.pid}`);
    try {
      fs.renameSync(absolute, target);
      warn('health store was corrupt; moved aside', { file: absolute, movedTo: target, error: error?.message ?? String(error) });
    } catch (renameError) {
      warn('health store was corrupt and could not be moved aside; starting fresh', {
        file: absolute,
        error: renameError?.message ?? String(renameError),
      });
    }
  }

  function read() {
    let raw;
    try {
      raw = readJsonFile(absolute, { allowMissing: true });
    } catch (error) {
      quarantine(error);
      raw = undefined;
    }
    return normalizeState(raw, settings);
  }

  function persist(state) {
    try {
      writeJsonAtomic(absolute, state);
    } catch (error) {
      warn('cannot persist health store', { file: absolute, error: error?.message ?? String(error) });
      throw new HealthStoreError(`cannot write health store ${absolute}: ${error?.message ?? error}`, {
        code: 'HEALTH_WRITE_FAILED',
        field: 'file',
        cause: error,
      });
    }
    return state;
  }

  /**
   * Read-modify-write one profile record under the advisory lock.
   * @param {string} name
   * @param {(record: HealthRecord, iso: string, atMs: number) => void} mutate
   * @param {{ at?: number|Date }} [options] explicit timestamp (defaults to `now()`)
   * @returns {HealthView}
   */
  function update(name, mutate, options = {}) {
    const profileName = requireProfileName(name);
    const requestedMs = toMs(options?.at);
    return withHealthFileLock(
      absolute,
      () => {
        const state = read();
        const atMs = Number.isFinite(requestedMs) ? requestedMs : clock();
        const iso = new Date(atMs).toISOString();
        const record = state.profiles[profileName] ?? emptyRecord(iso, settings.initialScore);
        mutate(record, iso, atMs);
        record.score = clampNumber(record.score, settings.floor, settings.cap);
        record.updatedAt = iso;
        if (record.history.length > settings.historyLimit) {
          record.history.splice(0, record.history.length - settings.historyLimit);
        }
        state.profiles[profileName] = record;
        state.updatedAt = iso;
        persist(state);
        return viewOf(profileName, record, atMs, settings);
      },
      lockOptions,
    );
  }

  function pushHistory(record, entry) {
    record.history.push(entry);
  }

  const store = {
    /** Absolute path of the backing file. */
    file: absolute,

    /** Read the whole store (normalised, derived fields included). Never throws for a missing file. */
    snapshot() {
      const state = read();
      const atMs = clock();
      const profiles = {};
      for (const [name, record] of Object.entries(state.profiles)) {
        profiles[name] = viewOf(name, record, atMs, settings);
      }
      return { version: HEALTH_VERSION, updatedAt: state.updatedAt, file: absolute, profiles };
    },

    /** Alias of {@link snapshot} used by daemon code that talks about "loading" state. */
    load() {
      return store.snapshot();
    },

    /** Names currently known to the store. */
    names() {
      return Object.keys(read().profiles).sort();
    },

    /**
     * Current view of one profile. An unknown profile reports the initial score and is NOT written.
     * @param {string} name
     * @param {{ at?: number|Date }} [opts]
     * @returns {HealthView}
     */
    get(name, opts = {}) {
      const profileName = requireProfileName(name);
      const atMs = Number.isFinite(toMs(opts?.at)) ? toMs(opts.at) : clock();
      const state = read();
      const record = state.profiles[profileName] ?? emptyRecord(new Date(atMs).toISOString(), settings.initialScore);
      return viewOf(profileName, record, atMs, settings);
    },

    /**
     * A cycle/action succeeded: score += successDelta (cap), successes += 1.
     * @param {string} name
     * @param {{ at?: number|Date, note?: string }} [opts]
     * @returns {HealthView}
     */
    recordSuccess(name, opts = {}) {
      return update(
        name,
        (record, iso) => {
          const before = record.score;
          record.score = clampNumber(before + settings.successDelta, settings.floor, settings.cap);
          record.successes += 1;
          record.lastSuccessAt = iso;
          pushHistory(record, {
            at: iso,
            event: 'success',
            delta: record.score - before,
            score: record.score,
            note: typeof opts?.note === 'string' ? opts.note.slice(0, 200) : undefined,
          });
        },
        { at: opts?.at },
      );
    },

    /**
     * A challenge/block was detected: score += challengeDelta (floor), and when the score falls below
     * `unhealthyThreshold` the profile is benched until `at + cooldownMs`.
     *
     * @param {string} name
     * @param {{ at?: number|Date, kind?: string|null, cooldownMs?: number, note?: string }} [opts]
     * @returns {HealthView}
     */
    recordChallenge(name, opts = {}) {
      const cooldown = Number.isFinite(opts?.cooldownMs) && opts.cooldownMs >= 0 ? opts.cooldownMs : settings.cooldownMs;
      const kind = typeof opts?.kind === 'string' ? opts.kind.slice(0, 64) : null;
      return update(
        name,
        (record, iso, atMs) => {
          const before = record.score;
          record.score = clampNumber(before + settings.challengeDelta, settings.floor, settings.cap);
          record.challenges += 1;
          record.lastChallengeAt = iso;
          record.lastKind = kind;
          if (record.score < settings.unhealthyThreshold && cooldown > 0) {
            record.cooldownUntil = new Date(atMs + cooldown).toISOString();
          }
          pushHistory(record, {
            at: iso,
            event: 'challenge',
            delta: record.score - before,
            score: record.score,
            kind,
            cooldownUntil: record.cooldownUntil,
            note: typeof opts?.note === 'string' ? opts.note.slice(0, 200) : undefined,
          });
        },
        { at: opts?.at },
      );
    },

    /**
     * Force a score (operator override / test setup).
     * @param {string} name
     * @param {number} score
     * @param {{ at?: number|Date, note?: string }} [opts]
     * @returns {HealthView}
     */
    setScore(name, score, opts = {}) {
      if (typeof score !== 'number' || !Number.isFinite(score)) {
        throw new HealthStoreError(`setScore(name, score): score must be a finite number (got ${typeof score})`, {
          code: 'HEALTH_INVALID',
          field: 'score',
        });
      }
      return update(
        name,
        (record, iso) => {
          const before = record.score;
          record.score = clampNumber(score, settings.floor, settings.cap);
          pushHistory(record, {
            at: iso,
            event: 'set',
            delta: record.score - before,
            score: record.score,
            note: typeof opts?.note === 'string' ? opts.note.slice(0, 200) : undefined,
          });
        },
        { at: opts?.at },
      );
    },

    /**
     * Remove the cooldown and optionally restore part of the score (called after a successful re-login
     * or after the operator rotated the profile).
     *
     * @param {string} name
     * @param {{ at?: number|Date, clearCooldown?: boolean, restoreScore?: number, note?: string }} [opts]
     * @returns {HealthView}
     */
    markHealthy(name, opts = {}) {
      const clearCooldown = opts?.clearCooldown !== false;
      const restoreScore = opts?.restoreScore;
      return update(
        name,
        (record, iso) => {
          const before = record.score;
          if (clearCooldown) record.cooldownUntil = null;
          if (typeof restoreScore === 'number' && Number.isFinite(restoreScore)) {
            record.score = clampNumber(Math.max(record.score, restoreScore), settings.floor, settings.cap);
          }
          pushHistory(record, {
            at: iso,
            event: 'healthy',
            delta: record.score - before,
            score: record.score,
            note: typeof opts?.note === 'string' ? opts.note.slice(0, 200) : undefined,
          });
        },
        { at: opts?.at },
      );
    },

    /** Drop the cooldown only. */
    clearCooldown(name, opts = {}) {
      return store.markHealthy(name, { ...(isPlainObject(opts) ? opts : {}), clearCooldown: true });
    },

    /**
     * Is this profile benched at `at`?
     * @param {string} name
     * @param {{ at?: number|Date }} [opts]
     * @returns {boolean}
     */
    isCooling(name, opts = {}) {
      return store.get(name, opts).cooling;
    },

    /**
     * Milliseconds left on the bench (0 when not cooling).
     * @param {string} name
     * @param {{ at?: number|Date }} [opts]
     * @returns {number}
     */
    cooldownRemaining(name, opts = {}) {
      return store.get(name, opts).cooldownRemainingMs;
    },

    /** Effective settings (log-safe). */
    get settings() {
      return { ...settings };
    },
  };

  ensureDir(directory);
  return store;
}

/** Convenience: build a health store from a profile resolved by `resolveProfile()` (uses `healthFile`). */
export function createHealthStoreForProfile(profileCfg, options = {}) {
  if (!isPlainObject(profileCfg)) {
    throw new HealthStoreError('createHealthStoreForProfile(profileCfg): a profile object is required', {
      code: 'HEALTH_INVALID',
      field: 'profile',
    });
  }
  const file =
    typeof profileCfg.healthFile === 'string' && profileCfg.healthFile.trim() !== ''
      ? profileCfg.healthFile
      : typeof profileCfg.stateDir === 'string' && profileCfg.stateDir.trim() !== ''
        ? path.join(profileCfg.stateDir, 'health.json')
        : null;
  if (!file) {
    throw new HealthStoreError('the profile has no healthFile or stateDir; cannot locate the health store', {
      code: 'HEALTH_INVALID',
      field: 'healthFile',
    });
  }
  const daemon = isPlainObject(profileCfg.daemon) ? profileCfg.daemon : {};
  return createHealthStore(file, {
    ...(Number.isFinite(daemon.cooldownMs) ? { cooldownMs: daemon.cooldownMs } : {}),
    ...(isPlainObject(options) ? options : {}),
  });
}

/**
 * Purely functional score transition (exported for tests and for anyone who wants to reason about the
 * curve without touching disk).
 *
 * @param {number} score
 * @param {'success'|'challenge'} event
 * @param {{ successDelta?: number, challengeDelta?: number, floor?: number, cap?: number }} [opts]
 * @returns {number}
 */
export function applyDelta(score, event, opts = {}) {
  const successDelta = Number.isFinite(opts.successDelta) ? opts.successDelta : DEFAULT_HEALTH.successDelta;
  const challengeDelta = Number.isFinite(opts.challengeDelta) ? opts.challengeDelta : DEFAULT_HEALTH.challengeDelta;
  const floor = Number.isFinite(opts.floor) ? opts.floor : DEFAULT_HEALTH.floor;
  const cap = Number.isFinite(opts.cap) ? opts.cap : DEFAULT_HEALTH.cap;
  const base = Number.isFinite(score) ? score : DEFAULT_HEALTH.initialScore;
  if (event === 'success') return clampNumber(base + successDelta, floor, cap);
  if (event === 'challenge') return clampNumber(base + challengeDelta, floor, cap);
  throw new HealthStoreError(`unknown health event ${JSON.stringify(event)}`, { code: 'HEALTH_INVALID', field: 'event' });
}

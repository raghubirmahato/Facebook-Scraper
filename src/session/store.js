/**
 * Session store (contract C11): the persisted `profile + proxy + fingerprint` mapping.
 *
 * Why this file exists
 * --------------------
 * The single most detectable mistake an automation suite can make is presenting a *different*
 * fingerprint in a later request of the same session (different seed -> different canvas hash ->
 * "this device changed identity mid-session"). The fingerprint therefore has exactly one source of
 * truth on disk: `<stateDir>/sessions.json`, one record per session:
 *
 *     { sessionId, profile, proxyServer, fingerprintHash, seed, gpuProfile, createdAt, lastUsedAt, healthy }
 *
 * - `sessionId` is `sha256(`${profile}|${proxyServer}|${seed}|${gpuProfile}`).slice(0, 16)`.
 * - `fingerprintHash` is `computeFingerprintHash(fingerprint)` — the whole observed identity
 *   (seed included) in one hash.
 * - A profile whose `fingerprint.seed` is `null` gets a random seed on first use; that seed is
 *   persisted and reused forever, so `sessions.json` is what makes the fingerprint stable.
 * - Editing the profile (gpuProfile, UA, locale, screen, noise flags, proxy, ...) changes
 *   `fingerprintHash`, which rotates the session: a new record with a new seed. That is the only
 *   condition under which a fingerprint changes.
 *
 * Writes are atomic (`writeJsonAtomic`: temp file + fsync + rename) and serialized per store file by
 * an advisory lock file, so a daemon and a manual `scrape` cannot interleave a read-modify-write and
 * lose a session. A corrupted file is moved aside instead of crashing a 24/7 run.
 */
import fs from 'node:fs';
import path from 'node:path';

import { isPlainObject } from '../config.js';
import { ensureDir, readJsonFile, writeJsonAtomic } from '../util/paths.js';
import { computeFingerprintHash, computeSessionId, normalizeSeed, randomSeed } from '../stealth/seed.js';

/** Schema version of `sessions.json`. */
export const SESSIONS_VERSION = 1;

/** Sessions kept per profile (newest `lastUsedAt` wins). Old ones are history, not an error. */
export const MAX_SESSIONS_PER_PROFILE = 20;

/** Default advisory-lock timings (milliseconds). */
export const LOCK_TIMEOUT_MS = 5000;
export const LOCK_STALE_MS = 15000;

/** The exact persisted record shape. Anything else a caller hands us is dropped, not written. */
const RECORD_FIELDS = Object.freeze([
  'sessionId',
  'profile',
  'proxyServer',
  'fingerprintHash',
  'seed',
  'gpuProfile',
  'createdAt',
  'lastUsedAt',
  'healthy',
]);

/** Error type for session-store failures. */
export class SessionStoreError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, field?: string, cause?: unknown }} [details]
   */
  constructor(message, { code = 'SESSION_STORE_ERROR', field = '', cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'SessionStoreError';
    this.code = code;
    this.field = field;
  }
}

function nowIso(now) {
  const date = now instanceof Date ? now : new Date();
  return date.toISOString();
}

/**
 * Absolute path of the store file for a profile.
 *
 * Prefers the `sessionsFile` location that `resolveProfile()` derives, then `stateDir/sessions.json`,
 * then `<userDataDir>/.state/sessions.json` — the config layer owns the layout, not this module.
 *
 * @param {object} profileCfg
 * @returns {string}
 */
export function sessionsFilePath(profileCfg) {
  if (!isPlainObject(profileCfg)) {
    throw new SessionStoreError('sessionsFilePath(profileCfg): a profile object is required', {
      code: 'SESSION_STORE_INVALID',
      field: 'profile',
    });
  }
  if (typeof profileCfg.sessionsFile === 'string' && profileCfg.sessionsFile.trim() !== '') {
    return path.resolve(profileCfg.sessionsFile);
  }
  if (typeof profileCfg.stateDir === 'string' && profileCfg.stateDir.trim() !== '') {
    return path.join(path.resolve(profileCfg.stateDir), 'sessions.json');
  }
  if (typeof profileCfg.userDataDir === 'string' && profileCfg.userDataDir.trim() !== '') {
    return path.join(path.resolve(profileCfg.userDataDir), '.state', 'sessions.json');
  }
  throw new SessionStoreError('the profile has no sessionsFile, stateDir or userDataDir; cannot locate the session store', {
    code: 'SESSION_STORE_INVALID',
    field: 'sessionsFile',
  });
}

/** Raw proxy server string used in the session-id preimage; empty when no proxy is configured. */
export function proxyServerOf(proxy) {
  if (proxy === undefined || proxy === null) return '';
  if (typeof proxy === 'string') return proxy.trim();
  if (isPlainObject(proxy)) {
    if (proxy.enabled === false) return '';
    return typeof proxy.server === 'string' ? proxy.server.trim() : '';
  }
  return '';
}

function sanitizeRecord(record) {
  const out = {};
  for (const field of RECORD_FIELDS) {
    if (record[field] !== undefined) out[field] = record[field];
  }
  return out;
}

function emptyStore() {
  return { version: SESSIONS_VERSION, updatedAt: null, sessions: [] };
}

/**
 * Read and validate the store. A missing file is an empty store; a corrupt file is moved aside
 * (`.corrupt-<stamp>`) so the caller can continue and an operator can inspect the damage.
 *
 * @param {string} file
 * @param {{ logger?: { warn: Function }, recover?: boolean }} [options]
 * @returns {{ version: number, updatedAt: string|null, sessions: object[], recovered?: string }}
 */
export function readSessionStore(file, { logger, recover = true } = {}) {
  const absolute = path.resolve(file);
  let raw;
  try {
    raw = readJsonFile(absolute, { allowMissing: true });
  } catch (error) {
    if (!recover) throw error;
    const aside = `${absolute}.corrupt-${Date.now()}`;
    try {
      fs.renameSync(absolute, aside);
    } catch {
      /* if it cannot be moved, the next write will overwrite it atomically anyway */
    }
    logger?.warn?.('session store is unreadable; starting a fresh store', {
      file: absolute,
      movedTo: aside,
      reason: error.message,
    });
    return { ...emptyStore(), recovered: aside };
  }
  if (raw === undefined || raw === null) return emptyStore();
  if (!isPlainObject(raw) || !Array.isArray(raw.sessions)) {
    throw new SessionStoreError(`invalid session store at ${absolute}: expected { version, sessions: [] }`, {
      code: 'SESSION_STORE_INVALID',
      field: 'sessions',
    });
  }
  const sessions = raw.sessions.filter((entry) => isPlainObject(entry) && typeof entry.sessionId === 'string');
  return {
    version: Number.isInteger(raw.version) ? raw.version : SESSIONS_VERSION,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    sessions: sessions.map(sanitizeRecord),
  };
}

/**
 * Persist the store atomically, newest-first per profile and pruned to
 * {@link MAX_SESSIONS_PER_PROFILE}.
 *
 * @param {string} file
 * @param {{ version?: number, sessions: object[] }} store
 * @param {{ now?: Date }} [options]
 * @returns {string} the absolute path written
 */
export function writeSessionStore(file, store, { now = new Date() } = {}) {
  const absolute = path.resolve(file);
  if (!isPlainObject(store) || !Array.isArray(store.sessions)) {
    throw new SessionStoreError('writeSessionStore(file, store): store.sessions must be an array', {
      code: 'SESSION_STORE_INVALID',
      field: 'sessions',
    });
  }
  const byProfile = new Map();
  for (const entry of store.sessions) {
    const record = sanitizeRecord(entry);
    if (typeof record.sessionId !== 'string' || record.sessionId === '') {
      throw new SessionStoreError('every session record needs a sessionId', {
        code: 'SESSION_STORE_INVALID',
        field: 'sessions[].sessionId',
      });
    }
    if (typeof record.profile !== 'string' || record.profile === '') {
      throw new SessionStoreError(`session ${record.sessionId} has no profile`, {
        code: 'SESSION_STORE_INVALID',
        field: 'sessions[].profile',
      });
    }
    const list = byProfile.get(record.profile) ?? [];
    list.push(record);
    byProfile.set(record.profile, list);
  }
  const kept = [];
  for (const list of byProfile.values()) {
    list.sort((a, b) => String(b.lastUsedAt ?? '').localeCompare(String(a.lastUsedAt ?? '')));
    kept.push(...list.slice(0, MAX_SESSIONS_PER_PROFILE));
  }
  kept.sort((a, b) => String(b.lastUsedAt ?? '').localeCompare(String(a.lastUsedAt ?? '')));
  const payload = {
    version: SESSIONS_VERSION,
    updatedAt: nowIso(now),
    sessions: kept,
  };
  writeJsonAtomic(absolute, payload);
  return absolute;
}

// -------------------------------------------------------------------------------------------------
// advisory lock
// -------------------------------------------------------------------------------------------------

function sleepSync(ms) {
  const shared = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(shared), 0, 0, ms);
}

/**
 * Run `fn` while holding `<file>.lock`.
 *
 * Advisory and best-effort by design: the file protects against two *processes* racing a
 * read-modify-write. A stale lock (owner crashed) is broken after {@link LOCK_STALE_MS}. The lock is
 * always released in `finally`, and a lock we cannot create does not fail the operation (the
 * atomic write still leaves a consistent file).
 *
 * @template T
 * @param {string} file sessions file path
 * @param {() => T} fn
 * @param {{ timeoutMs?: number, staleMs?: number }} [options]
 * @returns {T}
 */
export function withSessionStoreLock(file, fn, { timeoutMs = LOCK_TIMEOUT_MS, staleMs = LOCK_STALE_MS } = {}) {
  const absolute = path.resolve(file);
  ensureDir(path.dirname(absolute));
  const lockPath = `${absolute}.lock`;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let handle = null;
  while (handle === null) {
    try {
      handle = fs.openSync(lockPath, 'wx');
    } catch (error) {
      if (error.code !== 'EEXIST') {
        // Cannot lock at all (read-only volume, weird FS): proceed, the write is still atomic.
        return fn();
      }
      let stale = false;
      try {
        const stat = fs.statSync(lockPath);
        stale = Date.now() - stat.mtimeMs > staleMs;
      } catch {
        stale = true; // vanished between open and stat: retry immediately
      }
      if (stale) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          /* another process beat us to it; the retry will decide */
        }
        continue;
      }
      if (Date.now() >= deadline) {
        return fn(); // do not let a stale lock wedge a 24/7 daemon
      }
      sleepSync(20);
    }
  }
  try {
    fs.writeSync(handle, String(process.pid));
  } catch {
    /* informational only */
  }
  try {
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

// -------------------------------------------------------------------------------------------------
// resolve / rotate
// -------------------------------------------------------------------------------------------------

function requireProfile(profileCfg) {
  if (!isPlainObject(profileCfg)) {
    throw new SessionStoreError('a profile object is required', {
      code: 'SESSION_STORE_INVALID',
      field: 'profile',
    });
  }
  if (typeof profileCfg.name !== 'string' || profileCfg.name.trim() === '') {
    throw new SessionStoreError('the profile needs a name to resolve a session', {
      code: 'SESSION_STORE_INVALID',
      field: 'profile.name',
    });
  }
  return profileCfg.name.trim();
}

function fingerprintOf(profileCfg) {
  return isPlainObject(profileCfg.fingerprint) ? profileCfg.fingerprint : {};
}

function findReusable(store, { profile, proxyServer, gpuProfile }) {
  const candidates = store.sessions.filter(
    (entry) => entry.profile === profile && (entry.proxyServer ?? '') === proxyServer && entry.gpuProfile === gpuProfile,
  );
  candidates.sort((a, b) => String(b.lastUsedAt ?? '').localeCompare(String(a.lastUsedAt ?? '')));
  return candidates[0] ?? null;
}

function makeRecord({ profileName, proxyServer, seed, gpuProfile, fingerprintHash, now, healthy = true }) {
  const timestamp = nowIso(now);
  return {
    sessionId: computeSessionId({ profile: profileName, proxyServer, seed, gpuProfile }),
    profile: profileName,
    proxyServer,
    fingerprintHash,
    seed,
    gpuProfile,
    createdAt: timestamp,
    lastUsedAt: timestamp,
    healthy,
  };
}

/**
 * Return the session for a profile, creating or rotating it only when necessary.
 *
 * Reuse rule: an existing record is reused when its `fingerprintHash` equals the hash of the profile's
 * *current* fingerprint with that record's seed. Because `fingerprint.seed` may be null, the seed
 * comes from the record; editing any other fingerprint field changes the hash and therefore rotates.
 *
 * @param {object} profileCfg profile as returned by `resolveProfile()` (needs `name`, a state path,
 *   optionally `fingerprint` and `proxy`)
 * @param {{ now?: Date, seed?: string|number, force?: boolean,
 *   logger?: { info?: Function, warn?: Function } }} [options] `force` rotates even when the
 *   fingerprint is unchanged (operator `--rotate`); an explicit `seed` replaces the persisted one.
 * @returns {{ sessionId: string, profile: string, proxyServer: string, fingerprintHash: string,
 *   seed: string, gpuProfile: string, createdAt: string, lastUsedAt: string, healthy: boolean,
 *   reused: boolean }}
 */
export function resolveSession(profileCfg, { now = new Date(), seed = undefined, force = false, logger } = {}) {
  const profileName = requireProfile(profileCfg);
  const file = sessionsFilePath(profileCfg);
  const fingerprint = fingerprintOf(profileCfg);
  const proxyServer = proxyServerOf(profileCfg.proxy);
  const gpuProfile = typeof fingerprint.gpuProfile === 'string' && fingerprint.gpuProfile !== ''
    ? fingerprint.gpuProfile
    : 'nvidia';
  const explicitSeed = seed === undefined ? null : normalizeSeed(seed, 'session seed');
  const configuredSeed = fingerprint.seed === undefined || fingerprint.seed === null
    ? null
    : normalizeSeed(fingerprint.seed, 'fingerprint.seed');

  return withSessionStoreLock(file, () => {
    const store = readSessionStore(file, { logger });
    const existing = findReusable(store, { profile: profileName, proxyServer, gpuProfile });

    // Which seed does this session use? Explicit > configured > persisted > fresh random.
    let effectiveSeed;
    if (explicitSeed !== null) {
      effectiveSeed = explicitSeed;
    } else if (configuredSeed !== null) {
      effectiveSeed = configuredSeed;
    } else if (existing && typeof existing.seed === 'string' && existing.seed !== '') {
      effectiveSeed = existing.seed;
    } else {
      effectiveSeed = randomSeed();
    }

    const fingerprintHash = computeFingerprintHash({ ...fingerprint, seed: effectiveSeed, gpuProfile });

    if (existing && !force && existing.fingerprintHash === fingerprintHash) {
      const updated = {
        ...existing,
        seed: effectiveSeed,
        gpuProfile,
        lastUsedAt: nowIso(now),
      };
      const index = store.sessions.findIndex((entry) => entry.sessionId === existing.sessionId);
      if (index === -1) store.sessions.push(updated);
      else store.sessions[index] = updated;
      writeSessionStore(file, store, { now });
      logger?.info?.('session reused', {
        sessionId: updated.sessionId,
        profile: profileName,
        fingerprintHash,
      });
      return { ...updated, reused: true };
    }

    const record = makeRecord({
      profileName,
      proxyServer,
      seed: effectiveSeed,
      gpuProfile,
      fingerprintHash,
      now,
    });
    // Keep history deterministic: a rotation appends; the prune in writeSessionStore bounds it.
    store.sessions = store.sessions.filter((entry) => entry.sessionId !== record.sessionId);
    store.sessions.push(record);
    writeSessionStore(file, store, { now });
    logger?.info?.(existing ? 'session rotated' : 'session created', {
      sessionId: record.sessionId,
      profile: profileName,
      fingerprintHash,
      previousSessionId: existing ? existing.sessionId : null,
      previousFingerprintHash: existing ? existing.fingerprintHash : null,
    });
    return { ...record, reused: false };
  });
}

/**
 * Record that a session was used, optionally updating its health.
 *
 * @param {object} profileCfg
 * @param {string} sessionId
 * @param {{ now?: Date, healthy?: boolean, logger?: object }} [options]
 * @returns {object|null} the updated record, or null when the session is unknown
 */
export function markSessionUsed(profileCfg, sessionId, { now = new Date(), healthy, logger } = {}) {
  return updateSession(profileCfg, sessionId, (record) => ({
    ...record,
    lastUsedAt: nowIso(now),
    healthy: typeof healthy === 'boolean' ? healthy : record.healthy,
  }), { now, logger });
}

/**
 * Flip a session's health flag (challenge detection, proxy failure, ban).
 *
 * @param {object} profileCfg
 * @param {string} sessionId
 * @param {{ healthy?: boolean, now?: Date, logger?: object }} [options]
 * @returns {object|null}
 */
export function updateSessionHealth(profileCfg, sessionId, { healthy, now = new Date(), logger } = {}) {
  if (typeof healthy !== 'boolean') {
    throw new SessionStoreError('updateSessionHealth needs a boolean "healthy"', {
      code: 'SESSION_STORE_INVALID',
      field: 'healthy',
    });
  }
  return updateSession(profileCfg, sessionId, (record) => ({ ...record, healthy, lastUsedAt: nowIso(now) }), {
    now,
    logger,
  });
}

function updateSession(profileCfg, sessionId, mutate, { now = new Date(), logger } = {}) {
  requireProfile(profileCfg);
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new SessionStoreError('a sessionId is required', { code: 'SESSION_STORE_INVALID', field: 'sessionId' });
  }
  const file = sessionsFilePath(profileCfg);
  return withSessionStoreLock(file, () => {
    const store = readSessionStore(file, { logger });
    const index = store.sessions.findIndex((entry) => entry.sessionId === sessionId);
    if (index === -1) return null;
    const updated = mutate(store.sessions[index]);
    store.sessions[index] = updated;
    writeSessionStore(file, store, { now });
    return { ...updated };
  });
}

/**
 * Force a rotation: new seed and therefore a new `sessionId`/`fingerprintHash`.
 *
 * Used when a session is burned (challenge, suspension) and the daemon has to change identity. The
 * seed of the previous session is *never* reused, which is what makes the rotated fingerprint
 * genuinely different.
 *
 * @param {object} profileCfg
 * @param {{ now?: Date, seed?: string|number, proxyServer?: string, reason?: string, logger?: object }} [options]
 * @returns {object}
 */
export function rotateSession(profileCfg, { now = new Date(), seed = undefined, proxyServer, reason = '', logger } = {}) {
  const profileName = requireProfile(profileCfg);
  const file = sessionsFilePath(profileCfg);
  const fingerprint = fingerprintOf(profileCfg);
  const gpuProfile = typeof fingerprint.gpuProfile === 'string' && fingerprint.gpuProfile !== ''
    ? fingerprint.gpuProfile
    : 'nvidia';
  const proxy = proxyServer === undefined ? proxyServerOf(profileCfg.proxy) : String(proxyServer ?? '').trim();
  const newSeed = seed === undefined ? randomSeed() : normalizeSeed(seed, 'session seed');
  const fingerprintHash = computeFingerprintHash({ ...fingerprint, seed: newSeed, gpuProfile });
  return withSessionStoreLock(file, () => {
    const store = readSessionStore(file, { logger });
    const record = makeRecord({
      profileName,
      proxyServer: proxy,
      seed: newSeed,
      gpuProfile,
      fingerprintHash,
      now,
    });
    store.sessions = store.sessions.filter((entry) => entry.sessionId !== record.sessionId);
    store.sessions.push(record);
    writeSessionStore(file, store, { now });
    logger?.info?.('session rotated explicitly', {
      sessionId: record.sessionId,
      profile: profileName,
      reason: reason === '' ? null : reason,
    });
    return { ...record, reused: false };
  });
}

/**
 * All recorded sessions for a profile, newest first.
 * @param {object} profileCfg
 * @returns {object[]}
 */
export function listSessions(profileCfg, { logger } = {}) {
  const profileName = requireProfile(profileCfg);
  const store = readSessionStore(sessionsFilePath(profileCfg), { logger });
  return store.sessions
    .filter((entry) => entry.profile === profileName)
    .sort((a, b) => String(b.lastUsedAt ?? '').localeCompare(String(a.lastUsedAt ?? '')));
}

/**
 * Look up one session record by id.
 * @param {object} profileCfg
 * @param {string} sessionId
 * @returns {object|null}
 */
export function getSession(profileCfg, sessionId, { logger } = {}) {
  const store = readSessionStore(sessionsFilePath(profileCfg), { logger });
  return store.sessions.find((entry) => entry.sessionId === sessionId) ?? null;
}

/**
 * Drop one session record (forget an identity that will never be used again).
 * @param {object} profileCfg
 * @param {string} sessionId
 * @returns {boolean} true when a record was removed
 */
export function removeSession(profileCfg, sessionId) {
  requireProfile(profileCfg);
  const file = sessionsFilePath(profileCfg);
  return withSessionStoreLock(file, () => {
    const store = readSessionStore(file);
    const before = store.sessions.length;
    store.sessions = store.sessions.filter((entry) => entry.sessionId !== sessionId);
    if (store.sessions.length === before) return false;
    writeSessionStore(file, store);
    return true;
  });
}

/**
 * Merge a persisted session into a profile so `buildLaunchOptions()` / `buildStealthContext()` see
 * the *frozen* identity of that session rather than the profile's current (possibly seedless) config.
 *
 * This is the function that enforces "never rotate the fingerprint mid-session": every consumer gets
 * `fingerprint.seed = record.seed` and `fingerprint.gpuProfile = record.gpuProfile`.
 *
 * @param {object} profileCfg
 * @param {object} record from {@link resolveSession}
 * @returns {object} a session-shaped object, safe to pass to launch/stealth
 */
export function buildLaunchSession(profileCfg, record) {
  requireProfile(profileCfg);
  if (!isPlainObject(record) || typeof record.sessionId !== 'string') {
    throw new SessionStoreError('buildLaunchSession(profileCfg, record): a session record is required', {
      code: 'SESSION_STORE_INVALID',
      field: 'record',
    });
  }
  const fingerprint = fingerprintOf(profileCfg);
  const gpuProfile = record.gpuProfile ?? fingerprint.gpuProfile ?? 'nvidia';
  return {
    ...profileCfg,
    profile: profileCfg.name,
    fingerprint: {
      ...fingerprint,
      seed: record.seed,
      gpuProfile,
    },
    proxy: profileCfg.proxy ?? null,
    sessionId: record.sessionId,
    fingerprintHash: record.fingerprintHash,
  };
}

/**
 * Assert that a record still describes the profile's identity (used by the daemon before a cycle).
 *
 * @param {object} profileCfg
 * @param {object} record
 * @returns {{ matches: boolean, expected: string, actual: string }}
 */
export function fingerprintMatches(profileCfg, record) {
  requireProfile(profileCfg);
  const fingerprint = fingerprintOf(profileCfg);
  // The *profile's current* gpuProfile is authoritative: if the operator edited it, the record is
  // stale even though the record still describes a valid session.
  const gpuProfile = fingerprint.gpuProfile ?? record?.gpuProfile ?? 'nvidia';
  const expected = computeFingerprintHash({ ...fingerprint, seed: record?.seed, gpuProfile });
  return { matches: expected === record?.fingerprintHash, expected, actual: record?.fingerprintHash ?? null };
}

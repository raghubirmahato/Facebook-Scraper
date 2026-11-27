/**
 * Account warm-up and trust scoring.
 *
 * Why this exists
 * ---------------
 * A brand-new account that starts harvesting 200 profiles on day one is challenged before any
 * fingerprint matters. Real accounts accumulate "trust" slowly: a few minutes of ordinary browsing a
 * day, gradually rising action volume, no bursty runs. This module models that:
 *
 * - `computeWarmup()` ramps the daily action budget from `minBudgetFactor` to 1.0 over
 *   `warmupDays` days since the account was created (`accountCreatedAt` config), producing a concrete
 *   budget a run must obey.
 * - `trust` state is persisted per profile (`<stateDir>/trust.json`): every challenge decays it,
 *   every clean day recovers it. `effectiveBudget()` multiplies the rate-limit budget by the trust
 *   factor, so a challenged profile automatically slows down instead of hammering until a ban.
 * - `applyChallenge()` / `applySuccess()` / `recoverTrust()` are pure updates with injected clocks.
 *
 * The defaults are deliberately conservative but the feature is **disabled by default** so existing
 * configs keep working unchanged; enable `warmup.enabled` for a live account.
 */
import path from 'node:path';

import { ensureDir, readJsonFile, writeJsonAtomic } from '../util/paths.js';

/** Trust never drops below this (0 would mean "halt forever", which is not a recovery story). */
export const MIN_TRUST = 0.05;

/** Recovery per clean day. */
export const TRUST_RECOVERY_PER_DAY = 0.08;

/** Default multiplier applied to the rate-limit budget per challenge. */
export const DEFAULT_CHALLENGE_DECAY = 0.5;

/** Warm-up phases. */
export const WARMUP_PHASES = Object.freeze(['cold', 'warming', 'warm']);

/**
 * Normalise a warmup config block with defaults (also used by the config validator's defaults).
 * @param {object} [cfg]
 * @returns {{ enabled: boolean, accountCreatedAt: string|null, warmupDays: number,
 *   minBudgetFactor: number, challengeDecay: number, recoveryPerDay: number }}
 */
export function normalizeWarmupConfig(cfg = {}) {
  const source = cfg && typeof cfg === 'object' ? cfg : {};
  return {
    enabled: source.enabled === true,
    accountCreatedAt: typeof source.accountCreatedAt === 'string' ? source.accountCreatedAt : null,
    warmupDays: Number.isFinite(source.warmupDays) ? Math.max(1, Math.round(source.warmupDays)) : 14,
    minBudgetFactor: Number.isFinite(source.minBudgetFactor)
      ? Math.min(1, Math.max(0.01, source.minBudgetFactor))
      : 0.15,
    challengeDecay: Number.isFinite(source.challengeDecay)
      ? Math.min(1, Math.max(0.05, source.challengeDecay))
      : DEFAULT_CHALLENGE_DECAY,
    recoveryPerDay: Number.isFinite(source.recoveryPerDay)
      ? Math.min(1, Math.max(0, source.recoveryPerDay))
      : TRUST_RECOVERY_PER_DAY,
  };
}

/**
 * Compute the warm-up ramp for an account.
 *
 * @param {string|null} accountCreatedAt ISO date the account was created (null = unknown => warm)
 * @param {{ now?: number, warmupDays?: number, minBudgetFactor?: number }} [options]
 * @returns {{ known: boolean, ageDays: number, ramp: number, phase: string }}
 */
export function computeWarmup(accountCreatedAt, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const warmupDays = Number.isFinite(opts.warmupDays) ? Math.max(1, opts.warmupDays) : 14;
  const minFactor = Number.isFinite(opts.minBudgetFactor) ? Math.min(1, Math.max(0.01, opts.minBudgetFactor)) : 0.15;

  const created = accountCreatedAt === null || accountCreatedAt === undefined ? NaN : Date.parse(accountCreatedAt);
  if (!Number.isFinite(created)) {
    return { known: false, ageDays: 0, ramp: 1, phase: 'warm' };
  }
  const ageMs = Math.max(0, now - created);
  const ageDays = ageMs / 86400000;
  if (ageDays >= warmupDays) return { known: true, ageDays: Number(ageDays.toFixed(2)), ramp: 1, phase: 'warm' };
  const progress = ageDays / warmupDays;
  const ramp = Number((minFactor + (1 - minFactor) * progress).toFixed(3));
  return { known: true, ageDays: Number(ageDays.toFixed(2)), ramp, phase: progress < 0.34 ? 'cold' : 'warming' };
}

/**
 * Trust state container (one per profile, persisted).
 * @param {string} profileName
 * @param {{ now?: number, trust?: number }} [options]
 */
export function createTrustState(profileName, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  return {
    version: 1,
    profile: String(profileName ?? ''),
    trust: typeof options.trust === 'number' ? clamp01(options.trust) : 1,
    challenges: 0,
    lastChallengeAt: null,
    lastRecoveryAt: null,
    totalActions: 0,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
}

function clamp01(value) {
  return Math.max(MIN_TRUST, Math.min(1, Number(value) || MIN_TRUST));
}

/** Apply a clean day of recovery (the first call only initialises the recovery clock). */
export function recoverTrust(state, { now = Date.now(), perDay = TRUST_RECOVERY_PER_DAY } = {}) {
  const last = state.lastRecoveryAt ? Date.parse(state.lastRecoveryAt) : NaN;
  const dayMs = 86400000;
  if (!Number.isFinite(last)) {
    // First observation: start the clock without granting free trust.
    return { ...state, lastRecoveryAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() };
  }
  const elapsedDays = Math.floor((now - last) / dayMs);
  if (elapsedDays <= 0) return state;
  const next = clamp01(state.trust + Math.min(1, elapsedDays * perDay));
  return {
    ...state,
    trust: next,
    lastRecoveryAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
}

/** Apply a challenge (trust decays multiplicatively, never below MIN_TRUST). */
export function applyChallenge(state, { now = Date.now(), decay = DEFAULT_CHALLENGE_DECAY } = {}) {
  return {
    ...state,
    trust: clamp01(state.trust * Math.min(1, Math.max(0.05, decay))),
    challenges: (state.challenges ?? 0) + 1,
    lastChallengeAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
}

/** Apply a successful cycle (minor trust gain, action counter). */
export function applySuccess(state, { now = Date.now(), actions = 0 } = {}) {
  return {
    ...state,
    trust: clamp01(state.trust + 0.002),
    totalActions: (state.totalActions ?? 0) + Math.max(0, actions),
    updatedAt: new Date(now).toISOString(),
  };
}

/**
 * Effective per-day action budget: base budget * warm-up ramp * trust.
 *
 * @param {{ baseBudget: number, warmup?: { ramp?: number }|null, trust?: number }} input
 * @returns {{ budget: number, factor: number }}
 */
export function effectiveBudget({ baseBudget, warmup = null, trust = 1 } = {}) {
  const base = Math.max(0, Number(baseBudget) || 0);
  const ramp = warmup && Number.isFinite(warmup.ramp) ? Math.min(1, Math.max(0.01, warmup.ramp)) : 1;
  const trustFactor = Number.isFinite(trust) ? Math.min(1, Math.max(MIN_TRUST, trust)) : 1;
  const factor = Number((ramp * trustFactor).toFixed(3));
  return { budget: Math.max(0, Math.floor(base * factor)), factor };
}

/** Persistence: `<stateDir>/trust.json`. */
export function trustFilePath(stateDir, profileName) {
  return path.join(path.resolve(stateDir), 'trust.json');
}

export function loadTrustState(stateDir, profileName, { now = Date.now() } = {}) {
  const file = trustFilePath(stateDir, profileName);
  try {
    const data = readJsonFile(file, { allowMissing: true });
    if (data && typeof data === 'object' && !Array.isArray(data) && typeof data.trust === 'number') {
      return {
        ...createTrustState(profileName, { now }),
        ...data,
        profile: String(profileName ?? ''),
        trust: clamp01(data.trust),
      };
    }
  } catch {
    /* a corrupted trust file starts fresh */
  }
  return createTrustState(profileName, { now });
}

export function saveTrustState(stateDir, profileName, state, { now = Date.now() } = {}) {
  const file = trustFilePath(stateDir, profileName);
  ensureDir(path.dirname(file));
  const next = {
    ...state,
    profile: String(profileName ?? ''),
    trust: clamp01(state?.trust ?? 1),
    updatedAt: new Date(now).toISOString(),
  };
  writeJsonAtomic(file, next);
  return next;
}
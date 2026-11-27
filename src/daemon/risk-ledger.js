/**
 * Risk ledger: a persisted history of detection signals, with a decaying risk score.
 *
 * Why this exists
 * ---------------
 * A 24/7 daemon needs to know whether it is *winning* or *losing*: are challenges isolated (a bad
 * proxy) or systemic (a burnt profile/fingerprint)? This is the measurement layer that turns
 * challenge events into a decision:
 *
 * - `record()` stores `{at, profile, proxy, seed, kind, confidence}`.
 * - `score()` weights recent events with a half-life, so yesterday's checkpoint matters less than
 *   this hour's, and returns a 0..1 risk score.
 * - `suggest()` maps the score to an action: `continue` | `slow` | `cool` | `rotate`.
 *
 * The daemon records every challenge and every clean cycle, so `status` can print the risk picture and
 * an operator can act before the account is disabled. Storage is a bounded JSON file under
 * `<stateDir>/risk-ledger.json`.
 */
import path from 'node:path';

import { ensureDir, readJsonFile, writeJsonAtomic } from '../util/paths.js';

/** Maximum entries kept (oldest pruned first). */
export const MAX_LEDGER_ENTRIES = 5000;

/** Default half-life for the risk score. */
export const DEFAULT_HALF_LIFE_HOURS = 24;

/** Thresholds for the suggested action. */
export const RISK_THRESHOLDS = Object.freeze({ slow: 0.2, cool: 0.45, rotate: 0.7 });

/**
 * Suggested action for a risk score.
 * @param {number} score 0..1
 * @returns {'continue'|'slow'|'cool'|'rotate'}
 */
export function suggestAction(score) {
  const value = Number(score);
  if (!Number.isFinite(value)) return 'continue';
  if (value >= RISK_THRESHOLDS.rotate) return 'rotate';
  if (value >= RISK_THRESHOLDS.cool) return 'cool';
  if (value >= RISK_THRESHOLDS.slow) return 'slow';
  return 'continue';
}

/**
 * Compute a decaying risk score for one identity (profile+proxy+seed) or the whole ledger.
 *
 * @param {Array<{ at: string, weight?: number, kind?: string }>} entries
 * @param {{ now?: number, halfLifeHours?: number, filter?: (entry: object) => boolean }} [options]
 * @returns {{ score: number, samples: number, lastAt: string|null, kinds: Record<string, number> }}
 */
export function scoreRisk(entries, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const halfLifeMs = Math.max(1, Number.isFinite(opts.halfLifeHours) ? opts.halfLifeHours : DEFAULT_HALF_LIFE_HOURS) * 3600000;
  const filter = typeof opts.filter === 'function' ? opts.filter : () => true;

  let weighted = 0;
  let samples = 0;
  let lastAt = null;
  const kinds = {};
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || !filter(entry)) continue;
    const at = Date.parse(entry.at ?? '');
    if (!Number.isFinite(at)) continue;
    const age = Math.max(0, now - at);
    const decay = Math.pow(0.5, age / halfLifeMs);
    const weight = Number.isFinite(entry.weight) ? Math.max(0, entry.weight) : 1;
    weighted += decay * weight;
    samples += 1;
    if (lastAt === null || at > Date.parse(lastAt)) lastAt = new Date(at).toISOString();
    if (typeof entry.kind === 'string') kinds[entry.kind] = (kinds[entry.kind] ?? 0) + 1;
  }
  // One recent event already warrants "slow" (0.286), two "cool", three "rotate"; four saturates at 1.
  const score = Math.min(1, Number((weighted / 3.5).toFixed(3)));
  return { score, samples, lastAt, kinds };
}

function normalizeEntry(event) {
  if (!event || typeof event !== 'object') return null;
  const at = Date.parse(event.at ?? '');
  return {
    at: Number.isFinite(at) ? new Date(at).toISOString() : new Date().toISOString(),
    profile: typeof event.profile === 'string' ? event.profile : null,
    proxy: typeof event.proxy === 'string' ? event.proxy : null,
    seed: typeof event.seed === 'string' ? event.seed : null,
    kind: typeof event.kind === 'string' ? event.kind : 'unknown',
    confidence: Number.isFinite(event.confidence) ? Math.max(0, Math.min(1, event.confidence)) : null,
    weight: Number.isFinite(event.weight) ? Math.max(0, Math.min(10, event.weight)) : 1,
  };
}

/**
 * Create the persisted risk ledger.
 * @param {string} stateDir
 * @param {{ logger?: object }} [options]
 */
export function createRiskLedger(stateDir, { logger } = {}) {
  const file = path.join(path.resolve(stateDir), 'risk-ledger.json');

  function load() {
    try {
      const data = readJsonFile(file, { allowMissing: true });
      const entries = Array.isArray(data?.entries) ? data.entries.map(normalizeEntry).filter(Boolean) : [];
      return { version: 1, entries };
    } catch {
      return { version: 1, entries: [] };
    }
  }

  function save(store) {
    ensureDir(path.dirname(file));
    writeJsonAtomic(file, { version: 1, updatedAt: new Date().toISOString(), entries: store.entries });
  }

  function record(event) {
    const entry = normalizeEntry(event);
    if (!entry) return null;
    const store = load();
    store.entries.push(entry);
    if (store.entries.length > MAX_LEDGER_ENTRIES) {
      store.entries = store.entries.slice(store.entries.length - MAX_LEDGER_ENTRIES);
    }
    save(store);
    return entry;
  }

  function score({ now = Date.now(), halfLifeHours = DEFAULT_HALF_LIFE_HOURS, profile, proxy, seed } = {}) {
    const store = load();
    const filter = (entry) =>
      (profile === undefined || entry.profile === profile) &&
      (proxy === undefined || entry.proxy === proxy) &&
      (seed === undefined || entry.seed === seed);
    return scoreRisk(store.entries, { now, halfLifeHours, filter });
  }

  function summary(now = Date.now()) {
    const store = load();
    return {
      file,
      entries: store.entries.length,
      byProfile: [...new Set(store.entries.map((entry) => entry.profile).filter(Boolean))].map((profile) => ({
        profile,
        ...scoreRisk(store.entries, { now, filter: (entry) => entry.profile === profile }),
      })),
      byProxy: [...new Set(store.entries.map((entry) => entry.proxy).filter(Boolean))].map((proxy) => ({
        proxy,
        ...scoreRisk(store.entries, { now, filter: (entry) => entry.proxy === proxy }),
      })),
    };
  }

  /** Remove entries older than `retainDays`. */
  function prune({ retainDays = 30, now = Date.now() } = {}) {
    const cutoff = now - Math.max(0, retainDays) * 86400000;
    const store = load();
    const kept = store.entries.filter((entry) => Date.parse(entry.at) >= cutoff);
    const removed = store.entries.length - kept.length;
    if (removed > 0) {
      store.entries = kept;
      save(store);
      logger?.debug?.('risk ledger pruned', { removed });
    }
    return removed;
  }

  return { file, load, record, score, summary, prune };
}
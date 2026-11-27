/**
 * Human activity schedule: when a profile is allowed to act, how long a "session" lasts, and how
 * often it should idle-browse instead of harvesting.
 *
 * Why this exists
 * ---------------
 * Server-side behavioural models look at *when* and *how* an account acts: a session that runs
 * 24/7, never pauses, and only ever fetches profile pages is anomalous no matter how good the
 * fingerprint is. This module produces a plausible activity plan:
 *
 * - an active window (e.g. 08:30–23:00 local) — the daemon sleeps outside it,
 * - session length drawn from a bounded range (e.g. 25–70 minutes),
 * - idle ("cover") browsing: ordinary feed/home browsing with no extraction, so the traffic mix is
 *   not 100% target fetches.
 *
 * All randomness comes from an injected `rand` (default `Math.random`) so tests are deterministic.
 *
 * The feature is disabled by default (`schedule.enabled: false`), keeping existing runs unchanged.
 */
import { normalizeQuietHours, isQuietHours } from '../rate/quiet-hours.js';

/** Parse `HH:MM` into minutes; returns null when invalid. */
export function parseClock(text) {
  if (typeof text !== 'string') return null;
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * Normalise a schedule config block.
 * @param {object} [cfg]
 * @returns {object}
 */
export function normalizeScheduleConfig(cfg = {}) {
  const source = cfg && typeof cfg === 'object' ? cfg : {};
  const start = parseClock(source.activeStart) ?? 8 * 60 + 30;
  const end = parseClock(source.activeEnd) ?? 23 * 60;
  const sessionMin = Number.isFinite(source.sessionMinMinutes) ? Math.max(5, Math.round(source.sessionMinMinutes)) : 25;
  const sessionMax = Number.isFinite(source.sessionMaxMinutes) ? Math.max(sessionMin, Math.round(source.sessionMaxMinutes)) : 70;
  const idleProb = Number.isFinite(source.idleBrowseProbability)
    ? Math.min(1, Math.max(0, source.idleBrowseProbability))
    : 0.25;
  return {
    enabled: source.enabled === true,
    activeStart: Math.min(1439, Math.max(0, start)),
    activeEnd: Math.min(1439, Math.max(0, end)),
    timezone: typeof source.timezone === 'string' && source.timezone.trim() !== '' ? source.timezone.trim() : 'UTC',
    sessionMinMinutes: sessionMin,
    sessionMaxMinutes: sessionMax,
    idleBrowseProbability: idleProb,
    idleBrowseMinMs: Number.isFinite(source.idleBrowseMinMs) ? Math.max(1000, Math.round(source.idleBrowseMinMs)) : 8000,
    idleBrowseMaxMs: Number.isFinite(source.idleBrowseMaxMs) ? Math.max(1000, Math.round(source.idleBrowseMaxMs)) : 45000,
    scrollProbability: Number.isFinite(source.scrollProbability) ? Math.min(1, Math.max(0, source.scrollProbability)) : 0.8,
  };
}

/** Local minutes-of-day for a timestamp in the configured timezone. */
export function minutesOfDay(now, timezone = 'UTC') {
  const date = new Date(now);
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date);
    const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? '0');
    const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? '0');
    return ((hour % 24) + 24) % 24 * 60 + minute;
  } catch {
    return date.getUTCHours() * 60 + date.getUTCMinutes();
  }
}

/**
 * Is `now` inside the active window? A window whose start > end wraps midnight.
 * @param {number} now epoch ms
 * @param {ReturnType<typeof normalizeScheduleConfig>} schedule
 * @returns {boolean}
 */
export function isActiveWindow(now, schedule) {
  if (!schedule || schedule.enabled !== true) return true;
  const minutes = minutesOfDay(now, schedule.timezone);
  const { activeStart, activeEnd } = schedule;
  if (activeStart === activeEnd) return true; // degenerate window = always active (validated elsewhere)
  if (activeStart < activeEnd) return minutes >= activeStart && minutes < activeEnd;
  return minutes >= activeStart || minutes < activeEnd;
}

/**
 * Time until the next active window, in ms (0 when already active).
 * @param {number} now
 * @param {ReturnType<typeof normalizeScheduleConfig>} schedule
 * @returns {number}
 */
export function msUntilActive(now, schedule) {
  if (!schedule || schedule.enabled !== true) return 0;
  if (isActiveWindow(now, schedule)) return 0;
  const minutes = minutesOfDay(now, schedule.timezone);
  const until = ((schedule.activeStart - minutes) + 1440) % 1440;
  return Math.max(1000, until * 60000);
}

/**
 * Draw a session length and idle-browse parameters.
 *
 * @param {ReturnType<typeof normalizeScheduleConfig>} schedule
 * @param {() => number} [rand]
 * @returns {{ sessionMs: number, idleBrowse: boolean, idleMs: number, scroll: boolean }}
 */
export function planSession(schedule, rand = Math.random) {
  const cfg = schedule ?? normalizeScheduleConfig({});
  const random = typeof rand === 'function' ? rand : Math.random;
  const min = cfg.sessionMinMinutes * 60000;
  const max = cfg.sessionMaxMinutes * 60000;
  const sessionMs = Math.round(min + random() * (max - min));
  const idleBrowse = random() < cfg.idleBrowseProbability;
  const idleMs = Math.round(cfg.idleBrowseMinMs + random() * (cfg.idleBrowseMaxMs - cfg.idleBrowseMinMs));
  const scroll = random() < cfg.scrollProbability;
  return { sessionMs, idleBrowse, idleMs, scroll };
}

/** Jittered dwell time for a page view. */
export function dwellMs(rand = Math.random) {
  const random = typeof rand === 'function' ? rand : Math.random;
  return Math.round(1500 + random() * 9500);
}

/** A schedule-aware quiet-hours check that reuses the existing quiet-hours engine. */
export function isQuietNow(now, quietHoursCfg) {
  if (!quietHoursCfg || quietHoursCfg.enabled !== true) return false;
  const normalized = normalizeQuietHours(quietHoursCfg);
  if (!normalized.enabled || !normalized.valid) return false;
  return isQuietHours(now, normalized);
}
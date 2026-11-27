/**
 * Quiet-hours evaluation in a configured IANA timezone.
 *
 * Why this is not `new Date().getHours()`
 * ---------------------------------------
 * The account is scraped from a machine whose clock may be in one zone while the profile, the proxy and
 * the human behind the account are in another. "Do not act between 01:00 and 07:00" means 01:00 **where
 * the account lives**, so the comparison must be made with `Intl.DateTimeFormat` and an explicit
 * `timeZone`, never with the host's local time. The host zone is deliberately irrelevant: tests pin it
 * with `Asia/Katmandu` (+05:45, the odd offset catches naive hour arithmetic) and
 * `America/Los_Angeles` (negative offset, so the calendar date differs from UTC).
 *
 * Semantics
 * ---------
 * - `start < end` is a same-day window `[start, end)`.
 * - `start > end` is an **overnight** window: from `start` today until `end` tomorrow.
 * - `start === end` is degenerate (the config validator rejects it when enabled); here it is reported as
 *   inactive rather than silently pausing the daemon for 24 hours.
 * - `days` (optional, `MON..SUN`) restricts the window to the day it **starts**: `23:00-07:00` with
 *   `days: ['MON']` covers Monday 23:00 to Tuesday 07:00, and the Tuesday morning part is attributed to
 *   Monday. That is the only interpretation that does not create a gap.
 * - Daylight-saving transitions make the minute arithmetic approximate by the transition amount; the
 *   window is never evaluated for real money, and the worst case is a pause that ends up to an hour early
 *   or late on two days a year.
 *
 * Every function here is pure and **never throws** on malformed input: a broken config value must not
 * crash a 24/7 daemon, it must simply not pause the run. Invalid input yields `active: false` plus a
 * `reason`, and {@link quietHoursInfo} reports the timezone it used.
 */

/** Weekday order used by `quietHours.days` (config normalizes to upper case). */
export const WEEKDAYS = Object.freeze(['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']);

/** Timezone used when the config omits one; matches `DEFAULT_QUIET_HOURS.timezone`. */
export const DEFAULT_QUIET_TIMEZONE = 'UTC';

/** Bound the formatter cache: a corrupted config must not leak formatters for every string tried. */
const MAX_TIMEZONE_CACHE = 32;

/** @type {Map<string, Intl.DateTimeFormat>} */
const formatterCache = new Map();

const TIME_PATTERN = /^(\d{1,2}):(\d{2})$/;

/**
 * Parse `"HH:MM"` (or `"H:MM"`) into minutes since midnight.
 *
 * @param {unknown} value
 * @param {string} [field] field name for the error message
 * @returns {{ minutes: number, hour: number, minute: number, text: string }}
 * @throws {RangeError} when the value is not a valid 24-hour time
 */
export function parseTimeOfDay(value, field = 'time') {
  if (typeof value !== 'string') {
    throw new RangeError(`${field} must be an "HH:MM" string (got ${value === null ? 'null' : typeof value})`);
  }
  const match = TIME_PATTERN.exec(value.trim());
  if (!match) throw new RangeError(`${field} must look like "HH:MM" (got "${value}")`);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new RangeError(`${field} hour must be 0..23 (got ${hour})`);
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) throw new RangeError(`${field} minute must be 0..59 (got ${minute})`);
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  return { minutes: hour * 60 + minute, hour, minute, text: `${hh}:${mm}` };
}

/**
 * Format minutes since midnight as `"HH:MM"`.
 * @param {number} minutes
 * @returns {string}
 */
export function formatMinutes(minutes) {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes)) {
    throw new RangeError(`minutes must be a finite number (got ${String(minutes)})`);
  }
  const normalized = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(normalized / 60)).padStart(2, '0')}:${String(normalized % 60).padStart(2, '0')}`;
}

function toDate(value) {
  if (value === undefined || value === null) return new Date();
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (typeof value === 'string') {
    if (value.trim() === '') return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (typeof value === 'object' && typeof value.getTime === 'function') {
    const millis = value.getTime();
    return typeof millis === 'number' && Number.isFinite(millis) ? new Date(millis) : null;
  }
  return null;
}

function formatterFor(timeZone) {
  let formatter = formatterCache.get(timeZone);
  if (formatter) return formatter;
  formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  });
  if (formatterCache.size >= MAX_TIMEZONE_CACHE) formatterCache.clear();
  formatterCache.set(timeZone, formatter);
  return formatter;
}

/**
 * Wall-clock breakdown of an instant in a timezone.
 *
 * @param {Date|number|string} date
 * @param {string} [timeZone='UTC']
 * @returns {{ hour: number, minute: number, minutes: number, weekday: string, weekdayIndex: number, timeZone: string }}
 * @throws {RangeError} on an invalid date or an unknown IANA timezone
 */
export function zonedBreakdown(date, timeZone = DEFAULT_QUIET_TIMEZONE) {
  const at = toDate(date);
  if (!at) throw new RangeError('date is not a valid instant');
  const zone = typeof timeZone === 'string' && timeZone.trim() !== '' ? timeZone.trim() : DEFAULT_QUIET_TIMEZONE;
  const formatter = formatterFor(zone);
  const parts = formatter.formatToParts(at);
  let hour = NaN;
  let minute = NaN;
  let weekday = '';
  for (const part of parts) {
    if (part.type === 'hour') hour = Number(part.value);
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'weekday') weekday = String(part.value).toUpperCase().slice(0, 3);
  }
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) {
    throw new RangeError(`could not read a wall clock for ${zone}`);
  }
  // Some ICU builds render midnight as "24" even with h23; normalize it.
  if (hour === 24) hour = 0;
  const weekdayIndex = WEEKDAYS.indexOf(weekday);
  return { hour, minute, minutes: hour * 60 + minute, weekday, weekdayIndex, timeZone: zone };
}

function normalizeDays(days) {
  if (days === undefined || days === null) return { days: null, ignored: [] };
  const raw = Array.isArray(days) ? days : [days];
  const valid = new Set();
  const ignored = [];
  for (const entry of raw.slice(0, 7)) {
    const text = typeof entry === 'string' ? entry.trim().toUpperCase().slice(0, 3) : '';
    if (WEEKDAYS.includes(text)) valid.add(text);
    else ignored.push(entry);
  }
  // An all-invalid list degrades to "every day" rather than "never", and the caller can see `ignored`.
  return { days: valid.size > 0 ? valid : null, ignored };
}

/**
 * Validate and normalize a quiet-hours config block.
 *
 * @param {unknown} quietHours
 * @returns {{
 *   valid: boolean,
 *   enabled: boolean,
 *   reason: string,
 *   timezone: string,
 *   startMinutes: number|null,
 *   endMinutes: number|null,
 *   start: string|null,
 *   end: string|null,
 *   wrapped: boolean,
 *   days: Set<string>|null,
 *   ignoredDays: unknown[],
 * }}
 */
export function normalizeQuietHours(quietHours) {
  const empty = {
    valid: false,
    enabled: false,
    reason: 'no-quiet-hours',
    timezone: DEFAULT_QUIET_TIMEZONE,
    startMinutes: null,
    endMinutes: null,
    start: null,
    end: null,
    wrapped: false,
    days: null,
    ignoredDays: [],
  };
  if (!quietHours || typeof quietHours !== 'object' || Array.isArray(quietHours)) return empty;
  if (quietHours.enabled === false) return { ...empty, reason: 'disabled' };

  let start;
  let end;
  try {
    start = parseTimeOfDay(quietHours.start, 'quietHours.start');
    end = parseTimeOfDay(quietHours.end, 'quietHours.end');
  } catch (err) {
    return { ...empty, enabled: true, reason: 'invalid-window', detail: err.message };
  }
  if (start.minutes === end.minutes) {
    return {
      ...empty,
      enabled: true,
      reason: 'degenerate-window',
      timezone: typeof quietHours.timezone === 'string' && quietHours.timezone !== '' ? quietHours.timezone : DEFAULT_QUIET_TIMEZONE,
      startMinutes: start.minutes,
      endMinutes: end.minutes,
      start: start.text,
      end: end.text,
    };
  }
  const { days, ignored } = normalizeDays(quietHours.days);
  return {
    valid: true,
    enabled: true,
    reason: 'ok',
    timezone:
      typeof quietHours.timezone === 'string' && quietHours.timezone.trim() !== ''
        ? quietHours.timezone.trim()
        : DEFAULT_QUIET_TIMEZONE,
    startMinutes: start.minutes,
    endMinutes: end.minutes,
    start: start.text,
    end: end.text,
    wrapped: start.minutes > end.minutes,
    days,
    ignoredDays: ignored,
  };
}

/**
 * Full quiet-hours report for one instant. Pure; never throws.
 *
 * @param {Date|number|string} [date] instant to test (default: now)
 * @param {object|null} [quietHours] `{enabled,start,end,timezone,days}` as in the config
 * @returns {{
 *   active: boolean, valid: boolean, enabled: boolean, reason: string, timezone: string|null,
 *   minutes: number|null, hour: number|null, minute: number|null, weekday: string|null,
 *   start: string|null, end: string|null, startMinutes: number|null, endMinutes: number|null,
 *   wrapped: boolean, days: string[]|null, minutesUntilEnd: number, windowLengthMinutes: number|null,
 *   at: string|null, detail?: string,
 * }}
 */
export function quietHoursInfo(date, quietHours) {
  const at = toDate(date);
  const config = normalizeQuietHours(quietHours);
  const base = {
    active: false,
    valid: config.valid,
    enabled: config.enabled,
    reason: config.reason,
    timezone: config.timezone,
    minutes: null,
    hour: null,
    minute: null,
    weekday: null,
    start: config.start,
    end: config.end,
    startMinutes: config.startMinutes,
    endMinutes: config.endMinutes,
    wrapped: config.wrapped,
    days: config.days ? [...config.days] : null,
    minutesUntilEnd: 0,
    windowLengthMinutes: null,
    at: at ? at.toISOString() : null,
    ...(config.detail ? { detail: config.detail } : {}),
  };
  if (!at) return { ...base, reason: 'invalid-date' };
  if (!config.valid) return base;

  let zone;
  try {
    zone = zonedBreakdown(at, config.timezone);
  } catch (err) {
    return { ...base, valid: false, reason: 'invalid-timezone', timezone: config.timezone, detail: String(err?.message ?? err) };
  }

  const { minutes } = zone;
  const { startMinutes, endMinutes, wrapped } = config;
  const inWindow = wrapped
    ? minutes >= startMinutes || minutes < endMinutes
    : minutes >= startMinutes && minutes < endMinutes;

  // For an overnight window the morning part belongs to the previous day.
  const previousWeekday = WEEKDAYS[(zone.weekdayIndex + 6) % 7];
  const scheduledDay = wrapped && minutes < endMinutes ? previousWeekday : zone.weekday;
  const dayAllowed = config.days === null || config.days.has(scheduledDay);

  const minutesUntilEnd = !inWindow
    ? 0
    : wrapped
      ? minutes >= startMinutes
        ? 1440 - minutes + endMinutes
        : endMinutes - minutes
      : endMinutes - minutes;

  const reason = !inWindow ? 'outside-window' : !dayAllowed ? 'not-scheduled-day' : 'active';

  return {
    ...base,
    active: reason === 'active',
    reason,
    timezone: zone.timeZone,
    minutes,
    hour: zone.hour,
    minute: zone.minute,
    weekday: zone.weekday,
    scheduledDay,
    minutesUntilEnd,
    windowLengthMinutes: wrapped ? 1440 - startMinutes + endMinutes : endMinutes - startMinutes,
  };
}

/**
 * Is `date` inside the configured quiet hours? Never throws.
 *
 * @param {Date|number|string} [date]
 * @param {object|null} [quietHours]
 * @returns {boolean}
 */
export function isQuietHours(date, quietHours) {
  try {
    return quietHoursInfo(date, quietHours).active === true;
  } catch {
    return false;
  }
}

/**
 * Minutes left in the active quiet window (0 when not active). Never throws.
 * @param {Date|number|string} [date]
 * @param {object|null} [quietHours]
 * @returns {number}
 */
export function minutesUntilQuietEnd(date, quietHours) {
  try {
    const info = quietHoursInfo(date, quietHours);
    return info.active ? info.minutesUntilEnd : 0;
  } catch {
    return 0;
  }
}

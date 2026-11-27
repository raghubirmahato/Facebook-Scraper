/**
 * Human behaviour engine (requirement E6): mouse, typing, scrolling and pause pacing.
 *
 * Why this exists
 * ---------------
 * Facebook's client-side telemetry does not only look at *what* a script reads, it looks at *how* it
 * interacts: perfectly straight, single-event mouse jumps, instant `fill()` calls, scroll positions
 * that change by exactly one viewport, and zero time spent reading. Those are the cheapest signals to
 * collect and the hardest to argue with. This module produces something that looks like a person:
 * curved multi-sample pointer paths, keystroke-level typing with a realistic rhythm, inertial wheel
 * scrolling and read pauses.
 *
 * Determinism is a feature, not a side effect
 * -------------------------------------------
 * Every random choice comes from {@link createPrngSet} streams derived (SHA-256, via
 * `src/stealth/seed.js`) from the session seed. For one session:
 *
 * - the same call sequence always produces the same path, delays and scroll decay, across restarts;
 * - a different seed produces a different behaviour profile (so two profiles do not move identically);
 * - a pause or a read-delay never shifts the *mouse* stream, because each purpose has its own stream.
 *
 * Tests therefore assert exact equality of planned outputs without a browser and without sleeping.
 *
 * Boundary discipline
 * -------------------
 * - `page` is optional. With no page the engine plans and records actions but dispatches nothing, which
 *   is what the unit tests use and what `daemon --dry-run` could use.
 * - If a page *is* attached but lacks the Playwright surface a method needs, that is a programming
 *   error: it throws `HumanError` with `HUMAN_PAGE_UNSUPPORTED` instead of silently doing nothing.
 * - Playwright errors are **not** wrapped, so a caller (the daemon supervisor) can still recognise
 *   `Target closed` / `Target page, context or browser has been closed` and treat it as a crash.
 * - Typing never records the typed text unless `recordText: true` is passed, because the login command
 *   types a password through this engine.
 */
import { normalizeSeed } from '../stealth/seed.js';
import { createPrngSet } from './prng.js';
import { planBezierPath, DEFAULT_BEZIER } from './bezier.js';

/** Error type for every validation failure in this module. */
export class HumanError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, field?: string, cause?: unknown }} [details]
   */
  constructor(message, { code = 'HUMAN_INVALID', field = '', cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'HumanError';
    this.code = code;
    this.field = field;
  }
}

/** Hard floor on the per-character delay: nothing below this can come from a hand on a keyboard. */
export const MIN_CHAR_DELAY_MS = 45;

/** Hard ceiling for the per-character delay: above this it is a pause, not typing. */
export const MAX_CHAR_DELAY_MS = 160;

/** Sanity cap for one typed string, so a corrupted record cannot lock the engine for hours. */
export const MAX_TYPED_LENGTH = 20000;

/** Defaults. Every one of them is overridable per instance (and per call where it makes sense). */
export const DEFAULT_HUMAN = Object.freeze({
  typing: Object.freeze({
    minCharDelayMs: MIN_CHAR_DELAY_MS,
    maxCharDelayMs: MAX_CHAR_DELAY_MS,
    wordPauseMinMs: 120,
    wordPauseMaxMs: 420,
    linePauseMinMs: 280,
    linePauseMaxMs: 760,
  }),
  mouse: Object.freeze({
    ...DEFAULT_BEZIER,
    /** Pointer speed in CSS px/ms, sampled per move (a person: ~0.5-2.2 px/ms). */
    speedPxPerMsMin: 0.55,
    speedPxPerMsMax: 2.2,
    /** Longest sleep between two sampled points; keeps a slow move from looking frozen. */
    maxStepDelayMs: 45,
    /** Shortest sleep between two sampled points. */
    minStepDelayMs: 1,
  }),
  scroll: Object.freeze({
    distanceMin: 320,
    distanceMax: 940,
    inertiaMin: 0.78,
    inertiaMax: 0.9,
    wheelPauseMinMs: 35,
    wheelPauseMaxMs: 120,
    maxWheelSteps: 80,
  }),
  pause: Object.freeze({
    readPauseMinMs: 600,
    readPauseMaxMs: 2400,
    randomDelayMinMs: 250,
    randomDelayMaxMs: 900,
    clickPauseMinMs: 70,
    clickPauseMaxMs: 220,
    holdMinMs: 35,
    holdMaxMs: 110,
  }),
  /** How many finished actions are kept for diagnostics and tests. */
  historyLimit: 500,
  /** Longest single pause a method may be asked to sleep, in ms (10 minutes). */
  maxPauseMs: 600000,
});

/** Characters after which a typist usually hesitates. */
const WORD_BOUNDARY_CHARS = new Set([' ', '\t', ',', '.', ';', ':', '!', '?', '-', '/', ')', '>', '\n']);

const DEFAULT_START = Object.freeze({ x: 0, y: 0 });

function isPlainObjectValue(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireFiniteNumber(value, field, { min = -Infinity, max = Infinity } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new HumanError(`${field} must be a finite number (got ${typeof value === 'number' ? value : typeof value})`, {
      code: 'HUMAN_INVALID',
      field,
    });
  }
  if (value < min) throw new HumanError(`${field} must be >= ${min} (got ${value})`, { code: 'HUMAN_INVALID', field });
  if (value > max) throw new HumanError(`${field} must be <= ${max} (got ${value})`, { code: 'HUMAN_INVALID', field });
  return value;
}

function requireIntegerValue(value, field, options = {}) {
  requireFiniteNumber(value, field, options);
  if (!Number.isInteger(value)) {
    throw new HumanError(`${field} must be an integer (got ${value})`, { code: 'HUMAN_INVALID', field });
  }
  return value;
}

function requireRange(lo, hi, field) {
  requireFiniteNumber(lo, `${field}.min`, { min: 0, max: 600000 });
  requireFiniteNumber(hi, `${field}.max`, { min: 0, max: 600000 });
  if (hi < lo) {
    throw new HumanError(`${field}.max (${hi}) must be >= ${field}.min (${lo})`, { code: 'HUMAN_INVALID', field });
  }
  return { lo, hi };
}

function requirePoint(point, field) {
  if (!isPlainObjectValue(point)) {
    throw new HumanError(`${field} must be an object with numeric x and y`, { code: 'HUMAN_INVALID', field });
  }
  return {
    x: requireFiniteNumber(point.x, `${field}.x`, { min: -100000, max: 100000 }),
    y: requireFiniteNumber(point.y, `${field}.y`, { min: -100000, max: 100000 }),
  };
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

/** Default sleep. Not unref'ed: an awaited pause must keep the process alive until it finishes. */
function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

/**
 * Plan an inertial scroll (pure, exported for tests and for `--dry-run`).
 *
 * The wheel deltas form a geometric series: the first flick is the largest, every following event is
 * `inertia` times the previous one, and the series is truncated below one pixel. The leftover makes the
 * magnitude sum to exactly `|distance|`, and it is folded into the FIRST delta so the sequence stays
 * strictly decreasing (magnitude) — the shape of a real trackpad/touch flick.
 *
 * @param {number} distance signed scroll distance in CSS pixels (negative scrolls up)
 * @param {number} [inertia=0.85] decay factor in (0, 1)
 * @param {{ maxSteps?: number }} [options]
 * @returns {number[]} integer wheel deltas, sign included, magnitude sum === |distance|
 */
export function planScroll(distance, inertia = 0.85, { maxSteps = 80 } = {}) {
  const total = Math.abs(Number(distance));
  if (!Number.isFinite(total)) throw new HumanError('distance must be a finite number', { code: 'HUMAN_INVALID', field: 'distance' });
  if (total === 0) return [];
  if (!Number.isFinite(inertia) || !(inertia > 0) || inertia >= 1) {
    throw new HumanError(`inertia must be in (0, 1) (got ${String(inertia)})`, { code: 'HUMAN_INVALID', field: 'inertia' });
  }
  const sign = distance < 0 ? -1 : 1;
  const limit = Number.isInteger(maxSteps) && maxSteps > 0 ? maxSteps : 80;
  const magnitude = Math.max(1, Math.round(total));

  // Decayed tail: each event is `inertia` times the previous one. Rounding can make the decay stall
  // (round(3 * 0.85) === 3), so the worst case is forced down one pixel at a time: the sequence is then
  // guaranteed strictly decreasing and terminates at 1.
  /** @type {number[]} */
  const tail = [];
  let previous = Math.max(1, Math.round(magnitude * (1 - inertia)));
  while (tail.length + 1 < limit) {
    let next = Math.round(previous * inertia);
    if (next >= previous) next = previous - 1;
    if (next < 1) break;
    tail.push(next);
    previous = next;
  }

  // The FIRST delta absorbs the rounding residue, so the magnitudes sum to exactly `|distance|` and the
  // sequence stays strictly decreasing (the first flick is by far the largest in any real gesture).
  let first = magnitude - tail.reduce((sum, delta) => sum + delta, 0);
  while (tail.length > 0 && first <= tail[0]) {
    tail.shift();
    first = magnitude - tail.reduce((sum, delta) => sum + delta, 0);
  }
  if (first < 1) return [magnitude * sign];

  return [first * sign, ...tail.map((delta) => delta * sign)];
}

/** Parse `readPause([min,max])`, `readPause(min,max)` or `readPause()` into an ordered integer range. */
function parseDelayRange(range, maxArg, fallbackMin, fallbackMax, field) {
  let lo;
  let hi;
  if (Array.isArray(range)) {
    if (range.length < 1 || range.length > 2) {
      throw new HumanError(`${field} range must be [min] or [min, max]`, { code: 'HUMAN_INVALID', field });
    }
    lo = range[0];
    hi = range.length === 2 ? range[1] : (maxArg ?? fallbackMax);
  } else if (range === undefined || range === null) {
    lo = fallbackMin;
    hi = maxArg ?? fallbackMax;
  } else {
    lo = range;
    hi = maxArg ?? fallbackMax;
  }
  const min = requireIntegerValue(lo, `${field}.min`, { min: 0, max: DEFAULT_HUMAN.maxPauseMs });
  const max = requireIntegerValue(hi, `${field}.max`, { min: 0, max: DEFAULT_HUMAN.maxPauseMs });
  if (max < min) {
    throw new HumanError(`${field}.max (${max}) must be >= ${field}.min (${min})`, { code: 'HUMAN_INVALID', field });
  }
  return { min, max };
}

/**
 * @typedef {object} HumanAction
 * @property {string} kind 'mouse'|'click'|'type'|'scroll'|'read'|'delay'|'pause'|'focus'|'wheel'
 * @property {number} at epoch ms when the action finished being planned
 * @property {Record<string, unknown>} [extra]
 */

/**
 * Create a human behaviour engine.
 *
 * @param {object} options
 * @param {import('playwright').Page | null} [options.page] Playwright page (omit for plan-only mode)
 * @param {string|number} options.seed session seed (see `src/stealth/seed.js`)
 * @param {{ debug?: Function, info?: Function, warn?: Function, error?: Function } | null} [options.logger]
 * @param {(ms: number) => Promise<unknown>} [options.sleep] sleep strategy (tests inject an instant one)
 * @param {() => number} [options.now] clock for action timestamps only (never affects planning)
 * @param {{ x: number, y: number }} [options.start] initial pointer position (default 0,0)
 * @param {number} [options.historyLimit]
 * @param {boolean} [options.recordText=false] store typed text in `lastActions` (never for passwords)
 * @param {object} [options.typing] typing overrides
 * @param {object} [options.mouse] mouse overrides
 * @param {object} [options.scroll] scroll overrides
 * @param {object} [options.pause] pause overrides
 * @returns {object} engine API
 */
export function createHuman(options = {}) {
  const input = isPlainObjectValue(options) ? options : {};
  if (input.seed === undefined || input.seed === null) {
    throw new HumanError('createHuman requires a session seed', { code: 'HUMAN_SEED_REQUIRED', field: 'seed' });
  }
  let seed;
  try {
    seed = normalizeSeed(input.seed);
  } catch (err) {
    throw new HumanError(`invalid seed: ${err.message}`, { code: 'HUMAN_INVALID', field: 'seed', cause: err });
  }

  const streams = createPrngSet(seed);
  const logger = isPlainObjectValue(input.logger) ? input.logger : null;
  const now = typeof input.now === 'function' ? input.now : () => Date.now();
  const sleep = typeof input.sleep === 'function' ? input.sleep : defaultSleep;
  const historyLimit = requireIntegerValue(input.historyLimit ?? DEFAULT_HUMAN.historyLimit, 'historyLimit', {
    min: 1,
    max: 100000,
  });
  const recordText = input.recordText === true;

  // --- resolved limits (validated once, so no per-action branching later) ---------------------------
  const typingConfig = { ...DEFAULT_HUMAN.typing, ...(isPlainObjectValue(input.typing) ? input.typing : {}) };
  const charRange = requireRange(typingConfig.minCharDelayMs, typingConfig.maxCharDelayMs, 'typing.charDelayMs');
  if (charRange.lo < MIN_CHAR_DELAY_MS) {
    throw new HumanError(
      `typing.minCharDelayMs must be >= ${MIN_CHAR_DELAY_MS} (got ${charRange.lo}): faster typing is not human`,
      { code: 'HUMAN_INVALID', field: 'typing.minCharDelayMs' },
    );
  }
  if (charRange.hi > MAX_CHAR_DELAY_MS) {
    throw new HumanError(`typing.maxCharDelayMs must be <= ${MAX_CHAR_DELAY_MS} (got ${charRange.hi})`, {
      code: 'HUMAN_INVALID',
      field: 'typing.maxCharDelayMs',
    });
  }
  const wordRange = requireRange(typingConfig.wordPauseMinMs, typingConfig.wordPauseMaxMs, 'typing.wordPauseMs');
  const lineRange = requireRange(typingConfig.linePauseMinMs, typingConfig.linePauseMaxMs, 'typing.linePauseMs');

  const mouseConfig = { ...DEFAULT_HUMAN.mouse, ...(isPlainObjectValue(input.mouse) ? input.mouse : {}) };
  const speedRange = requireRange(mouseConfig.speedPxPerMsMin, mouseConfig.speedPxPerMsMax, 'mouse.speedPxPerMs');
  if (!(speedRange.lo > 0)) throw new HumanError('mouse.speedPxPerMsMin must be > 0', { code: 'HUMAN_INVALID', field: 'mouse.speedPxPerMsMin' });
  const maxStepDelay = requireIntegerValue(mouseConfig.maxStepDelayMs, 'mouse.maxStepDelayMs', { min: 1, max: 5000 });
  const minStepDelay = requireIntegerValue(mouseConfig.minStepDelayMs, 'mouse.minStepDelayMs', { min: 0, max: maxStepDelay });
  const bezierOptions = {
    minSteps: mouseConfig.minSteps,
    maxSteps: mouseConfig.maxSteps,
    stepPxMin: mouseConfig.stepPxMin,
    stepPxMax: mouseConfig.stepPxMax,
    curvatureMin: mouseConfig.curvatureMin,
    curvatureMax: mouseConfig.curvatureMax,
    jitterPx: mouseConfig.jitterPx,
  };

  const scrollConfig = { ...DEFAULT_HUMAN.scroll, ...(isPlainObjectValue(input.scroll) ? input.scroll : {}) };
  const scrollDistanceRange = requireRange(scrollConfig.distanceMin, scrollConfig.distanceMax, 'scroll.distance');
  if (!(scrollDistanceRange.lo >= 1)) throw new HumanError('scroll.distanceMin must be >= 1', { code: 'HUMAN_INVALID', field: 'scroll.distanceMin' });
  const inertiaRange = requireRange(scrollConfig.inertiaMin, scrollConfig.inertiaMax, 'scroll.inertia');
  if (!(inertiaRange.lo > 0) || !(inertiaRange.hi < 1)) {
    throw new HumanError('scroll.inertia must be inside (0, 1)', { code: 'HUMAN_INVALID', field: 'scroll.inertia' });
  }
  const wheelPauseRange = requireRange(scrollConfig.wheelPauseMinMs, scrollConfig.wheelPauseMaxMs, 'scroll.wheelPauseMs');
  const maxWheelSteps = requireIntegerValue(scrollConfig.maxWheelSteps, 'scroll.maxWheelSteps', { min: 1, max: 10000 });

  const pauseConfig = { ...DEFAULT_HUMAN.pause, ...(isPlainObjectValue(input.pause) ? input.pause : {}) };
  const readRange = requireRange(pauseConfig.readPauseMinMs, pauseConfig.readPauseMaxMs, 'pause.readPauseMs');
  const randomRange = requireRange(pauseConfig.randomDelayMinMs, pauseConfig.randomDelayMaxMs, 'pause.randomDelayMs');
  const clickPauseRange = requireRange(pauseConfig.clickPauseMinMs, pauseConfig.clickPauseMaxMs, 'pause.clickPauseMs');
  const holdRange = requireRange(pauseConfig.holdMinMs, pauseConfig.holdMaxMs, 'pause.holdMs');

  let page = input.page === undefined ? null : input.page;
  let cursor = input.start === undefined ? { ...DEFAULT_START } : requirePoint(input.start, 'start');
  /** @type {HumanAction[]} */
  const actions = [];

  // --- helpers --------------------------------------------------------------------------------------
  function record(kind, fields = {}) {
    let stamp;
    try {
      stamp = now();
      if (!Number.isFinite(stamp)) stamp = Date.now();
    } catch {
      stamp = Date.now();
    }
    actions.push({ kind, at: stamp, ...fields });
    if (actions.length > historyLimit) actions.splice(0, actions.length - historyLimit);
    return fields;
  }

  function debug(message, fields) {
    if (!logger || typeof logger.debug !== 'function') return;
    try {
      logger.debug(message, fields);
    } catch {
      /* logging must never break an action */
    }
  }

  function pageApi(kind) {
    if (page === null) return null;
    if (!isPlainObjectValue(page) && typeof page !== 'object') {
      throw new HumanError(`attached page is not an object (got ${typeof page})`, { code: 'HUMAN_PAGE_UNSUPPORTED', field: 'page' });
    }
    const api = page[kind];
    if (!api || typeof api !== 'object') {
      throw new HumanError(`attached page has no ${kind} API`, { code: 'HUMAN_PAGE_UNSUPPORTED', field: `page.${kind}` });
    }
    return api;
  }

  function mouseApi(requiredMethod) {
    const mouse = pageApi('mouse');
    if (mouse === null) return null;
    if (typeof mouse[requiredMethod] !== 'function') {
      throw new HumanError(`page.mouse.${requiredMethod} is not a function`, {
        code: 'HUMAN_PAGE_UNSUPPORTED',
        field: `page.mouse.${requiredMethod}`,
      });
    }
    return mouse;
  }

  function keyboardApi(requiredMethod) {
    const keyboard = pageApi('keyboard');
    if (keyboard === null) return null;
    if (requiredMethod && typeof keyboard[requiredMethod] !== 'function') {
      throw new HumanError(`page.keyboard.${requiredMethod} is not a function`, {
        code: 'HUMAN_PAGE_UNSUPPORTED',
        field: `page.keyboard.${requiredMethod}`,
      });
    }
    return keyboard;
  }

  function locatorFor(selector) {
    if (typeof selector !== 'string' || selector.trim() === '') {
      throw new HumanError('selector must be a non-empty string', { code: 'HUMAN_TARGET_INVALID', field: 'selector' });
    }
    if (page === null) {
      throw new HumanError('a selector target needs an attached page', { code: 'HUMAN_PAGE_UNSUPPORTED', field: 'page' });
    }
    if (typeof page.locator !== 'function') {
      throw new HumanError('page.locator is not a function', { code: 'HUMAN_PAGE_UNSUPPORTED', field: 'page.locator' });
    }
    let locator;
    try {
      locator = page.locator(selector);
    } catch (err) {
      throw new HumanError(`invalid selector "${selector}": ${err?.message ?? err}`, {
        code: 'HUMAN_TARGET_INVALID',
        field: 'selector',
        cause: err,
      });
    }
    if (locator && typeof locator.first === 'function') locator = locator.first();
    if (!locator || typeof locator !== 'object') {
      throw new HumanError(`selector "${selector}" did not resolve to a locator`, { code: 'HUMAN_TARGET_NOT_FOUND', field: 'selector' });
    }
    return locator;
  }

  async function boundingBoxFor(selector) {
    const locator = locatorFor(selector);
    if (typeof locator.boundingBox !== 'function') {
      throw new HumanError('locator has no boundingBox()', { code: 'HUMAN_PAGE_UNSUPPORTED', field: 'locator' });
    }
    const box = await locator.boundingBox();
    if (!box) {
      throw new HumanError(`target "${selector}" has no visible box`, { code: 'HUMAN_TARGET_NOT_VISIBLE', field: 'selector' });
    }
    return { box, locator };
  }

  /** Aim somewhere inside the element, never on the exact geometric centre. */
  function aimPoint(box, source) {
    const x = Number(box?.x);
    const y = Number(box?.y);
    const width = Number(box?.width);
    const height = Number(box?.height);
    if (![x, y, width, height].every((value) => Number.isFinite(value)) || width <= 0 || height <= 0) {
      throw new HumanError('target has no positive, finite box', { code: 'HUMAN_TARGET_NOT_VISIBLE', field: 'box' });
    }
    const marginX = Math.min(width / 2, Math.max(2, width * 0.22));
    const marginY = Math.min(height / 2, Math.max(2, height * 0.22));
    const rawX = x + width / 2 + streams.click.float(-marginX, marginX);
    const rawY = y + height / 2 + streams.click.float(-marginY, marginY);
    return {
      x: round2(Math.min(x + width - 0.5, Math.max(x + 0.5, rawX))),
      y: round2(Math.min(y + height - 0.5, Math.max(y + 0.5, rawY))),
      source,
    };
  }

  async function resolveTarget(target) {
    if (target === null || target === undefined) {
      throw new HumanError('a click target is required', { code: 'HUMAN_TARGET_INVALID', field: 'target' });
    }
    if (typeof target === 'string') {
      const { box } = await boundingBoxFor(target);
      return aimPoint(box, 'selector');
    }
    if (typeof target !== 'object') {
      throw new HumanError(`unsupported click target (${typeof target})`, { code: 'HUMAN_TARGET_INVALID', field: 'target' });
    }
    if (Number.isFinite(target.x) && Number.isFinite(target.y)) {
      return { x: Number(target.x), y: Number(target.y), source: 'point' };
    }
    if (typeof target.selector === 'string') {
      const { box } = await boundingBoxFor(target.selector);
      return aimPoint(box, 'selector');
    }
    if (typeof target.boundingBox === 'function') {
      const box = await target.boundingBox();
      if (!box) {
        throw new HumanError('target locator has no visible box', { code: 'HUMAN_TARGET_NOT_VISIBLE', field: 'target' });
      }
      return aimPoint(box, 'locator');
    }
    if (isPlainObjectValue(target.box)) return aimPoint(target.box, 'box');
    throw new HumanError('unsupported click target: expected {x,y}, a selector, a locator or {box}', {
      code: 'HUMAN_TARGET_INVALID',
      field: 'target',
    });
  }

  // --- planning -------------------------------------------------------------------------------------
  function planMove(target) {
    const to = requirePoint(target, 'target');
    const plan = planBezierPath({ from: cursor, to, prng: streams.mouse, ...bezierOptions });
    const speed = streams.mouse.float(speedRange.lo, speedRange.hi);
    /** @type {number[]} */
    const stepDelays = [];
    let spent = 0;
    let previous = cursor;
    for (const point of plan.points) {
      const segment = Math.hypot(point.x - previous.x, point.y - previous.y);
      const delay = Math.max(minStepDelay, Math.min(maxStepDelay, Math.round(segment / speed)));
      stepDelays.push(delay);
      spent += delay;
      previous = point;
    }
    return {
      from: { ...cursor },
      to: { ...to },
      points: plan.points,
      distance: plan.distance,
      steps: plan.steps,
      stepDelays,
      durationMs: spent,
      speedPxPerMs: speed,
    };
  }

  function planTyping(text, overrides = {}) {
    const value = typeof text === 'string' ? text : String(text ?? '');
    const minDelay = requireIntegerValue(
      overrides.minDelayMs ?? charRange.lo,
      'typing.minDelayMs',
      { min: MIN_CHAR_DELAY_MS, max: MAX_CHAR_DELAY_MS },
    );
    const maxDelay = requireIntegerValue(
      overrides.maxDelayMs ?? charRange.hi,
      'typing.maxDelayMs',
      { min: minDelay, max: MAX_CHAR_DELAY_MS },
    );
    const wordMin = requireIntegerValue(overrides.wordPauseMinMs ?? wordRange.lo, 'typing.wordPauseMinMs', {
      min: 0,
      max: 600000,
    });
    const wordMax = requireIntegerValue(overrides.wordPauseMaxMs ?? wordRange.hi, 'typing.wordPauseMaxMs', {
      min: wordMin,
      max: 600000,
    });

    /** @type {number[]} */
    const delays = [];
    /** @type {Array<{ index: number, ms: number }>} */
    const wordPauses = [];
    let totalMs = 0;

    for (let index = 0; index < value.length; index += 1) {
      const character = value[index];
      // One draw per character, always: the rhythm is a base interval skewed towards the fast end.
      const skew = streams.typing.float(0, 1);
      let delay = Math.round(minDelay + (maxDelay - minDelay) * skew ** 1.6);
      // Occasional hesitation inside the allowed window, never outside it.
      if (streams.typing.bool(0.08)) {
        delay = Math.min(maxDelay, delay + Math.round(streams.typing.float(4, 18)));
      }
      delay = Math.min(maxDelay, Math.max(minDelay, delay));
      delays.push(delay);
      totalMs += delay;

      if (WORD_BOUNDARY_CHARS.has(character)) {
        const pause =
          character === '\n'
            ? streams.typing.int(lineRange.lo, lineRange.hi)
            : streams.typing.int(wordMin, wordMax);
        wordPauses.push({ index, ms: pause });
        totalMs += pause;
      }
    }
    return { delays, wordPauses, totalMs };
  }

  // --- actions --------------------------------------------------------------------------------------
  async function moveMouse(target) {
    const plan = planMove(target);
    const mouse = mouseApi('move');
    if (mouse) {
      for (let index = 0; index < plan.points.length; index += 1) {
        const point = plan.points[index];
        await mouse.move(point.x, point.y);
        const delay = plan.stepDelays[index];
        if (index < plan.points.length - 1 && delay > 0) await sleep(delay);
      }
    }
    cursor = { ...plan.to };
    record('mouse', {
      from: plan.from,
      to: plan.to,
      distance: round2(plan.distance),
      steps: plan.steps,
      durationMs: plan.durationMs,
      // A copy, so a caller mutating the returned `path` cannot rewrite history.
      path: plan.points.map((point) => ({ ...point })),
    });
    debug('human: mouse move', { from: plan.from, to: plan.to, steps: plan.steps, durationMs: plan.durationMs });
    return {
      path: plan.points,
      from: plan.from,
      to: plan.to,
      distance: plan.distance,
      steps: plan.steps,
      durationMs: plan.durationMs,
    };
  }

  async function clickHuman(target, clickOptions = {}) {
    const settings = isPlainObjectValue(clickOptions) ? clickOptions : {};
    const button = settings.button === 'right' || settings.button === 'middle' ? settings.button : 'left';
    const clickCount = Number.isInteger(settings.clickCount) && settings.clickCount >= 1 && settings.clickCount <= 3
      ? settings.clickCount
      : 1;
    const pauseBeforeClick = settings.pauseBeforeClick !== false;

    const point = await resolveTarget(target);
    const move = await moveMouse({ x: point.x, y: point.y });

    if (pauseBeforeClick) {
      const pauseMs = streams.click.int(clickPauseRange.lo, clickPauseRange.hi);
      await sleep(pauseMs);
      record('pause', { ms: pauseMs, reason: 'pre-click' });
    }

    const mouse = mouseApi('down');
    const holdMs = streams.click.int(holdRange.lo, holdRange.hi);
    if (mouse) {
      for (let press = 0; press < clickCount; press += 1) {
        await mouse.down({ button });
        if (holdMs > 0) await sleep(holdMs);
        if (typeof mouse.up !== 'function') {
          throw new HumanError('page.mouse.up is not a function', { code: 'HUMAN_PAGE_UNSUPPORTED', field: 'page.mouse.up' });
        }
        await mouse.up({ button });
      }
    }
    record('click', {
      x: point.x,
      y: point.y,
      button,
      clickCount,
      holdMs,
      source: point.source,
      moved: move.steps,
    });
    debug('human: click', { x: point.x, y: point.y, button, clickCount, source: point.source });
    return { x: point.x, y: point.y, button, clickCount, holdMs };
  }

  async function type(text, typeOptions = {}) {
    const settings = isPlainObjectValue(typeOptions) ? typeOptions : {};
    const value = typeof text === 'string' ? text : text === null || text === undefined ? '' : String(text);
    if (value.length > MAX_TYPED_LENGTH) {
      throw new HumanError(`text is longer than ${MAX_TYPED_LENGTH} characters`, { code: 'HUMAN_TEXT_TOO_LONG', field: 'text' });
    }

    let selector = null;
    if (settings.selector !== undefined && settings.selector !== null) {
      if (typeof settings.selector !== 'string' || settings.selector.trim() === '') {
        throw new HumanError('selector must be a non-empty string', { code: 'HUMAN_TARGET_INVALID', field: 'selector' });
      }
      selector = settings.selector;
    }
    const focus = settings.focus === 'focus' || settings.focus === 'none' ? settings.focus : 'click';
    const clear = settings.clear === true;
    if (clear && selector === null) {
      throw new HumanError('clear requires a selector', { code: 'HUMAN_TARGET_INVALID', field: 'selector' });
    }
    if (selector !== null) {
      const locator = locatorFor(selector);
      if (focus === 'click') {
        await clickHuman(locator, { pauseBeforeClick: true });
      } else if (focus === 'focus') {
        if (typeof locator.focus !== 'function') {
          throw new HumanError('locator has no focus()', { code: 'HUMAN_PAGE_UNSUPPORTED', field: 'locator' });
        }
        await locator.focus();
        record('focus', { selector });
      }
      if (clear) {
        if (typeof locator.fill === 'function') {
          await locator.fill('');
        } else {
          throw new HumanError('locator has no fill() to clear the field', {
            code: 'HUMAN_PAGE_UNSUPPORTED',
            field: 'locator',
          });
        }
        record('focus', { selector, cleared: true });
      }
    }

    const plan = planTyping(value, settings);
    const keyboard = keyboardApi('type');
    const needsPress = value.includes('\n') || value.includes('\t');
    if (keyboard && needsPress && typeof keyboard.press !== 'function') {
      throw new HumanError('page.keyboard.press is required to type a newline or a tab', {
        code: 'HUMAN_PAGE_UNSUPPORTED',
        field: 'page.keyboard.press',
      });
    }
    if (keyboard) {
      const pauses = new Map(plan.wordPauses.map((entry) => [entry.index, entry.ms]));
      for (let index = 0; index < value.length; index += 1) {
        const character = value[index];
        if (character === '\n') await keyboard.press('Enter');
        else if (character === '\t') await keyboard.press('Tab');
        else await keyboard.type(character);
        const delay = plan.delays[index];
        if (delay > 0) await sleep(delay);
        const pause = pauses.get(index);
        if (pause && pause > 0) await sleep(pause);
      }
    }

    const summary = {
      selector,
      length: value.length,
      delays: plan.delays,
      wordPauses: plan.wordPauses,
      totalMs: plan.totalMs,
      ...(recordText && summaryAllowed(settings) ? { text: value } : {}),
    };
    // Record copies: the caller owns the returned arrays, the recorder keeps its own.
    record('type', {
      ...summary,
      delays: [...plan.delays],
      wordPauses: plan.wordPauses.map((entry) => ({ ...entry })),
    });
    debug('human: typed text', { selector, length: value.length, totalMs: plan.totalMs });
    return summary;
  }

  /** `recordText` is opt-in globally and opt-out per call, so a caller can force it off for secrets. */
  function summaryAllowed(settings) {
    return settings.recordText !== false;
  }

  async function scroll(scrollOptions = {}) {
    const settings = isPlainObjectValue(scrollOptions) ? scrollOptions : {};
    let requested = null;
    if (settings.distance !== undefined && settings.distance !== null) {
      requested = requireFiniteNumber(Number(settings.distance), 'distance', { min: -10000000, max: 10000000 });
      if (requested === 0) {
        throw new HumanError('scroll distance must not be 0', { code: 'HUMAN_INVALID', field: 'distance' });
      }
    }
    let direction = 1;
    let hasDirection = false;
    if (settings.direction !== undefined && settings.direction !== null) {
      if (settings.direction !== 'down' && settings.direction !== 'up') {
        throw new HumanError('direction must be "down" or "up"', { code: 'HUMAN_INVALID', field: 'direction' });
      }
      direction = settings.direction === 'up' ? -1 : 1;
      hasDirection = true;
    }

    const magnitude =
      requested === null
        ? streams.scroll.int(scrollDistanceRange.lo, scrollDistanceRange.hi)
        : Math.abs(Math.round(requested));
    // `direction` wins when given (`distance` is then a magnitude); otherwise the sign of `distance`
    // decides, and with neither the default random distance scrolls down.
    const sign = hasDirection ? direction : requested === null ? 1 : Math.sign(requested) || 1;
    const inertia =
      settings.inertia === undefined
        ? streams.scroll.float(inertiaRange.lo, inertiaRange.hi)
        : requireFiniteNumber(Number(settings.inertia), 'inertia', { min: 0.01, max: 0.99 });

    const deltas = planScroll(magnitude * sign, inertia, { maxSteps: maxWheelSteps });
    const mouse = mouseApi('wheel');
    let totalMs = 0;
    if (mouse) {
      for (const delta of deltas) {
        await mouse.wheel(0, delta);
        const pauseMs = streams.scroll.int(wheelPauseRange.lo, wheelPauseRange.hi);
        totalMs += pauseMs;
        await sleep(pauseMs);
      }
    } else {
      // Plan-only mode still consumes the same number of draws, so the sequence stays comparable.
      for (let index = 0; index < deltas.length; index += 1) totalMs += streams.scroll.int(wheelPauseRange.lo, wheelPauseRange.hi);
    }

    record('scroll', { distance: magnitude * sign, deltas, totalMs, inertia: round2(inertia * 100) / 100 });
    debug('human: scroll', { distance: magnitude * sign, events: deltas.length, totalMs });
    return { distance: magnitude * sign, deltas, totalMs, inertia };
  }

  async function readPause(range, maxArg) {
    const { min, max } = parseDelayRange(range, maxArg, readRange.lo, readRange.hi, 'readPause');
    const ms = streams.delay.int(min, max);
    await sleep(ms);
    record('read', { ms });
    debug('human: read pause', { ms });
    return ms;
  }

  async function randomDelay(minArg, maxArg) {
    const min = minArg === undefined || minArg === null
      ? randomRange.lo
      : requireIntegerValue(minArg, 'min', { min: 0, max: DEFAULT_HUMAN.maxPauseMs });
    const max = maxArg === undefined || maxArg === null
      ? Math.max(min, randomRange.hi)
      : requireIntegerValue(maxArg, 'max', { min: min, max: DEFAULT_HUMAN.maxPauseMs });
    if (max < min) {
      throw new HumanError(`max (${max}) must be >= min (${min})`, { code: 'HUMAN_INVALID', field: 'max' });
    }
    const ms = streams.delay.int(min, max);
    await sleep(ms);
    record('delay', { ms });
    return ms;
  }

  // --- public API -----------------------------------------------------------------------------------
  const api = {
    seed,
    planMove,
    planTyping: (text, overrides = {}) => planTyping(text, isPlainObjectValue(overrides) ? overrides : {}),
    moveMouse,
    clickHuman,
    type,
    scroll,
    readPause,
    randomDelay,

    /** The Playwright page (or null in plan-only mode). */
    get page() {
      return page;
    },

    attachPage(nextPage) {
      if (nextPage !== null && (typeof nextPage !== 'object' || nextPage === undefined)) {
        throw new HumanError(`page must be an object or null (got ${typeof nextPage})`, {
          code: 'HUMAN_INVALID',
          field: 'page',
        });
      }
      page = nextPage ?? null;
      return api;
    },

    position() {
      return { ...cursor };
    },

    reset({ position = null, clearActions = false } = {}) {
      cursor = position === null || position === undefined ? { ...DEFAULT_START } : requirePoint(position, 'position');
      if (clearActions) actions.length = 0;
      return api.position();
    },

    clearActions() {
      actions.length = 0;
      return actions.length;
    },

    /** Finished actions, oldest first. A shallow copy: callers cannot corrupt the recorder. */
    get lastActions() {
      return actions.slice();
    },

    /** Convenience filter used by tests and by diagnostics: `human.actionsOf('mouse')`. */
    actionsOf(kind) {
      return actions.filter((action) => action.kind === kind);
    },

    get state() {
      return {
        seed,
        attached: page !== null,
        position: { ...cursor },
        actions: actions.length,
        historyLimit,
        streams: streams.state,
        limits: {
          charDelayMs: [charRange.lo, charRange.hi],
          wordPauseMs: [wordRange.lo, wordRange.hi],
          readPauseMs: [readRange.lo, readRange.hi],
          randomDelayMs: [randomRange.lo, randomRange.hi],
          scrollDistance: [scrollDistanceRange.lo, scrollDistanceRange.hi],
          scrollInertia: [inertiaRange.lo, inertiaRange.hi],
          speedPxPerMs: [speedRange.lo, speedRange.hi],
        },
      };
    },
  };

  return api;
}

// Re-exported so a dependent module needs a single import for the whole behaviour layer.
export { createPrng, createPrngSet, mulberry32, PRNG_ALGORITHM } from './prng.js';
export { planBezierPath, bezierPoint, smoothstep, DEFAULT_BEZIER } from './bezier.js';

/**
 * Deterministic pseudo-random stream for the human-behaviour engine.
 *
 * Why not `Math.random`
 * ---------------------
 * Anti-detection is not only about what a page can *read*, it is also about what the traffic pattern
 * *looks like*. A click path drawn from the platform RNG cannot be reproduced after a crash, cannot be
 * asserted in a test, and silently changes the behavioural fingerprint of a session between runs. A
 * seeded stream gives us all three: the same session seed produces the same mouse curvature, the same
 * typing rhythm and the same scroll decay across restarts, and a test can assert it exactly.
 *
 * Algorithm
 * ---------
 * **mulberry32**: a 32-bit state, three integer multiplies per draw, uniform to within one part in
 * 2^32 and fast enough that planning a 120-point mouse path costs microseconds. It is *not*
 * cryptographic and does not need to be: the seed itself comes from `src/stealth/seed.js`, which
 * derives it with SHA-256 from the session seed, so two sessions cannot collide through a guessed
 * PRNG state.
 *
 * One stream per purpose
 * ----------------------
 * {@link createPrngSet} derives independent streams (mouse, typing, scroll, delay, click) from the same
 * session seed. This is what makes a pause or a read-delay irrelevant to the next mouse path: adding a
 * `readPause()` cannot shift the draws that shape the trajectory. With one shared stream it would.
 *
 * Nothing here reads the clock, `Math.random`, `process.pid` or the filesystem, so a stream is
 * byte-for-byte reproducible on any machine.
 */
import { deriveBytes, normalizeSeed } from '../stealth/seed.js';

/** Identifier of the stream scheme, for logs and persisted diagnostics. */
export const PRNG_ALGORITHM = 'mulberry32-v1';

/** Domain separation prefix, so a human stream can never collide with another seed derivation. */
const STREAM_DOMAIN = 'human';

/** Streams derived by {@link createPrngSet}. Kept in one place so adding one is a single edit. */
export const PRNG_STREAMS = Object.freeze(['mouse', 'click', 'typing', 'scroll', 'delay']);

/** A stream may never be asked for a wider integer span than its 32-bit resolution. */
const MAX_SPAN = 4294967296;

/**
 * The raw mulberry32 generator.
 *
 * Standard formulation: the state advances by the golden-ratio increment, the output word is mixed
 * with two multiplications and an xorshift, and the result is scaled into `[0, 1)`.
 *
 * @param {number} state 32-bit seed (any integer; truncated to unsigned)
 * @returns {() => number} generator returning a float in `[0, 1)`
 */
export function mulberry32(state) {
  let a = Number.isFinite(state) ? state >>> 0 : 0;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t = (t + Math.imul(t ^ (t >>> 7), t | 61)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Derive the 32-bit starting state of a labelled stream from the session seed.
 *
 * @param {unknown} seed
 * @param {string} label
 * @returns {number} unsigned 32-bit state word
 */
export function deriveStreamState(seed, label) {
  const normalized = normalizeSeed(seed);
  if (typeof label !== 'string' || label.trim() === '') {
    throw new TypeError('label must be a non-empty string');
  }
  const block = deriveBytes(normalized, `${STREAM_DOMAIN}/${label.trim()}`, 4);
  return block.readUInt32BE(0);
}

function requireFinite(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${field} must be a finite number (got ${typeof value === 'number' ? value : typeof value})`);
  }
  return value;
}

function requireInteger(value, field) {
  requireFinite(value, field);
  if (!Number.isInteger(value)) throw new TypeError(`${field} must be an integer (got ${value})`);
  return value;
}

/**
 * @typedef {object} Prng
 * @property {string} algorithm
 * @property {string} label
 * @property {number} draws number of values consumed so far
 * @property {() => number} next float in [0, 1)
 * @property {(min?: number, max?: number) => number} float float in [min, max)
 * @property {(min: number, max: number) => number} int integer in [min, max] inclusive
 * @property {(p?: number) => boolean} bool true with probability p
 * @property {<T>(list: readonly T[]) => T} pick one element
 * @property {(p?: number) => number} sign -1 or 1
 * @property {(mean?: number, sd?: number) => number} gauss bounded normal-ish sample in [-3sd, 3sd]
 * @property {{algorithm: string, label: string, draws: number, state: number}} state
 */

/**
 * Create one deterministic stream.
 *
 * @param {unknown} seed session seed (validated by `normalizeSeed`)
 * @param {string} [label='main'] stream name; also the derivation label
 * @returns {Prng}
 */
export function createPrng(seed, label = 'main') {
  const name = typeof label === 'string' && label.trim() !== '' ? label.trim() : 'main';
  const initialState = deriveStreamState(seed, name);
  const next = mulberry32(initialState);
  let draws = 0;

  const draw = () => {
    draws += 1;
    return next();
  };

  /** @type {Prng} */
  const api = {
    algorithm: PRNG_ALGORITHM,
    label: name,

    get draws() {
      return draws;
    },

    next() {
      return draw();
    },

    float(min = 0, max = 1) {
      const lo = requireFinite(min, 'min');
      const hi = requireFinite(max, 'max');
      if (hi < lo) throw new RangeError(`max (${hi}) must be >= min (${lo})`);
      if (hi === lo) return lo;
      return lo + draw() * (hi - lo);
    },

    int(min, max) {
      const lo = requireInteger(min, 'min');
      const hi = requireInteger(max, 'max');
      if (hi < lo) throw new RangeError(`max (${hi}) must be >= min (${lo})`);
      const span = hi - lo + 1;
      if (!Number.isSafeInteger(span)) throw new RangeError('min/max span must be a safe integer');
      if (span > MAX_SPAN) throw new RangeError(`min/max span must be <= ${MAX_SPAN}`);
      if (span === 1) return lo;
      // One draw is exact enough: the generator has 32 bits of resolution and the span is <= 2^32.
      const value = lo + Math.floor(draw() * span);
      // Guard against `draw() === 1` from a foreign generator reaching `hi + 1` on FP rounding.
      return value > hi ? hi : value;
    },

    bool(p = 0.5) {
      const probability = requireFinite(p, 'p');
      if (probability <= 0) return false;
      if (probability >= 1) return true;
      return draw() < probability;
    },

    pick(list) {
      if (!Array.isArray(list) || list.length === 0) {
        throw new TypeError('pick() requires a non-empty array');
      }
      return list[Math.min(list.length - 1, Math.floor(draw() * list.length))];
    },

    sign(p = 0.5) {
      return api.bool(p) ? 1 : -1;
    },

    /**
     * A bounded, normal-ish sample: the sum of three uniforms (Bates distribution), centred and
     * scaled so the support is exactly `[-3sd, +3sd]`. Bounded matters: a Gaussian tail must never
     * push a click outside an element or a delay below zero.
     */
    gauss(mean = 0, sd = 1) {
      const centre = requireFinite(mean, 'mean');
      const spread = requireFinite(sd, 'sd');
      if (spread < 0) throw new RangeError('sd must be >= 0');
      if (spread === 0) return centre;
      const sum = draw() + draw() + draw(); // mean 1.5, support [0, 3]
      return centre + (sum - 1.5) * 2 * spread;
    },

    get state() {
      return { algorithm: PRNG_ALGORITHM, label: name, draws, state: initialState };
    },
  };

  return api;
}

/**
 * @typedef {object} PrngSet
 * @property {Prng} mouse
 * @property {Prng} click
 * @property {Prng} typing
 * @property {Prng} scroll
 * @property {Prng} delay
 * @property {unknown} seed
 * @property {object} state per-stream diagnostics
 */

/**
 * Derive every stream the human engine uses from one session seed.
 *
 * @param {unknown} seed
 * @returns {PrngSet}
 */
export function createPrngSet(seed) {
  const normalized = normalizeSeed(seed);
  /** @type {Record<string, Prng>} */
  const streams = {};
  for (const name of PRNG_STREAMS) streams[name] = createPrng(normalized, name);
  return {
    ...streams,
    seed: normalized,
    get state() {
      return Object.fromEntries(PRNG_STREAMS.map((name) => [name, streams[name].state]));
    },
  };
}

/**
 * Cubic-Bezier mouse-trajectory planning.
 *
 * Real pointer movement is not a straight line: it leaves the previous position slowly, bows to one
 * side (the wrist arc), overshoots the chord near the middle and decelerates into the target. A
 * distance-proportional, randomised cubic Bezier reproduces that shape with three sampled parameters
 * (two control-point offsets and an acceleration profile) and is cheap enough to plan on every action.
 *
 * Determinism
 * -----------
 * Every random draw comes from the caller's {@link Prng} stream, and the output depends on nothing but
 * `(from, to, prng draws)`. The same seed and the same sequence of moves therefore produce byte-equal
 * point arrays, which is what `tests/unit/human.test.js` asserts.
 *
 * Guarantees
 * ----------
 * - The **last** point is exactly `to`, never a jittered approximation, so a click lands where the
 *   caller asked even though every intermediate point carries sub-pixel noise.
 * - The **first** point is offset from `from` along the curve, not at it, so a move never dispatches a
 *   zero-length hop at the starting position.
 * - The step count scales with distance (`distance / stepLength`, clamped): a 12 px move is 6 steps, a
 *   900 px move is ~90 steps, matching the sampling resolution of a real pointer.
 * - `points.length === steps`, at least 1, at most `maxSteps`.
 */

/** Defaults, exported so the engine and its tests agree on one set of numbers. */
export const DEFAULT_BEZIER = Object.freeze({
  /** Stop below this many steps: a very short move is still a small arc. */
  minSteps: 6,
  /** Cap: a full-screen move on a 4K display must not plan thousands of CDP events. */
  maxSteps: 160,
  /** Mean distance covered per sampled point, in CSS pixels (sampled per move). */
  stepPxMin: 7,
  stepPxMax: 16,
  /** Bow of the wrist arc as a fraction of the chord length (sampled per move, signed). */
  curvatureMin: 0.06,
  curvatureMax: 0.24,
  /** Sub-pixel noise amplitude in pixels plus a small constant for very short moves. */
  jitterPx: 0.55,
  /** Control points sit on this fraction of the chord. */
  controlMinT: 0.22,
  controlMaxT: 0.44,
  controlMinT2: 0.56,
  controlMaxT2: 0.84,
  /** Movement slower than this fraction of a pixel is treated as "no movement". */
  minDistancePx: 0.5,
});

function requirePoint(point, field) {
  if (!point || typeof point !== 'object') {
    throw new TypeError(`${field} must be an object with numeric x and y`);
  }
  const x = Number(point.x);
  const y = Number(point.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new TypeError(`${field} must have finite numeric x and y (got ${String(point.x)}, ${String(point.y)})`);
  }
  return { x, y };
}

function requirePrng(prng) {
  if (!prng || typeof prng.float !== 'function' || typeof prng.int !== 'function') {
    throw new TypeError('prng must provide float(min,max) and int(min,max)');
  }
  return prng;
}

/** Round to 2 decimals: sub-pixel precision without FP noise that would break exact comparisons. */
function round2(value) {
  return Math.round(value * 100) / 100;
}

/**
 * Point on a cubic Bezier at parameter `t` (0..1).
 * @param {{x:number,y:number}} p0
 * @param {{x:number,y:number}} p1
 * @param {{x:number,y:number}} p2
 * @param {{x:number,y:number}} p3
 * @param {number} t
 * @returns {{x:number,y:number}}
 */
export function bezierPoint(p0, p1, p2, p3, t) {
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const c = 3 * u * t * t;
  const d = t * t * t;
  return { x: a * p0.x + b * p1.x + c * p2.x + d * p3.x, y: a * p0.y + b * p1.y + c * p2.y + d * p3.y };
}

/**
 * Smoothstep: slow start, fast middle, slow finish. The acceleration profile of a hand moving toward a
 * target, and monotone over the unit interval so the path never doubles back on itself.
 * @param {number} u
 * @returns {number}
 */
export function smoothstep(u) {
  return u * u * (3 - 2 * u);
}

/**
 * Plan one pointer trajectory.
 *
 * @param {object} options
 * @param {{x:number,y:number}} options.from current pointer position
 * @param {{x:number,y:number}} options.to target position
 * @param {import('./prng.js').Prng} options.prng stream that shapes the move
 * @param {number} [options.minSteps]
 * @param {number} [options.maxSteps]
 * @param {number} [options.stepPxMin]
 * @param {number} [options.stepPxMax]
 * @param {number} [options.curvatureMin]
 * @param {number} [options.curvatureMax]
 * @param {number} [options.jitterPx]
 * @returns {{
 *   points: Array<{x:number,y:number}>,
 *   distance: number,
 *   steps: number,
 *   stepLength: number,
 *   controlPoints: null | { p0:{x:number,y:number}, p1:{x:number,y:number}, p2:{x:number,y:number}, p3:{x:number,y:number} },
 * }}
 */
export function planBezierPath(options = {}) {
  const from = requirePoint(options.from, 'from');
  const to = requirePoint(options.to, 'to');
  const prng = requirePrng(options.prng);

  const minSteps = Math.max(1, Math.floor(options.minSteps ?? DEFAULT_BEZIER.minSteps));
  const maxSteps = Math.max(minSteps, Math.floor(options.maxSteps ?? DEFAULT_BEZIER.maxSteps));
  const stepPxMin = Number.isFinite(options.stepPxMin) ? options.stepPxMin : DEFAULT_BEZIER.stepPxMin;
  const stepPxMax = Number.isFinite(options.stepPxMax) ? options.stepPxMax : DEFAULT_BEZIER.stepPxMax;
  const curvatureMin = Number.isFinite(options.curvatureMin) ? options.curvatureMin : DEFAULT_BEZIER.curvatureMin;
  const curvatureMax = Number.isFinite(options.curvatureMax) ? options.curvatureMax : DEFAULT_BEZIER.curvatureMax;
  const jitterPx = Number.isFinite(options.jitterPx) ? Math.max(0, options.jitterPx) : DEFAULT_BEZIER.jitterPx;
  const minDistancePx = Number.isFinite(options.minDistancePx) ? options.minDistancePx : DEFAULT_BEZIER.minDistancePx;

  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);

  // No meaningful movement: dispatch a single hop straight to the target so a click still lands.
  if (distance <= minDistancePx) {
    return {
      points: [{ x: round2(to.x), y: round2(to.y) }],
      distance,
      steps: 1,
      stepLength: distance,
      controlPoints: null,
    };
  }

  // --- shape ---------------------------------------------------------------------------------------
  const stepLength = prng.float(stepPxMin, Math.max(stepPxMin, stepPxMax));
  const steps = Math.max(minSteps, Math.min(maxSteps, Math.round(distance / stepLength)));

  const ux = dx / distance;
  const uy = dy / distance;
  // Unit normal: the direction the arc bows toward.
  const nx = -uy;
  const ny = ux;
  const bow = prng.float(curvatureMin, Math.max(curvatureMin, curvatureMax)) * distance;
  const bow1 = bow * prng.float(0.65, 1.25) * prng.sign();
  // The second control point usually bows the other way: the characteristic S of a wrist motion.
  const bow2 = -bow * prng.float(0.35, 0.9);
  const t1 = prng.float(
    Number.isFinite(options.controlMinT) ? options.controlMinT : DEFAULT_BEZIER.controlMinT,
    Number.isFinite(options.controlMaxT) ? options.controlMaxT : DEFAULT_BEZIER.controlMaxT,
  );
  const t2 = prng.float(
    Number.isFinite(options.controlMinT2) ? options.controlMinT2 : DEFAULT_BEZIER.controlMinT2,
    Number.isFinite(options.controlMaxT2) ? options.controlMaxT2 : DEFAULT_BEZIER.controlMaxT2,
  );

  const p0 = { x: from.x, y: from.y };
  const p1 = { x: from.x + dx * t1 + nx * bow1, y: from.y + dy * t1 + ny * bow1 };
  const p2 = { x: from.x + dx * t2 + nx * bow2, y: from.y + dy * t2 + ny * bow2 };
  const p3 = { x: to.x, y: to.y };

  // Sub-pixel noise: proportional to the arc so a 10 px move is not visibly wobbly, but always present.
  const jitter = Math.min(jitterPx, distance * 0.12);

  /** @type {Array<{x:number,y:number}>} */
  const points = [];
  for (let i = 1; i <= steps; i += 1) {
    const u = i / steps;
    const t = smoothstep(u);
    const raw = bezierPoint(p0, p1, p2, p3, t);
    const last = i === steps;
    if (last) {
      points.push({ x: round2(p3.x), y: round2(p3.y) });
      continue;
    }
    // Noise is drawn on every non-final point, including when the amplitude is zero, so shrinking the
    // jitter option never changes the draw count and therefore never re-shapes the stream.
    const lateral = prng.float(-jitter, jitter);
    const longitudinal = prng.float(-jitter * 0.35, jitter * 0.35);
    points.push({
      x: round2(raw.x + nx * lateral + ux * longitudinal),
      y: round2(raw.y + ny * lateral + uy * longitudinal),
    });
  }

  return { points, distance, steps, stepLength, controlPoints: { p0, p1, p2, p3 } };
}

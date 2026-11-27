/**
 * Audio fingerprint injection — "dynamic frequency dispersion randomization" (mission item E5d).
 *
 * What this module defeats
 * -----------------------
 * Web Audio is a high-entropy device fingerprint. A page renders a deterministic oscillator (or a
 * short silent buffer) and reads it back through one of five surfaces:
 *
 *   `AnalyserNode.prototype.getFloatFrequencyData` / `getByteFrequencyData` /
 *   `getFloatTimeDomainData` / `getByteTimeDomainData` and `AudioBuffer.prototype.getChannelData`
 *
 * The samples a browser produces there depend on the audio stack, the resampler, the FFT
 * implementation and the device's mixing pipeline, so the checksum of those arrays is stable per
 * machine and nearly unique. This module makes every read **per-session-unique** (keyed by the
 * session seed) while staying **byte-stable inside a session**, exactly like a real audio device:
 * the same device always produces the same samples, another device produces different ones.
 *
 * The noise model
 * ---------------
 * Float surfaces (a sample `v` at index `i`, method id `m`):
 *
 *     factor = signed(-1..1) derived from keyedHash(sessionSeed, [m, i])
 *     ideal  = factor * ( |v| * 1e-7  +  ulp32(|v|) )
 *     steps  = round(ideal / ulp32(v)), at least 1, at most floor(cap / ulp32(v))
 *     v'     = v + steps * ulp32(v)                       (cap: 1e-5, channel data 1e-6)
 *
 * - The **relative** term (`|v| * 1e-7`) keeps the perturbation proportional, so loud frames get a
 *   proportionally larger, still inaudible smear.
 * - The **absolute floor** of one float32 ulp at the sample magnitude is what makes the change
 *   survive the Float32Array store: a delta smaller than one ulp rounds away, and a read that
 *   rounds back to the plain value would be a perfect tell. Every change is therefore emitted as a
 *   whole number of ulps, which is exactly representable, so the stored value changes by exactly the
 *   computed amount.
 * - The cap keeps the change below any perceptual and algorithmic threshold: 1e-5 dB on a spectral
 *   bin and 1e-6 on a time-domain sample (about -140 dBFS). It is enforced on the **stored** change,
 *   which is why a sample whose own ulp already exceeds the cap (a very low dB bin, |dB| > 128) is
 *   left exactly native instead of being nudged outside the promised bound.
 * - `0` (silence), `-Infinity` (a silent bin, exactly what AnalyserNode reports for an empty band)
 *   and `NaN` (no data) are left untouched, so a page's own "is this band silent" logic keeps
 *   working.
 *
 * Byte surfaces get a deterministic integer jitter of -2..+2 clamped to 0..255, derived from the
 * same keyed hash with a distinct method id.
 *
 * From the logical derivation to the implementation
 * -------------------------------------------------
 * The literal rule needs one keyed SHA-256 per sample. The kernel (`src/stealth/native.js`) measured
 * that pattern at ~5.9 us per hash, so a 1024-bin spectrum would cost ~6 ms and a 1 M-sample buffer
 * would cost ~6 s **per read** — a stall no real page shows (itself a bot signal) and a trivial
 * denial of service. The kernel documents the production answer for exactly this case, and the
 * canvas module uses the same one: realise the keyed derivation as a **keyed block stream** —
 * one SHA-256 per {@link AUDIO_NOISE_BLOCK_SAMPLES} samples, then an xorshift128 stream seeded from
 * those four words supplies a distinct, deterministic value for every sample index. The observable
 * properties are identical (same seed -> same bytes, different seed -> unrelated bytes, every index
 * distinct), the cost is ~1 SHA-256 per 512 samples, and the result is computed **once per
 * (method, length)** and cached, so repeated reads are a memcpy.
 *
 * Stability rules that make the noise indistinguishable from real hardware
 * -----------------------------------------------------------------------
 * 1. Noise is keyed by `(seed, methodId, sampleIndex)` only — never by the *content* — so repeated
 *    reads of the same analyser/buffer are byte-identical (`AUDIO_FLOAT_MAX_DELTA` is the only
 *    content-dependent part, and it is pure).
 * 2. `getChannelData` returns a **copy**; the live `AudioBuffer` is never mutated, so playback, the
 *    page's own DSP and every later read see the real signal.
 * 3. The runtime validates nothing it does not control: the native method runs first and its errors
 *    (wrong argument type, out-of-range channel) propagate unchanged.
 * 4. Noise is never applied twice: the manager's `applied('audio')` guard, an `isPatched` check for
 *    direct re-execution, and the per-(method, length) plan cache.
 * 5. `fingerprint.audioNoise: false` installs nothing at all, so the fingerprint is vanilla.
 *
 * Known limitations (documented, not hidden)
 * ------------------------------------------
 * - `AudioBuffer.getChannelData` is the only accessor for buffer samples, so page code that **fills**
 *   a buffer through it (`buffer.getChannelData(0).set(...)`) writes into the returned copy and the
 *   live buffer stays silent. That is the price of "the live AudioBuffer is NOT mutated", which the
 *   mission requires for playback safety; audio editors that synthesize buffers offline are the one
 *   workload this module can break. Voice/WebRTC playback (MediaStream/`<audio>`) does not go through
 *   this method and is unaffected.
 * - Plans are not built above {@link AUDIO_NOISE_MAX_SAMPLES} float samples or
 *   {@link AUDIO_NOISE_BYTE_MAX_SAMPLES} byte samples; longer arrays are returned natively. Real
 *   fingerprint probes use `fftSize <= 32768` and short buffers, well inside the limit.
 * - A spectral bin whose magnitude is so large that one float32 ulp exceeds the 1e-5 cap (|dB| > 128,
 *   a deep null in a synthetic tone) cannot be moved without breaking the cap, so it is left
 *   exactly native. Real signals (voice, music, noise floors) sit well above that line, and even the
 *   worst case leaves hundreds of bins, every time-domain sample and every buffer sample perturbed.
 * - `AudioWorkletProcessor` internals run on the audio thread and are out of reach; a worklet that
 *   hashes its own input is out of scope for E5d.
 * - Only Chrome/Chromium is targeted (the delivery platform). The patches degrade to "no surface"
 *   on any engine without these classes.
 *
 * Contract: this file is a stealth module for `src/stealth/manager.js`. `buildSource(ctx)` returns
 * page-safe statements; every shared rule is exported for inspection and inlined into the page
 * through `Function.prototype.toString()`, so there is exactly one implementation of each rule.
 * Nothing here reaches the network and nothing runs outside the page.
 */

/** Module name in the stealth registry. */
export const AUDIO_MODULE_NAME = 'audio';

/** Execution order (contract C2: base 10, webgl 30, canvas 40, audio 50, webrtc 60). */
export const AUDIO_MODULE_ORDER = 50;

/** Relative noise coefficient: `|value| * 1e-7` (mission E5d: "relative component value*1e-7"). */
export const AUDIO_FLOAT_RELATIVE_NOISE = 1e-7;

/** Upper bound of a float perturbation, so an audio fingerprint can never drift audibly. */
export const AUDIO_FLOAT_MAX_DELTA = 1e-5;

/** Upper bound for `AudioBuffer.getChannelData`, where samples live in [-1, 1]. */
export const AUDIO_CHANNEL_MAX_DELTA = 1e-6;

/** Byte jitter alphabet size: `(word mod 5) - 2` yields -2..+2. */
export const AUDIO_NOISE_BYTE_MODULUS = 5;

/** Midpoint of the byte jitter alphabet, subtracted after the modulus. */
export const AUDIO_NOISE_BYTE_SPAN = 2;

/** Samples keyed by one SHA-256 (see the derivation note above). */
export const AUDIO_NOISE_BLOCK_SAMPLES = 512;

/** Upper bound on the plan cache (LRU), in bytes of plan arrays. */
export const AUDIO_NOISE_PLAN_LIMIT_BYTES = 8 * 1024 * 1024;

/** Arrays larger than this (1 M samples = one 4 MB plan) are returned natively. */
export const AUDIO_NOISE_MAX_SAMPLES = 1_048_576;

/**
 * Byte plans are bounded separately: an analyser byte surface is at most `fftSize` (32768) entries,
 * so anything larger is a caller-supplied oversized array and is not worth a plan.
 */
export const AUDIO_NOISE_BYTE_MAX_SAMPLES = 131_072;

/** How many byte plans stay cached (they are tiny, but a page may pass many distinct lengths). */
export const AUDIO_NOISE_BYTE_PLAN_CACHE = 16;

/** Method ids mixed into the keyed hash; never reused between surfaces. */
export const AUDIO_METHOD_IDS = Object.freeze({
  floatFrequency: 1,
  byteFrequency: 2,
  floatTimeDomain: 3,
  byteTimeDomain: 4,
  channelDataBase: 5,
});

/** Channel ids are folded onto this many method ids (`channel 0..31` -> `5..36`). */
export const AUDIO_CHANNEL_METHOD_SPAN = 32;

/** Smallest positive float32 (a denormal): the ulp at zero. */
const FLOAT32_MIN_VALUE = 1.401298464324817e-45;

/** 2^-23: the relative ulp of a normal float32. */
const FLOAT32_RELATIVE_ULP = 1.1920928955078125e-7;

/** Identifier of the deterministic probe scene, so reports from different sessions are comparable. */
export const AUDIO_PROBE_SCENE = 'fb-stealth/audio-probe/1';

// -------------------------------------------------------------------------------------------------
// pure helpers (exported for inspection, inlined into the page by buildSource)
// -------------------------------------------------------------------------------------------------

/**
 * One float32 ulp at `|value|` — the exact spacing of representable float32 samples at that
 * magnitude (`2^(exponent-23)`, and the smallest denormal at zero).
 *
 * The perturbation is emitted as an integer number of these steps, so `value + steps * ulp` is an
 * exactly representable float32 and the stored change is exactly `steps * ulp`. That is what makes
 * the noise survive the Float32Array store (a delta below one ulp rounds away and the read looks
 * native) and what lets {@link applyFloatNoise} honour a hard cap on the change a page can observe.
 *
 * @param {number} value sample magnitude (any real number)
 * @returns {number} a strictly positive ulp-sized step, or 0 for a non-finite input
 */
export function float32UlpAt(value) {
  const magnitude = Math.abs(Number(value));
  if (!isFinite(magnitude)) return 0;
  if (magnitude === 0) return FLOAT32_MIN_VALUE;
  const exponent = Math.floor(Math.log2(magnitude));
  const ulp = Math.pow(2, exponent - 23);
  return ulp < FLOAT32_MIN_VALUE ? FLOAT32_MIN_VALUE : ulp;
}

/**
 * Map one 32-bit word onto a signed noise factor in `[-1, 1]`.
 *
 * @param {number} word unsigned 32-bit value (extra bits are discarded)
 * @returns {number} factor in [-1, 1]
 */
export function audioFloatFactor(word) {
  const value = Number(word) >>> 0;
  return (value / 4294967295) * 2 - 1;
}

/**
 * Map one 32-bit word onto the byte jitter alphabet `-2..+2` (mission E5d).
 *
 * @param {number} word unsigned 32-bit value
 * @returns {number} integer in [-2, 2]
 */
export function audioByteOffset(word) {
  const value = Number(word) >>> 0;
  return (value % AUDIO_NOISE_BYTE_MODULUS) - AUDIO_NOISE_BYTE_SPAN;
}

/**
 * xorshift128 stream over four 32-bit words — the same generator as the in-page kernel's `stream()`,
 * reproduced here so a noise plan can be inspected outside a browser.
 *
 * @param {Uint32Array|number[]} words at least four 32-bit words
 * @returns {() => number} next unsigned 32-bit value
 */
export function createAudioNoiseStream(words) {
  if (!words || typeof words.length !== 'number' || words.length < 4) {
    throw new TypeError('createAudioNoiseStream(words): expected at least four 32-bit words');
  }
  let s0 = words[0] >>> 0;
  let s1 = words[1] >>> 0;
  let s2 = words[2] >>> 0;
  let s3 = words[3] >>> 0;
  if ((s0 | s1 | s2 | s3) === 0) s0 = 0x9e3779b9;
  return function next() {
    const shifted = (s1 << 9) >>> 0;
    s2 = (s2 ^ s0) >>> 0;
    s3 = (s3 ^ s1) >>> 0;
    s1 = (s1 ^ s2) >>> 0;
    s0 = (s0 ^ s3) >>> 0;
    s2 = (s2 ^ shifted) >>> 0;
    s3 = ((s3 << 11) | (s3 >>> 21)) >>> 0;
    return (s0 + s3) >>> 0;
  };
}

// -------------------------------------------------------------------------------------------------
// plan builders
// -------------------------------------------------------------------------------------------------

function validatePlanOptions(options, label) {
  const settings = options && typeof options === 'object' ? options : {};
  const seed = settings.seed;
  if (typeof seed !== 'string' || seed === '') {
    throw new TypeError(`${label}(options): seed must be a non-empty string`);
  }
  const keyedHash = settings.keyedHash;
  if (typeof keyedHash !== 'function') {
    throw new TypeError(`${label}(options): keyedHash(seed, intParts, wordCount) must be a function`);
  }
  const sampleCount = settings.sampleCount;
  if (!Number.isSafeInteger(sampleCount) || sampleCount < 0) {
    throw new TypeError(`${label}(options): sampleCount must be a non-negative safe integer`);
  }
  const methodId = settings.methodId;
  if (!Number.isSafeInteger(methodId) || methodId < 0) {
    throw new TypeError(`${label}(options): methodId must be a non-negative safe integer`);
  }
  const blockSize =
    Number.isSafeInteger(settings.blockSize) && settings.blockSize >= 1
      ? settings.blockSize
      : AUDIO_NOISE_BLOCK_SAMPLES;
  return { seed, keyedHash, sampleCount, methodId, blockSize };
}

/**
 * Build the per-sample noise factors for one float surface.
 *
 * A pure function of `(seed, methodId, sampleCount, blockSize)`: the same inputs always produce the
 * same bytes, and a longer plan shares its prefix with a shorter one (blocks are independent).
 *
 * @param {{ seed: string, methodId: number, sampleCount: number, keyedHash: Function,
 *   blockSize?: number }} options `keyedHash(seed, intParts, wordCount)` is the kernel's
 *   `__fbStealth.keyedHash`
 * @returns {Float32Array} signed factors in [-1, 1], one per sample
 */
export function buildFloatNoisePlan(options) {
  const { seed, keyedHash, sampleCount, methodId, blockSize } = validatePlanOptions(
    options,
    'buildFloatNoisePlan',
  );
  const plan = new Float32Array(sampleCount);
  let index = 0;
  let block = 0;
  while (index < sampleCount) {
    const end = Math.min(sampleCount, index + blockSize);
    const next = createAudioNoiseStream(keyedHash(seed, [methodId, block, blockSize], 4));
    for (; index < end; index += 1) plan[index] = audioFloatFactor(next());
    block += 1;
  }
  return plan;
}

/**
 * Build the per-sample byte jitter for one byte surface.
 *
 * @param {{ seed: string, methodId: number, sampleCount: number, keyedHash: Function,
 *   blockSize?: number }} options
 * @returns {Int8Array} jitter in [-2, 2], one per sample
 */
export function buildByteNoisePlan(options) {
  const { seed, keyedHash, sampleCount, methodId, blockSize } = validatePlanOptions(
    options,
    'buildByteNoisePlan',
  );
  const plan = new Int8Array(sampleCount);
  let index = 0;
  let block = 0;
  while (index < sampleCount) {
    const end = Math.min(sampleCount, index + blockSize);
    const next = createAudioNoiseStream(keyedHash(seed, [methodId, block, blockSize], 4));
    for (; index < end; index += 1) plan[index] = audioByteOffset(next());
    block += 1;
  }
  return plan;
}

/**
 * Add the deterministic micro-noise to a float array in place.
 *
 * The caller passes the array the native method just filled, so the browser's own values are the
 * baseline the perturbation is applied to (never our own previous output).
 *
 * The change is quantised to whole float32 ulps at the sample magnitude and clamped to `maxDelta`
 * (default {@link AUDIO_FLOAT_MAX_DELTA}): a value whose own ulp is already larger than the cap (a
 * very low dB bin) cannot be moved at all without exceeding the cap, so it is left exactly native.
 * Silence (`0`), a silent bin (`-Infinity`) and "no data" (`NaN`) are meaningful to the page and are
 * left untouched too.
 *
 * @param {Float32Array|number[]} data samples from the native method
 * @param {Float32Array|number[]} factors signed factors from {@link buildFloatNoisePlan}
 * @param {number} [maxDelta] cap on the observed |delta| (default {@link AUDIO_FLOAT_MAX_DELTA})
 * @returns {typeof data} the same array
 */
export function applyFloatNoise(data, factors, maxDelta) {
  if (!data || typeof data.length !== 'number') return data;
  if (!factors || typeof factors.length !== 'number') return data;
  const limit =
    typeof maxDelta === 'number' && isFinite(maxDelta) && maxDelta > 0 ? maxDelta : AUDIO_FLOAT_MAX_DELTA;
  const count = Math.min(data.length, factors.length);
  for (let index = 0; index < count; index += 1) {
    const value = data[index];
    // -Infinity is what AnalyserNode reports for an empty bin and NaN means "no data": both are
    // meaningful to the page and are left exactly as the browser produced them. An exact zero is
    // silence, and silence stays silent (a real capture is not perturbed where there is no signal).
    if (!isFinite(value) || value === 0) continue;
    const factor = factors[index];
    if (!isFinite(factor) || factor === 0) continue;
    const magnitude = value < 0 ? -value : value;
    const ulp = float32UlpAt(magnitude);
    // A sample whose own ulp already exceeds the cap cannot move while staying inside it.
    if (!(ulp > 0) || ulp > limit) continue;
    const maxSteps = Math.floor(limit / ulp);
    if (maxSteps < 1) continue;
    const signed = factor < 0 ? -factor : factor;
    const ideal = (magnitude * AUDIO_FLOAT_RELATIVE_NOISE + ulp) * signed;
    let steps = Math.round(ideal / ulp);
    if (!(steps >= 1)) steps = 1;
    if (steps > maxSteps) steps = maxSteps;
    data[index] = value + (factor < 0 ? -steps * ulp : steps * ulp);
    // Defensive: never let a binade crossing turn into a change the page could notice beyond the cap.
    const observed = data[index] - value;
    if (!(observed <= limit && observed >= -limit)) data[index] = value;
  }
  return data;
}

/**
 * Add the deterministic integer jitter to a byte array in place, clamping to 0..255.
 *
 * @param {Uint8Array|Uint8ClampedArray|number[]} data bytes from the native method
 * @param {Int8Array|number[]} offsets jitter from {@link buildByteNoisePlan}
 * @returns {typeof data} the same array
 */
export function applyByteJitter(data, offsets) {
  if (!data || typeof data.length !== 'number') return data;
  if (!offsets || typeof offsets.length !== 'number') return data;
  const count = Math.min(data.length, offsets.length);
  for (let index = 0; index < count; index += 1) {
    const delta = offsets[index];
    if (delta === 0) continue;
    const value = data[index] + delta;
    data[index] = value < 0 ? 0 : value > 255 ? 255 : value;
  }
  return data;
}

// -------------------------------------------------------------------------------------------------
// in-page installer (self-contained: only the kernel, Web APIs and the helpers above)
// -------------------------------------------------------------------------------------------------

/**
 * Install the audio patches into the page. Self-contained by contract: its source text is the only
 * thing that crosses into the browser, so it resolves the helpers and constants from the surrounding
 * script scope, which `buildSource` emits next to it.
 *
 * Returns the list of patched surfaces (useful when the source is executed by hand); the manager
 * ignores the value.
 */
function installAudioNoise() {
  'use strict';

  const root = typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : null;
  if (!root) return [];

  const S = root.__fbStealth;
  if (!S || typeof S.patchMethod !== 'function') return [];

  const stealthCtx = S.ctx && typeof S.ctx === 'object' ? S.ctx : {};
  const flags = stealthCtx.flags && typeof stealthCtx.flags === 'object' ? stealthCtx.flags : {};
  // `fingerprint.audioNoise: false` means "install nothing", so the fingerprint stays vanilla.
  if (flags.audioNoise === false) return [];

  const seed = typeof S.seed === 'string' && S.seed !== '' ? S.seed : typeof stealthCtx.seed === 'string' ? stealthCtx.seed : '';
  if (seed === '') return [];

  const AnalyserProto = typeof AnalyserNode !== 'undefined' && AnalyserNode ? AnalyserNode.prototype : null;
  const AudioBufferProto =
    typeof AudioBuffer !== 'undefined' && AudioBuffer ? AudioBuffer.prototype : null;

  // Capture every original *before* patching: internal work must never run through our own wrapper.
  const nativeGetFloatFrequencyData =
    AnalyserProto && typeof AnalyserProto.getFloatFrequencyData === 'function'
      ? AnalyserProto.getFloatFrequencyData
      : null;
  const nativeGetByteFrequencyData =
    AnalyserProto && typeof AnalyserProto.getByteFrequencyData === 'function'
      ? AnalyserProto.getByteFrequencyData
      : null;
  const nativeGetFloatTimeDomainData =
    AnalyserProto && typeof AnalyserProto.getFloatTimeDomainData === 'function'
      ? AnalyserProto.getFloatTimeDomainData
      : null;
  const nativeGetByteTimeDomainData =
    AnalyserProto && typeof AnalyserProto.getByteTimeDomainData === 'function'
      ? AnalyserProto.getByteTimeDomainData
      : null;
  const nativeGetChannelData =
    AudioBufferProto && typeof AudioBufferProto.getChannelData === 'function'
      ? AudioBufferProto.getChannelData
      : null;

  // Idempotency: a direct second execution (or an already-wrapped surface) must not stack patches.
  const firstSurface =
    nativeGetFloatFrequencyData || nativeGetByteFrequencyData || nativeGetFloatTimeDomainData ||
    nativeGetByteTimeDomainData || nativeGetChannelData;
  if (!firstSurface) return [];
  if (typeof S.isPatched === 'function' && S.isPatched(firstSurface)) return [];

  const reportedFailures = Object.create(null);

  function noteFailure(family, error) {
    if (reportedFailures[family]) return;
    reportedFailures[family] = true;
    try {
      S.error('audio:' + family, error);
    } catch (ignored) {
      /* the kernel is gone; nothing left to report to */
    }
  }

  // --- noise plans: (methodId, sampleCount) -> factors, bounded LRU ---------------------------------
  const planCache = typeof Map === 'function' ? new Map() : null;
  const bytePlanCache = typeof Map === 'function' ? new Map() : null;
  let planBytes = 0;

  function trimPlans() {
    if (!planCache) return;
    while (planBytes > AUDIO_NOISE_PLAN_LIMIT_BYTES && planCache.size > 0) {
      const oldest = planCache.keys().next();
      if (oldest.done) break;
      const key = oldest.value;
      const evicted = planCache.get(key);
      planCache.delete(key);
      if (evicted) planBytes -= evicted.byteLength;
    }
    if (planBytes < 0) planBytes = 0;
  }

  /** Noise factors for one float surface, or `null` when the array is too large to be worth it. */
  function planForFloat(methodId, sampleCount) {
    if (!(sampleCount > 0)) return null;
    if (sampleCount > AUDIO_NOISE_MAX_SAMPLES) return null;
    const key = methodId + ':' + sampleCount;
    if (planCache) {
      const cached = planCache.get(key);
      if (cached) {
        // LRU touch: re-insert so the most recently used plan is evicted last.
        planCache.delete(key);
        planCache.set(key, cached);
        return cached;
      }
    }
    const plan = buildFloatNoisePlan({
      seed: seed,
      methodId: methodId,
      sampleCount: sampleCount,
      keyedHash: S.keyedHash,
      blockSize: AUDIO_NOISE_BLOCK_SAMPLES,
    });
    if (planCache) {
      planCache.set(key, plan);
      planBytes += plan.byteLength;
      trimPlans();
    }
    return plan;
  }

  /** Jitter for one byte surface, or `null` for an oversized array. */
  function planForByte(methodId, sampleCount) {
    if (!(sampleCount > 0)) return null;
    if (sampleCount > AUDIO_NOISE_BYTE_MAX_SAMPLES) return null;
    const key = methodId + ':' + sampleCount;
    if (bytePlanCache) {
      const cached = bytePlanCache.get(key);
      if (cached) return cached;
    }
    const plan = buildByteNoisePlan({
      seed: seed,
      methodId: methodId,
      sampleCount: sampleCount,
      keyedHash: S.keyedHash,
      blockSize: AUDIO_NOISE_BLOCK_SAMPLES,
    });
    if (bytePlanCache) {
      bytePlanCache.set(key, plan);
      if (bytePlanCache.size > AUDIO_NOISE_BYTE_PLAN_CACHE) {
        const oldest = bytePlanCache.keys().next();
        if (!oldest.done) bytePlanCache.delete(oldest.value);
      }
    }
    return plan;
  }

  /** Perturb the array a native analyser method just filled, in place. */
  function noiseFloatArray(target, methodId, maxDelta) {
    if (!target || typeof target.length !== 'number') return;
    const plan = planForFloat(methodId, target.length);
    if (!plan) return;
    applyFloatNoise(target, plan, maxDelta);
  }

  /** Perturb the bytes a native analyser method just filled, in place. */
  function noiseByteArray(target, methodId) {
    if (!target || typeof target.length !== 'number') return;
    const plan = planForByte(methodId, target.length);
    if (!plan) return;
    applyByteJitter(target, plan);
  }

  // --- replacements -------------------------------------------------------------------------------
  // Method shorthand, like the kernel's own patches: non-constructible and without an own
  // `prototype`, which is what a detector sees on a real WebIDL method.
  const replacements = {
    getFloatFrequencyData(target) {
      if (!nativeGetFloatFrequencyData) return undefined;
      const result = nativeGetFloatFrequencyData.apply(this, arguments);
      try {
        noiseFloatArray(target, AUDIO_METHOD_IDS.floatFrequency, AUDIO_FLOAT_MAX_DELTA);
      } catch (err) {
        noteFailure('getFloatFrequencyData', err);
      }
      return result;
    },

    getByteFrequencyData(target) {
      if (!nativeGetByteFrequencyData) return undefined;
      const result = nativeGetByteFrequencyData.apply(this, arguments);
      try {
        noiseByteArray(target, AUDIO_METHOD_IDS.byteFrequency);
      } catch (err) {
        noteFailure('getByteFrequencyData', err);
      }
      return result;
    },

    getFloatTimeDomainData(target) {
      if (!nativeGetFloatTimeDomainData) return undefined;
      const result = nativeGetFloatTimeDomainData.apply(this, arguments);
      try {
        noiseFloatArray(target, AUDIO_METHOD_IDS.floatTimeDomain, AUDIO_FLOAT_MAX_DELTA);
      } catch (err) {
        noteFailure('getFloatTimeDomainData', err);
      }
      return result;
    },

    getByteTimeDomainData(target) {
      if (!nativeGetByteTimeDomainData) return undefined;
      const result = nativeGetByteTimeDomainData.apply(this, arguments);
      try {
        noiseByteArray(target, AUDIO_METHOD_IDS.byteTimeDomain);
      } catch (err) {
        noteFailure('getByteTimeDomainData', err);
      }
      return result;
    },

    getChannelData(channel) {
      if (!nativeGetChannelData) return undefined;
      // Native first: an out-of-range channel must keep raising the native IndexSizeError.
      const live = nativeGetChannelData.apply(this, arguments);
      if (!live || typeof live.length !== 'number') return live;
      try {
        let channelIndex = Number(channel);
        if (!isFinite(channelIndex) || channelIndex < 0) channelIndex = 0;
        channelIndex = Math.floor(channelIndex);
        const methodId =
          AUDIO_METHOD_IDS.channelDataBase + (channelIndex % AUDIO_CHANNEL_METHOD_SPAN);
        const plan = planForFloat(methodId, live.length);
        // Beyond the plan limit the live array is returned untouched: a buffer that large is a
        // playback buffer, not a fingerprint probe, and a silent copy would break real page code.
        if (!plan) return live;
        const copy = new Float32Array(live.length);
        copy.set(live);
        applyFloatNoise(copy, plan, AUDIO_CHANNEL_MAX_DELTA);
        return copy;
      } catch (err) {
        noteFailure('getChannelData', err);
        return live;
      }
    },
  };

  /** Match a builtin's `name` and `length`, which a shape probe compares against the real method. */
  function matchFunctionShape(replacement, original) {
    try {
      Object.defineProperty(replacement, 'length', {
        value: original.length,
        writable: false,
        enumerable: false,
        configurable: true,
      });
    } catch (err) {
      /* non-fatal: only a shape-probe signal */
    }
    try {
      Object.defineProperty(replacement, 'name', {
        value: typeof original.name === 'string' && original.name !== '' ? original.name : 'anonymous',
        writable: false,
        enumerable: false,
        configurable: true,
      });
    } catch (err) {
      /* non-fatal */
    }
  }

  const installed = [];

  /** Replace `target[name]` once, through the kernel so the source stays "[native code]". */
  function install(target, name, replacement) {
    if (!target || typeof replacement !== 'function') return false;
    let current = null;
    try {
      current = target[name];
    } catch (err) {
      return false;
    }
    if (typeof current !== 'function' || current === replacement) return false;
    if (typeof S.isPatched === 'function' && S.isPatched(current)) return false;
    let previous = null;
    try {
      previous = S.patchMethod(
        target,
        name,
        function () {
          return replacement;
        },
        { as: name },
      );
    } catch (err) {
      noteFailure('patch:' + name, err);
      return false;
    }
    if (!previous) return false;
    matchFunctionShape(replacement, current);
    installed.push(name);
    return true;
  }

  if (AnalyserProto) {
    if (nativeGetFloatFrequencyData) {
      install(AnalyserProto, 'getFloatFrequencyData', replacements.getFloatFrequencyData);
    }
    if (nativeGetByteFrequencyData) {
      install(AnalyserProto, 'getByteFrequencyData', replacements.getByteFrequencyData);
    }
    if (nativeGetFloatTimeDomainData) {
      install(AnalyserProto, 'getFloatTimeDomainData', replacements.getFloatTimeDomainData);
    }
    if (nativeGetByteTimeDomainData) {
      install(AnalyserProto, 'getByteTimeDomainData', replacements.getByteTimeDomainData);
    }
  }
  if (AudioBufferProto && nativeGetChannelData) {
    install(AudioBufferProto, 'getChannelData', replacements.getChannelData);
  }

  return installed;
}

// -------------------------------------------------------------------------------------------------
// probe scene (shared with stealth:check so two runs compare the same measurement)
// -------------------------------------------------------------------------------------------------

/**
 * Render the deterministic probe scene and read every audio surface.
 *
 * Self-contained so it can be handed straight to `page.evaluate()` (no module scope), and identical
 * for every profile so two fingerprints are comparable: a 10 kHz triangle through a 0.5 gain into a
 * 2048-point analyser inside an OfflineAudioContext. Offline rendering is bit-reproducible in
 * Chromium (verified across pages and restarts), so the only thing that can change the numbers is
 * the injection itself.
 *
 * The reported `frequencySignature` is the mean absolute dB value of `getFloatFrequencyData` — the
 * stable "audio hash" class a fingerprint compares (a vanilla Chromium 159 on this host reports
 * ~169-172 for this scene; a different device or browser lands in the same order of magnitude but
 * with different decimals, which is exactly what makes it identifying).
 *
 * @param {{ fftSize?: number, sampleRate?: number, seconds?: number, frequency?: number,
 *   gain?: number, type?: 'sine'|'square'|'triangle'|'sawtooth', includeRaw?: boolean }} [options]
 * @returns {Promise<object>} JSON report; `ok:false` with a `reason` when the platform lacks Web Audio
 */
export async function audioFingerprintProbe(options) {
  const settings = options && typeof options === 'object' ? options : {};
  const scene = 'fb-stealth/audio-probe/1';
  const report = { ok: false, scene: scene };

  function checksumBytesOf(bytes) {
    let hash = 0x811c9dc5;
    for (let index = 0; index < bytes.length; index += 1) {
      hash ^= bytes[index];
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  }

  function checksumFloat(values) {
    if (!values || typeof values.length !== 'number') return '00000000';
    const bytes = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
    return checksumBytesOf(bytes);
  }

  function base64Of(bytes) {
    let text = '';
    const step = 8192;
    for (let offset = 0; offset < bytes.length; offset += step) {
      text += String.fromCharCode.apply(null, bytes.subarray(offset, Math.min(bytes.length, offset + step)));
    }
    return btoa(text);
  }

  function meanAbs(values) {
    let total = 0;
    let count = 0;
    for (let index = 0; index < values.length; index += 1) {
      const value = values[index];
      if (!isFinite(value)) continue;
      total += value < 0 ? -value : value;
      count += 1;
    }
    return count === 0 ? 0 : total / count;
  }

  function sumOf(values) {
    let total = 0;
    for (let index = 0; index < values.length; index += 1) {
      const value = values[index];
      if (!isFinite(value)) continue;
      total += value;
    }
    return total;
  }

  function sameBytes(left, right) {
    if (!left || !right || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (left[index] !== right[index]) return false;
    }
    return true;
  }

  try {
    if (typeof OfflineAudioContext !== 'function') {
      report.reason = 'no-offline-audio-context';
      return report;
    }
    const requestedFft = Number(settings.fftSize);
    let fftSize = 2048;
    if (isFinite(requestedFft) && requestedFft >= 32 && requestedFft <= 32768) {
      fftSize = Math.pow(2, Math.round(Math.log2(requestedFft)));
    }
    const requestedRate = Number(settings.sampleRate);
    const sampleRate = isFinite(requestedRate) && requestedRate >= 8000 && requestedRate <= 192000
      ? Math.floor(requestedRate)
      : 44100;
    const requestedSeconds = Number(settings.seconds);
    const seconds = isFinite(requestedSeconds) && requestedSeconds > 0 && requestedSeconds <= 5
      ? requestedSeconds
      : 0.25;
    const requestedFrequency = Number(settings.frequency);
    const frequency = isFinite(requestedFrequency) && requestedFrequency > 0 && requestedFrequency < sampleRate / 2
      ? requestedFrequency
      : 10000;
    const requestedGain = Number(settings.gain);
    const gainValue = isFinite(requestedGain) && requestedGain >= 0 && requestedGain <= 1 ? requestedGain : 0.5;
    const waveTypes = ['sine', 'square', 'triangle', 'sawtooth'];
    const waveType = waveTypes.indexOf(settings.type) === -1 ? 'triangle' : settings.type;

    const audioContext = new OfflineAudioContext(1, Math.max(128, Math.floor(sampleRate * seconds)), sampleRate);
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = fftSize;
    analyser.smoothingTimeConstant = 0;
    const oscillator = audioContext.createOscillator();
    oscillator.type = waveType;
    oscillator.frequency.value = frequency;
    const gain = audioContext.createGain();
    gain.gain.value = gainValue;
    oscillator.connect(gain);
    gain.connect(analyser);
    analyser.connect(audioContext.destination);
    oscillator.start(0);
    const rendered = await audioContext.startRendering();

    const frequencyData = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(frequencyData);
    const frequencyAgain = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(frequencyAgain);
    const freqBytes = new Uint8Array(frequencyData.buffer, frequencyData.byteOffset, frequencyData.byteLength);
    const byteFrequency = new Uint8Array(analyser.frequencyBinCount);
    analyser.getByteFrequencyData(byteFrequency);
    const byteFrequencyAgain = new Uint8Array(analyser.frequencyBinCount);
    analyser.getByteFrequencyData(byteFrequencyAgain);
    const timeDomain = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(timeDomain);
    const timeDomainAgain = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(timeDomainAgain);
    const byteTimeDomain = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(byteTimeDomain);
    const byteTimeDomainAgain = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(byteTimeDomainAgain);

    const channelData = rendered.getChannelData(0);
    const channelAgain = rendered.getChannelData(0);

    const kernel = typeof window !== 'undefined' ? window.__fbStealth : null;
    const moduleApplied = !!(kernel && typeof kernel.applied === 'function' && kernel.applied('audio'));

    report.ok = true;
    report.sampleRate = sampleRate;
    report.fftSize = analyser.fftSize;
    report.frequencyBins = frequencyData.length;
    report.renderedSamples = rendered.length;
    report.waveType = waveType;
    report.frequencySum = sumOf(frequencyData);
    report.frequencySignature = Math.round(meanAbs(frequencyData) * 1e6) / 1e6;
    report.frequencyChecksum = checksumFloat(frequencyData);
    report.byteFrequencySum = (function () {
      let total = 0;
      for (let index = 0; index < byteFrequency.length; index += 1) total += byteFrequency[index];
      return total;
    })();
    report.byteFrequencyChecksum = checksumBytesOf(byteFrequency);
    report.timeDomainSum = sumOf(timeDomain);
    report.timeDomainSignature = Math.round(meanAbs(timeDomain) * 1e6) / 1e6;
    report.timeDomainChecksum = checksumFloat(timeDomain);
    report.byteTimeDomainChecksum = checksumBytesOf(byteTimeDomain);
    report.channelDataLength = channelData ? channelData.length : 0;
    report.channelDataChecksum = checksumFloat(channelData);
    report.channelDataMeanAbs = channelData ? Math.round(meanAbs(channelData) * 1e6) / 1e6 : 0;
    report.stability = {
      floatFrequency: sameBytes(new Uint8Array(frequencyData.buffer, frequencyData.byteOffset, frequencyData.byteLength), new Uint8Array(frequencyAgain.buffer, frequencyAgain.byteOffset, frequencyAgain.byteLength)),
      byteFrequency: sameBytes(byteFrequency, byteFrequencyAgain),
      floatTimeDomain: sameBytes(new Uint8Array(timeDomain.buffer, timeDomain.byteOffset, timeDomain.byteLength), new Uint8Array(timeDomainAgain.buffer, timeDomainAgain.byteOffset, timeDomainAgain.byteLength)),
      byteTimeDomain: sameBytes(byteTimeDomain, byteTimeDomainAgain),
      channelData: sameBytes(
        new Uint8Array(channelData.buffer, channelData.byteOffset, channelData.byteLength),
        new Uint8Array(channelAgain.buffer, channelAgain.byteOffset, channelAgain.byteLength),
      ),
    };
    report.moduleApplied = moduleApplied;
    report.moduleErrors =
      kernel && Array.isArray(kernel.errors) ? kernel.errors.slice(0, 5).map(function (entry) {
        return String(entry && entry.label) + ': ' + String(entry && entry.message);
      }) : [];

    if (settings.includeRaw === true) {
      report.raw = {
        frequency: base64Of(freqBytes),
        byteFrequency: base64Of(byteFrequency),
        timeDomain: base64Of(new Uint8Array(timeDomain.buffer, timeDomain.byteOffset, timeDomain.byteLength)),
        byteTimeDomain: base64Of(byteTimeDomain),
        channelData: channelData
          ? base64Of(new Uint8Array(channelData.buffer, channelData.byteOffset, channelData.byteLength))
          : '',
      };
    }
    return report;
  } catch (error) {
    report.ok = false;
    report.reason = 'probe-failed';
    try {
      report.error = error && error.message ? String(error.message) : String(error);
    } catch (ignored) {
      report.error = 'unstringifiable error';
    }
    return report;
  }
}

// -------------------------------------------------------------------------------------------------
// module contract
// -------------------------------------------------------------------------------------------------

/**
 * Build the page-safe source for the audio module.
 *
 * Every shared rule is inlined through `Function.prototype.toString()` so the page runs the exact
 * implementation the runner covers. The manager wraps this in `applied('audio')` /
 * `enabled('audio')` / `try-catch`, so a second injection is a no-op.
 *
 * @param {object} _ctx frozen stealth context (the module reads `S.ctx`, per the kernel contract)
 * @returns {string} JavaScript statements
 */
export function buildSource(_ctx) {
  return [
    '/* audio: dynamic frequency dispersion randomization (E5d) */',
    'var FLOAT32_MIN_VALUE = ' + FLOAT32_MIN_VALUE + ';',
    'var AUDIO_FLOAT_RELATIVE_NOISE = ' + AUDIO_FLOAT_RELATIVE_NOISE + ';',
    'var AUDIO_FLOAT_MAX_DELTA = ' + AUDIO_FLOAT_MAX_DELTA + ';',
    'var AUDIO_CHANNEL_MAX_DELTA = ' + AUDIO_CHANNEL_MAX_DELTA + ';',
    'var AUDIO_NOISE_BYTE_MODULUS = ' + AUDIO_NOISE_BYTE_MODULUS + ';',
    'var AUDIO_NOISE_BYTE_SPAN = ' + AUDIO_NOISE_BYTE_SPAN + ';',
    'var AUDIO_NOISE_BLOCK_SAMPLES = ' + AUDIO_NOISE_BLOCK_SAMPLES + ';',
    'var AUDIO_NOISE_PLAN_LIMIT_BYTES = ' + AUDIO_NOISE_PLAN_LIMIT_BYTES + ';',
    'var AUDIO_NOISE_MAX_SAMPLES = ' + AUDIO_NOISE_MAX_SAMPLES + ';',
    'var AUDIO_NOISE_BYTE_MAX_SAMPLES = ' + AUDIO_NOISE_BYTE_MAX_SAMPLES + ';',
    'var AUDIO_NOISE_BYTE_PLAN_CACHE = ' + AUDIO_NOISE_BYTE_PLAN_CACHE + ';',
    'var AUDIO_CHANNEL_METHOD_SPAN = ' + AUDIO_CHANNEL_METHOD_SPAN + ';',
    'var AUDIO_METHOD_IDS = ' + JSON.stringify(AUDIO_METHOD_IDS) + ';',
    'var validatePlanOptions = ' + validatePlanOptions.toString() + ';',
    'var float32UlpAt = ' + float32UlpAt.toString() + ';',
    'var audioFloatFactor = ' + audioFloatFactor.toString() + ';',
    'var audioByteOffset = ' + audioByteOffset.toString() + ';',
    'var createAudioNoiseStream = ' + createAudioNoiseStream.toString() + ';',
    'var buildFloatNoisePlan = ' + buildFloatNoisePlan.toString() + ';',
    'var buildByteNoisePlan = ' + buildByteNoisePlan.toString() + ';',
    'var applyFloatNoise = ' + applyFloatNoise.toString() + ';',
    'var applyByteJitter = ' + applyByteJitter.toString() + ';',
    'var installAudioNoise = ' + installAudioNoise.toString() + ';',
    'installAudioNoise();',
  ].join('\n');
}

/** Registry spec consumed by `src/stealth/manager.js` (`loadBuiltinModules`). */
export const audioModule = Object.freeze({
  name: AUDIO_MODULE_NAME,
  order: AUDIO_MODULE_ORDER,
  label: AUDIO_MODULE_NAME,
  requires: Object.freeze([]),
  description:
    'Audio fingerprint dispersion: keyed micro-noise (relative 1e-7 + one float32 ulp, capped at ' +
    '1e-5) on AnalyserNode float time/frequency data and a non-mutating AudioBuffer.getChannelData ' +
    'copy, deterministic -2..+2 jitter on the byte surfaces, stable per (seed, method, index).',
  buildSource,
});

export default audioModule;

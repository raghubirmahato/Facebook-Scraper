/**
 * Canvas fingerprint injection — "cryptographic dynamic noise injection" (mission item E5b).
 *
 * What this module defeats
 * -----------------------
 * Canvas fingerprinting renders a fixed scene (usually text + gradients + antialiased curves) and
 * hashes `HTMLCanvasElement.prototype.toDataURL()` or the raw `getImageData()` buffer. Font
 * rasterisation, GPU/software compositing and colour management make that hash a near-unique device
 * identifier, and it is stable across private-browsing sessions. This module makes the read
 * **per-device-unique** (keyed by the session seed) while staying **byte-stable inside a session**,
 * which is what a real device looks like: the same bitmap always hashes the same, a different
 * machine hashes differently.
 *
 * The noise model
 * ---------------
 * For every pixel and every RGB channel the module derives a keyed pseudo-random value from
 *
 *     SHA-256( sessionSeed || contentHash || pixelIndex || channel )
 *
 * and perturbs the channel by `(k mod 5) - 2`, i.e. one of `-2, -1, 0, +1, +2`. Alpha is never
 * touched, so the image cannot become transparent and layout/compositing is unaffected.
 *
 * From that logical derivation to the implementation
 * --------------------------------------------------
 * The logical rule needs a distinct SHA-256 per channel. Measured on this host inside Chromium
 * (`tests/browser/canvas.test.js` prints the numbers; the probe used the kernel's own `keyedHash`),
 * one keyed hash costs ~5.9 us, so the literal rule would spend ~0.8 s on a 300x150 fingerprint
 * canvas and ~18 s per megapixel — a stall no real page ever shows, which is itself a bot signal,
 * and a denial-of-service on any large canvas read.
 *
 * The kernel (`src/stealth/native.js`) already documents the production pattern for exactly this
 * case: "Canvas/audio noise needs a value per pixel or per sample, and one SHA-256 per value would
 * cost hundreds of milliseconds per canvas read ... a xorshift128 stream seeded from four keyed
 * words is equally deterministic". This module therefore realises the same derivation as a **keyed
 * block stream**:
 *
 *   - the pixel grid is split into blocks of {@link CANVAS_NOISE_BLOCK_PIXELS} pixels;
 *   - each block is keyed by `keyedHash(seed, [contentHashHi, contentHashLo, blockIndex, blockSize])`
 *     — one SHA-256 per block, carrying seed, content and position;
 *   - the per-pixel, per-channel offsets are drawn from that block's xorshift128 stream, so channel
 *     order and pixel position both select a distinct value.
 *
 * Observable properties are identical to the literal rule — deterministic per (seed, content),
 * position- and channel-dependent, bounded to +/-2, uniformly distributed over all five deltas — at
 * ~0.02 SHA-256 per pixel instead of 3. The measured cost for a 300x150 canvas drops from ~800 ms to
 * a few milliseconds.
 *
 * Measured end-to-end overhead on this host (headless Chromium 159, `toDataURL('image/png')`, page
 * warmed once; vanilla numbers from the same Chromium with no injection):
 * | canvas | first read (noise) | repeat read | vanilla first | vanilla repeat |
 * |---|---|---|---|---|
 * | 320x160 (fingerprint probe size) | +3.4 ms | +2.8 ms | 0.5 ms | 0.34 ms |
 * | 1200x800 (960k px) | +171 ms | +42 ms | 7.7 ms | 6.9 ms |
 *
 * The repeat cost is the content hash that keeps the noise stable (a cached plan cannot be reused
 * without proving the pixels are unchanged); for probe-sized canvases it is a few milliseconds, and
 * `getImageData` on a 320x160 buffer costs +0.7 ms. Large photo-sized canvases pay the pure-JS
 * SHA-256 once per read, which is the honest price of content-keyed noise.
 *
 * Stability rules that make the noise indistinguishable from a real GPU
 * ---------------------------------------------------------------------
 * 1. The content hash is computed from the **authoritative pixels**, never from a read that already
 *    carries noise: `toDataURL`/`toBlob` copy the canvas into a scratch bitmap and hash that;
 *    `getImageData` hashes the buffer the browser just returned.
 * 2. Offsets are cached per `(method family, contentHash, width, height)` in a bounded LRU, so
 *    repeated reads of the same content are byte-identical (a re-read that changed would be the
 *    single strongest bot signal a canvas probe can find).
 * 3. A canvas is never mutated: `getImageData` returns a perturbed **copy** (a real `ImageData`, so
 *    `instanceof ImageData` still holds), and the encode paths perturb a scratch copy.
 * 4. Noise is never applied twice: the module wrapper's `applied('canvas')` guard, an `isPatched`
 *    check for direct re-execution, and a `WeakSet` of `ImageData` objects.
 * 5. `fingerprint.canvasNoise: false` installs nothing at all, so the fingerprint is vanilla.
 *
 * Known limitations (documented, not hidden)
 * ------------------------------------------
 * - WebGL-backed **OffscreenCanvas** cannot be read without disturbing the page's GL state, so
 *   `convertToBlob` falls back to the native method for those (2D offscreen canvases are covered).
 *   `HTMLCanvasElement` covers WebGL canvases because `drawImage` snapshots the composited bitmap.
 * - Canvases above {@link CANVAS_NOISE_MAX_PIXELS} are left untouched: a plan for every pixel would
 *   be hundreds of megabytes, and real fingerprint probes are tiny.
 * - Semi-transparent pixels lose precision in the unavoidable
 *   `getImageData -> putImageData` round-trip (premultiplied alpha), exactly as any canvas copy
 *   does; the perturbation stays bounded and opaque pixels are exact.
 * - If the source canvas is tainted by cross-origin content, the native `SecurityError` is
 *   preserved (the module falls back to the native method, which throws the same error).
 * - `createImageBitmap` and MediaStream capture are out of scope (not part of E5b).
 *
 * Contract: this file is a stealth module for `src/stealth/manager.js`. `buildSource(ctx)` returns
 * page-safe statements; every shared helper is exported for unit testing and inlined into the page
 * through `Function.prototype.toString()`, so there is exactly one implementation of each rule.
 * Nothing here reaches the network and nothing runs outside the page.
 */

/** Module name in the stealth registry. */
export const CANVAS_MODULE_NAME = 'canvas';

/** Execution order (contract C2: base 10, webgl 30, canvas 40, audio 50, webrtc 60). */
export const CANVAS_MODULE_ORDER = 40;

/** Pixels keyed by one SHA-256 (see the derivation note above). */
export const CANVAS_NOISE_BLOCK_PIXELS = 128;

/** Delta alphabet size: `(k mod 5) - 2` yields -2..+2. */
export const CANVAS_NOISE_MODULUS = 5;

/** Midpoint of the delta alphabet, subtracted after the modulus. */
export const CANVAS_NOISE_SPAN = 2;

/**
 * Upper bound on the offset cache (LRU), in bytes of `Int8Array` plans. The plan currently in use is
 * never evicted, so peak memory is this budget plus at most one plan.
 */
export const CANVAS_NOISE_PLAN_LIMIT_BYTES = 8 * 1024 * 1024;

/** Canvases larger than this (8 MP, a 33 MB plan) are left unperturbed. */
export const CANVAS_NOISE_MAX_PIXELS = 8_388_608;

/** Identifier of the deterministic probe scene, so reports from different sessions are comparable. */
export const CANVAS_PROBE_SCENE = 'fb-stealth/canvas-probe/1';

/** Pixel budget for one hashed chunk (bounds the kernel's hash-cache entry size). */
const CANVAS_HASH_CHUNK_BYTES = 16384;

// -------------------------------------------------------------------------------------------------
// pure helpers (exported for unit tests, inlined into the page by buildSource)
// -------------------------------------------------------------------------------------------------

/**
 * Map a 32-bit word onto the delta alphabet: `(word mod 5) - 2` -> -2..+2.
 *
 * @param {number} word unsigned 32-bit value (extra bits are discarded)
 * @returns {number} integer in [-2, 2]
 */
export function noiseOffsetFromWord(word) {
  const value = Number(word) >>> 0;
  return (value % CANVAS_NOISE_MODULUS) - CANVAS_NOISE_SPAN;
}

/**
 * Split a hex content hash into two unsigned 32-bit words, which key the noise for that content.
 *
 * @param {string} contentHash at least 16 hex characters (the kernel's `sha256Hex` output is 64)
 * @returns {[number, number]} `[hi, lo]`
 */
export function splitContentHash(contentHash) {
  if (typeof contentHash !== 'string' || !/^[0-9a-fA-F]{16,}$/.test(contentHash)) {
    throw new TypeError('splitContentHash(contentHash): expected at least 16 hex characters');
  }
  const hi = Number.parseInt(contentHash.slice(0, 8), 16) >>> 0;
  const lo = Number.parseInt(contentHash.slice(8, 16), 16) >>> 0;
  return [hi, lo];
}

/**
 * xorshift128 stream over four 32-bit words — the same generator as the in-page kernel's `stream()`,
 * reproduced here so the noise plan can be computed (and unit-tested) outside a browser.
 *
 * @param {Uint32Array|number[]} words at least four 32-bit words
 * @returns {() => number} next unsigned 32-bit value
 */
export function createNoiseStream(words) {
  if (!words || typeof words.length !== 'number' || words.length < 4) {
    throw new TypeError('createNoiseStream(words): expected at least four 32-bit words');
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

/**
 * Build the per-pixel channel offsets for one bitmap.
 *
 * Layout: one `Int8Array` of `pixelCount * 4` bytes, RGBA order, alpha slots always `0`. The result
 * is a pure function of `(seed, contentHash, pixelCount, blockSize)`: the same inputs always produce
 * the same bytes, and a longer plan shares its prefix with a shorter one (blocks are independent).
 *
 * @param {{ seed: string, contentHash: string, pixelCount: number, keyedHash: Function,
 *   blockSize?: number }} options `keyedHash(seed, intParts, wordCount)` is the kernel's
 *   `__fbStealth.keyedHash` in the page, and a Node equivalent in unit tests.
 * @returns {Int8Array} offsets, one byte per channel in RGBA order
 */
export function buildNoiseOffsets(options) {
  const settings = options && typeof options === 'object' ? options : {};
  const seed = settings.seed;
  if (typeof seed !== 'string' || seed === '') {
    throw new TypeError('buildNoiseOffsets(options): seed must be a non-empty string');
  }
  const keyedHash = settings.keyedHash;
  if (typeof keyedHash !== 'function') {
    throw new TypeError('buildNoiseOffsets(options): keyedHash must be a function');
  }
  const pixelCount = settings.pixelCount;
  if (!Number.isSafeInteger(pixelCount) || pixelCount < 0) {
    throw new TypeError('buildNoiseOffsets(options): pixelCount must be a non-negative safe integer');
  }
  const blockSize =
    Number.isFinite(settings.blockSize) && settings.blockSize >= 1
      ? Math.floor(settings.blockSize)
      : CANVAS_NOISE_BLOCK_PIXELS;
  const hashWords = splitContentHash(settings.contentHash);
  const hi = hashWords[0];
  const lo = hashWords[1];

  const offsets = new Int8Array(pixelCount * 4);
  let pixel = 0;
  let block = 0;
  while (pixel < pixelCount) {
    const blockEnd = Math.min(pixelCount, pixel + blockSize);
    const next = createNoiseStream(keyedHash(seed, [hi, lo, block, blockSize], 4));
    for (; pixel < blockEnd; pixel += 1) {
      const base = pixel * 4;
      offsets[base] = noiseOffsetFromWord(next());
      offsets[base + 1] = noiseOffsetFromWord(next());
      offsets[base + 2] = noiseOffsetFromWord(next());
    }
    block += 1;
  }
  return offsets;
}

/**
 * Apply channel offsets to a pixel buffer in place, clamping to 0..255 and never touching alpha.
 *
 * Mutating a *copy* is the caller's responsibility; this helper is deliberately dumb so it can be
 * verified in isolation.
 *
 * @param {Uint8ClampedArray|Uint8Array|number[]} pixels RGBA bytes
 * @param {Int8Array|number[]} offsets RGBA offsets (same length as `pixels`)
 * @returns {typeof pixels} the same buffer
 */
export function applyNoiseOffsets(pixels, offsets) {
  if (!pixels || typeof pixels.length !== 'number') {
    throw new TypeError('applyNoiseOffsets(pixels, offsets): pixels must be a byte array');
  }
  if (!offsets || typeof offsets.length !== 'number') {
    throw new TypeError('applyNoiseOffsets(pixels, offsets): offsets must be a byte array');
  }
  if (pixels.length !== offsets.length) {
    throw new TypeError('applyNoiseOffsets(pixels, offsets): pixels and offsets must have the same length');
  }
  for (let index = 0; index < offsets.length; index += 1) {
    // index % 4 === 3 is the alpha channel: never perturbed (E5b).
    if ((index & 3) === 3) continue;
    const delta = offsets[index];
    if (delta === 0) continue;
    const value = pixels[index] + delta;
    pixels[index] = value < 0 ? 0 : value > 255 ? 255 : value;
  }
  return pixels;
}

// -------------------------------------------------------------------------------------------------
// in-page installer (self-contained: only the kernel, Web APIs and the helpers above)
// -------------------------------------------------------------------------------------------------

/**
 * Install the canvas patches into the page. Self-contained by contract: its source text is the only
 * thing that crosses into the browser, so it must not reference module scope. It resolves the
 * helpers (`buildNoiseOffsets`, `applyNoiseOffsets`, ...) and the constants from the surrounding
 * script scope, which `buildSource` emits next to it.
 *
 * Returns the list of patched surfaces (useful when the source is executed by hand); the manager
 * ignores the value.
 */
function installCanvasNoise() {
  'use strict';

  const root = typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : null;
  if (!root) return [];

  const S = root.__fbStealth;
  if (!S || typeof S.patchMethod !== 'function') return [];

  const stealthCtx = S.ctx && typeof S.ctx === 'object' ? S.ctx : {};
  const flags = stealthCtx.flags && typeof stealthCtx.flags === 'object' ? stealthCtx.flags : {};
  // `fingerprint.canvasNoise: false` means "install nothing", so the fingerprint stays vanilla.
  if (flags.canvasNoise === false) return [];

  const seed = typeof S.seed === 'string' && S.seed !== '' ? S.seed : typeof stealthCtx.seed === 'string' ? stealthCtx.seed : '';
  if (seed === '') return [];

  const HTMLProto =
    typeof HTMLCanvasElement !== 'undefined' && HTMLCanvasElement ? HTMLCanvasElement.prototype : null;
  const Context2DProto =
    typeof CanvasRenderingContext2D !== 'undefined' && CanvasRenderingContext2D
      ? CanvasRenderingContext2D.prototype
      : null;
  const OffscreenProto =
    typeof OffscreenCanvas !== 'undefined' && OffscreenCanvas ? OffscreenCanvas.prototype : null;
  const Offscreen2DProto =
    typeof OffscreenCanvasRenderingContext2D !== 'undefined' && OffscreenCanvasRenderingContext2D
      ? OffscreenCanvasRenderingContext2D.prototype
      : null;

  // Capture every original *before* patching: internal reads must never see our own noise.
  const nativeToDataURL = HTMLProto && typeof HTMLProto.toDataURL === 'function' ? HTMLProto.toDataURL : null;
  const nativeToBlob = HTMLProto && typeof HTMLProto.toBlob === 'function' ? HTMLProto.toBlob : null;
  const nativeGetImageData =
    Context2DProto && typeof Context2DProto.getImageData === 'function' ? Context2DProto.getImageData : null;
  const nativeConvertToBlob =
    OffscreenProto && typeof OffscreenProto.convertToBlob === 'function' ? OffscreenProto.convertToBlob : null;
  const nativeOffscreenGetImageData =
    Offscreen2DProto && typeof Offscreen2DProto.getImageData === 'function' ? Offscreen2DProto.getImageData : null;

  // Idempotency: a direct second execution (or an already-wrapped surface) must not stack patches.
  if (nativeToDataURL && S.isPatched(nativeToDataURL)) return [];
  if (nativeGetImageData && S.isPatched(nativeGetImageData)) return [];

  if (
    !nativeToDataURL &&
    !nativeToBlob &&
    !nativeGetImageData &&
    !nativeConvertToBlob &&
    !nativeOffscreenGetImageData
  ) {
    return [];
  }

  const reportedFailures = Object.create(null);

  function noteFailure(family, error) {
    // A tainted canvas (cross-origin content) is normal page behaviour, not a module failure.
    const name = error && typeof error.name === 'string' ? error.name : '';
    if (name === 'SecurityError' || name === 'InvalidStateError' || name === 'OperationError') return;
    if (reportedFailures[family]) return;
    reportedFailures[family] = true;
    try {
      S.error('canvas:' + family, error);
    } catch (ignored) {
      /* the kernel is gone; nothing left to report to */
    }
  }

  // --- content hashing: SHA-256 over the authoritative pixels ------------------------------------
  let latin1Decoder = null;
  try {
    if (typeof TextDecoder === 'function') latin1Decoder = new TextDecoder('latin1');
  } catch (err) {
    latin1Decoder = null;
  }

  /** Byte-preserving 0..255 -> one-char-per-byte string (windows-1252 is injective on bytes). */
  function latin1String(bytes) {
    if (latin1Decoder) return latin1Decoder.decode(bytes);
    let out = '';
    const step = 4096;
    for (let offset = 0; offset < bytes.length; offset += step) {
      out += String.fromCharCode.apply(null, bytes.subarray(offset, Math.min(bytes.length, offset + step)));
    }
    return out;
  }

  /**
   * Content hash of a pixel buffer. Large buffers are hashed chunk by chunk and the digests combined,
   * which keeps every string handed to the kernel small (its hash cache is capped, not unbounded).
   */
  function hashPixels(bytes) {
    if (!bytes || typeof bytes.length !== 'number') return S.sha256Hex('canvas:none');
    const length = bytes.length;
    if (length === 0) return S.sha256Hex('canvas:empty');
    if (length <= CANVAS_HASH_CHUNK_BYTES) return S.sha256Hex(latin1String(bytes));
    const digests = [];
    for (let offset = 0; offset < length; offset += CANVAS_HASH_CHUNK_BYTES) {
      const end = Math.min(length, offset + CANVAS_HASH_CHUNK_BYTES);
      digests.push(S.sha256Hex(latin1String(bytes.subarray(offset, end))));
    }
    return S.sha256Hex('canvas:multi:' + length + ':' + digests.join(':'));
  }

  // --- noise plan cache: (family, contentHash, w, h) -> offsets, bounded LRU ----------------------
  const planCache = typeof Map === 'function' ? new Map() : null;
  let planCacheBytes = 0;

  /**
   * Offsets for one bitmap. `family` is the method family ("encode" for toDataURL/toBlob/
   * convertToBlob, "read" for getImageData) so the same encoding surface always produces the same
   * perturbation while a raw read uses its own stream.
   */
  function planFor(family, contentHash, width, height) {
    const pixelCount = width * height;
    if (!(pixelCount > 0)) return null;
    if (pixelCount > CANVAS_NOISE_MAX_PIXELS) return null;
    const key = family + ':' + contentHash + ':' + width + 'x' + height;
    if (planCache) {
      const cached = planCache.get(key);
      if (cached) {
        // LRU touch: re-insert so the most recently used plan is evicted last.
        planCache.delete(key);
        planCache.set(key, cached);
        return cached;
      }
    }
    const offsets = buildNoiseOffsets({
      seed: seed,
      contentHash: contentHash,
      pixelCount: pixelCount,
      keyedHash: S.keyedHash,
      blockSize: CANVAS_NOISE_BLOCK_PIXELS,
    });
    if (planCache) {
      planCache.set(key, offsets);
      planCacheBytes += offsets.byteLength;
      // Evict least-recently-used plans, but never the one just built: a plan larger than the whole
      // budget (a multi-megapixel canvas) would otherwise be recomputed on every single read. Peak
      // memory is therefore the budget plus at most one plan.
      while (planCacheBytes > CANVAS_NOISE_PLAN_LIMIT_BYTES && planCache.size > 1) {
        const oldest = planCache.keys().next();
        if (oldest.done) break;
        if (oldest.value === key) break;
        const evicted = planCache.get(oldest.value);
        planCache.delete(oldest.value);
        if (evicted) planCacheBytes -= evicted.byteLength;
      }
      if (planCacheBytes < 0) planCacheBytes = 0;
    }
    return offsets;
  }

  /** Copy an ImageData into a fresh ImageData (the caller's object is never mutated). */
  function cloneImageData(source) {
    const bytes = new Uint8ClampedArray(source.data);
    const width = source.width | 0;
    const height = source.height | 0;
    if (typeof ImageData !== 'function') return null;
    if (source.colorSpace) {
      try {
        return new ImageData(bytes, width, height, { colorSpace: source.colorSpace });
      } catch (err) {
        /* fall through to the default colour space */
      }
    }
    try {
      return new ImageData(bytes, width, height);
    } catch (err) {
      return null;
    }
  }

  const noisedImageData = typeof WeakSet === 'function' ? new WeakSet() : null;

  /** getImageData: hash the authoritative buffer, perturb a copy, never mutate the canvas. */
  function noiseImageData(receiver, nativeFn, args) {
    const data = nativeFn.apply(receiver, args);
    if (!data || !data.data) return data;
    if (noisedImageData && noisedImageData.has(data)) return data;
    const width = data.width | 0;
    const height = data.height | 0;
    if (!(width > 0) || !(height > 0)) return data;
    try {
      const offsets = planFor('read', hashPixels(data.data), width, height);
      if (!offsets) return data;
      const copy = cloneImageData(data);
      if (!copy) return data;
      applyNoiseOffsets(copy.data, offsets);
      if (noisedImageData) {
        noisedImageData.add(data);
        noisedImageData.add(copy);
      }
      return copy;
    } catch (err) {
      noteFailure('getImageData', err);
      return data;
    }
  }

  // --- scratch bitmaps ---------------------------------------------------------------------------
  const scratchPool = Object.create(null);

  /** The source canvas's own context attributes, so the copy encodes with the same alpha/colour space. */
  function canvasContextAttributes(canvas) {
    try {
      if (canvas && typeof canvas.getContext === 'function') {
        const existing = canvas.getContext('2d');
        if (existing && typeof existing.getContextAttributes === 'function') {
          const attrs = existing.getContextAttributes();
          if (attrs) return attrs;
        }
      }
    } catch (err) {
      /* a webgl canvas returns null, a closed offscreen canvas throws: defaults are correct then */
    }
    return { alpha: true, colorSpace: 'srgb' };
  }

  function scratchKey(attributes, fresh) {
    const alpha = attributes && attributes.alpha === false ? 'opaque' : 'alpha';
    const colorSpace =
      attributes && typeof attributes.colorSpace === 'string' && attributes.colorSpace ? attributes.colorSpace : 'srgb';
    return (fresh ? 'fresh:' : 'pool:') + colorSpace + ':' + alpha;
  }

  /** A same-size scratch 2D bitmap (pooled, or fresh when an async callback will read it). */
  function createScratch(width, height, attributes, fresh) {
    const key = scratchKey(attributes, fresh);
    if (!fresh && scratchPool[key]) {
      const pooled = scratchPool[key];
      if (!pooled.tainted) {
        if (pooled.canvas.width !== width) pooled.canvas.width = width;
        if (pooled.canvas.height !== height) pooled.canvas.height = height;
        return pooled;
      }
      delete scratchPool[key];
    }
    if (typeof document === 'undefined' || !document.createElement) return null;
    let canvas = null;
    try {
      canvas = document.createElement('canvas');
    } catch (err) {
      return null;
    }
    if (!canvas) return null;
    canvas.width = width;
    canvas.height = height;
    const options = { willReadFrequently: true };
    if (attributes && attributes.alpha === false) options.alpha = false;
    if (attributes && typeof attributes.colorSpace === 'string' && attributes.colorSpace) {
      options.colorSpace = attributes.colorSpace;
    }
    let context = null;
    try {
      context = canvas.getContext('2d', options);
    } catch (err) {
      context = null;
    }
    if (!context) {
      // Some builds reject a colour-space/alpha combination; retry with the defaults once.
      try {
        context = canvas.getContext('2d');
      } catch (err) {
        context = null;
      }
    }
    if (!context) return null;
    const entry = { canvas: canvas, ctx: context, tainted: false };
    if (!fresh) scratchPool[key] = entry;
    return entry;
  }

  /** Copy `pixels` into `target`, perturbed by the plan for that content. */
  function writeNoisyPixels(target, pixels, family, width, height) {
    if (!pixels || !pixels.data) return false;
    const offsets = planFor(family, hashPixels(pixels.data), width, height);
    if (!offsets) return false;
    const noisy = cloneImageData(pixels);
    if (!noisy) return false;
    applyNoiseOffsets(noisy.data, offsets);
    try {
      target.ctx.putImageData(noisy, 0, 0);
    } catch (err) {
      noteFailure('putImageData', err);
      return false;
    }
    return true;
  }

  /**
   * Render the composited bitmap of `sourceCanvas` into a scratch copy with noise applied.
   * Returns `null` when the fast path is unavailable (tainted source, no DOM, size cap, no 2D
   * context) so the caller can hand the call to the native method and keep its exact semantics.
   */
  function noisyCanvasCopy(sourceCanvas, family, fresh) {
    if (!nativeGetImageData || !sourceCanvas) return null;
    const width = sourceCanvas.width | 0;
    const height = sourceCanvas.height | 0;
    if (!(width > 0) || !(height > 0)) return null;
    if (width * height > CANVAS_NOISE_MAX_PIXELS) return null;
    const target = createScratch(width, height, canvasContextAttributes(sourceCanvas), fresh);
    if (!target) return null;
    try {
      // clearRect first: drawImage blends, so a reused scratch would ghost the previous canvas.
      target.ctx.clearRect(0, 0, width, height);
      target.ctx.drawImage(sourceCanvas, 0, 0);
    } catch (err) {
      target.tainted = true;
      noteFailure('drawImage', err);
      return null;
    }
    let pixels = null;
    try {
      pixels = nativeGetImageData.call(target.ctx, 0, 0, width, height);
    } catch (err) {
      // A SecurityError here means cross-origin content tainted the scratch: drop it for good.
      target.tainted = true;
      noteFailure('read', err);
      return null;
    }
    if (!writeNoisyPixels(target, pixels, family, width, height)) {
      target.tainted = false;
      return null;
    }
    return target;
  }

  /** 2D OffscreenCanvas: read its own bitmap, perturb a fresh copy, hand that copy to the encoder. */
  function noisyOffscreenCopy(sourceCanvas) {
    if (!nativeOffscreenGetImageData || !sourceCanvas) return null;
    const width = sourceCanvas.width | 0;
    const height = sourceCanvas.height | 0;
    if (!(width > 0) || !(height > 0)) return null;
    if (width * height > CANVAS_NOISE_MAX_PIXELS) return null;
    let sourceContext = null;
    try {
      sourceContext = sourceCanvas.getContext('2d');
    } catch (err) {
      sourceContext = null;
    }
    // A webgl-backed OffscreenCanvas reports null here: reading it would destroy the page's GL state.
    if (!sourceContext) return null;
    let pixels = null;
    try {
      pixels = nativeOffscreenGetImageData.call(sourceContext, 0, 0, width, height);
    } catch (err) {
      noteFailure('offscreen-read', err);
      return null;
    }
    if (!pixels || !pixels.data) return null;
    const offsets = planFor('encode', hashPixels(pixels.data), width, height);
    if (!offsets) return null;
    const noisy = cloneImageData(pixels);
    if (!noisy) return null;
    applyNoiseOffsets(noisy.data, offsets);
    let attributes = null;
    try {
      attributes = sourceContext.getContextAttributes ? sourceContext.getContextAttributes() : null;
    } catch (err) {
      attributes = null;
    }
    let scratch = null;
    try {
      scratch = new OffscreenCanvas(width, height);
    } catch (err) {
      return null;
    }
    const options = { willReadFrequently: true };
    if (attributes && attributes.alpha === false) options.alpha = false;
    if (attributes && typeof attributes.colorSpace === 'string' && attributes.colorSpace) {
      options.colorSpace = attributes.colorSpace;
    }
    let scratchContext = null;
    try {
      scratchContext = scratch.getContext('2d', options);
    } catch (err) {
      scratchContext = null;
    }
    if (!scratchContext) {
      try {
        scratchContext = scratch.getContext('2d');
      } catch (err) {
        scratchContext = null;
      }
    }
    if (!scratchContext) return null;
    try {
      scratchContext.putImageData(noisy, 0, 0);
    } catch (err) {
      noteFailure('offscreen-write', err);
      return null;
    }
    return scratch;
  }

  // --- replacements ------------------------------------------------------------------------------
  // Method shorthand, like the kernel's own patches: non-constructible and without an own
  // `prototype`, which is what a detector sees on a real WebIDL method.
  const replacements = {
    toDataURL(type, quality) {
      if (!nativeToDataURL) return undefined;
      const canvas = this;
      let prepared = null;
      try {
        prepared = noisyCanvasCopy(canvas, 'encode', false);
      } catch (err) {
        noteFailure('toDataURL', err);
        prepared = null;
      }
      if (!prepared) return nativeToDataURL.call(canvas, type, quality);
      return nativeToDataURL.call(prepared.canvas, type, quality);
    },

    toBlob(callback, type, quality) {
      if (!nativeToBlob) return undefined;
      // Let the native method raise its own TypeError for a non-function callback.
      if (typeof callback !== 'function') return nativeToBlob.call(this, callback, type, quality);
      const canvas = this;
      let prepared = null;
      try {
        prepared = noisyCanvasCopy(canvas, 'encode', true);
      } catch (err) {
        noteFailure('toBlob', err);
        prepared = null;
      }
      if (!prepared) return nativeToBlob.call(canvas, callback, type, quality);
      return nativeToBlob.call(prepared.canvas, callback, type, quality);
    },

    getImageData(sx, sy, sw, sh, settings) {
      if (!nativeGetImageData) return undefined;
      return noiseImageData(this, nativeGetImageData, arguments);
    },

    offscreenGetImageData(sx, sy, sw, sh, settings) {
      if (!nativeOffscreenGetImageData) return undefined;
      return noiseImageData(this, nativeOffscreenGetImageData, arguments);
    },

    convertToBlob(options) {
      if (!nativeConvertToBlob) return Promise.reject(new TypeError('convertToBlob is not available'));
      const canvas = this;
      let prepared = null;
      try {
        prepared = noisyOffscreenCopy(canvas);
      } catch (err) {
        noteFailure('convertToBlob', err);
        prepared = null;
      }
      if (!prepared) return nativeConvertToBlob.call(canvas, options);
      return nativeConvertToBlob.call(prepared, options);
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

  if (HTMLProto && nativeToDataURL) install(HTMLProto, 'toDataURL', replacements.toDataURL);
  if (HTMLProto && nativeToBlob) install(HTMLProto, 'toBlob', replacements.toBlob);
  if (Context2DProto && nativeGetImageData) install(Context2DProto, 'getImageData', replacements.getImageData);
  if (OffscreenProto && nativeConvertToBlob) install(OffscreenProto, 'convertToBlob', replacements.convertToBlob);
  if (Offscreen2DProto && nativeOffscreenGetImageData) {
    install(Offscreen2DProto, 'getImageData', replacements.offscreenGetImageData);
  }

  return installed;
}

// -------------------------------------------------------------------------------------------------
// probe scene (shared with stealth:check so two runs compare the same drawing)
// -------------------------------------------------------------------------------------------------

/**
 * Draw the deterministic probe scene and return its encoded bitmap.
 *
 * Self-contained so it can be handed straight to `page.evaluate()` (no module scope), and identical
 * for every profile so two fingerprints are comparable. The scene mixes the features that make
 * canvas hashes device-specific: text rasterisation, antialiased curves, gradients and alpha
 * blending.
 *
 * @param {{ width?: number, height?: number }} [options]
 * @returns {{ ok: boolean, scene: string, width: number, height: number, dataUrl?: string, reason?: string }}
 */
export function canvasFingerprintProbe(options) {
  const settings = options && typeof options === 'object' ? options : {};
  const width = Number.isFinite(settings.width) ? Math.floor(settings.width) : 320;
  const height = Number.isFinite(settings.height) ? Math.floor(settings.height) : 160;
  const scene = 'fb-stealth/canvas-probe/1';
  if (typeof document === 'undefined' || !document.createElement) {
    return { ok: false, scene: scene, width: width, height: height, reason: 'no-document' };
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return { ok: false, scene: scene, width: width, height: height, reason: 'no-2d-context' };

  ctx.fillStyle = '#0b1220';
  ctx.fillRect(0, 0, width, height);
  const gradient = ctx.createLinearGradient(0, 0, width, height);
  gradient.addColorStop(0, '#e11d48');
  gradient.addColorStop(0.5, '#22d3ee');
  gradient.addColorStop(1, '#a3e635');
  ctx.fillStyle = gradient;
  ctx.fillRect(12, 12, Math.round(width * 0.44), Math.round(height * 0.38));
  ctx.globalAlpha = 0.7;
  ctx.fillStyle = '#f59e0b';
  ctx.beginPath();
  ctx.arc(Math.round(width * 0.47), Math.round(height * 0.63), Math.round(height * 0.26), 0, Math.PI * 1.6);
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.strokeStyle = '#f8fafc';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(10, height - 20);
  ctx.bezierCurveTo(width * 0.28, height * 0.25, width * 0.75, height * 0.94, width - 10, height * 0.19);
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 17px sans-serif';
  ctx.fillText('Cwm fjordbank 0123', 16, height - 46);
  ctx.fillStyle = '#111827';
  ctx.fillRect(Math.round(width * 0.62), Math.round(height * 0.44), Math.round(width * 0.19), Math.round(height * 0.21));

  let dataUrl = '';
  try {
    dataUrl = canvas.toDataURL('image/png');
  } catch (err) {
    return { ok: false, scene: scene, width: width, height: height, reason: 'encode-failed' };
  }
  return { ok: true, scene: scene, width: width, height: height, dataUrl: dataUrl };
}

// -------------------------------------------------------------------------------------------------
// module contract
// -------------------------------------------------------------------------------------------------

/**
 * Build the page-safe source for the canvas module.
 *
 * Every shared rule is inlined through `Function.prototype.toString()` so the page runs the exact
 * implementation the unit tests cover. The manager wraps this in `applied('canvas')` /
 * `enabled('canvas')` / `try-catch`, so a second injection is a no-op.
 *
 * @param {object} _ctx frozen stealth context (the module reads `S.ctx`, per the kernel contract)
 * @returns {string} JavaScript statements
 */
export function buildSource(_ctx) {
  return [
    '/* canvas: cryptographic dynamic noise injection (E5b) */',
    'var CANVAS_NOISE_BLOCK_PIXELS = ' + CANVAS_NOISE_BLOCK_PIXELS + ';',
    'var CANVAS_NOISE_MODULUS = ' + CANVAS_NOISE_MODULUS + ';',
    'var CANVAS_NOISE_SPAN = ' + CANVAS_NOISE_SPAN + ';',
    'var CANVAS_NOISE_PLAN_LIMIT_BYTES = ' + CANVAS_NOISE_PLAN_LIMIT_BYTES + ';',
    'var CANVAS_NOISE_MAX_PIXELS = ' + CANVAS_NOISE_MAX_PIXELS + ';',
    'var CANVAS_HASH_CHUNK_BYTES = ' + CANVAS_HASH_CHUNK_BYTES + ';',
    'var noiseOffsetFromWord = ' + noiseOffsetFromWord.toString() + ';',
    'var splitContentHash = ' + splitContentHash.toString() + ';',
    'var createNoiseStream = ' + createNoiseStream.toString() + ';',
    'var buildNoiseOffsets = ' + buildNoiseOffsets.toString() + ';',
    'var applyNoiseOffsets = ' + applyNoiseOffsets.toString() + ';',
    'var installCanvasNoise = ' + installCanvasNoise.toString() + ';',
    'installCanvasNoise();',
  ].join('\n');
}

/** Registry spec consumed by `src/stealth/manager.js` (`loadBuiltinModules`). */
export const canvasModule = Object.freeze({
  name: CANVAS_MODULE_NAME,
  order: CANVAS_MODULE_ORDER,
  label: CANVAS_MODULE_NAME,
  requires: Object.freeze([]),
  description:
    'Canvas fingerprint noise: SHA-256-keyed +/-2 RGB perturbation, stable per (seed, content) and ' +
    'cached per method family; patches toDataURL, toBlob, getImageData and the OffscreenCanvas pair.',
  buildSource,
});

export default canvasModule;

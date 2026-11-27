/**
 * Unit tests for the canvas noise rules (`src/stealth/canvas.js`).
 *
 * These cover the pure helpers that the page runs verbatim (they are inlined through
 * `Function.prototype.toString()`), so a green run here means the *same* implementation the browser
 * executes is deterministic, bounded and seed/content dependent.
 *
 * `kernelKeyedHash` below reproduces `__fbStealth.keyedHash` from `src/stealth/native.js` with
 * node:crypto (same preimage layout, same word order), which lets the plan be computed and asserted
 * outside a browser without a second, drifting implementation of the derivation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  CANVAS_MODULE_NAME,
  CANVAS_MODULE_ORDER,
  CANVAS_NOISE_BLOCK_PIXELS,
  CANVAS_NOISE_MAX_PIXELS,
  CANVAS_NOISE_MODULUS,
  CANVAS_NOISE_PLAN_LIMIT_BYTES,
  CANVAS_NOISE_SPAN,
  CANVAS_PROBE_SCENE,
  applyNoiseOffsets,
  buildNoiseOffsets,
  buildSource,
  canvasFingerprintProbe,
  canvasModule,
  createNoiseStream,
  noiseOffsetFromWord,
  splitContentHash,
} from '../../src/stealth/canvas.js';

/**
 * Node mirror of the in-page `keyedHash(seedString, intParts, wordCount)`:
 * `SHA-256(JSON.stringify(['fb-stealth/inpage/v1','keyed',seed,parts,block]))`, 8 big-endian words
 * per block.
 */
function kernelKeyedHash(seedString, intParts, wordCount = 8) {
  const parts = (Array.isArray(intParts) ? intParts : [intParts]).map((value) => Number(value) >>> 0);
  const out = new Uint32Array(wordCount);
  let produced = 0;
  let block = 0;
  while (produced < wordCount) {
    const preimage = JSON.stringify(['fb-stealth/inpage/v1', 'keyed', seedString, parts, block]);
    const digest = crypto.createHash('sha256').update(preimage, 'utf8').digest();
    for (let word = 0; word < 8 && produced < wordCount; word += 1, produced += 1) {
      out[produced] = digest.readUInt32BE(word * 4);
    }
    block += 1;
  }
  return out;
}

const CONTENT_HASH = crypto.createHash('sha256').update('canvas-scene-a').digest('hex');
const OTHER_CONTENT_HASH = crypto.createHash('sha256').update('canvas-scene-b').digest('hex');

function plan(options = {}) {
  return buildNoiseOffsets({
    seed: 'unit-seed-a',
    contentHash: CONTENT_HASH,
    pixelCount: 200,
    keyedHash: kernelKeyedHash,
    ...options,
  });
}

function bytesOf(array) {
  return Buffer.from(array.buffer, array.byteOffset, array.byteLength);
}

test('noiseOffsetFromWord maps 32-bit words onto the -2..+2 alphabet', () => {
  assert.equal(CANVAS_NOISE_MODULUS, 5);
  assert.equal(CANVAS_NOISE_SPAN, 2);
  assert.equal(noiseOffsetFromWord(0), -2);
  assert.equal(noiseOffsetFromWord(1), -1);
  assert.equal(noiseOffsetFromWord(2), 0);
  assert.equal(noiseOffsetFromWord(3), 1);
  assert.equal(noiseOffsetFromWord(4), 2);
  assert.equal(noiseOffsetFromWord(5), -2);
  assert.equal(noiseOffsetFromWord(0xffffffff), -2); // 4294967295 % 5 === 0

  const seen = new Set();
  for (let word = 0; word < 5000; word += 1) {
    const value = noiseOffsetFromWord(word * 2654435761);
    assert.ok(Number.isInteger(value), 'delta must be an integer');
    assert.ok(value >= -2 && value <= 2, `delta ${value} out of range`);
    seen.add(value);
  }
  assert.deepEqual([...seen].sort((a, b) => a - b), [-2, -1, 0, 1, 2]);
  // Extra bits above 32 are discarded, exactly like the u32 conversion in the page.
  assert.equal(noiseOffsetFromWord(0x1_0000_0003), noiseOffsetFromWord(3));
});

test('splitContentHash yields the two key words and rejects malformed hashes', () => {
  const [hi, lo] = splitContentHash('0123456789abcdef'.repeat(4));
  assert.equal(hi, 0x01234567);
  assert.equal(lo, 0x89abcdef);
  assert.deepEqual(splitContentHash('ABCDEF0123456789'), [0xabcdef01, 0x23456789]);
  assert.throws(() => splitContentHash('abc'), TypeError);
  assert.throws(() => splitContentHash('0123456789abcde'), TypeError); // 15 hex characters
  assert.throws(() => splitContentHash('zzzzzzzzzzzzzzzz'), TypeError);
  assert.throws(() => splitContentHash(null), TypeError);
  assert.throws(() => splitContentHash(42), TypeError);
});

test('createNoiseStream is deterministic, seed-ordered and safe for an all-zero state', () => {
  const first = createNoiseStream(kernelKeyedHash('stream-seed', [1, 2, 3, 4], 4));
  const again = createNoiseStream(kernelKeyedHash('stream-seed', [1, 2, 3, 4], 4));
  const other = createNoiseStream(kernelKeyedHash('stream-seed', [1, 2, 3, 5], 4));

  const firstRun = Array.from({ length: 12 }, () => first());
  const secondRun = Array.from({ length: 12 }, () => again());
  const otherRun = Array.from({ length: 12 }, () => other());
  assert.deepEqual(firstRun, secondRun);
  assert.notDeepEqual(firstRun, otherRun);
  for (const value of firstRun) {
    assert.ok(Number.isInteger(value) && value >= 0 && value <= 0xffffffff, `not a u32: ${value}`);
  }
  // Different draws are not constant.
  assert.ok(new Set(firstRun).size > 1);

  const zero = createNoiseStream([0, 0, 0, 0]);
  const zeroRun = Array.from({ length: 6 }, () => zero());
  assert.ok(new Set(zeroRun).size > 1, 'the all-zero state must be replaced by the golden seed');

  assert.throws(() => createNoiseStream([1, 2, 3]), TypeError);
  assert.throws(() => createNoiseStream(null), TypeError);
});

test('buildNoiseOffsets is deterministic per (seed, content) and bounded', () => {
  const a = plan();
  const b = plan();

  assert.equal(a.length, 200 * 4);
  assert.ok(a instanceof Int8Array);
  assert.equal(bytesOf(a).compare(bytesOf(b)), 0, 'same seed + content must be byte-identical');
  assert.deepEqual(Array.from(a), Array.from(b));

  // Bounds and alpha.
  for (let index = 0; index < a.length; index += 1) {
    const value = a[index];
    assert.ok(value >= -2 && value <= 2, `offset ${value} out of range at ${index}`);
    if ((index & 3) === 3) assert.equal(value, 0, 'alpha slots must stay zero');
  }
  const alphabet = new Set(Array.from(a).filter((value, index) => (index & 3) !== 3));
  assert.deepEqual([...alphabet].sort((x, y) => x - y), [-2, -1, 0, 1, 2]);

  // Channel dependence: some pixel has three different channel offsets.
  let channelsDiffer = false;
  for (let index = 0; index < a.length; index += 4) {
    if (a[index] !== a[index + 1] || a[index + 1] !== a[index + 2]) {
      channelsDiffer = true;
      break;
    }
  }
  assert.ok(channelsDiffer, 'channels must not share one offset');
});

test('buildNoiseOffsets changes with the seed and with the content hash', () => {
  const base = plan();
  const otherSeed = plan({ seed: 'unit-seed-b' });
  const otherContent = plan({ contentHash: OTHER_CONTENT_HASH });
  const otherLength = plan({ pixelCount: 200, contentHash: OTHER_CONTENT_HASH });

  assert.notEqual(bytesOf(base).compare(bytesOf(otherSeed)), 0, 'a different seed must differ');
  assert.notEqual(bytesOf(base).compare(bytesOf(otherContent)), 0, 'different content must differ');
  assert.equal(bytesOf(otherContent).compare(bytesOf(otherLength)), 0, 'same content must be stable');

  // Not a one-byte difference: the whole plan differs.
  let differing = 0;
  for (let index = 0; index < base.length; index += 1) {
    if (base[index] !== otherSeed[index]) differing += 1;
  }
  assert.ok(differing > base.length * 0.5, `only ${differing}/${base.length} offsets differ`);
});

test('buildNoiseOffsets keys whole blocks, so the plan prefix is stable and cheap', () => {
  const small = plan({ pixelCount: 100 });
  const large = plan({ pixelCount: 1000 });
  assert.equal(bytesOf(large).subarray(0, small.length).compare(bytesOf(small)), 0, 'prefix must be stable');

  let calls = 0;
  const counting = (seed, parts, count) => {
    calls += 1;
    return kernelKeyedHash(seed, parts, count);
  };
  buildNoiseOffsets({ seed: 's', contentHash: CONTENT_HASH, pixelCount: 1000, keyedHash: counting });
  assert.equal(calls, Math.ceil(1000 / CANVAS_NOISE_BLOCK_PIXELS), 'one keyed hash per block');
  assert.equal(CANVAS_NOISE_BLOCK_PIXELS, 128);

  calls = 0;
  buildNoiseOffsets({ seed: 's', contentHash: CONTENT_HASH, pixelCount: 100, keyedHash: counting, blockSize: 64 });
  assert.equal(calls, 2, 'an explicit blockSize must be honoured');

  const empty = plan({ pixelCount: 0 });
  assert.equal(empty.length, 0);
});

test('buildNoiseOffsets validates its inputs', () => {
  assert.throws(() => buildNoiseOffsets(), TypeError);
  assert.throws(() => plan({ seed: '' }), TypeError);
  assert.throws(() => plan({ seed: 42 }), TypeError);
  assert.throws(() => plan({ keyedHash: null }), TypeError);
  assert.throws(() => plan({ pixelCount: -1 }), TypeError);
  assert.throws(() => plan({ pixelCount: 1.5 }), TypeError);
  assert.throws(() => plan({ pixelCount: '200' }), TypeError);
  assert.throws(() => plan({ contentHash: 'nothex' }), TypeError);
});

test('applyNoiseOffsets clamps channels, leaves alpha alone and never touches the offsets', () => {
  const pixels = new Uint8ClampedArray([
    0, 128, 255, 40, // pixel 0
    5, 5, 5, 5, // pixel 1
    254, 1, 128, 0, // pixel 2
  ]);
  const offsets = new Int8Array([
    -2, 2, 2, 9, // alpha offset is deliberately non-zero
    -2, 0, 0, -2,
    2, -2, -1, 3,
  ]);
  const offsetsBefore = Array.from(offsets);

  const returned = applyNoiseOffsets(pixels, offsets);
  assert.equal(returned, pixels, 'the same buffer is returned');
  assert.deepEqual(Array.from(pixels), [
    0, 130, 255, 40, // clamped low, +2, clamped high, alpha untouched
    3, 5, 5, 5, // -2 applied, zeros skipped, alpha untouched
    255, 0, 127, 0, // clamped high, clamped low, -1, alpha untouched
  ]);
  assert.deepEqual(Array.from(offsets), offsetsBefore, 'offsets must not be modified');

  assert.throws(() => applyNoiseOffsets(null, offsets), TypeError);
  assert.throws(() => applyNoiseOffsets(pixels, null), TypeError);
  assert.throws(() => applyNoiseOffsets(new Uint8ClampedArray(4), new Int8Array(8)), TypeError);
});

test('the module spec and buildSource follow the stealth module contract', () => {
  assert.equal(canvasModule.name, CANVAS_MODULE_NAME);
  assert.equal(canvasModule.label, CANVAS_MODULE_NAME);
  assert.equal(canvasModule.order, CANVAS_MODULE_ORDER);
  assert.equal(canvasModule.order, 40);
  assert.deepEqual(canvasModule.requires, []);
  assert.equal(typeof canvasModule.buildSource, 'function');
  assert.equal(typeof canvasModule.description, 'string');
  assert.ok(canvasModule.description.length > 20);

  const source = buildSource({ seed: 'unit-seed-a' });
  assert.equal(typeof source, 'string');
  assert.equal(source, buildSource({ seed: 'unit-seed-a' }), 'buildSource must be deterministic');
  assert.match(source, /installCanvasNoise\(\);/);
  for (const name of [
    'noiseOffsetFromWord',
    'splitContentHash',
    'createNoiseStream',
    'buildNoiseOffsets',
    'applyNoiseOffsets',
  ]) {
    assert.match(source, new RegExp(`var ${name} = function ${name}\\(`), `${name} must be inlined`);
  }
  assert.match(source, new RegExp(`var CANVAS_NOISE_BLOCK_PIXELS = ${CANVAS_NOISE_BLOCK_PIXELS};`));
  assert.match(source, new RegExp(`var CANVAS_NOISE_MAX_PIXELS = ${CANVAS_NOISE_MAX_PIXELS};`));
  assert.match(source, new RegExp(`var CANVAS_NOISE_PLAN_LIMIT_BYTES = ${CANVAS_NOISE_PLAN_LIMIT_BYTES};`));
  // No module syntax may leak into the page.
  assert.doesNotMatch(source, /^\s*(import|export)\s/m);
  assert.doesNotMatch(source, /\brequire\(/);

  // The emitted statements must parse and run with a stub window, even without the kernel.
  const run = new Function('window', source);
  assert.doesNotThrow(() => run({}));
  assert.doesNotThrow(() => run(undefined));
});

test('canvasFingerprintProbe degrades gracefully outside a browser', () => {
  assert.equal(CANVAS_PROBE_SCENE, 'fb-stealth/canvas-probe/1');
  const result = canvasFingerprintProbe();
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no-document');
  assert.equal(result.scene, CANVAS_PROBE_SCENE);
  assert.equal(result.width, 320);
  assert.equal(result.height, 160);
  assert.deepEqual(canvasFingerprintProbe({ width: 200, height: 100, extra: true }), {
    ok: false,
    scene: CANVAS_PROBE_SCENE,
    width: 200,
    height: 100,
    reason: 'no-document',
  });
});

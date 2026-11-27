/**
 * Browser tests for the audio fingerprint injection (`src/stealth/audio.js`, mission item E5d).
 *
 * What is proven here, in a real headless Chromium:
 *   1. all five surfaces are patched exactly once, keep the native `name`/`length`/enumerability,
 *      report a native-looking source, and a second injection of the same composed script changes
 *      nothing (`applied('audio')` guard, one patch, one measurement);
 *   2. the acceptance measurement: a vanilla baseline captured in the **same page before injection**
 *      differs from the same read after injection — float deltas are non-zero for at least one
 *      sample, bounded by 1e-5, byte jitter stays within +-2 of vanilla, and two consecutive reads
 *      return byte-identical arrays;
 *   3. `AudioBuffer.getChannelData` returns a `Float32Array` of equal length whose values differ from
 *      native by <= 1e-6 while the live buffer (read again through the pre-injection native method)
 *      is byte-for-byte unchanged, even after the caller mutates the returned copy;
 *   4. the noise is keyed by the session seed: two pages of one session and a restarted browser
 *      agree, a different seed differs, and all of them differ from vanilla;
 *   5. `fingerprint.audioNoise:false` installs nothing and is byte-identical to vanilla.
 *
 * No test leaves the machine: `withStealthBrowser` installs the tripwire and each test asserts it.
 * The scene is an OfflineAudioContext render (deterministic in Chromium), so nothing depends on an
 * audio device being present.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { loadBuiltinModules, listStealthModules } from '../../src/stealth/manager.js';
import {
  AUDIO_CHANNEL_MAX_DELTA,
  AUDIO_FLOAT_MAX_DELTA,
  AUDIO_METHOD_IDS,
  AUDIO_MODULE_NAME,
  AUDIO_MODULE_ORDER,
  AUDIO_NOISE_BLOCK_SAMPLES,
  AUDIO_PROBE_SCENE,
  applyByteJitter,
  applyFloatNoise,
  audioByteOffset,
  audioFloatFactor,
  audioFingerprintProbe,
  buildByteNoisePlan,
  buildFloatNoisePlan,
  float32UlpAt,
} from '../../src/stealth/audio.js';
import { assertNoExternalRequests, withStealthBrowser } from '../helpers/stealth-browser.js';

// The composed script can only contain a registered module; register the built-in audio module.
// `only: ['audio']` keeps this file independent from the other injection modules.
await loadBuiltinModules({ only: ['audio'] });

/** Upper bound the module promises for a float delta (mission E5d). */
const MAX_FLOAT_DELTA = 1e-5;

/** Upper bound the module promises for an `AudioBuffer.getChannelData` delta. */
const MAX_CHANNEL_DELTA = 1e-6;

/** Upper bound the module promises for byte jitter. */
const MAX_BYTE_JITTER = 2;

/** Native-code source shape every patched method must present. */
const NATIVE_SOURCE = /^function [A-Za-z_$][\w$]*\(\) \{ \[native code\] \}$/;

/** The five surfaces the module owns. */
const ANALYSER_SURFACES = [
  'getFloatFrequencyData',
  'getByteFrequencyData',
  'getFloatTimeDomainData',
  'getByteTimeDomainData',
];

/** Decode a base64 payload of little-endian float32 values into a copy. */
function float32FromBase64(text) {
  assert.equal(typeof text, 'string', 'expected a base64 payload');
  const buffer = Buffer.from(text, 'base64');
  assert.equal(buffer.length % 4, 0, 'a float32 payload must be a multiple of 4 bytes');
  const values = new Float32Array(buffer.length / 4);
  for (let index = 0; index < values.length; index += 1) {
    values[index] = buffer.readFloatLE(index * 4);
  }
  return values;
}

/** Decode a base64 payload of bytes. */
function bytesFromBase64(text) {
  return new Uint8Array(Buffer.from(text, 'base64'));
}

/**
 * Per-index numeric comparison of two equal-length sample arrays.
 * @returns {{ changed: number, total: number, maxAbs: number, outOfRange: number }}
 */
function compareSamples(injected, baseline, limit) {
  assert.equal(injected.length, baseline.length, 'the two reads must have the same length');
  let changed = 0;
  let maxAbs = 0;
  let outOfRange = 0;
  for (let index = 0; index < baseline.length; index += 1) {
    const delta = injected[index] - baseline[index];
    if (Number.isNaN(delta)) continue;
    if (delta !== 0) changed += 1;
    const absolute = Math.abs(delta);
    if (absolute > maxAbs) maxAbs = absolute;
    if (absolute > limit) outOfRange += 1;
  }
  return { changed, total: baseline.length, maxAbs, outOfRange };
}

/** Per-index comparison of two byte arrays. */
function compareBytes(injected, baseline) {
  assert.equal(injected.length, baseline.length, 'the two byte reads must have the same length');
  let changed = 0;
  let maxAbs = 0;
  let outOfRange = 0;
  for (let index = 0; index < baseline.length; index += 1) {
    const delta = injected[index] - baseline[index];
    if (delta !== 0) changed += 1;
    const absolute = Math.abs(delta);
    if (absolute > maxAbs) maxAbs = absolute;
    if (absolute > MAX_BYTE_JITTER) outOfRange += 1;
  }
  return { changed, total: baseline.length, maxAbs, outOfRange };
}

/**
 * Page-side probe: shapes, patched surfaces, kernel state and native error semantics.
 * Self-contained so the same function measures a vanilla and a stealth page identically.
 */
function collectSurfaceReport() {
  const shapes = {};
  for (const name of [
    'getFloatFrequencyData',
    'getByteFrequencyData',
    'getFloatTimeDomainData',
    'getByteTimeDomainData',
  ]) {
    if (typeof AnalyserNode === 'undefined' || !AnalyserNode) continue;
    const descriptor = Object.getOwnPropertyDescriptor(AnalyserNode.prototype, name);
    const fn = AnalyserNode.prototype[name];
    if (typeof fn !== 'function') continue;
    shapes[name] = {
      name: fn.name,
      length: fn.length,
      source: fn.toString(),
      enumerable: !!(descriptor && descriptor.enumerable),
      hasOwnPrototype: Object.prototype.hasOwnProperty.call(fn, 'prototype'),
      constructible: (() => {
        try {
          // A real WebIDL method is not a constructor; a plain wrapper would be.
          new fn();
          return true;
        } catch (err) {
          return false;
        }
      })(),
    };
  }
  if (typeof AudioBuffer !== 'undefined' && AudioBuffer) {
    const fn = AudioBuffer.prototype.getChannelData;
    const descriptor = Object.getOwnPropertyDescriptor(AudioBuffer.prototype, 'getChannelData');
    shapes.getChannelData = {
      name: fn.name,
      length: fn.length,
      source: fn.toString(),
      enumerable: !!(descriptor && descriptor.enumerable),
      hasOwnPrototype: Object.prototype.hasOwnProperty.call(fn, 'prototype'),
      constructible: (() => {
        try {
          new fn();
          return true;
        } catch (err) {
          return false;
        }
      })(),
    };
  }

  let semantics = {};
  try {
    const context = new OfflineAudioContext(1, 128, 44100);
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    const buffer = context.createBuffer(1, 16, 44100);
    const catchName = (run) => {
      try {
        run();
        return 'no-throw';
      } catch (err) {
        return err && typeof err.name === 'string' ? err.name : String(err);
      }
    };
    semantics = {
      nullFloatArg: catchName(() => analyser.getFloatFrequencyData(null)),
      float64Arg: catchName(() => analyser.getFloatFrequencyData(new Float64Array(analyser.frequencyBinCount))),
      float32ForBytes: catchName(() => analyser.getByteFrequencyData(new Float32Array(analyser.frequencyBinCount))),
      channelOutOfRange: catchName(() => buffer.getChannelData(1)),
      channelNoArg: catchName(() => buffer.getChannelData()),
      floatChannelFraction: catchName(() => buffer.getChannelData(0.5)),
    };
  } catch (err) {
    semantics = { unavailable: String(err && err.message) };
  }

  const kernel = typeof window.__fbStealth === 'undefined' ? null : window.__fbStealth;
  const isPatched = {};
  if (typeof AnalyserNode !== 'undefined' && AnalyserNode) {
    for (const name of ['getFloatFrequencyData', 'getByteFrequencyData', 'getFloatTimeDomainData', 'getByteTimeDomainData']) {
      isPatched[name] = !!(kernel && typeof kernel.isPatched === 'function' && kernel.isPatched(AnalyserNode.prototype[name]));
    }
  }
  if (typeof AudioBuffer !== 'undefined' && AudioBuffer) {
    isPatched.getChannelData =
      !!(kernel && typeof kernel.isPatched === 'function' && kernel.isPatched(AudioBuffer.prototype.getChannelData));
  }

  return {
    kernel: !!kernel,
    labels: kernel ? kernel.appliedLabels().slice() : [],
    appliedCount: kernel ? kernel.appliedCount() : 0,
    errors: kernel ? kernel.errors.slice() : [],
    isPatched,
    shapes,
    semantics,
  };
}

/** Shapes and error semantics a vanilla browser of this build reports. */
async function vanillaSurfaceReport() {
  return withStealthBrowser({ stealth: false }, async ({ page, tripwire }) => {
    const report = await page.evaluate(collectSurfaceReport);
    assertNoExternalRequests(tripwire);
    return report;
  });
}

/**
 * Node mirror of the in-page `keyedHash(seedString, intParts, wordCount)`:
 * `SHA-256(JSON.stringify(['fb-stealth/inpage/v1','keyed',seed,parts,block]))`, 8 big-endian words per
 * block. Same preimage layout as `src/stealth/native.js`, so the plans asserted here are exactly the
 * plans the page builds.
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

test('the pure noise rules are deterministic, ulp-quantised and capped', () => {
  const registered = listStealthModules().find((module) => module.name === AUDIO_MODULE_NAME);
  assert.ok(registered, 'the audio module must be registered');
  assert.equal(registered.label, 'audio');
  assert.equal(registered.order, AUDIO_MODULE_ORDER);
  assert.equal(AUDIO_MODULE_ORDER, 50, 'audio runs after canvas (40) and before webrtc (60)');

  // --- one float32 ulp at the sample magnitude ------------------------------------------------------
  assert.equal(float32UlpAt(0.5), Math.pow(2, -24), 'ulp at 0.5 is 2^-24');
  assert.equal(float32UlpAt(1), Math.pow(2, -23), 'ulp at 1 is 2^-23');
  assert.equal(float32UlpAt(100), Math.pow(2, -17));
  assert.equal(float32UlpAt(127.5), Math.pow(2, -17), 'the whole [64,128) binade shares 2^-17');
  assert.equal(float32UlpAt(168.9), Math.pow(2, -16));
  assert.equal(float32UlpAt(0), 1.401298464324817e-45, 'the ulp at zero is the smallest denormal');
  assert.equal(float32UlpAt(Number.NaN), 0);
  assert.equal(float32UlpAt(Number.POSITIVE_INFINITY), 0);

  // --- word mapping ---------------------------------------------------------------------------------
  assert.equal(audioFloatFactor(0), -1);
  assert.equal(audioFloatFactor(4294967295), 1);
  for (const word of [1, 7, 900, 123456, 2147483648, 4000000000]) {
    const factor = audioFloatFactor(word);
    assert.ok(factor > -1 && factor < 1, `factor ${factor} must stay inside (-1, 1)`);
  }
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5].map((word) => audioByteOffset(word)),
    [-2, -1, 0, 1, 2, -2],
    'byte jitter follows (word mod 5) - 2',
  );

  // --- plans: deterministic, seed- and method-sensitive, block-independent ---------------------------
  const planOptions = { seed: 'unit-audio-seed', methodId: AUDIO_METHOD_IDS.floatFrequency, sampleCount: 1000 };
  const planA = buildFloatNoisePlan({ ...planOptions, keyedHash: kernelKeyedHash });
  const planB = buildFloatNoisePlan({ ...planOptions, keyedHash: kernelKeyedHash });
  const planOtherSeed = buildFloatNoisePlan({ ...planOptions, seed: 'unit-audio-seed-2', keyedHash: kernelKeyedHash });
  const planOtherMethod = buildFloatNoisePlan(
    { ...planOptions, methodId: AUDIO_METHOD_IDS.floatTimeDomain, keyedHash: kernelKeyedHash },
  );
  assert.deepEqual(Array.from(planA), Array.from(planB), 'the same inputs must produce the same plan');
  assert.notDeepEqual(Array.from(planA), Array.from(planOtherSeed), 'a different seed must change the plan');
  assert.notDeepEqual(Array.from(planA), Array.from(planOtherMethod), 'a different surface must change the plan');
  for (const factor of planA) assert.ok(factor >= -1 && factor <= 1);
  // Blocks are independent, so a longer plan shares its prefix (that is what keeps reads of different
  // lengths consistent with the same keyed derivation).
  const oneBlock = buildFloatNoisePlan({ ...planOptions, sampleCount: AUDIO_NOISE_BLOCK_SAMPLES, keyedHash: kernelKeyedHash });
  assert.deepEqual(
    Array.from(planA.subarray(0, AUDIO_NOISE_BLOCK_SAMPLES)),
    Array.from(oneBlock),
    'the first block must not depend on the total length',
  );

  const bytePlanA = buildByteNoisePlan({
    seed: 'unit-audio-seed',
    methodId: AUDIO_METHOD_IDS.byteFrequency,
    sampleCount: 500,
    keyedHash: kernelKeyedHash,
  });
  const bytePlanB = buildByteNoisePlan({
    seed: 'unit-audio-seed',
    methodId: AUDIO_METHOD_IDS.byteFrequency,
    sampleCount: 500,
    keyedHash: kernelKeyedHash,
  });
  assert.deepEqual(Array.from(bytePlanA), Array.from(bytePlanB));
  for (const offset of bytePlanA) assert.ok(offset >= -2 && offset <= 2, `byte jitter ${offset} out of range`);
  assert.ok(bytePlanA.some((offset) => offset !== 0), 'a plan must not be all zero');
  assert.ok(bytePlanA.some((offset) => offset > 0) && bytePlanA.some((offset) => offset < 0));

  // --- float application: cap, ulp quantisation and preserved "no data" values ----------------------
  const samples = new Float32Array([0.5, -0.5, 40, -40, 100, -100, 127.5, 168.9, -219.5, 0, Number.NaN, -Infinity]);
  const untouched = new Float32Array(samples);
  const upFactors = new Float32Array(samples.length);
  const downFactors = new Float32Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    upFactors[index] = 0.75;
    downFactors[index] = -0.75;
  }
  const noisy = applyFloatNoise(new Float32Array(samples), upFactors, AUDIO_FLOAT_MAX_DELTA);
  const noisyDown = applyFloatNoise(new Float32Array(samples), downFactors, AUDIO_FLOAT_MAX_DELTA);
  for (let index = 0; index < samples.length; index += 1) {
    const original = untouched[index];
    const delta = noisy[index] - original;
    if (!Number.isFinite(original) || original === 0) {
      assert.ok(Object.is(noisy[index], original), `value ${original} must be preserved exactly`);
      continue;
    }
    const magnitude = Math.abs(original);
    if (magnitude >= 128) {
      assert.equal(delta, 0, 'a bin whose ulp exceeds the cap must stay native');
      continue;
    }
    assert.ok(delta > 0, `sample ${original} must move upwards (got ${delta})`);
    assert.ok(delta <= AUDIO_FLOAT_MAX_DELTA, `delta ${delta} exceeds the cap`);
    assert.ok(noisyDown[index] - original < 0, 'a negative factor must move the sample downwards');
    // Every change is an exact whole number of float32 ulps, which is why it survives the store.
    const steps = delta / float32UlpAt(magnitude);
    assert.ok(Math.abs(steps - Math.round(steps)) < 1e-9, `delta ${delta} is not a whole number of ulps`);
  }
  // The channel-data cap is tighter.
  const channelSamples = new Float32Array([0.5, -0.25, 0.125, 0]);
  const channelFactors = new Float32Array(channelSamples.length).fill(1);
  const noisyChannel = applyFloatNoise(new Float32Array(channelSamples), channelFactors, AUDIO_CHANNEL_MAX_DELTA);
  for (let index = 0; index < channelSamples.length; index += 1) {
    const delta = noisyChannel[index] - channelSamples[index];
    assert.ok(delta >= 0 && delta <= AUDIO_CHANNEL_MAX_DELTA, `channel delta ${delta} out of range`);
  }
  assert.ok(noisyChannel[0] > channelSamples[0], 'a non-zero channel sample must move');
  // A zero factor is a no-op, and a plain array is accepted and returned.
  const plain = [0.5, -40];
  const returned = applyFloatNoise(plain, [0, 0], AUDIO_FLOAT_MAX_DELTA);
  assert.equal(returned, plain);
  assert.deepEqual(plain, [0.5, -40]);

  // --- byte application: clamping at both ends ------------------------------------------------------
  const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
  applyByteJitter(bytes, new Int8Array([-2, -1, 2, 1, 2, -2]));
  assert.deepEqual(Array.from(bytes), [0, 0, 4, 254, 255, 253], 'jitter must clamp to 0..255');
  const shortBytes = new Uint8Array([10, 20]);
  applyByteJitter(shortBytes, new Int8Array([1, 2, 3, 4]));
  assert.deepEqual(Array.from(shortBytes), [11, 22], 'extra offsets must be ignored');
});

test('audio module is loadable, patches all five surfaces once and keeps native-looking shapes', async () => {
  assert.ok(
    listStealthModules().some((module) => module.name === 'audio'),
    'the audio module must register through loadBuiltinModules()',
  );

  const stealth = await withStealthBrowser(
    { seed: 'audio-install-seed', modules: ['audio'] },
    async ({ page, tripwire, script }) => {
      const report = await page.evaluate(collectSurfaceReport);
      // Function objects cannot cross the page boundary: keep the pre-reinjection identity in the page.
      await page.evaluate(() => {
        window.__audioPatchRefs = {
          floatFrequency: AnalyserNode.prototype.getFloatFrequencyData,
          channel: AudioBuffer.prototype.getChannelData,
        };
      });

      // Init scripts really do run again on every navigation; running the composed script twice
      // must leave one patch and one label.
      const reinjected = await page.evaluate((source) => {
        const before = window.__audioPatchRefs;
        const intactBefore =
          AnalyserNode.prototype.getFloatFrequencyData === before.floatFrequency &&
          AudioBuffer.prototype.getChannelData === before.channel;
        (0, eval)(source);
        (0, eval)(source);
        const S = window.__fbStealth;
        return {
          sameFunction: AnalyserNode.prototype.getFloatFrequencyData === before.floatFrequency,
          sameChannelFunction: AudioBuffer.prototype.getChannelData === before.channel,
          labels: S.appliedLabels().slice(),
          appliedCount: S.appliedCount(),
          errors: S.errors.slice(),
          intactBefore,
        };
      }, script);

      assertNoExternalRequests(tripwire);
      return { report, reinjected };
    },
  );

  const vanilla = await vanillaSurfaceReport();

  assert.equal(stealth.report.kernel, true, 'the stealth kernel must be installed');
  assert.deepEqual(stealth.report.labels, ['audio'], 'exactly the audio module must be applied');
  assert.equal(stealth.report.appliedCount, 1);
  assert.deepEqual(stealth.report.errors, [], 'the module must not report any failure');
  for (const [surface, patched] of Object.entries(stealth.report.isPatched)) {
    assert.equal(patched, true, `${surface} must be patched`);
  }

  // Shape parity with the same Chromium measured before injection.
  assert.deepEqual(
    Object.keys(stealth.report.shapes).sort(),
    Object.keys(vanilla.shapes).sort(),
    'the same surfaces must exist',
  );
  for (const [surface, shape] of Object.entries(stealth.report.shapes)) {
    const nativeShape = vanilla.shapes[surface];
    assert.equal(shape.name, nativeShape.name, `${surface} name must match native`);
    assert.equal(shape.length, nativeShape.length, `${surface} length must match native`);
    assert.equal(shape.enumerable, nativeShape.enumerable, `${surface} enumerability must match native`);
    assert.equal(shape.hasOwnPrototype, nativeShape.hasOwnPrototype, `${surface} must not gain a prototype`);
    assert.equal(shape.constructible, false, `${surface} must stay non-constructible`);
    assert.equal(shape.source, nativeShape.source, `${surface} source must look native`);
    assert.match(shape.source, NATIVE_SOURCE, `${surface} source must be the native form`);
  }
  assert.deepEqual(
    stealth.report.semantics,
    vanilla.semantics,
    'native error semantics must be preserved (TypeError / IndexSizeError / no-throw)',
  );

  // Second injection: still one label, same function objects, no errors.
  assert.deepEqual(stealth.reinjected.labels, ['audio']);
  assert.equal(stealth.reinjected.appliedCount, 1);
  assert.equal(stealth.reinjected.sameFunction, true, 'the patch must not be wrapped twice');
  assert.equal(stealth.reinjected.sameChannelFunction, true, 'the channel patch must not be wrapped twice');
  assert.deepEqual(stealth.reinjected.errors, []);
});

test('the injection changes audio reads in the same page, bounded and byte-stable', async () => {
  const outcome = await withStealthBrowser(
    { seed: 'audio-delta-seed', modules: ['audio'], stealth: false },
    async ({ page, tripwire, script }) => {
      // 1. Vanilla setup: a deterministic offline render, plus the pre-injection native accessor
      //    that later proves the live AudioBuffer was never mutated.
      const setup = await page.evaluate(async () => {
        const context = new OfflineAudioContext(1, Math.floor(44100 * 0.25), 44100);
        const oscillator = context.createOscillator();
        oscillator.type = 'triangle';
        oscillator.frequency.value = 10000;
        const gain = context.createGain();
        gain.gain.value = 0.5;
        oscillator.connect(gain);
        gain.connect(context.destination);
        oscillator.start(0);
        const rendered = await context.startRendering();
        const nativeGetChannelData = AudioBuffer.prototype.getChannelData;
        const live = nativeGetChannelData.call(rendered, 0);
        window.__audioTest = {
          rendered,
          nativeGetChannelData,
          before: new Float32Array(live),
        };
        return {
          kernelAbsent: typeof window.__fbStealth === 'undefined',
          liveLength: live.length,
          liveTag: Object.prototype.toString.call(live),
          liveSample: live[Math.floor(live.length / 3)],
        };
      });
      assert.equal(setup.kernelAbsent, true, 'the page must be vanilla before the injection');
      assert.equal(setup.liveTag, '[object Float32Array]');

      // 2. Vanilla baseline, captured in this same page before injection.
      const baseline = await page.evaluate(audioFingerprintProbe, { includeRaw: true });
      assert.equal(baseline.ok, true, `baseline probe failed: ${baseline.reason ?? baseline.error ?? ''}`);
      assert.equal(baseline.moduleApplied, false, 'nothing must be applied before the injection');

      // 3. Inject the composed stealth script into this live page.
      const injected = await page.evaluate((source) => {
        (0, eval)(source);
        const S = window.__fbStealth;
        return {
          kernel: !!S,
          labels: S.appliedLabels().slice(),
          errors: S.errors.slice(),
        };
      }, script);
      assert.equal(injected.kernel, true);
      assert.deepEqual(injected.labels, ['audio']);
      assert.deepEqual(injected.errors, []);

      // 4. The same measurement after injection.
      const after = await page.evaluate(audioFingerprintProbe, { includeRaw: true });
      assert.equal(after.ok, true, `post-injection probe failed: ${after.reason ?? after.error ?? ''}`);
      assert.equal(after.moduleApplied, true, 'the audio module must be applied in the page');

      // 5. Channel data: copy semantics and live-buffer immutability.
      const channel = await page.evaluate(() => {
        const test = window.__audioTest;
        const liveNow = test.nativeGetChannelData.call(test.rendered, 0);
        const patched = test.rendered.getChannelData(0);
        const patchedAgain = test.rendered.getChannelData(0);
        const compare = (left, right) => {
          let changed = 0;
          let maxAbs = 0;
          for (let index = 0; index < right.length; index += 1) {
            const delta = left[index] - right[index];
            if (delta !== 0) changed += 1;
            const absolute = delta < 0 ? -delta : delta;
            if (absolute > maxAbs) maxAbs = absolute;
          }
          return { changed, maxAbs };
        };
        const bytesEqual = (left, right) => {
          if (left.length !== right.length) return false;
          const a = new Uint8Array(left.buffer, left.byteOffset, left.byteLength);
          const b = new Uint8Array(right.buffer, right.byteOffset, right.byteLength);
          for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false;
          return true;
        };
        const liveVsBefore = compare(liveNow, test.before);
        const copyVsLive = compare(patched, liveNow);
        const stable = bytesEqual(patched, patchedAgain);
        // A caller writing into the returned copy must not reach the live buffer.
        const guardedIndex = 0;
        const original = patched[guardedIndex];
        patched[guardedIndex] = original + 0.5;
        const liveAfterWrite = test.nativeGetChannelData.call(test.rendered, 0);
        patched[guardedIndex] = original;
        const liveVsBeforeAfterWrite = compare(liveAfterWrite, test.before);
        return {
          sameObject: patched === liveNow,
          tag: Object.prototype.toString.call(patched),
          isFloat32: patched instanceof Float32Array,
          constructorName: patched.constructor && patched.constructor.name,
          sameLength: patched.length === liveNow.length,
          length: patched.length,
          stable,
          copyChanged: copyVsLive.changed,
          copyMaxAbs: copyVsLive.maxAbs,
          liveChanged: liveVsBefore.changed,
          liveMaxAbs: liveVsBefore.maxAbs,
          liveChangedAfterWrite: liveVsBeforeAfterWrite.changed,
        };
      });

      assertNoExternalRequests(tripwire);
      return { setup, baseline, after, channel, script };
    },
  );

  const { setup, baseline, after, channel } = outcome;
  assert.equal(setup.liveLength, 11025, 'the probe scene renders 0.25 s at 44.1 kHz');

  // --- acceptance: the audio hash differs from the vanilla baseline captured in the same page ------
  assert.ok(
    baseline.frequencySignature > 150 && baseline.frequencySignature < 200,
    `the vanilla baseline signature must be in the documented ~170 class (got ${baseline.frequencySignature})`,
  );
  assert.notEqual(
    after.frequencyChecksum,
    baseline.frequencyChecksum,
    'the float frequency checksum must differ from the vanilla baseline',
  );
  assert.notEqual(after.frequencySum, baseline.frequencySum, 'the float frequency sum must differ from vanilla');

  const frequencyDelta = compareSamples(
    float32FromBase64(after.raw.frequency),
    float32FromBase64(baseline.raw.frequency),
    MAX_FLOAT_DELTA,
  );
  assert.ok(frequencyDelta.changed > 0, 'at least one frequency sample must be perturbed');
  assert.ok(
    frequencyDelta.changed >= 10,
    `too few perturbable frequency bins (${frequencyDelta.changed}); a tone scene has deep nulls whose ` +
      'ulp exceeds the 1e-5 cap, but its main lobe and sidelobes must still be dispersed',
  );
  assert.ok(frequencyDelta.maxAbs > 0, 'the largest frequency delta must be positive');
  assert.ok(frequencyDelta.maxAbs <= MAX_FLOAT_DELTA, `frequency delta ${frequencyDelta.maxAbs} exceeds 1e-5`);
  assert.equal(frequencyDelta.outOfRange, 0, 'no frequency delta may exceed 1e-5');

  const timeDelta = compareSamples(
    float32FromBase64(after.raw.timeDomain),
    float32FromBase64(baseline.raw.timeDomain),
    MAX_FLOAT_DELTA,
  );
  assert.ok(timeDelta.changed > 0, 'at least one time-domain sample must be perturbed');
  assert.ok(timeDelta.maxAbs <= MAX_FLOAT_DELTA, `time-domain delta ${timeDelta.maxAbs} exceeds 1e-5`);
  assert.equal(timeDelta.outOfRange, 0);

  // --- byte jitter stays within +-2 of vanilla ------------------------------------------------------
  const byteFrequencyDelta = compareBytes(
    bytesFromBase64(after.raw.byteFrequency),
    bytesFromBase64(baseline.raw.byteFrequency),
  );
  assert.ok(byteFrequencyDelta.changed > 0, 'the byte frequency surface must be jittered');
  assert.equal(byteFrequencyDelta.outOfRange, 0, `byte jitter exceeded +-2 (max ${byteFrequencyDelta.maxAbs})`);
  assert.ok(byteFrequencyDelta.maxAbs <= MAX_BYTE_JITTER);

  const byteTimeDelta = compareBytes(
    bytesFromBase64(after.raw.byteTimeDomain),
    bytesFromBase64(baseline.raw.byteTimeDomain),
  );
  assert.ok(byteTimeDelta.changed > 0, 'the byte time-domain surface must be jittered');
  assert.equal(byteTimeDelta.outOfRange, 0);
  assert.ok(byteTimeDelta.maxAbs <= MAX_BYTE_JITTER);

  // --- two consecutive calls are byte-identical -----------------------------------------------------
  assert.deepEqual(
    after.stability,
    {
      floatFrequency: true,
      byteFrequency: true,
      floatTimeDomain: true,
      byteTimeDomain: true,
      channelData: true,
    },
    'every surface must be byte-stable across consecutive calls',
  );

  // --- getChannelData returns a non-mutating, bounded copy ------------------------------------------
  assert.equal(channel.sameObject, false, 'a copy must be returned, not the live array');
  assert.equal(channel.tag, '[object Float32Array]');
  assert.equal(channel.isFloat32, true);
  assert.equal(channel.constructorName, 'Float32Array');
  assert.equal(channel.sameLength, true, 'the copy must keep the buffer length');
  assert.equal(channel.length, setup.liveLength);
  assert.equal(channel.stable, true, 'two reads must return identical copies');
  assert.ok(channel.copyChanged > 0, 'the copy must differ from the native values');
  assert.ok(channel.copyMaxAbs > 0);
  assert.ok(channel.copyMaxAbs <= MAX_CHANNEL_DELTA, `channel delta ${channel.copyMaxAbs} exceeds 1e-6`);
  assert.equal(channel.liveChanged, 0, 'the live AudioBuffer must not be mutated');
  assert.equal(channel.liveMaxAbs, 0);
  assert.equal(channel.liveChangedAfterWrite, 0, 'writing into the copy must not reach the live buffer');
});

test('the noise is seed-keyed, reproducible across pages and restarts, and differs from vanilla', async () => {
  const capture = (options) =>
    withStealthBrowser(options, async ({ page, context, tripwire }) => {
      const primary = await page.evaluate(audioFingerprintProbe);
      const extraPage = await context.newPage();
      try {
        const secondary = await extraPage.evaluate(audioFingerprintProbe);
        assertNoExternalRequests(tripwire);
        return { primary, secondary };
      } finally {
        await extraPage.close();
      }
    });

  const firstRun = await capture({ seed: 'audio-seed-A', modules: ['audio'] });
  const restarted = await capture({ seed: 'audio-seed-A', modules: ['audio'] });
  const otherSeed = await capture({ seed: 'audio-seed-B', modules: ['audio'] });
  const vanilla = await capture({ stealth: false });

  for (const [label, run] of Object.entries({ firstRun, restarted, otherSeed, vanilla })) {
    assert.equal(run.primary.ok, true, `${label} probe failed: ${run.primary.reason ?? run.primary.error ?? ''}`);
    assert.equal(run.primary.scene, AUDIO_PROBE_SCENE);
    assert.equal(run.secondary.ok, true, `${label} second-page probe failed`);
  }
  assert.equal(firstRun.primary.moduleApplied, true);
  assert.equal(restarted.primary.moduleApplied, true);
  assert.equal(otherSeed.primary.moduleApplied, true);
  assert.equal(vanilla.primary.moduleApplied, false, 'a vanilla page must not report the module');

  // Reproducibility: two pages of one session, and the same seed after a browser restart.
  assert.equal(
    firstRun.primary.frequencyChecksum,
    firstRun.secondary.frequencyChecksum,
    'two pages with the same seed must agree',
  );
  assert.equal(
    firstRun.primary.channelDataChecksum,
    firstRun.secondary.channelDataChecksum,
    'two pages with the same seed must agree on channel data',
  );
  assert.equal(
    firstRun.primary.frequencyChecksum,
    restarted.primary.frequencyChecksum,
    'the same seed must reproduce after a browser restart',
  );
  // Seed sensitivity.
  assert.notEqual(
    firstRun.primary.frequencyChecksum,
    otherSeed.primary.frequencyChecksum,
    'a different seed must produce a different frequency read',
  );
  assert.notEqual(
    firstRun.primary.channelDataChecksum,
    otherSeed.primary.channelDataChecksum,
    'a different seed must produce different channel data',
  );
  assert.notEqual(firstRun.primary.byteFrequencyChecksum, otherSeed.primary.byteFrequencyChecksum);
  // The injection must be visible against a vanilla browser.
  assert.notEqual(
    firstRun.primary.frequencyChecksum,
    vanilla.primary.frequencyChecksum,
    'the injection must change the audio fingerprint',
  );
  assert.notEqual(firstRun.primary.channelDataChecksum, vanilla.primary.channelDataChecksum);
  assert.notEqual(firstRun.primary.byteFrequencyChecksum, vanilla.primary.byteFrequencyChecksum);
  assert.notEqual(firstRun.primary.timeDomainChecksum, vanilla.primary.timeDomainChecksum);

  // Byte-stability inside a session is a property of the probe, not of one page.
  for (const [label, report] of Object.entries({
    stealth: firstRun.primary,
    restarted: restarted.primary,
    otherSeed: otherSeed.primary,
    vanilla: vanilla.primary,
  })) {
    assert.deepEqual(
      report.stability,
      {
        floatFrequency: true,
        byteFrequency: true,
        floatTimeDomain: true,
        byteTimeDomain: true,
        channelData: true,
      },
      `${label}: every surface must be byte-stable across consecutive calls`,
    );
  }

  // The vanilla scene lands in the documented signature class (~169-172 mean |dB|).
  assert.ok(
    vanilla.primary.frequencySignature > 150 && vanilla.primary.frequencySignature < 200,
    `unexpected vanilla signature ${vanilla.primary.frequencySignature}`,
  );
  assert.ok(
    Math.abs(firstRun.primary.frequencySignature - vanilla.primary.frequencySignature) < 0.01,
    'the mean |dB| signature must stay in the same class (the noise is micro, not audible)',
  );
});

test('fingerprint.audioNoise:false installs nothing and matches a vanilla browser', async () => {
  const off = await withStealthBrowser(
    { seed: 'audio-off-seed', modules: ['audio'], audioNoise: false },
    async ({ page, tripwire }) => {
      const report = await page.evaluate(collectSurfaceReport);
      const probe = await page.evaluate(audioFingerprintProbe);
      assertNoExternalRequests(tripwire);
      return { report, probe };
    },
  );

  const vanilla = await withStealthBrowser({ stealth: false }, async ({ page, tripwire }) => {
    const report = await page.evaluate(collectSurfaceReport);
    const probe = await page.evaluate(audioFingerprintProbe);
    assertNoExternalRequests(tripwire);
    return { report, probe };
  });

  assert.equal(off.report.kernel, true, 'the kernel is still installed; only the audio module is off');
  assert.deepEqual(off.report.labels, ['audio'], 'the module runs but installs nothing');
  assert.deepEqual(off.report.errors, []);
  for (const [surface, patched] of Object.entries(off.report.isPatched)) {
    assert.equal(patched, false, `${surface} must not be patched when audioNoise is false`);
  }

  assert.equal(off.probe.ok, true);
  assert.equal(off.probe.moduleApplied, true);
  assert.equal(off.probe.frequencyChecksum, vanilla.probe.frequencyChecksum, 'frequency data must match vanilla');
  assert.equal(off.probe.byteFrequencyChecksum, vanilla.probe.byteFrequencyChecksum);
  assert.equal(off.probe.timeDomainChecksum, vanilla.probe.timeDomainChecksum);
  assert.equal(off.probe.channelDataChecksum, vanilla.probe.channelDataChecksum, 'channel data must match vanilla');
  assert.equal(off.probe.frequencySum, vanilla.probe.frequencySum);
});

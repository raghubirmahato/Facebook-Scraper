/**
 * Unit tests for src/stealth/seed.js: determinism (in-process and across processes), documented
 * preimage formats, range/boundary validation, and the fingerprint/session identity hashes.
 *
 * No browser, no network, no filesystem writes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  MAX_DERIVE_BYTES,
  SEED_ALGORITHM,
  canonicalFingerprint,
  computeFingerprintHash,
  computeSessionId,
  deriveBytes,
  deriveFloat,
  deriveInt,
  deriveSeed,
  fingerprintIdentityKeys,
  isSeedLike,
  normalizeSeed,
  randomSeed,
} from '../../src/stealth/seed.js';

const SEED_MODULE_URL = pathToFileURL(fileURLToPath(new URL('../../src/stealth/seed.js', import.meta.url))).href;

const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

test('SEED_ALGORITHM names the derivation scheme', () => {
  assert.equal(SEED_ALGORITHM, 'sha256-v1');
});

test('normalizeSeed accepts strings and numbers, trims, and rejects junk', () => {
  assert.equal(normalizeSeed('abc'), 'abc');
  assert.equal(normalizeSeed('  abc  '), 'abc');
  assert.equal(normalizeSeed(42), '42');
  assert.equal(normalizeSeed(0), '0');
  assert.equal(normalizeSeed('42'), '42', 'a numeric seed string and number name the same session');
  assert.throws(() => normalizeSeed(''), /must not be empty/);
  assert.throws(() => normalizeSeed('   '), /must not be empty/);
  assert.throws(() => normalizeSeed(null), /must be a string or a number/);
  assert.throws(() => normalizeSeed(undefined), /must be a string or a number/);
  assert.throws(() => normalizeSeed(Number.NaN), /finite/);
  assert.throws(() => normalizeSeed(Number.POSITIVE_INFINITY), /finite/);
  assert.throws(() => normalizeSeed('x'.repeat(257)), /at most 256/);
  assert.throws(() => normalizeSeed({}), /must be a string or a number/);
});

test('isSeedLike mirrors normalizeSeed without throwing', () => {
  assert.equal(isSeedLike('abc'), true);
  assert.equal(isSeedLike(7), true);
  assert.equal(isSeedLike(''), false);
  assert.equal(isSeedLike(null), false);
});

test('randomSeed is 32 bytes of hex and does not repeat', () => {
  const a = randomSeed();
  const b = randomSeed();
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.match(b, /^[0-9a-f]{64}$/);
  assert.notEqual(a, b);
  assert.match(randomSeed(16), /^[0-9a-f]{32}$/);
  assert.equal(randomSeed(1).length, 64, 'out-of-range byte counts fall back to 32');
});

test('deriveSeed is deterministic, hex, and matches the documented preimage', () => {
  const first = deriveSeed('probe-seed', 'canvas');
  const second = deriveSeed('probe-seed', 'canvas');
  assert.equal(first, second);
  assert.match(first, /^[0-9a-f]{64}$/);
  // Documented format: JSON.stringify(['fb-stealth/v1', 'bytes', seed, label, blockIndex]) per block.
  const block0 = sha256(JSON.stringify(['fb-stealth/v1', 'bytes', 'probe-seed', 'canvas', 0]));
  assert.equal(first, block0, 'a 32-byte derivation is exactly block 0');
});

test('deriveSeed differs per label and per seed but not per call', () => {
  const values = new Set([
    deriveSeed('seed-a', 'canvas'),
    deriveSeed('seed-a', 'audio'),
    deriveSeed('seed-a', 'webgl'),
    deriveSeed('seed-b', 'canvas'),
  ]);
  assert.equal(values.size, 4);
  assert.equal(deriveSeed('seed-a', 'canvas'), deriveSeed('seed-a', 'canvas'));
  assert.equal(deriveSeed(1, 'canvas'), deriveSeed('1', 'canvas'), 'number and string seeds agree');
  assert.equal(deriveSeed(' seed-a ', 'canvas'), deriveSeed('seed-a', 'canvas'), 'seeds are trimmed');
  assert.throws(() => deriveSeed('seed-a', ''), /label must not be empty/);
  assert.throws(() => deriveSeed('seed-a', 5), /label must be a string/);
});

test('deriveBytes is prefix-stable, length-exact and deterministic', () => {
  const eight = deriveBytes('probe-seed', 'stream', 8);
  const thirtyTwo = deriveBytes('probe-seed', 'stream', 32);
  const seventy = deriveBytes('probe-seed', 'stream', 70);
  assert.ok(Buffer.isBuffer(eight));
  assert.equal(eight.length, 8);
  assert.equal(thirtyTwo.length, 32);
  assert.equal(seventy.length, 70);
  assert.deepEqual(eight, thirtyTwo.subarray(0, 8), 'a shorter request is a prefix of the longer one');
  assert.deepEqual(thirtyTwo, seventy.subarray(0, 32));
  assert.deepEqual(deriveBytes('probe-seed', 'stream', 8), eight, 'repeat calls agree');
  assert.notDeepEqual(deriveBytes('probe-seed', 'other', 8), eight);
  assert.equal(deriveBytes('probe-seed', 'stream', 0).length, 0);
});

test('deriveBytes rejects invalid lengths', () => {
  assert.throws(() => deriveBytes('s', 'l', -1), /length must be an integer/);
  assert.throws(() => deriveBytes('s', 'l', 1.5), /length must be an integer/);
  assert.throws(() => deriveBytes('s', 'l', MAX_DERIVE_BYTES + 1), /length must be an integer/);
  assert.throws(() => deriveBytes('s', 'l', '8'), /length must be an integer/);
});

test('deriveInt is deterministic, integral and range-bounded', () => {
  const word = deriveInt('probe-seed', 'pixel');
  assert.equal(word, deriveInt('probe-seed', 'pixel'));
  assert.ok(Number.isInteger(word));
  assert.ok(word >= 0 && word <= 0xffffffff);

  for (const [min, max] of [[0, 1], [0, 9], [-5, 5], [100, 100], [0, 0xffffffff]]) {
    for (let i = 0; i < 50; i += 1) {
      const value = deriveInt('probe-seed', `range-${i}`, { min, max });
      assert.ok(Number.isInteger(value), 'integer');
      assert.ok(value >= min && value <= max, `${value} within [${min}, ${max}]`);
    }
  }
  assert.notEqual(deriveInt('seed-a', 'l'), deriveInt('seed-b', 'l'));
  assert.throws(() => deriveInt('s', 'l', { min: 5, max: 1 }), /must not be greater/);
  assert.throws(() => deriveInt('s', 'l', { min: 0.5 }), /must be integers/);
});

test('deriveFloat stays in [0,1) and is deterministic', () => {
  const value = deriveFloat('probe-seed', 'jitter');
  assert.equal(value, deriveFloat('probe-seed', 'jitter'));
  assert.ok(value >= 0 && value < 1);
  assert.notEqual(value, deriveFloat('probe-seed', 'other'));
});

test('derivations agree across processes (daemon restart keeps the same fingerprint)', () => {
  const script = [
    `const m = await import(${JSON.stringify(SEED_MODULE_URL)});`,
    'const out = {',
    "  seed: m.deriveSeed('cross-process-seed', 'canvas'),",
    "  bytes: m.deriveBytes('cross-process-seed', 'audio', 16).toString('hex'),",
    "  int: m.deriveInt('cross-process-seed', 'webgl'),",
    "  hash: m.computeFingerprintHash({ seed: 'cross-process-seed', gpuProfile: 'intel' }),",
    "  sid: m.computeSessionId({ profile: 'p', proxyServer: '', seed: 'cross-process-seed', gpuProfile: 'intel' }),",
    '};',
    'process.stdout.write(JSON.stringify(out));',
  ].join('\n');
  const raw = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 30000,
  });
  const child = JSON.parse(raw);
  assert.deepEqual(child, {
    seed: deriveSeed('cross-process-seed', 'canvas'),
    bytes: deriveBytes('cross-process-seed', 'audio', 16).toString('hex'),
    int: deriveInt('cross-process-seed', 'webgl'),
    hash: computeFingerprintHash({ seed: 'cross-process-seed', gpuProfile: 'intel' }),
    sid: computeSessionId({ profile: 'p', proxyServer: '', seed: 'cross-process-seed', gpuProfile: 'intel' }),
  });
});

test('canonicalFingerprint fills defaults and ignores non-identity extras', () => {
  const canonical = canonicalFingerprint({ seed: 's', gpuProfile: 'apple', notes: 'colour preference' });
  assert.equal(canonical.seed, 's');
  assert.equal(canonical.gpuProfile, 'apple');
  assert.equal(canonical.canvasNoise, true);
  assert.equal(canonical.audioNoise, true);
  assert.equal(canonical.webglMask, true);
  assert.equal(canonical.webrtcShield, true);
  assert.equal(canonical.baseHardening, true);
  assert.deepEqual(canonical.languages, ['en-US', 'en']);
  assert.equal(canonical.screen.width, 1920);
  assert.equal(Object.hasOwn(canonical, 'notes'), false, 'extras are dropped');

  const empty = canonicalFingerprint(null);
  assert.equal(empty.seed, null);
  assert.equal(empty.gpuProfile, 'nvidia');
  assert.deepEqual(fingerprintIdentityKeys().includes('screen'), true);
});

test('computeFingerprintHash changes with every identity field and survives a round trip', () => {
  const base = { seed: 'seed-1', gpuProfile: 'nvidia' };
  const hash = computeFingerprintHash(base);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hash, computeFingerprintHash({ gpuProfile: 'nvidia', seed: 'seed-1' }), 'key order is irrelevant');
  assert.equal(hash, computeFingerprintHash({ ...base, notes: 'ignored' }), 'extras do not rotate');

  const variants = [
    { ...base, seed: 'seed-2' },
    { ...base, gpuProfile: 'intel' },
    { ...base, canvasNoise: false },
    { ...base, audioNoise: false },
    { ...base, webglMask: false },
    { ...base, webrtcShield: false },
    { ...base, baseHardening: false },
    { ...base, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36' },
    { ...base, platform: 'MacIntel' },
    { ...base, languages: ['de-DE', 'de'] },
    { ...base, locale: 'de-DE' },
    { ...base, timezone: 'Europe/Berlin' },
    { ...base, hardwareConcurrency: 16 },
    { ...base, deviceMemory: 16 },
    { ...base, screen: { width: 2560, height: 1440, colorDepth: 24, devicePixelRatio: 1 } },
  ];
  const seen = new Set([hash]);
  for (const variant of variants) {
    const next = computeFingerprintHash(variant);
    assert.equal(seen.has(next), false, `changing ${JSON.stringify(Object.keys(variant))} must change the hash`);
    seen.add(next);
  }
  assert.equal(seen.size, variants.length + 1);
  assert.throws(() => computeFingerprintHash({ seed: '' }), /must not be empty/);
});

test('computeSessionId follows the documented C11 preimage and is 16 hex characters', () => {
  const id = computeSessionId({
    profile: 'main',
    proxyServer: 'http://127.0.0.1:8080',
    seed: 'seed-1',
    gpuProfile: 'nvidia',
  });
  assert.match(id, /^[0-9a-f]{16}$/);
  assert.equal(id, sha256('main|http://127.0.0.1:8080|seed-1|nvidia').slice(0, 16));
  assert.equal(
    id,
    computeSessionId({ profile: 'main', proxyServer: 'http://127.0.0.1:8080', seed: 'seed-1', gpuProfile: 'nvidia' }),
  );

  const variants = [
    { profile: 'other' },
    { proxyServer: '' },
    { proxyServer: 'socks5://127.0.0.1:1080' },
    { seed: 'seed-2' },
    { gpuProfile: 'intel' },
  ];
  for (const variant of variants) {
    const other = computeSessionId({
      profile: 'main',
      proxyServer: 'http://127.0.0.1:8080',
      seed: 'seed-1',
      gpuProfile: 'nvidia',
      ...variant,
    });
    assert.notEqual(other, id);
  }
  assert.equal(
    computeSessionId({ profile: 'main', seed: 'seed-1' }),
    sha256('main||seed-1|nvidia').slice(0, 16),
    'an absent proxy is the empty string',
  );
  assert.throws(() => computeSessionId({ profile: '', seed: 's' }), /profile is required/);
  assert.throws(() => computeSessionId({ profile: 'main', seed: '' }), /session seed/);
});

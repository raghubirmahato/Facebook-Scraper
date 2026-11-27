/**
 * Deterministic seed derivation for the stealth suite and the session store.
 *
 * Everything in this file is a pure function of its arguments: the same `(seed, label)` pair yields
 * byte-identical output in every process, on every machine and on every run. That property is what
 * lets a fingerprint survive a restart (24/7 daemon, resumed scrape) while still being unique per
 * session seed. Nothing here touches `Math.random`, the clock, `process.pid` or the filesystem.
 *
 * Preimage format (v1)
 * -------------------
 * Each derivation hashes the UTF-8 of a JSON array, so no two derivations can collide through a
 * separator character inside a label or a seed:
 *
 *     deriveBytes:  JSON.stringify(['fb-stealth/v1', 'bytes', seed, label, blockIndex])
 *     deriveInt:    JSON.stringify(['fb-stealth/v1', 'int',   seed, label])
 *     fingerprint:  JSON.stringify(['fb-stealth/v1', 'fingerprint', canonicalFingerprint])
 *     sessionId:    sha256(`${profile}|${proxyServer}|${seed}|${gpuProfile}`)   [documented C11]
 *
 * `blockIndex` starts at 0 and increases until `length` bytes are produced, so any length up to
 * {@link MAX_DERIVE_BYTES} is a deterministic prefix of the same infinite stream (asking for 8 bytes
 * returns the first 8 of the 32 bytes you would get by asking for 32).
 *
 * The in-page twin of this module lives in `src/stealth/native.js` (`__fbStealth.sha256Hex` /
 * `__fbStealth.keyedHash`). It is synchronized separately because a Playwright `addInitScript`
 * cannot import Node builtins; the formats are intentionally independent (Node-side derivations
 * never need to match in-page ones, only to be stable).
 */
import crypto from 'node:crypto';

/** Identifier of the derivation scheme; bump only with a migration of persisted sessions. */
export const SEED_ALGORITHM = 'sha256-v1';

/** Prefix carried inside every preimage, so a hash can never be replayed into another scheme. */
const PREIMAGE_DOMAIN = 'fb-stealth/v1';

/** Upper bound for one deriveBytes() call: a spec guard, not a performance limit. */
export const MAX_DERIVE_BYTES = 4096;

/** Longest accepted seed or label. Seeds come from config (`fingerprint.seed`, <= 256 chars). */
export const MAX_SEED_LENGTH = 256;
export const MAX_LABEL_LENGTH = 256;

/**
 * Coerce a seed to its canonical string form.
 *
 * Numbers are accepted (a config may use `"seed": 42`) and are stringified the same way the config
 * validator does it, so `42` and `"42"` name the same session. Spaces are trimmed, because a hand
 * edited config file routinely carries a trailing newline inside the quotes.
 *
 * @param {unknown} seed
 * @param {string} [what] field name used in error messages
 * @returns {string}
 */
export function normalizeSeed(seed, what = 'seed') {
  if (typeof seed === 'number') {
    if (!Number.isFinite(seed)) {
      throw new TypeError(`${what} must be a finite number or a non-empty string`);
    }
    return String(seed);
  }
  if (typeof seed !== 'string') {
    throw new TypeError(`${what} must be a string or a number (got ${seed === null ? 'null' : typeof seed})`);
  }
  const text = seed.trim();
  if (text === '') {
    throw new TypeError(`${what} must not be empty`);
  }
  if (text.length > MAX_SEED_LENGTH) {
    throw new TypeError(`${what} must be at most ${MAX_SEED_LENGTH} characters`);
  }
  return text;
}

/**
 * True when a value can be used as a seed without throwing.
 * @param {unknown} seed
 * @returns {boolean}
 */
export function isSeedLike(seed) {
  try {
    normalizeSeed(seed);
    return true;
  } catch {
    return false;
  }
}

/**
 * Generate a fresh random seed (32 bytes -> 64 hex characters).
 *
 * Used exactly once per session, when `fingerprint.seed` is null: the session store persists it and
 * every later run reuses the persisted value, so the fingerprint never rotates mid-session.
 *
 * @param {number} [bytes] 16..64
 * @returns {string}
 */
export function randomSeed(bytes = 32) {
  const size = Number.isInteger(bytes) && bytes >= 16 && bytes <= 64 ? bytes : 32;
  return crypto.randomBytes(size).toString('hex');
}

/**
 * Normalize a derivation label.
 * @param {unknown} label
 * @returns {string}
 */
function normalizeLabel(label) {
  if (typeof label !== 'string') {
    throw new TypeError(`label must be a string (got ${label === null ? 'null' : typeof label})`);
  }
  const text = label.trim();
  if (text === '') throw new TypeError('label must not be empty');
  if (text.length > MAX_LABEL_LENGTH) {
    throw new TypeError(`label must be at most ${MAX_LABEL_LENGTH} characters`);
  }
  return text;
}

/**
 * Derive `length` bytes from `(seed, label)`.
 *
 * The result is stable across calls and processes and is a prefix-stable stream: requesting fewer
 * bytes never changes the leading bytes. Different labels or seeds produce unrelated output.
 *
 * @param {unknown} seed
 * @param {string} label
 * @param {number} length 0..{@link MAX_DERIVE_BYTES}
 * @returns {Buffer}
 */
export function deriveBytes(seed, label, length) {
  const normalizedSeed = normalizeSeed(seed);
  const normalizedLabel = normalizeLabel(label);
  if (!Number.isInteger(length) || length < 0 || length > MAX_DERIVE_BYTES) {
    throw new TypeError(`length must be an integer between 0 and ${MAX_DERIVE_BYTES} (got ${String(length)})`);
  }
  if (length === 0) return Buffer.alloc(0);
  const blocks = Math.ceil(length / 32);
  const parts = [];
  for (let block = 0; block < blocks; block += 1) {
    const preimage = JSON.stringify([PREIMAGE_DOMAIN, 'bytes', normalizedSeed, normalizedLabel, block]);
    parts.push(crypto.createHash('sha256').update(preimage, 'utf8').digest());
  }
  return Buffer.concat(parts, blocks * 32).subarray(0, length);
}

/**
 * Derive a 32-byte sub-seed as lowercase hex.
 *
 * This is the "one seed per purpose" primitive: `deriveSeed(sessionSeed, 'canvas')` gives the
 * canvas module a key that is unique to this session and cannot be confused with the WebGL or audio
 * key, while remaining reproducible from the session seed alone.
 *
 * @param {unknown} seed
 * @param {string} label
 * @returns {string} 64 lowercase hex characters
 */
export function deriveSeed(seed, label) {
  return deriveBytes(seed, label, 32).toString('hex');
}

/**
 * Derive an integer in `[min, max]`.
 *
 * Defaults to the full unsigned 32-bit range, which is the natural width for seeds handed to the
 * in-page PRNG (`__fbStealth.keyedHash`). For a range, the 32-bit value is scaled into the range, so
 * the distribution is uniform to within one part in 2^32.
 *
 * @param {unknown} seed
 * @param {string} label
 * @param {{ min?: number, max?: number }} [options]
 * @returns {number}
 */
export function deriveInt(seed, label, { min = 0, max = 0xffffffff } = {}) {
  const normalizedSeed = normalizeSeed(seed);
  const normalizedLabel = normalizeLabel(label);
  if (!Number.isInteger(min) || !Number.isInteger(max)) {
    throw new TypeError('min and max must be integers');
  }
  if (min > max) {
    throw new RangeError(`min (${min}) must not be greater than max (${max})`);
  }
  if (min < Number.MIN_SAFE_INTEGER || max > Number.MAX_SAFE_INTEGER) {
    throw new RangeError('min and max must be safe integers');
  }
  const preimage = JSON.stringify([PREIMAGE_DOMAIN, 'int', normalizedSeed, normalizedLabel]);
  const digest = crypto.createHash('sha256').update(preimage, 'utf8').digest();
  const word = digest.readUInt32BE(0);
  if (min === 0 && max === 0xffffffff) return word;
  const span = max - min + 1;
  return min + Math.floor((word / 0x100000000) * span);
}

/**
 * Derive a float in `[0, 1)` (53-bit resolution) — handy for jitter and noise amplitudes.
 *
 * @param {unknown} seed
 * @param {string} label
 * @returns {number}
 */
export function deriveFloat(seed, label) {
  const normalizedSeed = normalizeSeed(seed);
  const normalizedLabel = normalizeLabel(label);
  const preimage = JSON.stringify([PREIMAGE_DOMAIN, 'float', normalizedSeed, normalizedLabel]);
  const digest = crypto.createHash('sha256').update(preimage, 'utf8').digest();
  const high = digest.readUInt32BE(0) >>> 5; // 27 bits
  const low = digest.readUInt32BE(4) >>> 6; // 26 bits
  return (high * 67108864 + low) / 9007199254740992; // / 2^53
}

// -------------------------------------------------------------------------------------------------
// fingerprint + session identity (C11)
// -------------------------------------------------------------------------------------------------

const FINGERPRINT_BOOL_KEYS = Object.freeze([
  'canvasNoise',
  'audioNoise',
  'webglMask',
  'webrtcShield',
  'baseHardening',
]);

const FINGERPRINT_DEFAULTS = Object.freeze({
  gpuProfile: 'nvidia',
  seed: null,
  userAgent: null,
  platform: 'Win32',
  languages: Object.freeze(['en-US', 'en']),
  locale: 'en-US',
  timezone: null,
  hardwareConcurrency: 8,
  deviceMemory: 8,
  screen: Object.freeze({ width: 1920, height: 1080, colorDepth: 24, devicePixelRatio: 1 }),
});

function asList(value, fallback) {
  if (!Array.isArray(value) || value.length === 0) return [...fallback];
  return value.map((entry) => String(entry));
}

/**
 * Canonical, order-stable view of a fingerprint config.
 *
 * Only identity-bearing fields are included: the ones that change what a detector observes. Unknown
 * extras are dropped on purpose, so adding a cosmetic key to the config cannot silently rotate a
 * session, while changing anything an observer can see always does.
 *
 * @param {object|null|undefined} fingerprint
 * @returns {object}
 */
export function canonicalFingerprint(fingerprint) {
  const source = fingerprint && typeof fingerprint === 'object' ? fingerprint : {};
  const pickBool = (key) => (typeof source[key] === 'boolean' ? source[key] : true);
  const screenSource = source.screen && typeof source.screen === 'object' ? source.screen : {};
  const screenDefaults = FINGERPRINT_DEFAULTS.screen;
  return {
    baseHardening: pickBool('baseHardening'),
    canvasNoise: pickBool('canvasNoise'),
    deviceMemory: Number.isInteger(source.deviceMemory) ? source.deviceMemory : FINGERPRINT_DEFAULTS.deviceMemory,
    audioNoise: pickBool('audioNoise'),
    gpuProfile:
      typeof source.gpuProfile === 'string' && source.gpuProfile !== ''
        ? source.gpuProfile
        : FINGERPRINT_DEFAULTS.gpuProfile,
    hardwareConcurrency: Number.isInteger(source.hardwareConcurrency)
      ? source.hardwareConcurrency
      : FINGERPRINT_DEFAULTS.hardwareConcurrency,
    languages: asList(source.languages, FINGERPRINT_DEFAULTS.languages),
    locale: typeof source.locale === 'string' && source.locale !== '' ? source.locale : FINGERPRINT_DEFAULTS.locale,
    platform: typeof source.platform === 'string' && source.platform !== '' ? source.platform : FINGERPRINT_DEFAULTS.platform,
    screen: {
      width: Number.isFinite(screenSource.width) ? screenSource.width : screenDefaults.width,
      height: Number.isFinite(screenSource.height) ? screenSource.height : screenDefaults.height,
      colorDepth: Number.isFinite(screenSource.colorDepth) ? screenSource.colorDepth : screenDefaults.colorDepth,
      devicePixelRatio: Number.isFinite(screenSource.devicePixelRatio)
        ? screenSource.devicePixelRatio
        : screenDefaults.devicePixelRatio,
    },
    seed: source.seed === undefined || source.seed === null ? null : normalizeSeed(source.seed, 'fingerprint.seed'),
    timezone: typeof source.timezone === 'string' && source.timezone !== '' ? source.timezone : null,
    userAgent: typeof source.userAgent === 'string' && source.userAgent !== '' ? source.userAgent : null,
    webglMask: pickBool('webglMask'),
    webrtcShield: pickBool('webrtcShield'),
  };
}

/**
 * Stable hash of a fingerprint *including its seed*.
 *
 * Two calls with the same effective fingerprint return the same string; changing the seed, the GPU
 * profile, the UA or any other observed field changes it. The session store compares this value to
 * decide between "reuse the persisted session" and "the operator edited the profile, rotate".
 *
 * @param {object|null|undefined} fingerprint
 * @returns {string} 64 lowercase hex characters
 */
export function computeFingerprintHash(fingerprint) {
  const canonical = canonicalFingerprint(fingerprint);
  const preimage = JSON.stringify([PREIMAGE_DOMAIN, 'fingerprint', canonical]);
  return crypto.createHash('sha256').update(preimage, 'utf8').digest('hex');
}

/**
 * Session identifier per contract C11: first 16 hex of
 * `sha256(`${profile}|${proxyServer}|${seed}|${gpuProfile}`)`.
 *
 * An absent proxy is the empty string, so a profile that gains or loses a proxy gets a new session
 * id (different egress IP means a different observable identity).
 *
 * @param {{ profile: string, proxyServer?: string|null, seed: string, gpuProfile: string }} parts
 * @returns {string} 16 lowercase hex characters
 */
export function computeSessionId({ profile, proxyServer = null, seed, gpuProfile = 'nvidia' } = {}) {
  const name = typeof profile === 'string' ? profile.trim() : '';
  if (name === '') throw new TypeError('profile is required to compute a session id');
  const proxy = typeof proxyServer === 'string' ? proxyServer.trim() : '';
  const seedText = normalizeSeed(seed, 'session seed');
  const gpu = typeof gpuProfile === 'string' && gpuProfile !== '' ? gpuProfile : 'nvidia';
  const preimage = `${name}|${proxy}|${seedText}|${gpu}`;
  return crypto.createHash('sha256').update(preimage, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Every fingerprint identity field, exposed for the manager's context builder and for tests.
 * @returns {readonly string[]}
 */
export function fingerprintIdentityKeys() {
  return Object.freeze([
    'gpuProfile',
    'seed',
    ...FINGERPRINT_BOOL_KEYS,
    'userAgent',
    'platform',
    'languages',
    'locale',
    'timezone',
    'hardwareConcurrency',
    'deviceMemory',
    'screen',
  ]);
}

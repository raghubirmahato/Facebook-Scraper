/**
 * The single definition of the in-page stealth kernel, `window.__fbStealth` (contract C3).
 *
 * Why a source string and not an import
 * -------------------------------------
 * Playwright's `context.addInitScript({content})` runs a *string* before any page script, in a scope
 * that cannot `import` Node builtins. So exactly one function — {@link installFbStealthNative} —
 * holds the whole in-page implementation, and every consumer (this module, the stealth manager and
 * the five injection modules) compiles from its `Function.prototype.toString()` source. There is
 * therefore one implementation of sha256, one native-code preservation helper and one patch registry
 * per page: no module can drift from another.
 *
 * What the kernel provides to every injection module
 * --------------------------------------------------
 * | member | purpose |
 * |---|---|
 * | `sha256Hex(str)` | synchronous pure-JS SHA-256, lowercase hex |
 * | `keyedHash(seedString, intParts, wordCount?)` | deterministic `Uint32Array` words keyed by a seed and integer coordinates |
 * | `stream(seedString, intParts)` | fast deterministic xorshift128 stream seeded from `keyedHash` (`u32`/`float`/`int`/`byte`) |
 * | `patch(target, name, value, opts?)` | define a property, preserving enumerability, hiding the source |
 * | `patchMethod(target, name, factory, opts?)` | wrap an existing method, passing it the original, hiding the source |
 * | `defineGetter(target, name, getter, opts?)` | install an accessor (navigator/screen style), hiding the source |
 * | `hideSource(fn, name)` | register the fake `function <name>() { [native code] }` source |
 * | `applied(label)` / `markApplied(label)` / `appliedCount()` / `appliedLabels()` | idempotency registry |
 * | `error(label, err)` / `errors` | failure ledger, so a module that throws is visible in `stealth:check` |
 * | `enabled(label)` | honours `options.modules` |
 * | `ctx` | the frozen per-session context (seed, GPU profile, UA, screen, allowed public IPs, ...) |
 *
 * Concealment
 * -----------
 * The kernel is installed as a **non-enumerable, non-writable, non-configurable** own property of
 * `window`, and it is filtered out of `Object.getOwnPropertyNames`, `Reflect.ownKeys`,
 * `Object.getOwnPropertyDescriptor`, `Object.getOwnPropertyDescriptors` and `Object.hasOwn` so a
 * "diff the globals before and after" probe sees nothing. It cannot hide from a direct
 * `'__fbStealth' in window` check — JavaScript offers no hook for the `in` operator — which is
 * documented as residual risk in the README's limitations. Behaviour is idempotent: a second
 * injection of the same source returns early and leaves the first kernel (and its patch registry)
 * intact.
 */

/**
 * In-page installer. Self-contained by contract: it must never reference anything outside its own
 * body, because only its source text travels into the page.
 *
 * @param {object} options per-session context supplied by the stealth manager
 */
function installFbStealthNative(options) {
  'use strict';

  var KEY = '__fbStealth';
  var MARKER = 'fb-stealth/kernel/1';
  var root = typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : null;
  if (!root) return;

  // --- idempotency: a second addInitScript injection must not re-patch anything -------------------
  var existingKernel = null;
  try {
    existingKernel = root[KEY];
  } catch (err) {
    existingKernel = null;
  }
  if (existingKernel && existingKernel.__marker === MARKER) return;

  var opts = options && typeof options === 'object' ? options : {};

  // --- SHA-256 (FIPS 180-4) ----------------------------------------------------------------------
  var K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  var H0 = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];

  /** UTF-8 encode a string into a byte array (TextEncoder when present, manual fallback otherwise). */
  function utf8Bytes(input) {
    var text = typeof input === 'string' ? input : String(input);
    if (typeof TextEncoder === 'function') {
      return new TextEncoder().encode(text);
    }
    var out = [];
    for (var i = 0; i < text.length; i += 1) {
      var code = text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        var next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          i += 1;
        }
      }
      if (code < 0x80) {
        out.push(code);
      } else if (code < 0x800) {
        out.push(0xc0 | (code >> 6), 0x80 | (code & 63));
      } else if (code < 0x10000) {
        out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
      } else {
        out.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 63),
          0x80 | ((code >> 6) & 63),
          0x80 | (code & 63),
        );
      }
    }
    return new Uint8Array(out);
  }

  /** SHA-256 of a byte array -> 8 big-endian words as a Uint32Array. */
  function sha256Words(bytes) {
    var length = bytes.length;
    var bitHigh = Math.floor(length / 536870912); // length * 8 / 2^32
    var bitLow = (length << 3) >>> 0;
    var paddedLength = ((length + 9 + 63) >> 6) << 6;
    var buffer = new Uint8Array(paddedLength);
    buffer.set(bytes);
    buffer[length] = 0x80;
    var view = new DataView(buffer.buffer);
    view.setUint32(paddedLength - 8, bitHigh);
    view.setUint32(paddedLength - 4, bitLow);

    var H = H0.slice(0);
    var W = new Uint32Array(64);
    var offsets;
    for (offsets = 0; offsets < paddedLength; offsets += 64) {
      var t;
      for (t = 0; t < 16; t += 1) W[t] = view.getUint32(offsets + t * 4);
      for (t = 16; t < 64; t += 1) {
        var w15 = W[t - 15];
        var w2 = W[t - 2];
        var s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
        var s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
        W[t] = (s0 + W[t - 16] + s1 + W[t - 7]) >>> 0;
      }
      var a = H[0];
      var b = H[1];
      var c = H[2];
      var d = H[3];
      var e = H[4];
      var f = H[5];
      var g = H[6];
      var h = H[7];
      for (t = 0; t < 64; t += 1) {
        var S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        var ch = (e & f) ^ (~e & g);
        var temp1 = (h + S1 + ch + K[t] + W[t]) >>> 0;
        var S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var temp2 = (S0 + maj) >>> 0;
        h = g;
        g = f;
        f = e;
        e = (d + temp1) >>> 0;
        d = c;
        c = b;
        b = a;
        a = (temp1 + temp2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0;
      H[1] = (H[1] + b) >>> 0;
      H[2] = (H[2] + c) >>> 0;
      H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0;
      H[5] = (H[5] + f) >>> 0;
      H[6] = (H[6] + g) >>> 0;
      H[7] = (H[7] + h) >>> 0;
    }
    return new Uint32Array(H);
  }

  var HEX = '0123456789abcdef';
  function wordsToHex(words) {
    var out = '';
    for (var i = 0; i < words.length; i += 1) {
      var word = words[i];
      out +=
        HEX[(word >>> 28) & 15] +
        HEX[(word >>> 24) & 15] +
        HEX[(word >>> 20) & 15] +
        HEX[(word >>> 16) & 15] +
        HEX[(word >>> 12) & 15] +
        HEX[(word >>> 8) & 15] +
        HEX[(word >>> 4) & 15] +
        HEX[word & 15];
    }
    return out;
  }

  /** Bounded cache: identical re-hashes are the common case (canvas re-reads the same content). */
  var hashCache = Object.create(null);
  var hashCacheKeys = [];
  var HASH_CACHE_LIMIT = 512;

  function sha256Hex(input) {
    var text = typeof input === 'string' ? input : String(input);
    var cached = hashCache[text];
    if (cached !== undefined) return cached;
    var digest = wordsToHex(sha256Words(utf8Bytes(text)));
    if (hashCacheKeys.length >= HASH_CACHE_LIMIT) {
      var evicted = hashCacheKeys.shift();
      delete hashCache[evicted];
    }
    hashCache[text] = digest;
    hashCacheKeys.push(text);
    return digest;
  }

  function toU32(value) {
    var number = Number(value);
    if (!isFinite(number)) return 0;
    return number >>> 0;
  }

  /**
   * Deterministic keyed hash: `Uint32Array` of `wordCount` words derived from a seed string and
   * integer coordinates. Same inputs always produce the same words; different coordinates produce
   * unrelated words. Word count defaults to 8 (one full SHA-256 digest).
   */
  function keyedHash(seedString, intParts, wordCount) {
    var seed = typeof seedString === 'string' ? seedString : String(seedString);
    var parts = [];
    if (typeof intParts === 'number') {
      parts.push(toU32(intParts));
    } else if (intParts && typeof intParts.length === 'number') {
      for (var i = 0; i < intParts.length; i += 1) parts.push(toU32(intParts[i]));
    }
    var wanted = wordCount === undefined || wordCount === null ? 8 : Math.floor(Number(wordCount));
    if (!isFinite(wanted)) wanted = 8;
    wanted = Math.max(1, Math.min(64, wanted));
    var out = new Uint32Array(wanted);
    var produced = 0;
    var block = 0;
    while (produced < wanted) {
      var preimage = JSON.stringify(['fb-stealth/inpage/v1', 'keyed', seed, parts, block]);
      var digest = sha256Words(utf8Bytes(preimage));
      for (var w = 0; w < 8 && produced < wanted; w += 1, produced += 1) out[produced] = digest[w];
      block += 1;
    }
    return out;
  }

  /**
   * Fast deterministic pseudo-random stream seeded through {@link keyedHash}.
   *
   * Canvas/audio noise needs a value per pixel or per sample, and one SHA-256 per value would cost
   * hundreds of milliseconds per canvas read. A xorshift128 stream seeded from four keyed words is
   * equally deterministic (same seed -> same sequence) at a cost of a few nanoseconds per value.
   */
  function stream(seedString, intParts) {
    var words = keyedHash(seedString, intParts, 4);
    var s0 = words[0];
    var s1 = words[1];
    var s2 = words[2];
    var s3 = words[3];
    if ((s0 | s1 | s2 | s3) === 0) s0 = 0x9e3779b9;
    function u32() {
      var shifted = (s1 << 9) >>> 0;
      s2 = (s2 ^ s0) >>> 0;
      s3 = (s3 ^ s1) >>> 0;
      s1 = (s1 ^ s2) >>> 0;
      s0 = (s0 ^ s3) >>> 0;
      s2 = (s2 ^ shifted) >>> 0;
      s3 = ((s3 << 11) | (s3 >>> 21)) >>> 0;
      return (s0 + s3) >>> 0;
    }
    return {
      u32: u32,
      float: function () {
        return u32() / 4294967296;
      },
      int: function (min, max) {
        var low = Math.ceil(Number(min));
        var high = Math.floor(Number(max));
        if (!isFinite(low) || !isFinite(high) || high < low) return low || 0;
        var span = high - low + 1;
        if (span > 4294967296) return low + Math.floor((u32() / 4294967296) * span);
        return low + (u32() % span);
      },
      byte: function () {
        return u32() & 0xff;
      },
    };
  }

  // --- patch registry ---------------------------------------------------------------------------
  var appliedLabels = [];
  var errors = [];
  var ERROR_LIMIT = 50;

  function applied(label) {
    for (var i = 0; i < appliedLabels.length; i += 1) {
      if (appliedLabels[i] === label) return true;
    }
    return false;
  }

  function markApplied(label) {
    if (!applied(label)) appliedLabels.push(label);
    return true;
  }

  function appliedCount() {
    return appliedLabels.length;
  }

  function appliedLabelsCopy() {
    return appliedLabels.slice(0);
  }

  function recordError(label, error) {
    if (errors.length >= ERROR_LIMIT) return;
    var message;
    try {
      message = error && error.message ? String(error.message) : String(error);
    } catch (err) {
      message = '<unstringifiable error>';
    }
    errors.push({ label: String(label), message: message });
  }

  // --- native-code preservation -----------------------------------------------------------------
  // One WeakMap from every patched function to the source a detector must see. `toString` itself is
  // registered, so `Function.prototype.toString.toString()` is also native-looking.
  var fakeSources = typeof WeakMap === 'function' ? new WeakMap() : null;
  var patchedOriginals = typeof WeakMap === 'function' ? new WeakMap() : null;
  var nativeToString = Function.prototype.toString;

  function hideSource(fn, name) {
    if (typeof fn !== 'function' || !fakeSources) return fn;
    var label = typeof name === 'string' && name !== '' ? name : typeof fn.name === 'string' ? fn.name : '';
    try {
      fakeSources.set(fn, 'function ' + label + '() { [native code] }');
    } catch (err) {
      /* a frozen function cannot be registered; the caller sees the real source and must care */
    }
    return fn;
  }

  function sourceOf(fn) {
    if (typeof fn !== 'function' || !fakeSources) return null;
    return fakeSources.get(fn) || null;
  }

  // Method shorthand has no own `prototype`, exactly like a builtin, which keeps
  // Object.getOwnPropertyNames(Function.prototype.toString) === ['length','name'].
  var toStringPatch = {
    toString() {
      if (typeof this === 'function') {
        var fake = fakeSources ? fakeSources.get(this) : undefined;
        if (typeof fake === 'string') return fake;
      }
      return nativeToString.call(this);
    },
  }.toString;
  hideSource(toStringPatch, 'toString');
  Object.defineProperty(Function.prototype, 'toString', {
    value: toStringPatch,
    writable: true,
    enumerable: false,
    configurable: true,
  });

  /** Replace a property, keeping it as invisible as the original and hiding the new source. */
  function patch(target, name, value, options) {
    var settings = options && typeof options === 'object' ? options : {};
    if (!target) return null;
    var previous = Object.getOwnPropertyDescriptor(target, name);
    if (typeof value === 'function') {
      hideSource(value, typeof settings.as === 'string' ? settings.as : name);
    }
    Object.defineProperty(target, name, {
      value: value,
      writable: settings.writable === undefined ? true : !!settings.writable,
      enumerable: settings.enumerable === undefined ? (previous ? !!previous.enumerable : true) : !!settings.enumerable,
      configurable: settings.configurable === undefined ? true : !!settings.configurable,
    });
    return previous ? ('value' in previous ? previous.value : previous.get) : undefined;
  }

  /**
   * Wrap an existing method. `factory(original)` must return the replacement; the original is also
   * recorded so `isPatched()` can tell a wrapper from a native function.
   */
  function patchMethod(target, name, factory, options) {
    if (!target) return null;
    var previous = Object.getOwnPropertyDescriptor(target, name);
    if (!previous || typeof previous.value !== 'function') return null;
    if (previous.get) return null;
    var replacement = factory(previous.value);
    if (typeof replacement !== 'function') return null;
    patch(target, name, replacement, options);
    if (patchedOriginals) patchedOriginals.set(replacement, previous.value);
    return previous.value;
  }

  /** Install an accessor (navigator/screen style), hiding the getter's source. */
  function defineGetter(target, name, getter, options) {
    var settings = options && typeof options === 'object' ? options : {};
    if (!target) return null;
    var previous = Object.getOwnPropertyDescriptor(target, name);
    if (typeof getter === 'function') {
      hideSource(getter, typeof settings.as === 'string' ? settings.as : name);
    }
    Object.defineProperty(target, name, {
      get: getter,
      set: settings.set || (previous ? previous.set : undefined),
      enumerable: settings.enumerable === undefined ? (previous ? !!previous.enumerable : true) : !!settings.enumerable,
      configurable: true,
    });
    return previous ? previous.get || previous.value : undefined;
  }

  function isPatched(fn) {
    return !!(patchedOriginals && typeof fn === 'function' && patchedOriginals.has(fn));
  }

  // --- module selection -------------------------------------------------------------------------
  var enabledModules = null;
  if (opts.modules && typeof opts.modules.length === 'number') {
    enabledModules = [];
    for (var m = 0; m < opts.modules.length; m += 1) enabledModules.push(String(opts.modules[m]));
  }
  function enabled(label) {
    if (!enabledModules) return true;
    for (var i = 0; i < enabledModules.length; i += 1) {
      if (enabledModules[i] === label) return true;
    }
    return false;
  }

  // --- concealment: our key must never show up in an enumeration probe ----------------------------
  function concealOn(target, name) {
    try {
      var original = Object.getOwnPropertyNames;
      var hidden = {
        getOwnPropertyNames(object) {
          var names = original(object);
          if (object !== root) return names;
          var filtered = [];
          for (var i = 0; i < names.length; i += 1) {
            if (names[i] !== name) filtered.push(names[i]);
          }
          return filtered;
        },
      }.getOwnPropertyNames;
      patch(Object, 'getOwnPropertyNames', hidden, { as: 'getOwnPropertyNames', enumerable: false });
    } catch (err) {
      /* best effort */
    }
    try {
      var reflectOwnKeys = Reflect.ownKeys;
      var hiddenOwnKeys = {
        ownKeys(object) {
          var names = reflectOwnKeys(object);
          if (object !== root) return names;
          var filtered = [];
          for (var i = 0; i < names.length; i += 1) {
            if (names[i] !== name) filtered.push(names[i]);
          }
          return filtered;
        },
      }.ownKeys;
      patch(Reflect, 'ownKeys', hiddenOwnKeys, { as: 'ownKeys', enumerable: false });
    } catch (err) {
      /* best effort */
    }
    try {
      var getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
      var hiddenDescriptor = {
        getOwnPropertyDescriptor(object, key) {
          if (object === root && key === name) return undefined;
          return getOwnPropertyDescriptor(object, key);
        },
      }.getOwnPropertyDescriptor;
      patch(Object, 'getOwnPropertyDescriptor', hiddenDescriptor, {
        as: 'getOwnPropertyDescriptor',
        enumerable: false,
      });
    } catch (err) {
      /* best effort */
    }
    try {
      var getOwnPropertyDescriptors = Object.getOwnPropertyDescriptors;
      var hiddenDescriptors = {
        getOwnPropertyDescriptors(object) {
          var map = getOwnPropertyDescriptors(object);
          if (object === root && map && typeof map === 'object') delete map[name];
          return map;
        },
      }.getOwnPropertyDescriptors;
      patch(Object, 'getOwnPropertyDescriptors', hiddenDescriptors, {
        as: 'getOwnPropertyDescriptors',
        enumerable: false,
      });
    } catch (err) {
      /* best effort */
    }
    try {
      var hasOwn = Object.hasOwn;
      if (typeof hasOwn === 'function') {
        var hiddenHasOwn = {
          hasOwn(object, key) {
            if (object === root && key === name) return false;
            return hasOwn(object, key);
          },
        }.hasOwn;
        patch(Object, 'hasOwn', hiddenHasOwn, { as: 'hasOwn', enumerable: false });
      }
    } catch (err) {
      /* best effort */
    }
  }

  // --- the kernel -------------------------------------------------------------------------------
  var api = {
    __marker: MARKER,
    version: 1,
    seed: typeof opts.seed === 'string' ? opts.seed : '',
    ctx: opts,
    modules: enabledModules,
    sha256Hex: sha256Hex,
    sha256Words: function (text) {
      return sha256Words(utf8Bytes(text));
    },
    keyedHash: keyedHash,
    stream: stream,
    utf8Bytes: utf8Bytes,
    patch: patch,
    patchMethod: patchMethod,
    defineGetter: defineGetter,
    hideSource: hideSource,
    sourceOf: sourceOf,
    isPatched: isPatched,
    applied: applied,
    markApplied: markApplied,
    appliedCount: appliedCount,
    appliedLabels: appliedLabelsCopy,
    enabled: enabled,
    errors: errors,
    error: recordError,
  };

  concealOn(root, KEY);

  // The kernel's own functions must look native too: if a detector ever learns the global's name,
  // `__fbStealth.patch.toString()` must not hand it our implementation.
  for (var apiKey in api) {
    if (typeof api[apiKey] === 'function') hideSource(api[apiKey], apiKey);
  }

  var installed = false;
  try {
    Object.defineProperty(root, KEY, {
      value: api,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    installed = true;
  } catch (err) {
    installed = false;
  }
  if (!installed) {
    // Something already owns the key and refuses redefinition. Never leave the page half-patched.
    try {
      Object.defineProperty(root, KEY, { value: api, writable: false, enumerable: false, configurable: true });
      installed = true;
    } catch (err) {
      installed = false;
    }
  }
}

/**
 * `installFbStealthNative` compiled to a source string. Kept as the raw function body so the
 * manager can prepend it to every composed script exactly once.
 */
export const NATIVE_INSTALLER_SOURCE = `(${installFbStealthNative.toString()})`;

/** Marker comment the manager puts before the kernel, used for ordering assertions in tests. */
export const NATIVE_SECTION_MARKER = '/*@stealth-native*/';

/** Value of `window.__fbStealth.__marker`. */
export const STEALTH_KERNEL_MARKER = 'fb-stealth/kernel/1';

/** Global name owned by the kernel. */
export const STEALTH_GLOBAL = '__fbStealth';

/**
 * Serialize a context into a page-safe literal.
 *
 * The context crosses into the page as JSON, so anything non-serializable is dropped rather than
 * silently becoming `null` on one side and an object on the other.
 *
 * @param {object} ctx
 * @returns {string}
 */
export function contextLiteral(ctx) {
  return JSON.stringify(ctx ?? {}, (_key, value) => (value === undefined ? null : value));
}

/**
 * Build the native section of a composed stealth script.
 *
 * @param {object} ctx per-session context
 * @returns {string}
 */
export function buildNativeSource(ctx) {
  return [
    NATIVE_SECTION_MARKER,
    ';(function () {',
    '  try {',
    `    ${NATIVE_INSTALLER_SOURCE}(${contextLiteral(ctx)});`,
    '  } catch (err) {',
    '    /* a kernel failure must not abort the remaining init scripts */',
    '  }',
    '})();',
  ].join('\n');
}

/** Expose the raw installer function for tests that want to inspect or call it directly. */
export const installNativeFn = installFbStealthNative;

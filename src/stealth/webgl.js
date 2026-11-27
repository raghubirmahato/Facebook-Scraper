/**
 * WebGL fingerprint masking (contract C2, order 30).
 *
 * What a detector reads from WebGL
 * --------------------------------
 * A headless Chromium renders WebGL through SwiftShader, so the two values every anti-bot script
 * samples are damning:
 *
 *     gl.getParameter(ext.UNMASKED_VENDOR_WEBGL)   -> "Google Inc. (Google)"
 *     gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) -> "ANGLE (Google, Vulkan 1.3.0
 *                                                     (SwiftShader Device (Subzero) (0x0000C0DE)),
 *                                                     SwiftShader driver)"
 *
 * (measured on this host with chromium-1255). The generic `VENDOR`/`RENDERER`/`VERSION`/
 * `SHADING_LANGUAGE_VERSION` strings are sampled too, both as a cheap fingerprint and as a
 * coherence check against the unmasked pair. This module replaces all six values with a hardware
 * profile and leaves everything else untouched.
 *
 * How the patch is built
 * ----------------------
 * `buildSource(ctx)` returns JavaScript *statements*, never a function declaration. The stealth
 * manager ({@link module:src/stealth/manager.js}) wraps them in a guarded IIFE whose scope already
 * holds `S` (the `window.__fbStealth` kernel, contract C3) and `ctx` (the frozen per-session
 * context). The wrapper owns the `applied('webgl')` / `enabled('webgl')` / `markApplied('webgl')`
 * guards, so this module must NOT re-check `applied('webgl')` (the label is already marked before
 * the body runs). Its own idempotency guard is stronger and per-prototype: the kernel records every
 * function `patchMethod` wrapped, so a prototype whose `getParameter` is already one of ours is
 * skipped instead of being wrapped twice.
 *
 * Both `WebGLRenderingContext.prototype` and `WebGL2RenderingContext.prototype` are patched
 * separately. On this host they are unrelated prototypes (not a chain: `Object.getPrototypeOf(
 * WebGL2RenderingContext.prototype) !== WebGLRenderingContext.prototype`) and each has its own
 * `getParameter`/`getExtension` data property. A WebGL1 patch is also brand-checked: calling
 * `WebGLRenderingContext.prototype.getParameter` with a WebGL2 receiver must keep throwing the
 * native `TypeError`, and vice versa.
 *
 * Value table (identical on both context versions except VERSION/GLSL)
 * -------------------------------------------------------------------
 * | pname | WebGL1 | WebGL2 |
 * |---|---|---|
 * | 0x1F00 VENDOR | `WebGL` | `WebGL` |
 * | 0x1F01 RENDERER | `WebGL` | `WebGL` |
 * | 0x1F02 VERSION | `WebGL 1.0 (OpenGL ES 2.0 Chromium)` | `WebGL 2.0 (OpenGL ES 3.0 Chromium)` |
 * | 0x8B8C SHADING_LANGUAGE_VERSION | `WebGL GLSL ES 1.0 (OpenGL ES GLSL ES 1.0 Chromium)` | `WebGL GLSL ES 3.00 (OpenGL ES GLSL ES 3.0 Chromium)` |
 * | 0x9245 UNMASKED_VENDOR_WEBGL | profile vendor | profile vendor |
 * | 0x9246 UNMASKED_RENDERER_WEBGL | profile renderer | profile renderer |
 *
 * Profiles ({@link WEBGL_GPU_PROFILES}): NVIDIA / Intel / Apple. Each profile names its vendor and
 * two renderers; the session seed picks one renderer through the kernel's deterministic stream
 * (`S.stream(seed, [salt]).int(0, 1)`), so a given session always reports the same GPU and two
 * sessions with the same seed are indistinguishable, while different sessions can differ. That
 * choice is stable for the whole session — the fingerprint is never re-rolled per page.
 *
 * Coherence details measured on chromium-1255 (and reproduced here on purpose)
 * ---------------------------------------------------------------------------
 * - `getExtension` in Blink matches extension names **case-insensitively** (`'webgl_debug_renderer_info'`
 *   returns the same object as `'WEBGL_debug_renderer_info'`), so the mask matches the lowercased
 *   name. Returning the real object for a lowercase lookup would be an immediate inconsistency.
 * - The debug-renderer-info object is a WebIDL interface instance: its constants
 *   (`UNMASKED_VENDOR_WEBGL: 37445`, `UNMASKED_RENDERER_WEBGL: 37446`) live on a shared prototype,
 *   not as own properties (`Object.getOwnPropertyNames(ext) === []`, `JSON.stringify(ext) === '{}'`,
 *   `Object.prototype.toString.call(ext) === '[object WebGLDebugRendererInfo]'`). The masked object
 *   reproduces that shape exactly and is cached per context, like the real one.
 * - `getParameter` converts its argument with WebIDL `unsigned long` semantics. A naive
 *   `pname === 0x9246` comparison would therefore leak the real renderer for `getParameter('37446')`
 *   or `getParameter(37446.9)`; this module's masking goes through the same conversion.
 *   `null`/`undefined`/`NaN` become 0, negative values wrap, and a `BigInt` or `Symbol` keeps
 *   throwing the native `TypeError` because the call is delegated to the original.
 * - `getSupportedExtensions()` is deliberately NOT patched: extension *names* carry no driver string,
 *   and every extra patched surface is another difference a detector can find. It is not extended
 *   either, so the debug extension stays listed exactly as the browser reports it.
 *
 * Deliberate deviations (documented, not accidental)
 * -------------------------------------------------
 * - Native Chromium returns `null` for 0x9245/0x9246 until `WEBGL_debug_renderer_info` has been
 *   enabled. This suite answers the masked strings unconditionally, because a detector that reads
 *   them without enabling the extension must still see the profile, not SwiftShader.
 * - Native Chromium reports `VENDOR: 'WebKit'` / `RENDERER: 'WebKit WebGL'`. The acceptance contract
 *   for this mission fixes both to `'WebGL'`; that is what is returned.
 *
 * Residual risk
 * -------------
 * `Function.prototype.toString` concealment (kernel), property attributes, function `name`/`length`
 * and the per-context extension object identity are preserved, but a detector can still compare a
 * whole WebGL parameter surface against a known-GPU baseline (SwiftShader's numeric limits do not
 * become an RTX 4060's), and `'__fbStealth' in window` remains observable by design (see the kernel
 * documentation). Masking strings does not change what the rasteriser actually does.
 */

/** Module name registered with the stealth manager. */
export const WEBGL_MODULE_LABEL = 'webgl';

/** Execution order from contract C2 (after base hardening, before canvas/audio/webrtc). */
export const WEBGL_MODULE_ORDER = 30;

/** The GLenum values this module intercepts, exposed for tests and `stealth:check`. */
export const WEBGL_CONSTANTS = Object.freeze({
  VENDOR: 0x1f00,
  RENDERER: 0x1f01,
  VERSION: 0x1f02,
  SHADING_LANGUAGE_VERSION: 0x8b8c,
  UNMASKED_VENDOR_WEBGL: 0x9245,
  UNMASKED_RENDERER_WEBGL: 0x9246,
});

/** The masked strings that do not depend on the hardware profile. */
export const WEBGL_MASK_STRINGS = Object.freeze({
  vendor: 'WebGL',
  renderer: 'WebGL',
  versionWebgl1: 'WebGL 1.0 (OpenGL ES 2.0 Chromium)',
  versionWebgl2: 'WebGL 2.0 (OpenGL ES 3.0 Chromium)',
  shadingLanguageWebgl1: 'WebGL GLSL ES 1.0 (OpenGL ES GLSL ES 1.0 Chromium)',
  shadingLanguageWebgl2: 'WebGL GLSL ES 3.00 (OpenGL ES GLSL ES 3.0 Chromium)',
});

/**
 * Hardware profiles. `renderers[0]` is the canonical device; the session seed may select any entry,
 * so never test that a specific entry is always reported — test that it is one of them.
 */
export const WEBGL_GPU_PROFILES = Object.freeze({
  nvidia: Object.freeze({
    vendor: 'NVIDIA Corporation',
    renderers: Object.freeze(['NVIDIA GeForce RTX 4060', 'NVIDIA GeForce RTX 3060']),
  }),
  intel: Object.freeze({
    vendor: 'Intel Inc.',
    renderers: Object.freeze(['Intel(R) Iris(R) Xe Graphics', 'Intel(R) UHD Graphics 630']),
  }),
  apple: Object.freeze({
    vendor: 'Apple Inc.',
    renderers: Object.freeze(['Apple M2', 'Apple M3 GPU']),
  }),
});

/** Domain separation for the seed -> renderer-variant choice (must never change per session). */
export const WEBGL_RENDER_SALT = 0x57474c31;

/**
 * Every string any anti-detect suite is expected to keep out of the WebGL surface. A failed
 * injection shows up here, and `stealth:check` asserts it over the same probe set.
 */
export const WEBGL_FORBIDDEN_PATTERN = /Google|SwiftShader|llvmpipe|ANGLE \(Google|Mesa/i;

/**
 * GLenums the browser report covers: the four generic strings, the two unmasked values and a broad
 * sample of numeric limits (a real driver's numbers are part of the fingerprint too, and reading
 * them is what a fingerprinting script does). Values are read with the debug extension enabled so
 * the scan cannot pass vacuously on a `null`.
 */
export const WEBGL_PROBE_PNAMES = Object.freeze([
  Object.freeze({ name: 'VENDOR', pname: 0x1f00 }),
  Object.freeze({ name: 'RENDERER', pname: 0x1f01 }),
  Object.freeze({ name: 'VERSION', pname: 0x1f02 }),
  Object.freeze({ name: 'SHADING_LANGUAGE_VERSION', pname: 0x8b8c }),
  Object.freeze({ name: 'UNMASKED_VENDOR_WEBGL', pname: 0x9245 }),
  Object.freeze({ name: 'UNMASKED_RENDERER_WEBGL', pname: 0x9246 }),
  Object.freeze({ name: 'MAX_TEXTURE_SIZE', pname: 0x0d33 }),
  Object.freeze({ name: 'MAX_VIEWPORT_DIMS', pname: 0x0d3a }),
  Object.freeze({ name: 'SUBPIXEL_BITS', pname: 0x0d50 }),
  Object.freeze({ name: 'RED_BITS', pname: 0x0d52 }),
  Object.freeze({ name: 'GREEN_BITS', pname: 0x0d53 }),
  Object.freeze({ name: 'BLUE_BITS', pname: 0x0d54 }),
  Object.freeze({ name: 'ALPHA_BITS', pname: 0x0d55 }),
  Object.freeze({ name: 'DEPTH_BITS', pname: 0x0d56 }),
  Object.freeze({ name: 'STENCIL_BITS', pname: 0x0d57 }),
  Object.freeze({ name: 'ALIASED_LINE_WIDTH_RANGE', pname: 0x846e }),
  Object.freeze({ name: 'ALIASED_POINT_SIZE_RANGE', pname: 0x846d }),
  Object.freeze({ name: 'MAX_CUBE_MAP_TEXTURE_SIZE', pname: 0x851c }),
  Object.freeze({ name: 'MAX_RENDERBUFFER_SIZE', pname: 0x84e8 }),
  Object.freeze({ name: 'MAX_VERTEX_ATTRIBS', pname: 0x8869 }),
  Object.freeze({ name: 'MAX_TEXTURE_IMAGE_UNITS', pname: 0x8872 }),
  Object.freeze({ name: 'MAX_VERTEX_TEXTURE_IMAGE_UNITS', pname: 0x8b4c }),
  Object.freeze({ name: 'MAX_COMBINED_TEXTURE_IMAGE_UNITS', pname: 0x8b4d }),
  Object.freeze({ name: 'MAX_VERTEX_UNIFORM_VECTORS', pname: 0x8dfb }),
  Object.freeze({ name: 'MAX_VARYING_VECTORS', pname: 0x8dfc }),
  Object.freeze({ name: 'MAX_FRAGMENT_UNIFORM_VECTORS', pname: 0x8dfd }),
  Object.freeze({ name: 'IMPLEMENTATION_COLOR_READ_FORMAT', pname: 0x8b9b }),
  Object.freeze({ name: 'IMPLEMENTATION_COLOR_READ_TYPE', pname: 0x8b9a }),
  Object.freeze({ name: 'MAX_TEXTURE_MAX_ANISOTROPY_EXT', pname: 0x84ff }),
  Object.freeze({ name: 'SAMPLE_BUFFERS', pname: 0x80a8 }),
  Object.freeze({ name: 'SAMPLES', pname: 0x80a9 }),
  Object.freeze({ name: 'MAX_ELEMENT_INDEX', pname: 0x8d6b }),
  Object.freeze({ name: 'MAX_DRAW_BUFFERS', pname: 0x8824 }),
  Object.freeze({ name: 'MAX_SAMPLES', pname: 0x8d57 }),
  Object.freeze({ name: 'FRAGMENT_SHADER_DERIVATIVE_HINT', pname: 0x8b8b }),
]);

/** Serialize the profile table into the exact literal the page will hold (stable key order). */
function profileTableLiteral() {
  const table = {};
  for (const [key, profile] of Object.entries(WEBGL_GPU_PROFILES)) {
    table[key] = { vendor: profile.vendor, renderers: [...profile.renderers] };
  }
  return JSON.stringify(table);
}

/**
 * Build the module's in-page statements.
 *
 * The body is context-independent on purpose: `ctx` reaches it at runtime through the manager's
 * IIFE argument, so the composed source (and `stealthScriptHash`) does not change when only the
 * profile changes, and no per-run value can drift into a cached script.
 *
 * @param {object} [ctx] the manager's session context (accepted for the module ABI; the values are
 *   read from the runtime `ctx` binding, not from this argument)
 * @returns {string} JavaScript statements, executed inside the manager's guarded IIFE
 */
export function buildWebglSource(ctx) { // eslint-disable-line no-unused-vars
  return `/*@webgl-mask*/
/* WebGL vendor/renderer masking: replaces the software-rasteriser fingerprint with a hardware profile.
   Runs inside the manager's guarded IIFE, so S (window.__fbStealth) and ctx already exist. */
var W_PROFILES = ${profileTableLiteral()};
var W_STR = ${JSON.stringify(WEBGL_MASK_STRINGS)};
var W_C = ${JSON.stringify(WEBGL_CONSTANTS)};
var W_SALT = ${WEBGL_RENDER_SALT};

if (typeof S !== 'object' || !S) return;
var W_FLAGS = ctx && typeof ctx === 'object' && ctx.flags ? ctx.flags : null;
if (W_FLAGS && W_FLAGS.webglMask === false) return;

/* --- profile + renderer variant, stable for the whole session ------------------------------- */
var W_PROFILE = W_PROFILES[ctx && typeof ctx.gpuProfile === 'string' ? ctx.gpuProfile : 'nvidia'] || W_PROFILES.nvidia;
var W_VENDOR = W_PROFILE.vendor;
var W_RENDERER = W_PROFILE.renderers[0];
if (W_PROFILE.renderers.length > 1) {
  try {
    var W_SEED = ctx && ctx.seed !== undefined && ctx.seed !== null ? String(ctx.seed) : '';
    W_RENDERER = W_PROFILE.renderers[S.stream(W_SEED, [W_SALT]).int(0, W_PROFILE.renderers.length - 1)];
  } catch (W_pickError) {
    W_RENDERER = W_PROFILE.renderers[0];
  }
}

/* --- WebIDL value conversions (mismatching these is itself a fingerprint) ------------------- */
function W_toPname(value) {
  var type = typeof value;
  if (type === 'bigint') throw new TypeError('Cannot convert a BigInt value to a number');
  if (type === 'symbol') throw new TypeError('Cannot convert a Symbol value to a number');
  var number = Number(value);
  if (number !== number || number === 1 / 0 || number === -1 / 0) return 0;
  return (number < 0 ? Math.ceil(number) : Math.floor(number)) >>> 0;
}

/* --- receiver brand check ------------------------------------------------------------------- */
/* Fast path: the receiver is an instance of this exact interface (not the other WebGL one).
   Slow path (cross-realm context handed to another realm's function): probe with a native
   getParameter, which throws "Illegal invocation" for anything that is not a live context. The
   probe value is discarded, so it can never leak the real driver string. */
function W_isBrand(self, Ctor, OtherCtor, probe) {
  try {
    if (typeof Ctor === 'function' && self instanceof Ctor) {
      if (!(typeof OtherCtor === 'function' && self instanceof OtherCtor)) return true;
    }
  } catch (W_instanceError) {
    /* a Proxy trap or a revoked realm: fall through to the native probe */
  }
  if (typeof probe !== 'function') return false;
  try {
    probe.call(self, W_C.VERSION);
    return true;
  } catch (W_probeError) {
    return false;
  }
}

/* --- WEBGL_debug_renderer_info object ------------------------------------------------------- */
/* Shape parity with the browser's WebIDL object: constants are (enumerable, read-only) properties
   of a prototype shared by every context in the document, the instance has no own properties, and
   Object.prototype.toString reports [object WebGLDebugRendererInfo]. */
var W_DEBUG_PROTO = null;
var W_DEBUG_CACHE = typeof WeakMap === 'function' ? new WeakMap() : null;

function W_buildDebugProto() {
  var proto = {};
  Object.defineProperty(proto, 'UNMASKED_VENDOR_WEBGL', {
    value: W_C.UNMASKED_VENDOR_WEBGL,
    writable: false,
    enumerable: true,
    configurable: false,
  });
  Object.defineProperty(proto, 'UNMASKED_RENDERER_WEBGL', {
    value: W_C.UNMASKED_RENDERER_WEBGL,
    writable: false,
    enumerable: true,
    configurable: false,
  });
  try {
    if (typeof Symbol === 'function' && Symbol.toStringTag) {
      Object.defineProperty(proto, Symbol.toStringTag, {
        value: 'WebGLDebugRendererInfo',
        writable: false,
        enumerable: false,
        configurable: true,
      });
    }
  } catch (W_tagError) {
    /* Symbol.toStringTag is cosmetic; never fail the module for it */
  }
  return proto;
}

function W_debugInfo(self) {
  if (W_DEBUG_CACHE) {
    var cached = W_DEBUG_CACHE.get(self);
    if (cached !== undefined) return cached;
  }
  if (W_DEBUG_PROTO === null) W_DEBUG_PROTO = W_buildDebugProto();
  var info = Object.create(W_DEBUG_PROTO);
  if (W_DEBUG_CACHE) {
    try {
      W_DEBUG_CACHE.set(self, info);
    } catch (W_cacheError) {
      /* a non-object receiver cannot be a context; the brand check already rejected it */
    }
  }
  return info;
}

/* --- patched methods ------------------------------------------------------------------------ */
function W_makeGetParameter(original, isWebgl2, Ctor, OtherCtor) {
  function getParameter(pname) {
    var self = this;
    if (!W_isBrand(self, Ctor, OtherCtor, original)) return original.call(self, pname);
    var key;
    try {
      key = W_toPname(pname);
    } catch (W_pnameError) {
      return original.call(self, pname); /* BigInt/Symbol: the native TypeError must surface */
    }
    if (key === W_C.VENDOR) return W_STR.vendor;
    if (key === W_C.RENDERER) return W_STR.renderer;
    if (key === W_C.VERSION) return isWebgl2 ? W_STR.versionWebgl2 : W_STR.versionWebgl1;
    if (key === W_C.SHADING_LANGUAGE_VERSION) {
      return isWebgl2 ? W_STR.shadingLanguageWebgl2 : W_STR.shadingLanguageWebgl1;
    }
    if (key === W_C.UNMASKED_VENDOR_WEBGL) return W_VENDOR;
    if (key === W_C.UNMASKED_RENDERER_WEBGL) return W_RENDERER;
    return original.call(self, pname);
  }
  return getParameter;
}

function W_makeGetExtension(original, probe, Ctor, OtherCtor) {
  function getExtension(name) {
    var self = this;
    if (!W_isBrand(self, Ctor, OtherCtor, probe)) return original.call(self, name);
    if (typeof name === 'symbol') return original.call(self, name); /* native TypeError */
    var text;
    try {
      text = String(name);
    } catch (W_nameError) {
      return original.call(self, name);
    }
    /* Blink resolves extension names case-insensitively; matching only the exact spelling would
       hand the real object to getExtension('webgl_debug_renderer_info'). */
    if (text.toLowerCase() === 'webgl_debug_renderer_info') return W_debugInfo(self);
    return original.call(self, name);
  }
  return getExtension;
}

/* --- installation --------------------------------------------------------------------------- */
var W_patchedFunctions = 0;
var W_alreadyPatched = 0;
var W_constructors = 0;

function W_ownMethod(proto, name) {
  try {
    var descriptor = Object.getOwnPropertyDescriptor(proto, name);
    if (descriptor && typeof descriptor.value === 'function') return descriptor.value;
  } catch (W_descriptorError) {
    /* an exotic prototype; report the method as missing */
  }
  return null;
}

function W_install(Ctor, OtherCtor, isWebgl2, label) {
  if (typeof Ctor !== 'function' || !Ctor.prototype) return;
  var proto = Ctor.prototype;
  var getParameterOriginal = W_ownMethod(proto, 'getParameter');
  var getExtensionOriginal = W_ownMethod(proto, 'getExtension');
  if (!getParameterOriginal) {
    S.error('webgl', new Error('WebGL getParameter is missing on ' + label + '.prototype'));
    return;
  }
  if (S.isPatched(getParameterOriginal)) {
    W_alreadyPatched += 1;
    return;
  }
  var installedGetParameter = S.patchMethod(
    proto,
    'getParameter',
    function (original) {
      return W_makeGetParameter(original, isWebgl2, Ctor, OtherCtor);
    },
    { as: 'getParameter' },
  );
  if (installedGetParameter === null) {
    S.error('webgl', new Error('WebGL getParameter could not be patched on ' + label + '.prototype'));
    return;
  }
  W_patchedFunctions += 1;
  if (!getExtensionOriginal) {
    S.error('webgl', new Error('WebGL getExtension is missing on ' + label + '.prototype'));
    return;
  }
  var installedGetExtension = S.patchMethod(
    proto,
    'getExtension',
    function (original) {
      return W_makeGetExtension(original, getParameterOriginal, Ctor, OtherCtor);
    },
    { as: 'getExtension' },
  );
  if (installedGetExtension === null) {
    S.error('webgl', new Error('WebGL getExtension could not be patched on ' + label + '.prototype'));
    return;
  }
  W_patchedFunctions += 1;
}

var W_Ctor1 = typeof WebGLRenderingContext === 'function' ? WebGLRenderingContext : null;
var W_Ctor2 = typeof WebGL2RenderingContext === 'function' ? WebGL2RenderingContext : null;
if (W_Ctor1 && W_Ctor2 && W_Ctor1 === W_Ctor2) W_Ctor2 = null;
if (W_Ctor1) {
  W_constructors += 1;
  W_install(W_Ctor1, W_Ctor2, false, 'WebGLRenderingContext');
}
if (W_Ctor2) {
  W_constructors += 1;
  W_install(W_Ctor2, W_Ctor1, true, 'WebGL2RenderingContext');
}
if (W_constructors === 0) {
  S.error('webgl', new Error('WebGL is not exposed in this browsing context'));
} else if (W_patchedFunctions === 0 && W_alreadyPatched === 0) {
  /* Every install path records its own error, but a silently unpatched surface must never pass
     stealth:check. This is the belt-and-braces signal for that case. */
  S.error('webgl', new Error('WebGL masking installed on no prototype'));
}`;
}

/**
 * Module spec registered with the stealth manager (contract C2). `loadBuiltinModules()` finds it
 * through the file's named/default export, so importing this file has no registration side effect.
 */
export const webglModule = Object.freeze({
  name: WEBGL_MODULE_LABEL,
  order: WEBGL_MODULE_ORDER,
  label: WEBGL_MODULE_LABEL,
  requires: Object.freeze([]),
  description: 'Mask WebGL vendor/renderer/version and the WEBGL_debug_renderer_info pair per GPU profile',
  buildSource: buildWebglSource,
});

export default webglModule;

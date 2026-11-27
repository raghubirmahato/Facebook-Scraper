/**
 * Stealth manager: module registry, script composition and per-context application.
 *
 * Responsibilities
 * ----------------
 * 1. **Registry** — five injection modules with a fixed execution order
 *    (`base` 10, `webgl` 30, `canvas` 40, `audio` 50, `webrtc` 60). A module is a plain object:
 *    `{ name, order, label?, buildSource(ctx) -> string, requires? }`. `buildSource` returns
 *    JavaScript **statements** (not a function declaration) that install the patches when the
 *    wrapper runs; it must be self-contained because only the string crosses into the page.
 * 2. **Composition** — `buildStealthScript(ctx)` emits the native kernel first, then one guarded
 *    IIFE per module in ascending order. Every IIFE is wrapped in `try/catch` and skipped when the
 *    in-page `applied(label)` registry already holds that module, so a double `addInitScript`
 *    injection (Playwright runs init scripts again on every navigation) patches exactly once.
 * 3. **Application** — `applyStealth(context, ctx)` calls `context.addInitScript({content})`
 *    exactly once per browser context (WeakSet guard) and returns the script it installed.
 * 4. **Session context** — `buildStealthContext()` turns a profile (or a persisted session record)
 *    into the frozen per-session context every module reads. The seed is mandatory: a null seed is
 *    refused here instead of being randomised per page, because rotating a fingerprint mid-session
 *    is exactly the bot signal this suite exists to avoid.
 *
 * Nothing in this file patches a page surface itself; that is the five modules' job.
 */
import net from 'node:net';
import crypto from 'node:crypto';

import { GPU_PROFILES, PLATFORMS, isPlainObject } from '../config.js';
import {
  NATIVE_SECTION_MARKER,
  STEALTH_GLOBAL,
  STEALTH_KERNEL_MARKER,
  buildNativeSource,
  contextLiteral,
} from './native.js';
import { canonicalFingerprint, normalizeSeed } from './seed.js';

/** Fixed execution order (contract C2). Lower runs first. */
export const STEALTH_MODULE_ORDER = Object.freeze({
  base: 10,
  webgl: 30,
  canvas: 40,
  audio: 50,
  webrtc: 60,
});

/** Every module name the suite knows about, in execution order. */
export const STEALTH_MODULE_NAMES = Object.freeze(['base', 'webgl', 'canvas', 'audio', 'webrtc']);

/**
 * Order value a third-party/experimental module gets when it does not declare one: after every
 * built-in module, so it can only observe the finished environment.
 */
export const DEFAULT_MODULE_ORDER = 1000;

/**
 * Version-bearing Chrome UA per platform, used when `fingerprint.userAgent` is null.
 *
 * `159.0.0.0` is the UA-reduced form of the Chromium that Playwright 1.65.1 pins (chromium-1255 =
 * Chrome for Testing 159.0.8154.6). A UA from a different major would disagree with the TLS/JS
 * engine, so bump this together with the `playwright` pin, or set `fingerprint.userAgent` explicitly.
 */
export const DEFAULT_USER_AGENTS = Object.freeze({
  Win32: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
  MacIntel:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
  'Linux x86_64':
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
});

/** Error type for every stealth-layer validation failure. */
export class StealthError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, field?: string, cause?: unknown }} [details]
   */
  constructor(message, { code = 'STEALTH_ERROR', field = '', cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'StealthError';
    this.code = code;
    this.field = field;
  }
}

/** Registry: name -> module spec. Insertion order is kept for stable tie-breaking. */
const registry = new Map();
let registrationCounter = 0;
const registrationOrder = new WeakMap();

// -------------------------------------------------------------------------------------------------
// registry
// -------------------------------------------------------------------------------------------------

function validateModuleSpec(spec) {
  if (!isPlainObject(spec)) {
    throw new StealthError('a stealth module must be an object', { code: 'STEALTH_MODULE_INVALID' });
  }
  const { name } = spec;
  if (typeof name !== 'string' || !/^[a-z][a-z0-9-]{1,31}$/.test(name)) {
    throw new StealthError(
      `stealth module name must match /^[a-z][a-z0-9-]{1,31}$/ (got ${JSON.stringify(name)})`,
      { code: 'STEALTH_MODULE_INVALID', field: 'name' },
    );
  }
  const order = spec.order === undefined ? STEALTH_MODULE_ORDER[name] ?? DEFAULT_MODULE_ORDER : spec.order;
  if (!Number.isFinite(order) || order < 0 || order > 100000) {
    throw new StealthError(`stealth module "${name}" needs a finite order between 0 and 100000`, {
      code: 'STEALTH_MODULE_INVALID',
      field: `${name}.order`,
    });
  }
  if (typeof spec.buildSource !== 'function') {
    throw new StealthError(`stealth module "${name}" must export a buildSource(ctx) function`, {
      code: 'STEALTH_MODULE_INVALID',
      field: `${name}.buildSource`,
    });
  }
  const label = spec.label === undefined ? name : spec.label;
  if (typeof label !== 'string' || label.trim() === '') {
    throw new StealthError(`stealth module "${name}" has an empty label`, {
      code: 'STEALTH_MODULE_INVALID',
      field: `${name}.label`,
    });
  }
  let requires = [];
  if (spec.requires !== undefined) {
    if (!Array.isArray(spec.requires) || spec.requires.some((entry) => typeof entry !== 'string')) {
      throw new StealthError(`stealth module "${name}".requires must be an array of module names`, {
        code: 'STEALTH_MODULE_INVALID',
        field: `${name}.requires`,
      });
    }
    requires = [...spec.requires];
  }
  return Object.freeze({
    name,
    label: label.trim(),
    order,
    requires: Object.freeze(requires),
    buildSource: spec.buildSource,
    description: typeof spec.description === 'string' ? spec.description : '',
  });
}

/**
 * Register (or replace) a stealth module.
 *
 * @param {object} spec `{ name, order?, label?, buildSource, requires?, description? }`
 * @param {{ replace?: boolean }} [options]
 * @returns {object} the frozen registered spec
 */
export function registerStealthModule(spec, { replace = false } = {}) {
  const module = validateModuleSpec(spec);
  if (registry.has(module.name) && !replace) {
    throw new StealthError(`stealth module "${module.name}" is already registered`, {
      code: 'STEALTH_MODULE_DUPLICATE',
      field: module.name,
    });
  }
  registry.set(module.name, module);
  registrationOrder.set(module, (registrationCounter += 1));
  return module;
}

/**
 * Remove one module (test helper and an escape hatch for disabling a module at runtime).
 * @param {string} name
 * @returns {boolean}
 */
export function unregisterStealthModule(name) {
  return registry.delete(name);
}

/**
 * Drop every registered module. Only tests and `loadBuiltinModules({reset:true})` should need this.
 * @returns {void}
 */
export function clearStealthModules() {
  registry.clear();
}

/**
 * @param {string} name
 * @returns {object|undefined}
 */
export function getStealthModule(name) {
  return registry.get(name);
}

/**
 * Registered modules in execution order.
 * @returns {{ name: string, label: string, order: number, description: string }[]}
 */
export function listStealthModules() {
  return [...registry.values()]
    .sort(compareModules)
    .map((module) => ({
      name: module.name,
      label: module.label,
      order: module.order,
      description: module.description,
    }));
}

function compareModules(a, b) {
  if (a.order !== b.order) return a.order - b.order;
  const rankA = registrationOrder.get(a) ?? 0;
  const rankB = registrationOrder.get(b) ?? 0;
  if (rankA !== rankB) return rankA - rankB;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

const BUILTIN_MODULE_FILES = Object.freeze({
  base: './base.js',
  webgl: './webgl.js',
  canvas: './canvas.js',
  audio: './audio.js',
  webrtc: './webrtc.js',
});

/** Pull a module spec out of whatever shape the module file happens to export. */
function specFromNamespace(namespace, name) {
  if (!namespace || typeof namespace !== 'object') return null;
  const candidates = [
    namespace.default,
    namespace.module,
    namespace[`${name}Module`],
    namespace[name],
    namespace,
  ];
  for (const candidate of candidates) {
    if (!isPlainObject(candidate)) continue;
    if (typeof candidate.buildSource !== 'function') continue;
    return {
      name: typeof candidate.name === 'string' ? candidate.name : name,
      order: candidate.order ?? STEALTH_MODULE_ORDER[name] ?? DEFAULT_MODULE_ORDER,
      label: candidate.label,
      requires: candidate.requires,
      description: candidate.description,
      buildSource: candidate.buildSource,
    };
  }
  // A file may also export `buildSource` directly.
  if (typeof namespace.buildSource === 'function') {
    return {
      name,
      order: STEALTH_MODULE_ORDER[name] ?? DEFAULT_MODULE_ORDER,
      label: typeof namespace.label === 'string' ? namespace.label : undefined,
      description: typeof namespace.description === 'string' ? namespace.description : '',
      buildSource: namespace.buildSource,
    };
  }
  return null;
}

/**
 * Load the five built-in injection modules by dynamic import and register them.
 *
 * Module files live next to this one (`src/stealth/<name>.js`, owned by their own tasks). They may
 * either self-register by importing {@link registerStealthModule} or simply export a module spec /
 * `buildSource` — both shapes are accepted, so the module builders do not have to agree on the
 * loading mechanism.
 *
 * @param {{ strict?: boolean, only?: string[]|null }} [options] `strict:false` skips modules whose
 *   file does not exist yet (useful while the suite is being assembled); the default is strict.
 * @returns {Promise<string[]>} names that are registered afterwards
 */
export async function loadBuiltinModules({ strict = true, only = null } = {}) {
  const requested = Array.isArray(only) && only.length > 0 ? only : STEALTH_MODULE_NAMES;
  const loaded = [];
  for (const name of requested) {
    if (!Object.hasOwn(BUILTIN_MODULE_FILES, name)) {
      throw new StealthError(`unknown built-in stealth module "${name}"`, {
        code: 'STEALTH_MODULE_UNKNOWN',
        field: name,
      });
    }
    if (registry.has(name)) {
      loaded.push(name);
      continue;
    }
    let namespace;
    try {
      namespace = await import(BUILTIN_MODULE_FILES[name]);
    } catch (error) {
      if (error && (error.code === 'ERR_MODULE_NOT_FOUND' || error.code === 'MODULE_NOT_FOUND')) {
        if (strict) {
          throw new StealthError(`stealth module "${name}" is missing (${BUILTIN_MODULE_FILES[name]})`, {
            code: 'STEALTH_MODULE_MISSING',
            field: name,
            cause: error,
          });
        }
        continue;
      }
      throw error;
    }
    if (!registry.has(name)) {
      const spec = specFromNamespace(namespace, name);
      if (!spec) {
        const message = `stealth module "${name}" does not export a buildSource(ctx) function`;
        if (strict) throw new StealthError(message, { code: 'STEALTH_MODULE_INVALID', field: name });
        continue;
      }
      registerStealthModule(spec);
    }
    loaded.push(name);
  }
  return loaded;
}

// -------------------------------------------------------------------------------------------------
// context
// -------------------------------------------------------------------------------------------------

function fingerprintFrom(input) {
  if (!isPlainObject(input)) return {};
  if (isPlainObject(input.fingerprint)) return input.fingerprint;
  if (isPlainObject(input.fingerprintCfg)) return input.fingerprintCfg;
  if (input.seed !== undefined || input.gpuProfile !== undefined || input.canvasNoise !== undefined) return input;
  return {};
}

function asPublicIpList(value, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new StealthError(`${field} must be an array of IPv4/IPv6 strings`, {
      code: 'STEALTH_CONTEXT_INVALID',
      field,
    });
  }
  const out = [];
  value.forEach((entry, index) => {
    if (typeof entry !== 'string' || net.isIP(entry.trim()) === 0) {
      throw new StealthError(`${field}[${index}] must be an IPv4 or IPv6 address (got ${JSON.stringify(entry)})`, {
        code: 'STEALTH_CONTEXT_INVALID',
        field: `${field}[${index}]`,
      });
    }
    const text = entry.trim();
    if (!out.includes(text)) out.push(text);
  });
  return out;
}

function normalizeModuleList(value, field) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) {
    throw new StealthError(`${field} must be an array of module names or null`, {
      code: 'STEALTH_CONTEXT_INVALID',
      field,
    });
  }
  const out = [];
  value.forEach((entry, index) => {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new StealthError(`${field}[${index}] must be a non-empty module name`, {
        code: 'STEALTH_CONTEXT_INVALID',
        field: `${field}[${index}]`,
      });
    }
    const name = entry.trim();
    if (!out.includes(name)) out.push(name);
  });
  return out;
}

/**
 * Resolve the UA a session must present: the configured one, else the platform default.
 *
 * @param {object|string|null} fingerprintOrUa
 * @param {string} [platform]
 * @returns {string}
 */
export function resolveUserAgent(fingerprintOrUa, platform = 'Win32') {
  let userAgent = null;
  let platformName = platform;
  if (typeof fingerprintOrUa === 'string') {
    userAgent = fingerprintOrUa;
  } else if (isPlainObject(fingerprintOrUa)) {
    userAgent = typeof fingerprintOrUa.userAgent === 'string' ? fingerprintOrUa.userAgent : null;
    if (typeof fingerprintOrUa.platform === 'string' && fingerprintOrUa.platform !== '') {
      platformName = fingerprintOrUa.platform;
    }
  }
  if (typeof userAgent === 'string' && userAgent.trim() !== '') {
    if (/headless/i.test(userAgent)) {
      throw new StealthError('refusing a user agent containing "Headless"', {
        code: 'STEALTH_CONTEXT_INVALID',
        field: 'fingerprint.userAgent',
      });
    }
    return userAgent.trim();
  }
  return DEFAULT_USER_AGENTS[platformName] ?? DEFAULT_USER_AGENTS.Win32;
}

/**
 * Build the immutable per-session context shared by every injection module.
 *
 * Accepted inputs (any of):
 * - `resolveProfile()` output — `{ fingerprint, allowedPublicIps, ... }`
 * - a persisted session record from `src/session/store.js` — `{ seed, gpuProfile, ... }` merged with
 *   its profile by the caller
 * - a raw fingerprint object
 *
 * @param {object} session
 * @param {{ seed?: string|number, modules?: string[]|null, allowedPublicIps?: string[],
 *   profile?: string, gpuProfile?: string }} [overrides]
 * @returns {Readonly<object>} frozen context, JSON-serializable
 */
export function buildStealthContext(session, overrides = {}) {
  if (!isPlainObject(session) && !isPlainObject(overrides)) {
    throw new StealthError('buildStealthContext(session, overrides): session must be an object', {
      code: 'STEALTH_CONTEXT_INVALID',
      field: 'session',
    });
  }
  const source = isPlainObject(session) ? session : {};
  const fingerprint = fingerprintFrom(source);
  const explicit = isPlainObject(overrides) ? overrides : {};

  const seedInput =
    explicit.seed !== undefined
      ? explicit.seed
      : typeof source.seed === 'string' || typeof source.seed === 'number'
        ? source.seed
        : fingerprint.seed;
  if (seedInput === undefined || seedInput === null) {
    throw new StealthError(
      'no session seed: resolve one through src/session/store.js resolveSession() and pass it in ' +
        '(a fingerprint must never be regenerated inside a session)',
      { code: 'STEALTH_SEED_REQUIRED', field: 'seed' },
    );
  }
  const seed = normalizeSeed(seedInput, 'session seed');

  const gpuProfileInput = explicit.gpuProfile ?? fingerprint.gpuProfile ?? 'nvidia';
  if (!GPU_PROFILES.includes(gpuProfileInput)) {
    throw new StealthError(
      `gpuProfile must be one of ${GPU_PROFILES.join(', ')} (got ${JSON.stringify(gpuProfileInput)})`,
      { code: 'STEALTH_CONTEXT_INVALID', field: 'fingerprint.gpuProfile' },
    );
  }

  const canonical = canonicalFingerprint({ ...fingerprint, seed });
  if (!PLATFORMS.includes(canonical.platform)) {
    throw new StealthError(
      `platform must be one of ${PLATFORMS.join(', ')} (got ${JSON.stringify(canonical.platform)})`,
      { code: 'STEALTH_CONTEXT_INVALID', field: 'fingerprint.platform' },
    );
  }

  const allowedPublicIps = asPublicIpList(
    explicit.allowedPublicIps ?? source.allowedPublicIps ?? [],
    'allowedPublicIps',
  );
  const modules = normalizeModuleList(explicit.modules ?? source.modules ?? null, 'modules');
  const profileName =
    explicit.profile ??
    (isPlainObject(source.profile) ? source.profile.name : source.profile) ??
    source.profileName ??
    (typeof source.name === 'string' ? source.name : null) ??
    null;

  const ctx = {
    seed,
    gpuProfile: gpuProfileInput,
    platform: canonical.platform,
    languages: Object.freeze([...canonical.languages]),
    locale: canonical.locale,
    timezone: canonical.timezone,
    userAgent: resolveUserAgent({ ...fingerprint, platform: canonical.platform }, canonical.platform),
    hardwareConcurrency: canonical.hardwareConcurrency,
    deviceMemory: canonical.deviceMemory,
    screen: Object.freeze({ ...canonical.screen }),
    allowedPublicIps: Object.freeze(allowedPublicIps),
    modules: modules === null ? null : Object.freeze(modules),
    profile: typeof profileName === 'string' ? profileName : null,
    flags: Object.freeze({
      baseHardening: canonical.baseHardening,
      canvasNoise: canonical.canvasNoise,
      audioNoise: canonical.audioNoise,
      webglMask: canonical.webglMask,
      webrtcShield: canonical.webrtcShield,
    }),
    kernelMarker: STEALTH_KERNEL_MARKER,
  };
  return Object.freeze(ctx);
}

/** Validate a context object that a caller built by hand. */
function assertContext(ctx) {
  if (!isPlainObject(ctx)) {
    throw new StealthError('stealth context must be an object (use buildStealthContext())', {
      code: 'STEALTH_CONTEXT_INVALID',
      field: 'ctx',
    });
  }
  if (typeof ctx.seed !== 'string' || ctx.seed.trim() === '') {
    throw new StealthError('stealth context is missing a seed (use buildStealthContext())', {
      code: 'STEALTH_SEED_REQUIRED',
      field: 'seed',
    });
  }
  return ctx;
}

// -------------------------------------------------------------------------------------------------
// composition
// -------------------------------------------------------------------------------------------------

/** Marker comment emitted before each module's IIFE; ordering assertions and log greps rely on it. */
export function moduleSectionMarker(name) {
  return `/*@stealth-module:${name}*/`;
}

function indentSource(source) {
  return source
    .split('\n')
    .map((line) => (line === '' ? line : `    ${line}`))
    .join('\n');
}

/**
 * Wrap one module's source in the standard guarded IIFE.
 *
 * The wrapper is the only place that decides whether a module runs, so every module is idempotent
 * even if it forgets its own guard:
 * `applied(label)` -> skip, `enabled(label)` -> honour `ctx.modules`, then `markApplied(label)`
 * *before* the module body so a partially-applied module can never execute twice.
 *
 * @param {object} module registered module spec
 * @param {object} ctx frozen stealth context
 * @returns {string}
 */
export function composeModuleSource(module, ctx) {
  const label = JSON.stringify(module.label);
  const source = module.buildSource(ctx);
  if (typeof source !== 'string' || source.trim() === '') {
    throw new StealthError(`stealth module "${module.name}" returned an empty buildSource(ctx)`, {
      code: 'STEALTH_MODULE_SOURCE_INVALID',
      field: `${module.name}.buildSource`,
    });
  }
  const lines = [
    moduleSectionMarker(module.name),
    ';(function (ctx) {',
    '  try {',
    `    var S = window.${STEALTH_GLOBAL};`,
    '    if (!S) return;',
    `    if (S.applied(${label})) return;`,
    `    if (!S.enabled(${label})) return;`,
    `    S.markApplied(${label});`,
    indentSource(source),
    '  } catch (err) {',
    '    try {',
    `      window.${STEALTH_GLOBAL}.error(${label}, err);`,
    '    } catch (ignored) {',
    '      /* the kernel is gone; nothing left to report to */',
    '    }',
    '  }',
    `})(${contextLiteral(ctx)});`,
  ];
  return lines.join('\n');
}

function resolveModuleSelection(requested, { strict = true } = {}) {
  const names = Array.isArray(requested) && requested.length > 0 ? requested : null;
  if (!names) return [...registry.values()].sort(compareModules);
  if (strict) {
    const unknown = names.filter((name) => !registry.has(name));
    if (unknown.length > 0) {
      const available = [...registry.keys()].join(', ') || '(none)';
      throw new StealthError(
        `unknown stealth module${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')} ` +
          `(registered: ${available})`,
        { code: 'STEALTH_MODULE_UNKNOWN', field: 'modules' },
      );
    }
  }
  return names
    .filter((name) => registry.has(name))
    .map((name) => registry.get(name))
    .sort(compareModules);
}

/**
 * Compose the full init script for one session.
 *
 * Shape: native kernel first, then each selected module in ascending order. The whole string is
 * returned rather than installed, so `stealth:check`, tests and the daemon can inspect or hash it.
 *
 * @param {object} ctx stealth context from {@link buildStealthContext}
 * @param {{ native?: boolean, strict?: boolean }} [options] `native:false` skips the kernel (only for
 *   unit tests that inject their own); `strict:false` silently drops unknown module names.
 * @returns {string}
 */
export function buildStealthScript(ctx, options = {}) {
  const context = assertContext(ctx);
  const { native = true, strict = true } = options;
  const modules = resolveModuleSelection(context.modules, { strict });
  for (const module of modules) {
    for (const dependency of module.requires) {
      if (!registry.has(dependency)) {
        throw new StealthError(
          `stealth module "${module.name}" requires "${dependency}", which is not registered`,
          { code: 'STEALTH_MODULE_MISSING', field: `${module.name}.requires` },
        );
      }
    }
  }
  const sections = [];
  if (native) sections.push(buildNativeSource(context));
  for (const module of modules) sections.push(composeModuleSource(module, context));
  if (sections.length === 0) {
    throw new StealthError('nothing to install: no stealth module is registered', {
      code: 'STEALTH_EMPTY_SCRIPT',
    });
  }
  return `${sections.join('\n')}\n`;
}

/** SHA-256 (first 16 hex) of a composed script, for logging and evidence without dumping it. */
export function stealthScriptHash(script) {
  return crypto.createHash('sha256').update(String(script), 'utf8').digest('hex').slice(0, 16);
}

/** Contexts that already received the init script, with the hash of what they received. */
const appliedMetadata = new WeakMap();

/**
 * Install the composed script into a Playwright browser context exactly once.
 *
 * Playwright re-runs init scripts on every navigation by itself, so calling this twice for the same
 * context adds nothing (and is guarded here, not just relied upon in-page).
 *
 * @param {import('playwright').BrowserContext} context
 * @param {object} ctx stealth context
 * @param {{ native?: boolean, strict?: boolean }} [options]
 * @returns {Promise<{ applied: boolean, script: string, hash: string }>}
 */
export async function applyStealth(context, ctx, options = {}) {
  if (!context || typeof context.addInitScript !== 'function') {
    throw new StealthError('applyStealth(context, ctx): context must be a Playwright BrowserContext', {
      code: 'STEALTH_CONTEXT_INVALID',
      field: 'context',
    });
  }
  const script = buildStealthScript(ctx, options);
  const hash = stealthScriptHash(script);
  if (appliedMetadata.has(context)) {
    return { applied: false, script, hash };
  }
  await context.addInitScript({ content: script });
  appliedMetadata.set(context, { hash, modules: listStealthModules().map((module) => module.name) });
  return { applied: true, script, hash };
}

/**
 * Metadata for a context that already has the suite installed, or `null`.
 * @param {object} context
 * @returns {{ hash: string, modules: string[] } | null}
 */
export function stealthAppliedTo(context) {
  return appliedMetadata.get(context) ?? null;
}

/**
 * Drop the "already installed" marker for a context (a daemon that reuses one context across
 * restarts, and tests, need this). Playwright keeps the init script itself — deleting here only
 * allows an additional `addInitScript` call.
 *
 * @param {object} context
 * @returns {boolean} true when a marker existed
 */
export function forgetStealthContext(context) {
  return appliedMetadata.delete(context);
}

/** Canonical description of the module ABI, for docs and for `stealth:check` output. */
export const MODULE_CONTRACT = Object.freeze({
  shape: '{ name, order?, label?, requires?, description?, buildSource(ctx) => string }',
  orders: STEALTH_MODULE_ORDER,
  labelRule: 'ctx.modules (when non-null) selects module labels; the manager also emits applied(label) guards',
  sourceRule: 'buildSource returns JavaScript statements; it is wrapped in a try/catch IIFE with ctx as the only argument',
  fileRule: 'src/stealth/<name>.js may self-register or export a spec / buildSource; loadBuiltinModules() accepts both',
  nativeMarker: NATIVE_SECTION_MARKER,
});

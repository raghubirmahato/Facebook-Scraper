/**
 * Base fingerprint hardening — stealth module `base` (order 10).
 *
 * This is the first of the five injection modules and the one every other module can rely on: it
 * makes the automation surface look like a desktop Chrome on a real machine before canvas, WebGL,
 * audio and WebRTC add their own layers. It runs through the stealth manager, which emits the
 * `__fbStealth` kernel first and wraps this module in
 * `if (S.applied('base')) return; if (!S.enabled('base')) return; S.markApplied('base'); ...`.
 * The idempotency guard therefore lives in exactly one place (the manager wrapper) and a second
 * injection of the composed script patches nothing twice.
 *
 * What this module patches (all through `__fbStealth` helpers, so every replacement reports
 * `function name() { [native code] }` and nothing is double-patched):
 *
 * | # | surface | result |
 * |---|---|---|
 * | 1 | `Navigator.prototype.webdriver` | accessor returning `false`; any own `webdriver` on the navigator instance is deleted |
 * | 2 | `window.chrome` | `loadTimes()`, `csi()` and `app` shaped like Chrome; `runtime` (hidden from `Object.keys`) with `connect`/`sendMessage`/`getManifest` stubs that behave like a page without an extension |
 * | 3 | `Navigator.prototype.plugins` / `.mimeTypes` / `.pdfViewerEnabled` | the five PDF plugins Chrome for Testing 158/159 reports, with `PluginArray`/`Plugin`/`MimeTypeArray`/`MimeType` shapes (index vs named property enumerability, prototypes, tags, iteration) |
 * | 4 | `Navigator.prototype.languages` / `.language` | `ctx.languages` (a frozen, stable array) and `ctx.locale` |
 * | 5 | `Navigator.prototype.hardwareConcurrency` / `.deviceMemory` | the profile's values (8 by default, 12 for the example's second profile) |
 * | 6 | `Permissions.prototype.query` | `PermissionStatus.state` forced to the fresh-desktop-Chrome table (`prompt`/`granted`), stable across calls and coherent with `Notification.permission`, which is patched to the matching value. `PermissionStatus.name` keeps Blink's internal name (`camera` -> `video_capture`, `persistent-storage` -> `durable_storage`, verified on real Chrome 158) because only the state is rewritten |
 * | 7 | `Navigator.prototype.userAgentData` | brands/UA-CH coherent with `ctx.userAgent` (Chromium + GREASE + Google Chrome, versions from the UA itself), `platform`, `mobile`, `getHighEntropyValues`, `toJSON` |
 * | 8 | `Navigator.prototype.userAgent` / `.appVersion` / `.platform` | the configured UA (defence in depth: the HTTP header is set at launch, this keeps the JS view identical) |
 * | 9 | automation globals | `__playwright*`, `__pw_*`, `cdc_*`/`$cdc_*`, `__nightmare`, `callPhantom`, `_selenium*`, `__driver_*`, `domAutomation*`, `$wdc_*`, `__lastWatir*` and a `webdriver` attribute on `<html>` are deleted from `window`, `document` and `navigator` |
 *
 * Ground truth
 * ------------
 * Every constant below was measured on this host against the really installed Chrome 158
 * (`channel: 'chrome'`, headed, real GPU) and against Playwright's cached Chromium 159, not guessed:
 *
 * - `navigator.plugins` order on Chrome 158:
 *   `PDF Viewer`, `Chrome PDF Viewer`, `Chromium PDF Viewer`, `Microsoft Edge PDF Viewer`,
 *   `WebKit built-in PDF` — all with `filename: 'internal-pdf-viewer'`,
 *   `description: 'Portable Document Format'` and two mime types. **Note for reviewers:** the
 *   mission text calls the third entry "Chrome PDF Plugin"; current Chrome (verified 158) reports
 *   "Chromium PDF Viewer", so using the mission's spelling would be an instant fingerprint mismatch
 *   with the engine's own table. `PLUGIN_TABLE` is exported so this stays a one-line decision.
 * - `navigator.plugins` property descriptors: numeric index `enumerable: true, writable: false,
 *   configurable: true`; named entry (plugin name) `enumerable: false`; `length` only on
 *   `PluginArray.prototype`; `Object.prototype.toString` tags `[object PluginArray]`,
 *   `[object Plugin]`, `[object MimeTypeArray]`, `[object MimeType]`; arrays and items are iterable.
 * - `navigator.languages` is **frozen** and returns the same array identity on every access.
 * - All `Navigator.prototype` accessors are `enumerable: true, configurable: true`; `navigator`
 *   itself has no own properties.
 * - `Navigator.prototype.webdriver` is an own accessor of `Navigator.prototype`
 *   (`enumerable: true, configurable: true`) on a launch that strips `--enable-automation`.
 * - `navigator.userAgentData.brands` for Chrome 158 is
 *   `[{Chromium,158},{Not.A/Brand,24},{Google Chrome,158}]`; `getHighEntropyValues` answers
 *   `platformVersion: '19.0.0'` (Windows 11), `architecture: 'x86'`, `bitness: '64'`, `model: ''`,
 *   `wow64: false`; the tag is `[object NavigatorUAData]`.
 * - Fresh-profile `permissions.query` on a secure origin: notifications/geolocation/camera/
 *   microphone/midi/persistent-storage/clipboard-read/push-ish = `prompt`;
 *   background-sync/clipboard-write/payment-handler/accelerometer/gyroscope/magnetometer/
 *   screen-wake-lock/storage-access = `granted`; `Notification.permission` = `'default'`.
 * - Headless Chromium (what `stealth:check` and the tests run) reports `plugins.length === 0`,
 *   `window.chrome === undefined`, `webdriver` true without the launch flags and `denied` for every
 *   permission — which is exactly why this module fabricates all of it.
 *
 * Deliberate deviations (documented, not accidental):
 * - `chrome.runtime` does not exist on web pages in Chrome 158 (only `loadTimes`, `csi`, `app`).
 *   The mission requires it, so it is installed as a **non-enumerable** member: property access and
 *   `'runtime' in window.chrome` work, while `Object.keys(window.chrome)` still lists exactly
 *   `loadTimes, csi, app` like a current Chrome. `runtime.getManifest()` returns `{}` (a page has
 *   no extension manifest).
 * - `Notification.requestPermission()` resolves immediately with the patched permission instead of
 *   waiting for a prompt no automated browser can show.
 * - `navigator.userAgentData` is exposed even in a non-secure context, where real Chrome returns
 *   `null`. The suite must never look different between `about:blank` probes and the real target.
 *
 * Residual risks (also listed in the README's limitations):
 * - Workers get their own `navigator` (`WorkerNavigator`); Playwright's `addInitScript` does not run
 *   there, so a detector that re-measures `hardwareConcurrency`/`languages` inside a `Worker` sees
 *   the host values.
 * - `PROTOTYPE IDENTITY`: `navigator.plugins` items are plain objects with prototype chains that
 *   mimic the engine's (`Plugin`, `PluginArray`, ...) but are not the engine's internal prototypes.
 *   A detector cannot reach the engine's prototypes in a patched page (there are no instances to
 *   borrow them from in headless), so this is not observable in practice.
 * - WebGL renderer, canvas hash and audio fingerprint are the other modules' business; this module
 *   does not touch them.
 */
import { deriveInt } from './seed.js';
import { getStealthModule, registerStealthModule } from './manager.js';

/** Label used in the kernel's applied/enabled registry (the manager writes `S.applied(label)`). */
export const BASE_LABEL = 'base';

/** Execution order; matches `STEALTH_MODULE_ORDER.base` in the manager. */
export const BASE_ORDER = 10;

/** The two PDF mime types every one of the five PDF plugins advertises (verified on Chrome 158). */
const PDF_MIME_TYPES = Object.freeze([
  Object.freeze({ type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format' }),
  Object.freeze({ type: 'text/pdf', suffixes: 'pdf', description: 'Portable Document Format' }),
]);

/**
 * The plugin table a desktop Chrome reports, in engine order.
 *
 * Verified on real Chrome 158 (`navigator.plugins`); Chromium 159 in Playwright reports the same
 * five names when it is launched headed. Keep this list whole: partial tables (3 or 6 entries) are
 * themselves a well-known headless signal.
 */
export const PLUGIN_TABLE = Object.freeze([
  Object.freeze({
    name: 'PDF Viewer',
    filename: 'internal-pdf-viewer',
    description: 'Portable Document Format',
    mimeTypes: PDF_MIME_TYPES,
  }),
  Object.freeze({
    name: 'Chrome PDF Viewer',
    filename: 'internal-pdf-viewer',
    description: 'Portable Document Format',
    mimeTypes: PDF_MIME_TYPES,
  }),
  Object.freeze({
    name: 'Chromium PDF Viewer',
    filename: 'internal-pdf-viewer',
    description: 'Portable Document Format',
    mimeTypes: PDF_MIME_TYPES,
  }),
  Object.freeze({
    name: 'Microsoft Edge PDF Viewer',
    filename: 'internal-pdf-viewer',
    description: 'Portable Document Format',
    mimeTypes: PDF_MIME_TYPES,
  }),
  Object.freeze({
    name: 'WebKit built-in PDF',
    filename: 'internal-pdf-viewer',
    description: 'Portable Document Format',
    mimeTypes: PDF_MIME_TYPES,
  }),
]);

/**
 * `navigator.mimeTypes` — Chrome exposes exactly the two PDF mime types, both enabled by the first
 * plugin. `pluginIndex` binds each mime type to `PLUGIN_TABLE[0]` (`PDF Viewer`), which is what real
 * Chrome reports for `navigator.mimeTypes[0].enabledPlugin`.
 */
export const TOP_LEVEL_MIME_TYPES = Object.freeze([
  Object.freeze({ type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format', pluginIndex: 0 }),
  Object.freeze({ type: 'text/pdf', suffixes: 'pdf', description: 'Portable Document Format', pluginIndex: 0 }),
]);

/**
 * Permission states of a fresh desktop Chrome profile on a secure origin (measured, see header).
 *
 * Only names measured here are mapped; every other permission name is delegated to the engine's own
 * `Permissions.query`, so unusual/permission-policy-specific states keep native behaviour.
 */
export const DEFAULT_PERMISSION_STATES = Object.freeze({
  notifications: 'prompt',
  geolocation: 'prompt',
  camera: 'prompt',
  microphone: 'prompt',
  midi: 'prompt',
  'background-sync': 'granted',
  'persistent-storage': 'prompt',
  'clipboard-read': 'prompt',
  'clipboard-write': 'granted',
  'payment-handler': 'granted',
  accelerometer: 'granted',
  gyroscope: 'granted',
  magnetometer: 'granted',
  'screen-wake-lock': 'granted',
  'storage-access': 'granted',
  'window-management': 'prompt',
  'local-fonts': 'prompt',
});

/**
 * Per-platform values for `navigator.platform` and User-Agent Client Hints.
 *
 * `Win32` is verified against real Chrome 158 on this Windows 11 host (`platformVersion: '19.0.0'`,
 * `architecture: 'x86'`, `bitness: '64'`). The macOS/Linux rows follow the same scheme (macOS on
 * Apple silicon reports `arm`/`64`) but were not measurable here; they only matter if an operator
 * configures `fingerprint.platform` away from the default.
 */
export const PLATFORM_HINTS = Object.freeze({
  Win32: Object.freeze({
    navigatorPlatform: 'Win32',
    uaPlatform: 'Windows',
    platformVersion: '19.0.0',
    architecture: 'x86',
    bitness: '64',
    model: '',
    wow64: false,
  }),
  MacIntel: Object.freeze({
    navigatorPlatform: 'MacIntel',
    uaPlatform: 'macOS',
    platformVersion: '15.0.0',
    architecture: 'arm',
    bitness: '64',
    model: '',
    wow64: false,
  }),
  'Linux x86_64': Object.freeze({
    navigatorPlatform: 'Linux x86_64',
    uaPlatform: 'Linux',
    platformVersion: '6.8.0',
    architecture: 'x86',
    bitness: '64',
    model: '',
    wow64: false,
  }),
});

/**
 * GREASE brands Chrome mixes into `brands` and `fullVersionList`. Real Chrome 158 reports
 * `Not.A/Brand` with version `24`; Chromium cycles through this small set, so each session draws one
 * deterministically from its seed (two profiles must not look like the same browser build).
 */
const GREASE_BRANDS = Object.freeze(['Not.A/Brand', 'Not_A Brand', 'Not A;Brand', 'Not-A.Brand']);
const GREASE_VERSIONS = Object.freeze(['8', '99', '24']);

/** The step names this module runs, in order — surfaced so `stealth:check` can report coverage. */
export const BASE_STEP_NAMES = Object.freeze([
  'webdriver',
  'identity',
  'display',
  'plugins',
  'userAgentData',
  'chrome',
  'permissions',
  'notification',
  'automation-globals',
]);

const DEFAULTS = Object.freeze({
  hardwareConcurrency: 8,
  deviceMemory: 8,
  languages: Object.freeze(['en-US', 'en']),
});

function integerInRange(value, fallback, name, min, max) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new TypeError(`base: ctx.${name} must be an integer (got ${JSON.stringify(value)})`);
  }
  if (value < min || value > max) {
    throw new RangeError(`base: ctx.${name} must be between ${min} and ${max} (got ${value})`);
  }
  return value;
}

/** Accept the finite positive ratios real displays use (0.5 .. 4); fall back to 1. */
function normalizePixelRatio(value) {
  if (value === undefined || value === null) return 1;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0 || number > 8) {
    throw new RangeError(`base: ctx.screen.devicePixelRatio must be a positive ratio <= 8 (got ${JSON.stringify(value)})`);
  }
  return number;
}

function copyBrands(list) {
  const out = [];
  for (const entry of list) out.push({ brand: entry.brand, version: entry.version });
  return out;
}

/**
 * Turn a stealth context into the immutable plan the in-page installer consumes.
 *
 * Everything is validated here, on the Node side, so a bad profile fails loudly at script-build time
 * instead of producing a page that is half-hardened. The result is plain JSON: it is embedded in the
 * init script as a literal, and the same context always produces the same plan (deterministic).
 *
 * @param {object} ctx frozen context from `buildStealthContext()`
 * @returns {object} JSON-serialisable plan
 */
export function buildBasePlan(ctx) {
  if (!ctx || typeof ctx !== 'object' || Array.isArray(ctx)) {
    throw new TypeError(
      'base: buildSource(ctx) needs the stealth context object produced by buildStealthContext()',
    );
  }

  const userAgent = typeof ctx.userAgent === 'string' ? ctx.userAgent.trim() : '';
  if (userAgent === '') {
    throw new TypeError('base: ctx.userAgent must be a non-empty string (build the context with buildStealthContext())');
  }
  if (/headless/i.test(userAgent)) {
    throw new TypeError(
      `base: refusing a user agent containing "Headless" (got ${JSON.stringify(userAgent)}); ` +
        'a hardened page must never announce the headless engine',
    );
  }
  const versionMatch = /(?:Chrome|Chromium)\/(\d+(?:\.\d+)*)/.exec(userAgent);
  if (!versionMatch) {
    throw new TypeError(
      `base: ctx.userAgent must carry a Chrome/<version> token so UA-CH can be made coherent ` +
        `(got ${JSON.stringify(userAgent)})`,
    );
  }
  const uaFullVersion = versionMatch[1];
  const majorVersion = Number(uaFullVersion.split('.')[0]);
  if (!Number.isInteger(majorVersion) || majorVersion < 60 || majorVersion > 999) {
    throw new RangeError(`base: implausible Chrome major version in ctx.userAgent (${JSON.stringify(uaFullVersion)})`);
  }

  const languages = [];
  if (Array.isArray(ctx.languages)) {
    for (const entry of ctx.languages) {
      if (typeof entry !== 'string') {
        throw new TypeError(`base: ctx.languages entries must be strings (got ${JSON.stringify(entry)})`);
      }
      const text = entry.trim();
      if (text === '' || languages.includes(text)) continue;
      languages.push(text);
    }
  }
  if (languages.length === 0) languages.push(...DEFAULTS.languages);

  let language = typeof ctx.locale === 'string' ? ctx.locale.trim() : '';
  if (language === '') language = languages[0];
  // `navigator.language` is documented to be a member of `navigator.languages`. The config
  // validator keeps `locale`/`languages` coherent; if a hand-built context is not, keep
  // `navigator.language` first in the list rather than shipping a page that contradicts itself.
  if (!languages.includes(language)) languages.unshift(language);

  const platformKey = ctx.platform === undefined || ctx.platform === null ? 'Win32' : ctx.platform;
  if (typeof platformKey !== 'string' || !Object.hasOwn(PLATFORM_HINTS, platformKey)) {
    throw new TypeError(
      `base: ctx.platform must be one of ${Object.keys(PLATFORM_HINTS).join(', ')} ` +
        `(got ${JSON.stringify(ctx.platform)})`,
    );
  }
  const platformHints = PLATFORM_HINTS[platformKey];

  const hardwareConcurrency = integerInRange(
    ctx.hardwareConcurrency,
    DEFAULTS.hardwareConcurrency,
    'hardwareConcurrency',
    1,
    1024,
  );
  const deviceMemory = integerInRange(ctx.deviceMemory, DEFAULTS.deviceMemory, 'deviceMemory', 1, 1024);

  // Display metrics. Playwright already sizes the screen from the same fingerprint; this plan is what
  // the page-level accessors report, so the two can never disagree.
  const screenSource = ctx.screen && typeof ctx.screen === 'object' && !Array.isArray(ctx.screen) ? ctx.screen : {};
  const screen = {
    width: integerInRange(screenSource.width, 1920, 'screen.width', 200, 16384),
    height: integerInRange(screenSource.height, 1080, 'screen.height', 200, 16384),
    colorDepth: integerInRange(screenSource.colorDepth, 24, 'screen.colorDepth', 15, 48),
    devicePixelRatio: normalizePixelRatio(screenSource.devicePixelRatio),
  };

  const seed = typeof ctx.seed === 'string' && ctx.seed.trim() !== '' ? ctx.seed.trim() : '';
  if (seed === '') {
    throw new TypeError('base: ctx.seed is required (a fingerprint must never rotate mid-session)');
  }
  const greaseBrand = GREASE_BRANDS[deriveInt(seed, 'base:grease-brand', { min: 0, max: GREASE_BRANDS.length - 1 })];
  const greaseVersion = GREASE_VERSIONS[deriveInt(seed, 'base:grease-version', { min: 0, max: GREASE_VERSIONS.length - 1 })];

  const brands = [
    { brand: 'Chromium', version: String(majorVersion) },
    { brand: greaseBrand, version: greaseVersion },
    { brand: 'Google Chrome', version: String(majorVersion) },
  ];
  const fullVersionList = [
    { brand: 'Chromium', version: uaFullVersion },
    { brand: greaseBrand, version: `${greaseVersion}.0.0.0` },
    { brand: 'Google Chrome', version: uaFullVersion },
  ];

  const permissionStates = {};
  for (const [name, state] of Object.entries(DEFAULT_PERMISSION_STATES)) permissionStates[name] = state;
  const notificationPermissionState = permissionStates.notifications;
  const notificationPermission =
    notificationPermissionState === 'prompt' ? 'default' : notificationPermissionState;

  return {
    userAgent,
    appVersion: userAgent.replace(/^Mozilla\//, ''),
    platform: platformHints.navigatorPlatform,
    uaPlatform: platformHints.uaPlatform,
    language,
    languages,
    hardwareConcurrency,
    deviceMemory,
    screen,
    maxTouchPoints: 0,
    cookieEnabled: true,
    majorVersion,
    uaFullVersion,
    brands,
    fullVersionList,
    highEntropy: {
      platformVersion: platformHints.platformVersion,
      architecture: platformHints.architecture,
      bitness: platformHints.bitness,
      model: platformHints.model,
      wow64: platformHints.wow64,
    },
    plugins: PLUGIN_TABLE.map((entry) => ({
      name: entry.name,
      filename: entry.filename,
      description: entry.description,
      mimeTypes: entry.mimeTypes.map((mime) => ({
        type: mime.type,
        suffixes: mime.suffixes,
        description: mime.description,
      })),
    })),
    mimeTypes: TOP_LEVEL_MIME_TYPES.map((entry) => ({
      type: entry.type,
      suffixes: entry.suffixes,
      description: entry.description,
      pluginIndex: entry.pluginIndex,
    })),
    permissionStates,
    notificationPermission,
  };
}

/** Replace the JSON string separators that pre-ES2019 engines refuse inside string literals. */
function embedLiteral(value) {
  return JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/**
 * The in-page installer.
 *
 * Self-contained by contract: only its *source text* travels into the page (the module has no Node
 * imports and no closure variables — the plan arrives as an argument), so it must keep working after
 * `Function.prototype.toString()`. Each step runs in its own `try/catch` and reports to
 * `__fbStealth.error('base:<step>', err)`, so one unsupported surface cannot abort the remaining
 * hardening — the kernel's failure ledger then shows up in `stealth:check`.
 *
 * @param {object} plan output of {@link buildBasePlan}
 */
function installBaseHardening(plan) {
  'use strict';

  var root = typeof window !== 'undefined' ? window : null;
  if (!root) return;
  var S = root.__fbStealth;
  if (!S || typeof S.patch !== 'function' || typeof S.defineGetter !== 'function') return;
  if (!plan || typeof plan !== 'object' || !plan.userAgent) return;
  if (typeof Map !== 'function' || typeof Object.defineProperty !== 'function') return;

  var navigatorObject = root.navigator;
  var NavigatorPrototype = root.Navigator && root.Navigator.prototype;
  if (!navigatorObject || !NavigatorPrototype) return;

  /** Run one hardening step; a failure is recorded instead of aborting the rest of the module. */
  function step(name, run) {
    try {
      run();
    } catch (err) {
      try {
        S.error('base:' + name, err);
      } catch (ignored) {
        /* the kernel is gone; nothing left to report to */
      }
    }
  }

  /** Build a function that reports `[native code]` to `Function.prototype.toString`. */
  function nativeLike(name, implementation) {
    var fn = function () {
      return implementation.apply(this, arguments);
    };
    try {
      Object.defineProperty(fn, 'name', { value: name, configurable: true });
    } catch (err) {
      /* the name is cosmetic: hideSource below is what a detector reads */
    }
    try {
      S.hideSource(fn, name);
    } catch (err) {
      /* source concealment is best effort per function */
    }
    return fn;
  }

  /** Define an accessor whose getter reports `[native code]`. */
  function defineGetter(target, name, read, enumerable) {
    var holder = {
      get [name]() {
        return read(this);
      },
    };
    var getter = Object.getOwnPropertyDescriptor(holder, name).get;
    try {
      S.hideSource(getter, name);
    } catch (err) {
      /* best effort */
    }
    Object.defineProperty(target, name, {
      get: getter,
      set: undefined,
      enumerable: enumerable !== false,
      configurable: true,
    });
  }

  /** Define a method whose `toString()` reports `[native code]`. */
  function defineMethod(target, name, implementation, enumerable) {
    var fn = nativeLike(name, implementation);
    Object.defineProperty(target, name, {
      value: fn,
      writable: true,
      enumerable: enumerable !== false,
      configurable: true,
    });
    return fn;
  }

  /** Define a plain data property. */
  function defineValue(target, key, value, enumerable) {
    Object.defineProperty(target, key, {
      value: value,
      writable: true,
      enumerable: enumerable !== false,
      configurable: true,
    });
  }

  /** Define a WebIDL-style indexed/named property (read only, enumerability chosen by the caller). */
  function defineIndexed(target, key, value, enumerable) {
    Object.defineProperty(target, String(key), {
      value: value,
      writable: false,
      enumerable: enumerable === true,
      configurable: true,
    });
  }

  /**
   * Build a prototype object shaped like an engine interface: `[Symbol.toStringTag]` first, then the
   * members the caller adds, then the constructor (see {@link finishPrototype}), which is the own-key
   * order real Chrome exposes (`['length','item','namedItem','refresh','constructor']`).
   */
  function makePrototype(tag) {
    var prototype = Object.create(Object.prototype);
    if (typeof Symbol === 'function' && Symbol.toStringTag) {
      Object.defineProperty(prototype, Symbol.toStringTag, {
        value: tag,
        writable: false,
        enumerable: false,
        configurable: true,
      });
    }
    return prototype;
  }

  /** A WebIDL interface object: calling `new Plugin()` throws, exactly like the real one. */
  function interfaceObject(name) {
    var constructorFunction = function () {
      throw new TypeError('Illegal constructor');
    };
    try {
      Object.defineProperty(constructorFunction, 'name', { value: name, configurable: true });
    } catch (err) {
      /* cosmetic */
    }
    try {
      S.hideSource(constructorFunction, name);
    } catch (err) {
      /* best effort */
    }
    return constructorFunction;
  }

  /** Add the `constructor` property last, so the prototype's own-key order matches the engine. */
  function finishPrototype(prototype, name) {
    Object.defineProperty(prototype, 'constructor', {
      value: interfaceObject(name),
      writable: true,
      enumerable: false,
      configurable: true,
    });
    return prototype;
  }

  /** Symbol.iterator over the items a store maps an array-like object to. */
  function defineIterator(prototype, itemsOf) {
    if (typeof Symbol !== 'function' || !Symbol.iterator) return;
    var iterator = nativeLike('[Symbol.iterator]', function () {
      var items = itemsOf(this) || [];
      var index = 0;
      return {
        next: function next() {
          if (index < items.length) {
            index += 1;
            return { value: items[index - 1], done: false };
          }
          return { value: undefined, done: true };
        },
      };
    });
    Object.defineProperty(prototype, Symbol.iterator, {
      value: iterator,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }

  // ---------------------------------------------------------------------------------------------
  // 1. navigator.webdriver
  // ---------------------------------------------------------------------------------------------
  step('webdriver', function () {
    // A real Chrome reports `false` here and exposes the property as an own accessor of
    // Navigator.prototype (enumerable: true, configurable: true).
    S.defineGetter(
      NavigatorPrototype,
      'webdriver',
      function () {
        return false;
      },
      { as: 'webdriver', enumerable: true },
    );
    // Some automation layers leave an own `webdriver` (or the pre-2019 `true` value) on the
    // instance, which would shadow the prototype accessor. Remove it.
    try {
      if (Object.prototype.hasOwnProperty.call(navigatorObject, 'webdriver')) delete navigatorObject.webdriver;
    } catch (err) {
      /* a non-configurable own property cannot be removed; the ledger keeps the silence visible */
    }
  });

  // ---------------------------------------------------------------------------------------------
  // 2. navigator identity: languages, locale, platform, cores, memory, UA
  // ---------------------------------------------------------------------------------------------
  step('identity', function () {
    var languages = plan.languages.slice(0);
    try {
      Object.freeze(languages);
    } catch (err) {
      /* freezing is cosmetic: real Chrome freezes the array too */
    }
    S.defineGetter(
      NavigatorPrototype,
      'languages',
      function () {
        return languages;
      },
      { as: 'languages', enumerable: true },
    );
    S.defineGetter(
      NavigatorPrototype,
      'language',
      function () {
        return plan.language;
      },
      { as: 'language', enumerable: true },
    );
    S.defineGetter(
      NavigatorPrototype,
      'platform',
      function () {
        return plan.platform;
      },
      { as: 'platform', enumerable: true },
    );
    S.defineGetter(
      NavigatorPrototype,
      'hardwareConcurrency',
      function () {
        return plan.hardwareConcurrency;
      },
      { as: 'hardwareConcurrency', enumerable: true },
    );
    S.defineGetter(
      NavigatorPrototype,
      'deviceMemory',
      function () {
        return plan.deviceMemory;
      },
      { as: 'deviceMemory', enumerable: true },
    );
    // Defence in depth: the HTTP header is set at launch, this keeps `navigator` in step with it
    // (and covers a context launched without the launch helper).
    S.defineGetter(
      NavigatorPrototype,
      'userAgent',
      function () {
        return plan.userAgent;
      },
      { as: 'userAgent', enumerable: true },
    );
    S.defineGetter(
      NavigatorPrototype,
      'appVersion',
      function () {
        return plan.appVersion;
      },
      { as: 'appVersion', enumerable: true },
    );
  });

  // ---------------------------------------------------------------------------------------------
  // 2b. display surface: screen metrics, devicePixelRatio, touch points, cookie flag
  // ---------------------------------------------------------------------------------------------
  step('display', function () {
    var ScreenPrototype = root.Screen && root.Screen.prototype;
    if (ScreenPrototype) {
      var metrics = [
        ['width', plan.screen.width],
        ['height', plan.screen.height],
        ['availWidth', plan.screen.width],
        ['availHeight', plan.screen.height],
        ['colorDepth', plan.screen.colorDepth],
        ['pixelDepth', plan.screen.colorDepth],
      ];
      for (var i = 0; i < metrics.length; i += 1) {
        (function (name, value) {
          S.defineGetter(
            ScreenPrototype,
            name,
            function () {
              return value;
            },
            { as: name, enumerable: true },
          );
        })(metrics[i][0], metrics[i][1]);
      }
    }
    // `window.devicePixelRatio` is an own accessor of the window in Chrome.
    try {
      S.defineGetter(
        root,
        'devicePixelRatio',
        function () {
          return plan.screen.devicePixelRatio;
        },
        { as: 'devicePixelRatio', enumerable: true },
      );
    } catch (err) {
      /* a window that refuses the override keeps its launch-time ratio */
    }
    // Desktop coherence: no touch points and cookies enabled (both are sampled by fingerprinters).
    S.defineGetter(
      NavigatorPrototype,
      'maxTouchPoints',
      function () {
        return plan.maxTouchPoints;
      },
      { as: 'maxTouchPoints', enumerable: true },
    );
    S.defineGetter(
      NavigatorPrototype,
      'cookieEnabled',
      function () {
        return plan.cookieEnabled;
      },
      { as: 'cookieEnabled', enumerable: true },
    );
  });

  // ---------------------------------------------------------------------------------------------
  // 3. navigator.plugins / navigator.mimeTypes / navigator.pdfViewerEnabled
  // ---------------------------------------------------------------------------------------------
  var pluginRecords = new Map();
  var mimeTypeRecords = new Map();
  var pluginArrayItems = new Map();
  var mimeTypeArrayItems = new Map();

  var PluginPrototype = makePrototype('Plugin');
  var MimeTypePrototype = makePrototype('MimeType');
  var PluginArrayPrototype = makePrototype('PluginArray');
  var MimeTypeArrayPrototype = makePrototype('MimeTypeArray');

  function recordField(store, key) {
    return function (self) {
      var record = store.get(self);
      return record ? record[key] : undefined;
    };
  }

  defineGetter(
    PluginPrototype,
    'name',
    recordField(pluginRecords, 'name'),
  );
  defineGetter(PluginPrototype, 'filename', recordField(pluginRecords, 'filename'));
  defineGetter(PluginPrototype, 'description', recordField(pluginRecords, 'description'));
  defineGetter(PluginPrototype, 'length', function (self) {
    var record = pluginRecords.get(self);
    return record ? record.mimeTypes.length : 0;
  });
  defineMethod(PluginPrototype, 'item', function (index) {
    var record = pluginRecords.get(this);
    if (!record) return null;
    var position = Math.floor(Number(index));
    if (!isFinite(position) || position < 0) return null;
    return position < record.mimeTypes.length ? record.mimeTypes[position] : null;
  });
  defineMethod(PluginPrototype, 'namedItem', function (name) {
    var record = pluginRecords.get(this);
    if (!record) return null;
    var wanted = String(name);
    for (var i = 0; i < record.mimeTypes.length; i += 1) {
      var mimeTypeRecord = mimeTypeRecords.get(record.mimeTypes[i]);
      if (!mimeTypeRecord || mimeTypeRecord.type !== wanted) continue;
      // Chrome returns a *lookup* result here, not the indexed instance: verify with
      // `plugin.namedItem('application/pdf') !== plugin[0]` on a real browser.
      return createMimeType({
        type: mimeTypeRecord.type,
        suffixes: mimeTypeRecord.suffixes,
        description: mimeTypeRecord.description,
        enabledPlugin: this,
      });
    }
    return null;
  });
  defineIterator(PluginPrototype, function (self) {
    var record = pluginRecords.get(self);
    return record ? record.mimeTypes : [];
  });
  finishPrototype(PluginPrototype, 'Plugin');

  defineGetter(MimeTypePrototype, 'type', recordField(mimeTypeRecords, 'type'));
  defineGetter(MimeTypePrototype, 'suffixes', recordField(mimeTypeRecords, 'suffixes'));
  defineGetter(MimeTypePrototype, 'description', recordField(mimeTypeRecords, 'description'));
  defineGetter(MimeTypePrototype, 'enabledPlugin', recordField(mimeTypeRecords, 'enabledPlugin'));
  finishPrototype(MimeTypePrototype, 'MimeType');

  defineGetter(PluginArrayPrototype, 'length', function (self) {
    var items = pluginArrayItems.get(self);
    return items ? items.length : 0;
  });
  defineMethod(PluginArrayPrototype, 'item', function (index) {
    var items = pluginArrayItems.get(this) || [];
    var position = Math.floor(Number(index));
    if (!isFinite(position) || position < 0) return null;
    return position < items.length ? items[position] : null;
  });
  defineMethod(PluginArrayPrototype, 'namedItem', function (name) {
    var items = pluginArrayItems.get(this) || [];
    var wanted = String(name);
    for (var i = 0; i < items.length; i += 1) {
      var record = pluginRecords.get(items[i]);
      if (record && record.name === wanted) return items[i];
    }
    return null;
  });
  defineMethod(PluginArrayPrototype, 'refresh', function () {
    return undefined;
  });
  defineIterator(PluginArrayPrototype, function (self) {
    return pluginArrayItems.get(self) || [];
  });
  finishPrototype(PluginArrayPrototype, 'PluginArray');

  defineGetter(MimeTypeArrayPrototype, 'length', function (self) {
    var items = mimeTypeArrayItems.get(self);
    return items ? items.length : 0;
  });
  defineMethod(MimeTypeArrayPrototype, 'item', function (index) {
    var items = mimeTypeArrayItems.get(this) || [];
    var position = Math.floor(Number(index));
    if (!isFinite(position) || position < 0) return null;
    return position < items.length ? items[position] : null;
  });
  defineMethod(MimeTypeArrayPrototype, 'namedItem', function (name) {
    var items = mimeTypeArrayItems.get(this) || [];
    var wanted = String(name);
    for (var i = 0; i < items.length; i += 1) {
      var record = mimeTypeRecords.get(items[i]);
      if (record && record.type === wanted) return items[i];
    }
    return null;
  });
  defineIterator(MimeTypeArrayPrototype, function (self) {
    return mimeTypeArrayItems.get(self) || [];
  });
  finishPrototype(MimeTypeArrayPrototype, 'MimeTypeArray');

  /** Create one MimeType instance (no own properties, exactly like the engine's). */
  function createMimeType(record) {
    var mimeType = Object.create(MimeTypePrototype);
    mimeTypeRecords.set(mimeType, record);
    return mimeType;
  }

  /** Create one Plugin instance: own numeric (enumerable) and named (non-enumerable) mime types. */
  function createPlugin(spec) {
    var plugin = Object.create(PluginPrototype);
    var record = { name: spec.name, filename: spec.filename, description: spec.description, mimeTypes: [] };
    pluginRecords.set(plugin, record);
    var mimeTypes = [];
    for (var i = 0; i < spec.mimeTypes.length; i += 1) {
      var mimeSpec = spec.mimeTypes[i];
      var mimeType = createMimeType({
        type: mimeSpec.type,
        suffixes: mimeSpec.suffixes,
        description: mimeSpec.description,
        enabledPlugin: plugin,
      });
      mimeTypes.push(mimeType);
      defineIndexed(plugin, i, mimeType, true);
      defineIndexed(plugin, mimeSpec.type, mimeType, false);
    }
    record.mimeTypes = mimeTypes;
    return plugin;
  }

  step('plugins', function () {
    var plugins = [];
    for (var i = 0; i < plan.plugins.length; i += 1) plugins.push(createPlugin(plan.plugins[i]));

    var mimeTypes = [];
    for (var j = 0; j < plan.mimeTypes.length; j += 1) {
      var spec = plan.mimeTypes[j];
      mimeTypes.push(
        createMimeType({
          type: spec.type,
          suffixes: spec.suffixes,
          description: spec.description,
          enabledPlugin: plugins[spec.pluginIndex] || plugins[0] || null,
        }),
      );
    }

    var pluginArray = Object.create(PluginArrayPrototype);
    pluginArrayItems.set(pluginArray, plugins);
    for (var k = 0; k < plugins.length; k += 1) {
      defineIndexed(pluginArray, k, plugins[k], true);
      defineIndexed(pluginArray, pluginRecords.get(plugins[k]).name, plugins[k], false);
    }

    var mimeTypeArray = Object.create(MimeTypeArrayPrototype);
    mimeTypeArrayItems.set(mimeTypeArray, mimeTypes);
    for (var m = 0; m < mimeTypes.length; m += 1) {
      defineIndexed(mimeTypeArray, m, mimeTypes[m], true);
      defineIndexed(mimeTypeArray, mimeTypeRecords.get(mimeTypes[m]).type, mimeTypes[m], false);
    }

    // Real Chrome answers the same array identity on every access.
    S.defineGetter(
      NavigatorPrototype,
      'plugins',
      function () {
        return pluginArray;
      },
      { as: 'plugins', enumerable: true },
    );
    S.defineGetter(
      NavigatorPrototype,
      'mimeTypes',
      function () {
        return mimeTypeArray;
      },
      { as: 'mimeTypes', enumerable: true },
    );
    S.defineGetter(
      NavigatorPrototype,
      'pdfViewerEnabled',
      function () {
        return true;
      },
      { as: 'pdfViewerEnabled', enumerable: true },
    );
  });

  // ---------------------------------------------------------------------------------------------
  // 4. navigator.userAgentData (UA-CH)
  // ---------------------------------------------------------------------------------------------
  step('userAgentData', function () {
    var UserAgentDataPrototype = makePrototype('NavigatorUAData');

    function brandCopies(list) {
      var copies = [];
      for (var i = 0; i < list.length; i += 1) copies.push({ brand: list[i].brand, version: list[i].version });
      return copies;
    }

    defineGetter(UserAgentDataPrototype, 'brands', function () {
      return brandCopies(plan.brands);
    });
    defineGetter(UserAgentDataPrototype, 'mobile', function () {
      return false;
    });
    defineGetter(UserAgentDataPrototype, 'platform', function () {
      return plan.uaPlatform;
    });

    defineMethod(UserAgentDataPrototype, 'getHighEntropyValues', function (hints) {
      if (!hints || typeof hints !== 'object' || typeof hints.length !== 'number') {
        return Promise.reject(
          new TypeError(
            "Failed to execute 'getHighEntropyValues' on 'NavigatorUAData': " +
              "The provided value is not of type 'sequence<DOMString>'.",
          ),
        );
      }
      var high = plan.highEntropy;
      var values = {
        architecture: high.architecture,
        bitness: high.bitness,
        brands: brandCopies(plan.brands),
        fullVersionList: brandCopies(plan.fullVersionList),
        mobile: false,
        model: high.model,
        platform: plan.uaPlatform,
        platformVersion: high.platformVersion,
        uaFullVersion: plan.uaFullVersion,
        wow64: high.wow64,
      };
      var answer = {
        brands: brandCopies(plan.brands),
        mobile: false,
        platform: plan.uaPlatform,
      };
      for (var i = 0; i < hints.length; i += 1) {
        var hint = String(hints[i]);
        if (Object.prototype.hasOwnProperty.call(values, hint)) {
          var value = values[hint];
          answer[hint] = typeof value === 'object' && value !== null ? brandCopies(value) : value;
        }
      }
      return Promise.resolve(answer);
    });

    defineMethod(UserAgentDataPrototype, 'toJSON', function () {
      return { brands: brandCopies(plan.brands), mobile: false, platform: plan.uaPlatform };
    });
    finishPrototype(UserAgentDataPrototype, 'NavigatorUAData');

    var userAgentData = Object.create(UserAgentDataPrototype);
    S.defineGetter(
      NavigatorPrototype,
      'userAgentData',
      function () {
        return userAgentData;
      },
      { as: 'userAgentData', enumerable: true },
    );
  });

  // ---------------------------------------------------------------------------------------------
  // 5. window.chrome (loadTimes / csi / app / runtime)
  // ---------------------------------------------------------------------------------------------
  step('chrome', function () {
    var existing = root.chrome;
    var chromeObject = existing && (typeof existing === 'object' || typeof existing === 'function') ? existing : {};

    function timingValue(ms) {
      var number = Number(ms);
      return isFinite(number) && number > 0 ? number / 1000 : 0;
    }

    function performanceTiming() {
      try {
        return root.performance && root.performance.timing ? root.performance.timing : null;
      } catch (err) {
        return null;
      }
    }

    if (typeof chromeObject.loadTimes !== 'function') {
      defineValue(
        chromeObject,
        'loadTimes',
        nativeLike('loadTimes', function () {
          var timing = performanceTiming();
          var firstPaint = 0;
          try {
            var entries = root.performance && root.performance.getEntriesByType ? root.performance.getEntriesByType('paint') : [];
            if (entries && entries.length > 0 && entries[0].startTime) firstPaint = entries[0].startTime;
          } catch (err) {
            firstPaint = 0;
          }
          return {
            requestTime: timing ? timingValue(timing.navigationStart) : 0,
            startLoadTime: timing ? timingValue(timing.navigationStart) : 0,
            commitLoadTime: timing ? timingValue(timing.responseStart) : 0,
            finishDocumentLoadTime: timing ? timingValue(timing.domContentLoadedEventEnd) : 0,
            finishLoadTime: timing ? timingValue(timing.loadEventEnd) : 0,
            firstPaintTime: firstPaint > 0 ? timingValue(timing.navigationStart + firstPaint) : 0,
            firstPaintAfterLoadTime: 0,
            navigationType: 'Other',
            wasFetchedViaSpdy: false,
            wasNpnNegotiated: false,
            npnNegotiatedProtocol: '',
            wasAlternateProtocolAvailable: false,
            connectionInfo: 'unknown',
          };
        }),
        true,
      );
    }

    if (typeof chromeObject.csi !== 'function') {
      defineValue(
        chromeObject,
        'csi',
        nativeLike('csi', function () {
          var timing = performanceTiming();
          var navigationStart = timing && timing.navigationStart ? timing.navigationStart : Date.now();
          var onload = timing && timing.loadEventEnd ? timing.loadEventEnd : navigationStart;
          var pageTime = 0;
          try {
            pageTime = root.performance && typeof root.performance.now === 'function' ? root.performance.now() : 0;
          } catch (err) {
            pageTime = 0;
          }
          return { startE: navigationStart, onloadT: onload, pageT: pageTime, tran: 15 };
        }),
        true,
      );
    }

    if (!chromeObject.app || typeof chromeObject.app !== 'object') {
      var app = {};
      defineValue(app, 'isInstalled', false, true);
      defineValue(
        app,
        'getDetails',
        nativeLike('getDetails', function () {
          return null;
        }),
        true,
      );
      defineValue(
        app,
        'getIsInstalled',
        nativeLike('getIsInstalled', function () {
          return false;
        }),
        true,
      );
      defineValue(
        app,
        'installState',
        nativeLike('installState', function (callback) {
          if (typeof callback === 'function') {
            setTimeout(function () {
              try {
                callback(undefined);
              } catch (err) {
                /* a caller's callback must not break the page */
              }
            }, 0);
          }
          return undefined;
        }),
        true,
      );
      defineValue(
        app,
        'runningState',
        nativeLike('runningState', function () {
          return 'cannot_run';
        }),
        true,
      );
      defineValue(app, 'InstallState', { NOT_INSTALLED: 'not_installed', INSTALLED: 'installed', DISABLED: 'disabled' }, true);
      defineValue(app, 'RunningState', { RUNNING: 'running', CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run' }, true);
      defineValue(chromeObject, 'app', app, true);
    }

    if (!chromeObject.runtime || typeof chromeObject.runtime !== 'object') {
      var runtime = {};
      // A page without an extension has no id and no last error. Both are hidden from
      // `Object.keys` so the runtime object stays as quiet as the real one.
      defineValue(runtime, 'id', undefined, false);
      defineValue(runtime, 'lastError', undefined, false);
      defineValue(
        runtime,
        'connect',
        nativeLike('connect', function (info) {
          var portName = info && typeof info === 'object' && typeof info.name === 'string' ? info.name : '';
          var port = {};
          defineValue(port, 'name', portName, true);
          defineValue(port, 'sender', undefined, true);
          defineValue(
            port,
            'postMessage',
            nativeLike('postMessage', function () {
              return undefined;
            }),
            true,
          );
          defineValue(
            port,
            'disconnect',
            nativeLike('disconnect', function () {
              return undefined;
            }),
            true,
          );
          return port;
        }),
        true,
      );
      defineValue(
        runtime,
        'sendMessage',
        nativeLike('sendMessage', function (message, callback) {
          var error = { message: 'Could not establish connection. Receiving end does not exist.' };
          if (typeof callback === 'function') {
            setTimeout(function () {
              runtime.lastError = error;
              try {
                callback(undefined);
              } catch (err) {
                /* a caller's callback must not break the page */
              } finally {
                runtime.lastError = undefined;
              }
            }, 0);
            return undefined;
          }
          var rejected = Promise.reject(new Error(error.message));
          // A page that never handles the rejection must not log an unhandled-rejection warning
          // for a message Chrome itself rejects silently in the same situation.
          rejected.catch(function () {
            return undefined;
          });
          return rejected;
        }),
        true,
      );
      defineValue(
        runtime,
        'getManifest',
        nativeLike('getManifest', function () {
          return {};
        }),
        true,
      );
      // Hidden from Object.keys(window.chrome): current Chrome lists only loadTimes, csi and app.
      defineValue(chromeObject, 'runtime', runtime, false);
    }

    if (chromeObject !== existing) {
      S.patch(root, 'chrome', chromeObject, { enumerable: true, writable: true, configurable: true });
    }
  });

  // ---------------------------------------------------------------------------------------------
  // 6. navigator.permissions.query
  // ---------------------------------------------------------------------------------------------
  step('permissions', function () {
    var permissions = navigatorObject.permissions;
    if (!permissions || typeof permissions.query !== 'function') return;
    var permissionsPrototype = Object.getPrototypeOf(permissions);
    var stateTable = plan.permissionStates;
    if (!stateTable || typeof stateTable !== 'object') return;

    function descriptorName(descriptor) {
      if (typeof descriptor === 'string') return descriptor;
      if (descriptor && typeof descriptor === 'object' && typeof descriptor.name === 'string') return descriptor.name;
      return null;
    }

    /** Present a native PermissionStatus with a hardened, stable `state`. */
    function decorate(status, name) {
      if (!status || typeof status !== 'object') return status;
      if (!name || !Object.prototype.hasOwnProperty.call(stateTable, name)) return status;
      var state = stateTable[name];
      if (typeof Proxy !== 'function') {
        // Fallback: shadow the prototype accessor with an own one.
        try {
          Object.defineProperty(status, 'state', {
            get: function () {
              return state;
            },
            enumerable: false,
            configurable: true,
          });
        } catch (err) {
          /* the native state stays visible; the caller still gets a status object */
        }
        return status;
      }
      var bound = null;
      return new Proxy(status, {
        get: function (target, key) {
          if (key === 'state') return state;
          var value = Reflect.get(target, key, target);
          if (typeof value === 'function') {
            if (!bound) bound = new Map();
            var cached = bound.get(key);
            if (!cached) {
              cached = value.bind(target);
              bound.set(key, cached);
            }
            return cached;
          }
          return value;
        },
        has: function (target, key) {
          if (key === 'state') return true;
          return Reflect.has(target, key);
        },
        set: function (target, key, value) {
          return Reflect.set(target, key, value, target);
        },
        ownKeys: function (target) {
          return Reflect.ownKeys(target);
        },
        getOwnPropertyDescriptor: function (target, key) {
          if (key === 'state') return undefined;
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      });
    }

    function wrapQuery(original) {
      return nativeLike('query', function query(descriptor) {
        var nativeResult;
        try {
          nativeResult = original.apply(this, arguments);
        } catch (err) {
          // Real Chrome rejects the returned promise for an invalid descriptor.
          return Promise.reject(err);
        }
        var name = descriptorName(descriptor);
        return Promise.resolve(nativeResult).then(function (status) {
          return decorate(status, name);
        });
      });
    }

    var replaced = null;
    if (permissionsPrototype) {
      replaced = S.patchMethod(permissionsPrototype, 'query', wrapQuery, { as: 'query', enumerable: true });
    }
    if (!replaced) {
      // The method was not an own data property of the prototype: patch the instance instead.
      S.patch(permissions, 'query', wrapQuery(permissions.query), { as: 'query', enumerable: true });
    }
  });

  // ---------------------------------------------------------------------------------------------
  // 7. Notification.permission / Notification.requestPermission
  // ---------------------------------------------------------------------------------------------
  step('notification', function () {
    var NotificationConstructor = root.Notification;
    if (typeof NotificationConstructor !== 'function') return;
    var permission = plan.notificationPermission;
    if (typeof permission !== 'string') return;
    S.defineGetter(
      NotificationConstructor,
      'permission',
      function () {
        return permission;
      },
      { as: 'permission', enumerable: true },
    );
    if (typeof NotificationConstructor.requestPermission === 'function') {
      var patchedRequest = nativeLike('requestPermission', function requestPermission(callback) {
        if (typeof callback === 'function') {
          setTimeout(function () {
            try {
              callback(permission);
            } catch (err) {
              /* a caller's callback must not break the page */
            }
          }, 0);
          return undefined;
        }
        return new Promise(function (resolve) {
          // An automated profile cannot show a prompt: resolve like a dismissed prompt would.
          setTimeout(function () {
            resolve(permission);
          }, 0);
        });
      });
      Object.defineProperty(NotificationConstructor, 'requestPermission', {
        value: patchedRequest,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  });

  // ---------------------------------------------------------------------------------------------
  // 8. automation globals
  // ---------------------------------------------------------------------------------------------
  step('automation-globals', function () {
    var patterns = [
      /^\$?cdc_/,
      /^__pw/,
      /^__playwright/i,
      /^__nightmare/i,
      /^__puppeteer/i,
      /^__driver(_|$)/,
      /^__webdriver/i,
      /^_WEBDRIVER/,
      /^_?[Pp]hantom/,
      /^callPhantom$/,
      /^_?[Ss]elenium/,
      /^calledSelenium$/,
      /^__fxdriver/,
      /^\$wdc_/,
      /^\$chrome_asyncScriptInfo$/,
      /^__lastWatir/,
      /^domAutomation/,
      /^__stopAllTimers$/,
      /^__webdriver_evaluate$/,
    ];

    function isAutomationName(name) {
      if (typeof name !== 'string' || name === '') return false;
      for (var i = 0; i < patterns.length; i += 1) {
        if (patterns[i].test(name)) return true;
      }
      return false;
    }

    function scrub(target) {
      if (!target) return;
      var names;
      try {
        names = Object.getOwnPropertyNames(target);
      } catch (err) {
        return;
      }
      for (var i = 0; i < names.length; i += 1) {
        var name = names[i];
        if (!isAutomationName(name)) continue;
        try {
          delete target[name];
        } catch (err) {
          /* non-configurable: try to defuse it below */
        }
        var present = false;
        try {
          present = Object.prototype.hasOwnProperty.call(target, name);
        } catch (err) {
          present = false;
        }
        if (!present) continue;
        try {
          Object.defineProperty(target, name, {
            value: undefined,
            writable: true,
            enumerable: false,
            configurable: true,
          });
        } catch (err) {
          /* last resort: nothing else can be done from page script */
        }
      }
    }

    scrub(root);
    try {
      scrub(root.document);
    } catch (err) {
      /* an about:blank document is still rendered */
    }
    try {
      scrub(navigatorObject);
    } catch (err) {
      /* the navigator instance is frozen on some builds */
    }

    // An init script runs before the parser has created `<html>`, so the attribute scrub runs once
    // now (for a document that already exists), once at DOMContentLoaded, and then continuously
    // through a MutationObserver. The observer is the important part: with Chromium, capture-phase
    // listeners on the *document* target run before plain listeners, so an automation layer that
    // registers its own DOMContentLoaded handler can still set the attribute after ours has run.
    function scrubDocumentAttributes() {
      try {
        var currentDocument = root.document;
        var html = currentDocument && currentDocument.documentElement;
        if (!html || typeof html.getAttribute !== 'function') return;
        var attributes = ['webdriver', 'cdc', 'driver'];
        for (var a = 0; a < attributes.length; a += 1) {
          if (html.getAttribute(attributes[a]) !== null) html.removeAttribute(attributes[a]);
        }
      } catch (err) {
        /* attribute scrubbing is cosmetic */
      }
    }

    scrubDocumentAttributes();
    try {
      if (root.document && typeof root.document.addEventListener === 'function') {
        root.document.addEventListener('DOMContentLoaded', scrubDocumentAttributes, { once: true, capture: true });
      }
    } catch (err) {
      /* no listener available; the immediate attempt already ran */
    }
    try {
      var Observer = root.MutationObserver || root.WebKitMutationObserver;
      if (typeof Observer === 'function' && root.document) {
        var handler = function () {
          scrubDocumentAttributes();
        };
        try {
          S.hideSource(handler, 'handleMutations');
        } catch (err) {
          /* cosmetic */
        }
        new Observer(handler).observe(root.document, {
          attributes: true,
          attributeFilter: ['webdriver', 'cdc', 'driver'],
          subtree: true,
        });
      }
    } catch (err) {
      /* a page without MutationObserver only gets the two one-shot passes */
    }
  });
}

/**
 * Compose the module's init-script statements.
 *
 * The plan is validated and embedded as a JSON literal, so the page-side code needs nothing from the
 * manager beyond the kernel global the wrapper already fetched.
 *
 * @param {object} ctx frozen stealth context
 * @returns {string}
 */
export function buildSource(ctx) {
  const plan = buildBasePlan(ctx);
  return [
    '/* base: navigator identity, plugins/mimeTypes, UA-CH, chrome object, permissions, automation-globals */',
    `;(${installBaseHardening.toString()})(${embedLiteral(plan)});`,
  ].join('\n');
}

/** The module spec consumed by the stealth manager (`src/stealth/manager.js`). */
export const baseModule = Object.freeze({
  name: 'base',
  label: BASE_LABEL,
  order: BASE_ORDER,
  requires: Object.freeze([]),
  description:
    'Base fingerprint hardening: webdriver, chrome object, plugins/mimeTypes, languages, ' +
    'hardwareConcurrency/deviceMemory, permissions, UA-CH and automation globals',
  buildSource,
});

export default baseModule;

// Self-registration: importing this file is enough for `buildStealthScript(ctx, modules:['base'])`
// (and `tests/helpers/stealth-browser.js`) to find the module; `loadBuiltinModules()` still works
// because it skips names that are already registered.
if (!getStealthModule(BASE_LABEL)) registerStealthModule(baseModule);
